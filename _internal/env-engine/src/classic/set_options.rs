//! Full P28/P29 SetOptions fields from Core SetOptionsOpFrame at a9d72b0.
//! Copyright Stellar Development Foundation and contributors, Apache-2.0.
use super::*;

pub(super) fn validity(source: &AccountId, op: &SetOptionsOp) -> Option<SetOptionsResult> {
    if op
        .set_flags
        .into_iter()
        .chain(op.clear_flags)
        .any(|flags| flags & !15 != 0)
    {
        return Some(SetOptionsResult::UnknownFlag);
    }
    if op.set_flags.unwrap_or(0) & op.clear_flags.unwrap_or(0) != 0 {
        return Some(SetOptionsResult::BadFlags);
    }
    if [
        op.master_weight,
        op.low_threshold,
        op.med_threshold,
        op.high_threshold,
    ]
    .into_iter()
    .flatten()
    .any(|v| v > 255)
    {
        return Some(SetOptionsResult::ThresholdOutOfRange);
    }
    if let Some(signer) = &op.signer {
        let PublicKey::PublicKeyTypeEd25519(key) = &source.0;
        if signer.key == SignerKey::Ed25519(key.clone())
            || signer.weight > 255
            || matches!(&signer.key,SignerKey::Ed25519SignedPayload(key) if key.payload.is_empty())
        {
            return Some(SetOptionsResult::BadSigner);
        }
    }
    if op
        .home_domain
        .as_ref()
        .is_some_and(|s| s.as_slice().iter().any(|b| !(32..127).contains(b)))
    {
        return Some(SetOptionsResult::InvalidHomeDomain);
    }
    None
}

/// Actual state transition, not a fixture edit. Transaction caller supplies
/// validated source/proofs/context; all field/signer changes publish together.
pub(super) fn apply(
    world: &mut World,
    source: &AccountId,
    op: &SetOptionsOp,
    sponsor: Option<&AccountId>,
) -> R<OperationResult> {
    let result = |code| OperationResult::OpInner(OperationResultTr::SetOptions(code));
    if let Some(code) = validity(source, op) {
        return Ok(result(code));
    }
    let mut candidate = world.clone();
    let mut entry = load_account(&candidate, source)?;
    if let Some(id) = &op.inflation_dest {
        if id != source && !candidate.entries.contains_key(&account_key(id)?) {
            return Ok(result(SetOptionsResult::InvalidInflation));
        }
        if id != source {
            load_account(&candidate, id)?;
        }
        account_mut(&mut entry)?.inflation_dest = Some(id.clone());
    }
    let native = account_mut(&mut entry)?;
    for (mask, set) in [(op.clear_flags, false), (op.set_flags, true)] {
        if let Some(mask) = mask {
            if mask & 15 != 0 && native.flags & 4 != 0 {
                return Ok(result(SetOptionsResult::CantChange));
            }
            native.flags = if set {
                native.flags | mask
            } else {
                native.flags & !mask
            };
        }
    }
    if (op.set_flags.is_some() || op.clear_flags.is_some())
        && native.flags & 8 != 0
        && native.flags & 2 == 0
    {
        return Ok(result(SetOptionsResult::AuthRevocableRequired));
    }
    if let Some(domain) = &op.home_domain {
        native.home_domain = domain.clone();
    }
    for (index, value) in [
        op.master_weight,
        op.low_threshold,
        op.med_threshold,
        op.high_threshold,
    ]
    .into_iter()
    .enumerate()
    {
        if let Some(value) = value {
            native.thresholds.0[index] = value as u8;
        }
    }
    entry.last_modified_ledger_seq = world.config.sequence;
    candidate
        .entries
        .insert(account_key(source)?, (xdr(&entry)?, None));
    if let Some(signer) = &op.signer {
        if signer.weight == 0 {
            signers::remove(&mut candidate, source, &signer.key)?;
        } else {
            let changed = signers::upsert(&mut candidate, source, signer, sponsor)?;
            if changed != result(SetOptionsResult::Success) {
                return Ok(changed);
            }
        }
    }
    *world = candidate;
    Ok(result(SetOptionsResult::Success))
}
