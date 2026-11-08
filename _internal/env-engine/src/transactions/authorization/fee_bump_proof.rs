//! Proofs in original outer/inner domains against explicit role prestates.
//! Historical matching does not certify provenance, admission or settlement.
use super::*;

fn key(id: AccountId) -> R<Vec<u8>> {
    xdr(&LedgerKey::Account(LedgerKeyAccount { account_id: id }))
}

fn provided_world(
    world: &World,
    inner: &TransactionV1Envelope,
    wrapper: &FeeBumpTransactionEnvelope,
    blobs: &[Vec<u8>],
) -> R<World> {
    let roles = [
        source_account(&inner.tx),
        accounts::from_muxed(&wrapper.tx.fee_source),
        effective_operation_source(&inner.tx),
    ];
    let mut states = BTreeMap::new();
    for (id, bytes) in roles.into_iter().zip(&blobs[1..]) {
        let expected_key = key(id)?;
        let encoded = if bytes.is_empty() {
            None
        } else {
            let entry: LedgerEntry = read(bytes)?;
            supported_account(&entry)?;
            if xdr(&entry.to_key())? != expected_key {
                return Err("fee-bump authorization role account mismatch".into());
            }
            Some(bytes.clone())
        };
        if states.get(&expected_key).is_some_and(|old| old != &encoded) {
            return Err("conflicting fee-bump authorization role prestates".into());
        }
        states.insert(expected_key, encoded);
    }
    let mut candidate = world.clone();
    for (key, value) in states {
        if let Some(value) = value {
            candidate.entries.insert(key, (value, None));
        } else {
            candidate.entries.remove(&key);
        }
    }
    Ok(candidate)
}

fn account(world: &World, id: AccountId) -> R<Option<LedgerEntry>> {
    world
        .entries
        .get(&key(id)?)
        .map(|(encoded, _)| read(encoded))
        .transpose()
}

fn proofs(
    world: &World,
    wrapper: &FeeBumpTransactionEnvelope,
    inner: &TransactionV1Envelope,
) -> R<bool> {
    let source = account(world, source_account(&inner.tx))?;
    let payer = account(world, accounts::from_muxed(&wrapper.tx.fee_source))?;
    let (Some(source), Some(payer)) = (source, payer) else {
        return Ok(false);
    };
    let source = supported_account(&source)?;
    let payer = supported_account(&payer)?;
    let actor = account(world, effective_operation_source(&inner.tx))?;
    let actor = actor.as_ref().map(supported_account).transpose()?;
    if check_roles(world, inner, source, actor, None)?.is_some() {
        return Ok(false);
    }
    if world.config.envelope_auth == EnvelopeAuthPolicy::Bypass {
        return Ok(true);
    }
    let network = world
        .config
        .network
        .as_slice()
        .try_into()
        .map_err(|_| "invalid signature network id")?;
    let hash =
        envelope_auth::envelope_hash(network, &TransactionEnvelope::TxFeeBump(wrapper.clone()))?;
    let mut outer = envelope_auth::SignatureChecker::new(hash, &wrapper.signatures);
    Ok(outer.check_account(payer, envelope_auth::Threshold::Low) && outer.all_signatures_used())
}

pub(super) fn packet(
    world: &World,
    wrapper: &FeeBumpTransactionEnvelope,
    blobs: &[Vec<u8>],
) -> R<Reply> {
    if blobs.len() != 1 && blobs.len() != 4 {
        return Err("fee-bump proof requires current state or all three role prestates".into());
    }
    let FeeBumpTransactionInnerTx::Tx(inner) = &wrapper.tx.inner_tx;
    parse_envelope(&xdr(&TransactionEnvelope::Tx(inner.clone()))?)?;
    let candidate = if blobs.len() == 4 {
        Some(provided_world(world, inner, wrapper, blobs)?)
    } else {
        None
    };
    let accepted = proofs(candidate.as_ref().unwrap_or(world), wrapper, inner)?;
    Ok((
        json!({"ok":true,
            "context":if blobs.len()==1 {"current-fee-bump-accounts"} else {"provided-fee-bump-prestates-v1"},
            "proof":if !accepted {"rejected"} else if world.config.envelope_auth==EnvelopeAuthPolicy::Bypass {"bypassed"} else {"verified"}
        }),
        vec![],
    ))
}
