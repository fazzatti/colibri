//! Fresh-world planner inputs and explicitly synthetic local continuity.
//! Capacity: Mainnet ledger65073731; proposer defaults: Core a9d72b0,
//! Peer.h MAX_CLASSIC_BYTE_ALLOWANCE and Config.cpp stage-count defaults.
//! These commitments are local fixture identities, never Core ledger headers.
use super::*;

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Origin {
    LocalFixtureV1,
}

// This is the captured ledger header's maxTxSetSize, not a transaction-count
// fallback. The permanent fixture test decodes and checks the original header.
const MAXIMUM_OPERATIONS: u32 = 1000;
const CLASSIC_BYTES: u32 = 2 * 1024 * 1024;

fn anchor(config: &Config, domain: &[u8]) -> [u8; 32] {
    let mut hash = Sha256::new();
    hash.update(domain);
    hash.update(config.protocol.to_be_bytes());
    hash.update(config.sequence.to_be_bytes());
    hash.update((config.timestamp.len() as u64).to_be_bytes());
    hash.update(config.timestamp.as_bytes());
    hash.update(&config.network);
    hash.update(&config.seed);
    hash.update(config.base_fee.to_be_bytes());
    hash.update(config.base_reserve.to_be_bytes());
    hash.finalize().into()
}

/// Only fresh public worlds receive these defaults. Imported old snapshots and
/// explicit reference contexts keep their recorded, caller-owned inputs.
pub(crate) fn initialize(config: &mut Config) {
    if config.classic_planning_context.is_some() || config.parallel_planning_context.is_some() {
        return;
    }
    let previous_hash = anchor(config, b"colibri-env-local-genesis-v1\0");
    let policy = anchor(config, b"colibri-env-local-proposer-v1\0");
    let mut hash_key = [0; 16];
    hash_key.copy_from_slice(&policy[..16]);
    let mut comparison_seed = [0; 8];
    comparison_seed.copy_from_slice(&policy[16..24]);
    config.classic_planning_context = Some(classic_selection::Context {
        ledger_sequence: config.sequence,
        previous_hash,
        maximum_operations: MAXIMUM_OPERATIONS,
        maximum_bytes: CLASSIC_BYTES,
        comparison_seed,
    });
    config.parallel_planning_context = Some(parallel_nomination::Policy::core_defaults(
        hash_key,
        comparison_seed,
    ));
    config.planning_origin = Some(Origin::LocalFixtureV1);
}

pub(crate) fn validate(config: &Config) -> R<()> {
    if config.planning_origin.is_some()
        && (config.classic_planning_context.is_none() || config.parallel_planning_context.is_none())
    {
        return Err("incomplete local planner context".into());
    }
    Ok(())
}

/// A manual context explicitly selects reference/fixture mode. Ordinary local
/// clock/domain changes reanchor the synthetic predecessor and preserve limits.
pub(crate) fn reconfigure(previous: &Config, next: &mut Config, patch: &Value) -> R<()> {
    if patch.get("planning_origin").is_some() {
        return Err("planner origin is native-owned".into());
    }
    if patch.get("classic_planning_context").is_some()
        || patch.get("parallel_planning_context").is_some()
    {
        next.planning_origin = None;
    } else if next.planning_origin.is_some()
        && (previous.sequence != next.sequence
            || previous.timestamp != next.timestamp
            || previous.network != next.network
            || previous.seed != next.seed)
    {
        let hash = anchor(next, b"colibri-env-local-reanchor-v1\0");
        let context = next
            .classic_planning_context
            .as_mut()
            .ok_or("missing local planner context")?;
        context.ledger_sequence = next.sequence;
        context.previous_hash = hash;
    }
    validate(next)
}

/// Commit a domain-separated local state/set identity after all staged ledger
/// effects. Pending transactions are proposer state, not ledger contents.
/// External Core contexts stay unchanged and must be supplied for each close.
pub(crate) fn closed(world: &mut World, set_hash: &[u8; 32]) -> R<()> {
    if world.config.planning_origin.is_none() {
        return Ok(());
    }
    validate(&world.config)?;
    let mut state = world.clone();
    state.pending_queue = None;
    let (meta, blobs) = export(&state)?;
    let bytes = bounded_packet(meta, blobs)?;
    let mut hash = Sha256::new();
    hash.update(b"colibri-env-local-ledger-v1\0");
    hash.update(set_hash);
    hash.update(bytes);
    let context = world.config.classic_planning_context.as_mut().unwrap();
    context.ledger_sequence = world.config.sequence;
    context.previous_hash = hash.finalize().into();
    Ok(())
}

#[cfg(test)]
mod tests;
