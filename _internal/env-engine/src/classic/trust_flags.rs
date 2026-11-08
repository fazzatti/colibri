//! SetTrustLineFlagsOpFrame/TrustFlagsOpFrameBase at Core a9d72b0, P28/P29.
//! Copyright Stellar Development Foundation and contributors, Apache-2.0.
use super::*;
pub(super) struct Context<'a> {
    pub source: &'a AccountId,
    pub sequence: SequenceNumber,
    pub index: u32,
    pub sponsors: &'a BTreeMap<AccountId, AccountId>,
}
pub(super) struct Outcome {
    pub result: OperationResult,
    pub events: Vec<ContractEvent>,
    pub touched: std::collections::BTreeSet<Vec<u8>>,
}
pub(super) fn issuer(asset: &Asset) -> Option<&AccountId> {
    match asset {
        Asset::Native => None,
        Asset::CreditAlphanum4(a) => Some(&a.issuer),
        Asset::CreditAlphanum12(a) => Some(&a.issuer),
    }
}
pub(super) fn key(owner: &AccountId, asset: &Asset) -> R<Vec<u8>> {
    let line = match asset {
        Asset::Native => return Err("native asset has no trustline".into()),
        Asset::CreditAlphanum4(a) => ChangeTrustAsset::CreditAlphanum4(a.clone()),
        Asset::CreditAlphanum12(a) => ChangeTrustAsset::CreditAlphanum12(a.clone()),
    };
    change_trust::key(owner, &line)
}
pub(super) fn validity(
    source: &AccountId,
    op: &SetTrustLineFlagsOp,
) -> Option<SetTrustLineFlagsResult> {
    if !transactions::valid_sac_asset(&op.asset)
        || issuer(&op.asset) != Some(source)
        || &op.trustor == source
        || op.set_flags & op.clear_flags != 0
        || op.set_flags & !7 != 0
        || op.set_flags & 3 == 3
        || op.set_flags & 4 != 0
        || op.clear_flags & !7 != 0
    {
        Some(SetTrustLineFlagsResult::Malformed)
    } else {
        None
    }
}
fn outcome(code: SetTrustLineFlagsResult) -> Outcome {
    Outcome {
        result: OperationResult::OpInner(OperationResultTr::SetTrustLineFlags(code)),
        events: vec![],
        touched: Default::default(),
    }
}
pub(super) fn apply(
    world: &mut World,
    source: &AccountId,
    op: &SetTrustLineFlagsOp,
    context: &Context<'_>,
) -> R<Outcome> {
    if let Some(code) = validity(source, op) {
        return Ok(outcome(code));
    }
    let issuing = load_account(world, source)?;
    // Native permission check precedes target existence and checks the explicit
    // masks, including a requested clear of a bit that was not previously set.
    if account(&issuing)?.flags & 2 == 0 && op.clear_flags & 3 != 0 && op.set_flags & 1 == 0 {
        return Ok(outcome(SetTrustLineFlagsResult::CantRevoke));
    }
    let key = key(&op.trustor, &op.asset)?;
    let Some((bytes, ttl)) = world.entries.get(&key) else {
        return Ok(outcome(SetTrustLineFlagsResult::NoTrustLine));
    };
    let entry: LedgerEntry = read(bytes)?;
    validate_entry(&read(&key)?, &entry, *ttl)?;
    let LedgerEntryData::Trustline(line) = &entry.data else {
        return Err("invalid native trustline".into());
    };
    let flags = (line.flags & !op.clear_flags) | op.set_flags;
    if flags & 3 == 3 {
        return Ok(outcome(SetTrustLineFlagsResult::InvalidState));
    }
    let mut candidate = world.clone();
    let mut events = vec![];
    let mut touched = std::collections::BTreeSet::new();
    if line.flags & 3 != 0 && flags & 3 == 0 {
        let removed = trust_flags_cleanup::apply(&mut candidate, &op.trustor, &op.asset, context)?;
        match removed.result {
            trust_flags_cleanup::Removed::Success => {
                events = removed.events;
                touched = removed.touched;
            }
            trust_flags_cleanup::Removed::LowReserve => {
                return Ok(outcome(SetTrustLineFlagsResult::LowReserve))
            }
            trust_flags_cleanup::Removed::TooManySponsoring => {
                return Ok(Outcome {
                    result: OperationResult::OpTooManySponsoring,
                    events: vec![],
                    touched: Default::default(),
                })
            }
        }
    }
    // Cleanup changes liabilities and pool-use counts on this same entry.
    let mut entry: LedgerEntry = read(
        &candidate
            .entries
            .get(&key)
            .ok_or("missing revoked trustline")?
            .0,
    )?;
    let LedgerEntryData::Trustline(line) = &mut entry.data else {
        return Err("invalid native trustline".into());
    };
    line.flags = flags;
    entry.last_modified_ledger_seq = world.config.sequence;
    candidate.entries.insert(key, (xdr(&entry)?, None));
    events.push(metadata::set_authorized(
        world
            .config
            .network
            .as_slice()
            .try_into()
            .map_err(|_| "network ID length")?,
        &op.asset,
        &op.trustor,
        flags & 1 != 0,
    )?);
    *world = candidate;
    Ok(Outcome {
        result: OperationResult::OpInner(OperationResultTr::SetTrustLineFlags(
            SetTrustLineFlagsResult::Success,
        )),
        events,
        touched,
    })
}
