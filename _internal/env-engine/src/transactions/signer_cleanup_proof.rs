//! Pure Native replay of provided pre-application account phases, using the
//! same Core-derived cleanup as application. No ledger mutation or fee pricing.
use super::*;
fn context(world: &mut World, encoded: &[u8], identity: &AccountId) -> R<LedgerEntry> {
    let entry: LedgerEntry = read(encoded)?;
    let account = authorization::supported_account(&entry)?;
    if &account.account_id != identity {
        return Err("signer cleanup role account mismatch".into());
    }
    let key = xdr(&entry.to_key())?;
    validate_entry(&entry.to_key(), &entry, None)?;
    if let Some((prior, _)) = world.entries.get(&key) {
        if prior != encoded {
            return Err("conflicting signer cleanup account aliases".into());
        }
    }
    world.entries.insert(key, (encoded.to_vec(), None));
    Ok(entry)
}
fn matching_sponsors(
    world: &World,
    identities: &BTreeSet<AccountId>,
    hash: [u8; 32],
) -> R<BTreeSet<AccountId>> {
    let mut sponsors = BTreeSet::new();
    let key = SignerKey::PreAuthTx(Uint256(hash));
    for id in identities {
        let lookup = xdr(&LedgerKey::Account(LedgerKeyAccount {
            account_id: id.clone(),
        }))?;
        let Some((encoded, _)) = world.entries.get(&lookup) else {
            continue;
        };
        let entry: LedgerEntry = read(encoded)?;
        let account = authorization::supported_account(&entry)?;
        let Some(index) = account.signers.iter().position(|s| s.key == key) else {
            continue;
        };
        if let AccountEntryExt::V1(v1) = &account.ext {
            if let AccountEntryExtensionV1Ext::V2(v2) = &v1.ext {
                if let Some(sponsor) = &v2.signer_sponsoring_i_ds[index].0 {
                    if sponsor == id {
                        return Err("invalid self-sponsored cleanup signer".into());
                    }
                    sponsors.insert(sponsor.clone());
                }
            }
        }
    }
    Ok(sponsors)
}
fn verify(world: &World, request: &Value, blobs: &[Vec<u8>]) -> R<bool> {
    let version = request["version"]
        .as_u64()
        .ok_or("invalid signer cleanup proof version")?;
    if !matches!((version, blobs.len()), (1, 5) | (2, 6..=8) | (3, 5)) {
        return Err("invalid signer cleanup proof version/contexts".into());
    }
    let ledger: u32 = request["ledger"]
        .as_u64()
        .ok_or("missing cleanup ledger")?
        .try_into()
        .map_err(|_| "cleanup ledger overflow")?;
    let timestamp = request["timestamp"]
        .as_str()
        .ok_or("missing cleanup timestamp")?;
    decimal_u64(timestamp)?;
    let envelope: TransactionEnvelope = read(&blobs[0])?;
    let (inner, outer_hash, payer) = match &envelope {
        TransactionEnvelope::Tx(inner) => (inner.clone(), None, source_account(&inner.tx)),
        TransactionEnvelope::TxFeeBump(outer) => {
            let FeeBumpTransactionInnerTx::Tx(inner) = &outer.tx.inner_tx;
            let network = world
                .config
                .network
                .as_slice()
                .try_into()
                .map_err(|_| "invalid signature network id")?;
            (
                inner.clone(),
                Some(envelope_auth::envelope_hash(network, &envelope)?),
                accounts::from_muxed(&outer.tx.fee_source),
            )
        }
        _ => return Err("unsupported signer cleanup envelope".into()),
    };
    parse_envelope(&xdr(&TransactionEnvelope::Tx(inner.clone()))?)?;
    let source = source_account(&inner.tx);
    let actor = effective_operation_source(&inner.tx);
    let mut detached = World::default();
    detached.config = world.config.clone();
    detached.config.sequence = ledger;
    detached.config.timestamp = timestamp.to_string();
    let source_entry = context(&mut detached, &blobs[2], &source)?;
    let payer_entry = context(&mut detached, &blobs[3], &payer)?;
    if blobs[4].is_empty() {
        if actor == source || actor == payer {
            return Err("missing aliased cleanup account".into());
        }
    } else {
        context(&mut detached, &blobs[4], &actor)?;
    }
    // Derive sponsors only from original role states and the matching native
    // inner/outer hash domains. Metadata cannot nominate arbitrary accounts.
    let network = world
        .config
        .network
        .as_slice()
        .try_into()
        .map_err(|_| "invalid signature network id")?;
    let inner_hash =
        envelope_auth::envelope_hash(network, &TransactionEnvelope::Tx(inner.clone()))?;
    let roles = BTreeSet::from([source.clone(), payer.clone(), actor.clone()]);
    let mut sponsors = matching_sponsors(
        &detached,
        &BTreeSet::from([source.clone(), actor.clone()]),
        inner_hash,
    )?;
    if let Some(hash) = outer_hash {
        sponsors.extend(matching_sponsors(
            &detached,
            &BTreeSet::from([payer.clone()]),
            hash,
        )?);
    }
    let role_sponsored = sponsors.iter().any(|id| roles.contains(id));
    sponsors.retain(|id| !roles.contains(id));
    if sponsors.len() != blobs.len() - 5
        || (version == 2 && sponsors.is_empty())
        || (version == 3 && (!sponsors.is_empty() || !role_sponsored))
    {
        return Err("missing or extraneous cleanup sponsor contexts".into());
    }
    for encoded in &blobs[5..] {
        let entry: LedgerEntry = read(encoded)?;
        let LedgerEntryData::Account(account) = &entry.data else {
            return Err("invalid cleanup sponsor account".into());
        };
        if !sponsors.remove(&account.account_id) {
            return Err("duplicate or unexpected cleanup sponsor".into());
        }
        context(&mut detached, encoded, &account.account_id)?;
    }
    let changes: LedgerEntryChanges = read(&blobs[1])?;
    // v1 keeps four pairs; v2 keeps its existing external-context seven pairs.
    // Role-only v3 has exactly three role identities: reservation (1), outer
    // owner/sponsor cleanup (at most 2), inner source/actor/sponsor (at most 3).
    // It cannot supply extra accounts or authorize an unexplained transition.
    let maximum_changes = match version {
        1 => 8,
        2 => 14,
        3 => 12,
        _ => unreachable!(),
    };
    if changes.0.len() < 4
        || changes.0.len() > maximum_changes
        || changes.0.len() % 2 != 0
        || (version == 3 && changes.0.len() <= 8)
    {
        return Ok(false);
    }
    let (LedgerEntryChange::State(original), LedgerEntryChange::Updated(reserved)) =
        (&changes.0[0], &changes.0[1])
    else {
        return Ok(false);
    };
    if original != &payer_entry {
        return Ok(false);
    }
    let LedgerEntryData::Account(before) = &original.data else {
        return Ok(false);
    };
    let LedgerEntryData::Account(after) = &reserved.data else {
        return Ok(false);
    };
    let reservation = before
        .balance
        .checked_sub(after.balance)
        .filter(|v| *v >= 0)
        .ok_or("invalid cleanup reservation")?;
    let TransactionExt::V1(data) = &inner.tx.ext else {
        return Err("missing cleanup resources".into());
    };
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: payer.clone(),
    }))?;
    let admission = Admission {
        tx: inner.tx.clone(),
        data: data.clone(),
        operation_source: actor,
        key,
        original_entry: payer_entry,
        sequence_source: (source != payer).then_some((xdr(&source_entry.to_key())?, source_entry)),
        fee_bump_inner: outer_hash.map(|_| inner.clone()),
        outer_authorization_hash: outer_hash,
        non_refundable: 0,
        inclusion_bid: 0,
        inclusion_charged: 0,
    };
    let (_, phases, layout) = signer_cleanup::prepare(&detached, &admission, reservation)?;
    if !layout {
        return Ok(false);
    }
    let expected: Vec<_> = phases
        .into_iter()
        .flat_map(|(_, before, after)| {
            [
                LedgerEntryChange::State(before),
                LedgerEntryChange::Updated(after),
            ]
        })
        .collect();
    Ok(expected.as_slice() == changes.0.as_slice())
}
pub(super) fn packet(world: &World, request: &Value, blobs: &[Vec<u8>]) -> R<Reply> {
    Ok((
        json!({"ok":true,"proof":match request["version"].as_u64() {Some(3)=>"preapply-accounts-v3",Some(2)=>"preapply-accounts-v2",_=>"preapply-accounts-v1"},"verified":verify(world,request,blobs)?}),
        vec![],
    ))
}
