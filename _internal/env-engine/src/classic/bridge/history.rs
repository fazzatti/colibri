//! Bounded account-only prestate for exact native receipt replay. This checks
//! original proofs and all result/fee/metadata bytes; it is not a consensus or
//! historical-ledger provenance certificate.
use super::*;
use std::collections::BTreeSet;

pub(super) fn witness(
    world: &World,
    envelope: &TransactionEnvelope,
    request: &Value,
) -> R<Vec<u8>> {
    let mut identities = BTreeSet::new();
    let inner = match envelope {
        TransactionEnvelope::Tx(e) => e,
        TransactionEnvelope::TxFeeBump(e) => {
            identities.insert(accounts::from_muxed(&e.tx.fee_source));
            match &e.tx.inner_tx {
                FeeBumpTransactionInnerTx::Tx(inner) => inner,
            }
        }
        TransactionEnvelope::TxV0(_) => unreachable!("canonical envelope"),
    };
    let source = accounts::from_muxed(&inner.tx.source_account);
    identities.insert(source.clone());
    for op in inner.tx.operations.iter() {
        identities.insert(
            op.source_account
                .as_ref()
                .map(accounts::from_muxed)
                .unwrap_or_else(|| source.clone()),
        );
        match &op.body {
            OperationBody::CreateAccount(op) => {
                identities.insert(op.destination.clone());
            }
            OperationBody::SetOptions(op) => {
                // Inflation destination validity reads another account. Retain
                // that exact prestate/absence for later native replay; signer
                // sponsor dependencies are traversed below from native state.
                identities.extend(op.inflation_dest.iter().cloned());
            }
            OperationBody::BeginSponsoringFutureReserves(op) => {
                identities.insert(op.sponsored_id.clone());
            }
            OperationBody::EndSponsoringFutureReserves => (),
            _ => return Err("unsupported creation witness operation".into()),
        }
    }
    let mut prestate = World {
        config: world.config.clone(),
        captured: world.captured.clone(),
        ..World::default()
    };
    let mut visited = BTreeSet::new();
    while let Some(identity) = identities.pop_first() {
        if !visited.insert(identity.clone()) {
            continue;
        }
        let key = account_key(&identity)?;
        if let Some(value) = world.entries.get(&key) {
            let entry: LedgerEntry = read(&value.0)?;
            let native = account(&entry)?;
            if let LedgerEntryExt::V1(ext) = &entry.ext {
                identities.extend(ext.sponsoring_id.0.iter().cloned());
            }
            if let AccountEntryExt::V1(v1) = &native.ext {
                if let AccountEntryExtensionV1Ext::V2(v2) = &v1.ext {
                    identities.extend(v2.signer_sponsoring_i_ds.iter().filter_map(|s| s.0.clone()));
                }
            }
            prestate.entries.insert(key, value.clone());
        }
    }
    let (mut meta, blobs) = export(&prestate)?;
    meta["localTime"] = if world.config.enforce_timeout {
        request.get("localTime").cloned().unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    bounded_packet(meta, blobs)
}

pub(super) fn context(world: &World, bytes: &[u8]) -> R<(World, Value)> {
    let (mut meta, inputs) = parse_packet(bytes)?;
    let local_time = meta["localTime"].clone();
    meta["op"] = json!("import");
    let mut candidate = World::default();
    dispatch(&mut candidate, meta, inputs)?;
    if candidate.config.network != world.config.network {
        return Err("creation replay network mismatch".into());
    }
    if candidate.config.envelope_auth != world.config.envelope_auth {
        return Err("creation replay authorization policy mismatch".into());
    }
    Ok((candidate, json!({"localTime":local_time})))
}

pub(crate) fn verify(world: &World, blobs: &[Vec<u8>]) -> R<(Value, Vec<Vec<u8>>)> {
    if blobs.len() != 5 {
        return Err(
            "creation replay requires envelope, prestate, result, metadata and fee changes".into(),
        );
    }
    let (mut candidate, request) = context(world, blob(blobs, 1)?)?;
    let (reply, output) = apply_packet(&mut candidate, blob(blobs, 0)?, &request)?;
    let verified = reply["phase"] == "applied"
        && output[index(&reply, "transactionResult")?] == blobs[2]
        && output[index(&reply, "transactionMeta")?] == blobs[3]
        && output[index(&reply, "feeChanges")?] == blobs[4]
        && output[index(&reply, "replayWitness")?] == blobs[1];
    Ok((json!({"ok":true,"verified":verified}), vec![]))
}
