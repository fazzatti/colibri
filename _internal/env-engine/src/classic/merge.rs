//! P28/P29 MergeOpFrame::doApplyFromV16 and sponsorship cleanup at Core a9d72b0.
//! Copyright Stellar Development Foundation and contributors, Apache-2.0.
use super::*;
/// Generalized ledger-set entries are explicit caller state, not a header guess.
pub(super) struct Context {
    pub future_sponsoring: bool,
    pub max_sequence_to_apply: Option<i64>,
}
pub(super) fn validity(
    source: &AccountId,
    destination: &MuxedAccount,
) -> Option<AccountMergeResult> {
    if source == &accounts::from_muxed(destination) {
        Some(AccountMergeResult::Malformed)
    } else {
        None
    }
}
fn store(world: &mut World, mut entry: LedgerEntry) -> R<()> {
    entry.last_modified_ledger_seq = world.config.sequence;
    world
        .entries
        .insert(xdr(&entry.to_key())?, (xdr(&entry)?, None));
    Ok(())
}
pub(super) fn apply(
    world: &mut World,
    source: &AccountId,
    destination: &MuxedAccount,
    context: Context,
) -> R<OperationResult> {
    let result = |code| OperationResult::OpInner(OperationResultTr::AccountMerge(code));
    if let Some(code) = validity(source, destination) {
        return Ok(result(code));
    }
    let destination = accounts::from_muxed(destination);
    if !world.entries.contains_key(&account_key(&destination)?) {
        return Ok(result(AccountMergeResult::NoAccount));
    }
    let owner = load_account(world, source)?;
    let native = account(&owner)?;
    if native.flags & 4 != 0 {
        return Ok(result(AccountMergeResult::ImmutableSet));
    }
    if native.num_sub_entries as usize != native.signers.len() {
        return Ok(result(AccountMergeResult::HasSubEntries));
    }
    let start = accounts::starting_sequence(world.config.sequence)?;
    if native.seq_num.0 >= start
        || context
            .max_sequence_to_apply
            .is_some_and(|sequence| sequence >= start)
    {
        return Ok(result(AccountMergeResult::SeqnumTooFar));
    }
    if context.future_sponsoring || accounting::sponsorship(native).0 > 0 {
        return Ok(result(AccountMergeResult::IsSponsor));
    }
    let mut candidate = world.clone();
    loop {
        let entry = load_account(&candidate, source)?;
        let Some(signer) = account(&entry)?.signers.last() else {
            break;
        };
        signers::remove(&mut candidate, source, &signer.key)?;
    }
    let entry = load_account(&candidate, source)?;
    let balance = account(&entry)?.balance;
    let mut receiving = load_account(&candidate, &destination)?;
    if !accounting::add_balance(&mut receiving, balance, info(&world.config)?.base_reserve)? {
        return Ok(result(AccountMergeResult::DestFull));
    }
    store(&mut candidate, receiving)?;
    if let LedgerEntryExt::V1(ext) = &entry.ext {
        if let Some(sponsor) = &ext.sponsoring_id.0 {
            if sponsor == source {
                return Err("invalid self-sponsored account".into());
            }
            let mut sponsoring = load_account(&candidate, sponsor)?;
            if accounting::sponsorship(account(&sponsoring)?).0 < 2 {
                return Err("invalid sponsoring account state".into());
            }
            if accounting::sponsorship(account(&entry)?).1 < 2 {
                return Err("invalid sponsored account state".into());
            }
            accounts::prepare_v2(account_mut(&mut sponsoring)?)?.num_sponsoring -= 2;
            store(&mut candidate, sponsoring)?;
        }
    }
    candidate.entries.remove(&account_key(source)?);
    *world = candidate;
    Ok(result(AccountMergeResult::Success(balance)))
}
