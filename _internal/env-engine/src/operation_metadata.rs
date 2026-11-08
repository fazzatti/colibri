//! Operation history, separate from final storage effects. Restoration records
//! survive a subsequent write, extension or deletion in the same invocation.
//! Follows Core a9d72b0 TransactionMeta.cpp; key ordering is deterministic here,
//! while Core's unordered map does not specify ordering between different keys.
use super::*;
use std::collections::BTreeSet;

pub(super) type Restored = BTreeMap<LedgerKey, LedgerEntry>;

pub(super) fn retain_restored(restored: &mut Restored, world: &World, encoded: &[u8]) -> R<()> {
    let entry: LedgerEntry = read(
        &world
            .entries
            .get(encoded)
            .ok_or("missing restored entry")?
            .0,
    )?;
    let ttl: LedgerEntry = read(
        world
            .ttl_entries
            .get(encoded)
            .ok_or("missing restored TTL")?,
    )?;
    restored.insert(entry.to_key(), entry);
    restored.insert(ttl.to_key(), ttl);
    Ok(())
}

fn resident(world: &World) -> R<BTreeMap<LedgerKey, LedgerEntry>> {
    let mut result = BTreeMap::new();
    for (key, (bytes, _)) in &world.entries {
        let entry: LedgerEntry = read(bytes)?;
        result.insert(entry.to_key(), entry);
        if let Some(bytes) = world.ttl_entries.get(key) {
            let ttl: LedgerEntry = read(bytes)?;
            result.insert(ttl.to_key(), ttl);
        }
    }
    Ok(result)
}

pub(super) fn invocation(
    before: &World,
    after: &World,
    restored: &Restored,
    blobs: &mut Vec<Vec<u8>>,
) -> R<Vec<usize>> {
    let previous = resident(before)?;
    let current = resident(after)?;
    let keys: BTreeSet<_> = previous
        .keys()
        .chain(current.keys())
        .chain(restored.keys())
        .cloned()
        .collect();
    let mut changes = vec![];
    for key in keys {
        let old = previous.get(&key);
        let new = current.get(&key);
        if let Some(intermediate) = restored.get(&key) {
            // Core uses the final record when restoration is the only data
            // change. A modified live restore converts its original STATE;
            // a hot-archive restore inserts the captured intermediate record.
            if let Some(new) = new.filter(|new| new.data == intermediate.data) {
                changes.push(LedgerEntryChange::Restored(new.clone()));
                continue;
            }
            let mut state = old.unwrap_or(intermediate).clone();
            state.last_modified_ledger_seq = before.config.sequence;
            changes.push(LedgerEntryChange::Restored(state));
            changes.push(match new {
                Some(entry) => LedgerEntryChange::Updated(entry.clone()),
                None => LedgerEntryChange::Removed(key),
            });
        } else if old != new {
            if let Some(old) = old {
                changes.push(LedgerEntryChange::State(old.clone()));
            }
            changes.push(match (old, new) {
                (None, Some(entry)) => LedgerEntryChange::Created(entry.clone()),
                (Some(_), Some(entry)) => LedgerEntryChange::Updated(entry.clone()),
                (_, None) => LedgerEntryChange::Removed(key),
            });
        }
    }
    changes
        .iter()
        .map(|change| xdr(change).map(|bytes| push(blobs, bytes)))
        .collect()
}
