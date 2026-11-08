//! P28/P29 TransactionFrame preconditions at Core a9d72b0, copyright SDF and
//! contributors, Apache-2.0. These pure decisions do not verify signatures,
//! debit fees, consume sequence, or certify admission against future state.
use super::*;
pub(super) fn shape(conditions: &Preconditions) -> Option<TransactionResultResult> {
    if let Preconditions::V2(v2) = conditions {
        if v2.extra_signers.len() == 2 && v2.extra_signers[0] == v2.extra_signers[1] {
            return Some(TransactionResultResult::TxMalformed);
        }
        if v2
            .extra_signers
            .iter()
            .any(|key| matches!(key, SignerKey::Ed25519SignedPayload(p) if p.payload.is_empty()))
        {
            return Some(TransactionResultResult::TxMalformed);
        }
    }
    None
}
/// The caller supplies an enforced clock only for the explicit Env timeout
/// policy. Ledger bounds always use the actual logical validation/application
/// ledger sequence, independently of that policy and of envelope auth controls.
pub(super) fn bounds(
    conditions: &Preconditions,
    ledger: u32,
    enforced_time: Option<u64>,
) -> Option<TransactionResultResult> {
    let time = match conditions {
        Preconditions::None => None,
        Preconditions::Time(time) => Some(time),
        Preconditions::V2(v2) => v2.time_bounds.as_ref(),
    };
    let ledger_bounds = match conditions {
        Preconditions::V2(v2) => v2.ledger_bounds.as_ref(),
        _ => None,
    };
    // Core checks all lower bounds before all upper bounds. In particular an
    // early ledger wins over an expired time bound; don't check Time separately.
    if time
        .zip(enforced_time)
        .is_some_and(|(bounds, now)| bounds.min_time.0 > now)
        || ledger_bounds.is_some_and(|bounds| bounds.min_ledger > ledger)
    {
        return Some(TransactionResultResult::TxTooEarly);
    }
    if time
        .zip(enforced_time)
        .is_some_and(|(bounds, now)| bounds.max_time.0 != 0 && bounds.max_time.0 < now)
        || ledger_bounds.is_some_and(|bounds| bounds.max_ledger != 0 && bounds.max_ledger <= ledger)
    {
        return Some(TransactionResultResult::TxTooLate);
    }
    None
}
pub(super) fn sequence(
    conditions: &Preconditions,
    current: i64,
    proposed: i64,
    ledger: u32,
) -> R<Option<TransactionResultResult>> {
    let minimum = match conditions {
        Preconditions::V2(v2) => v2.min_seq_num.as_ref().map(|v| v.0),
        _ => None,
    };
    let bad = proposed == accounts::starting_sequence(ledger)?
        || match minimum {
            Some(minimum) => current < minimum || current >= proposed,
            None => current.checked_add(1) != Some(proposed),
        };
    Ok(bad.then_some(TransactionResultResult::TxBadSeq))
}
/// Account age/gap always use logical ledger close time and sequence. Even the
/// all-zero/default conditions must not admit a native account whose retained
/// sequence metadata lies in the future. No host/wall-clock timeout bypass.
pub(super) fn account_age(
    conditions: &Preconditions,
    account: &AccountEntry,
    ledger: u32,
    ledger_time: u64,
) -> Option<TransactionResultResult> {
    let (age, gap) = match conditions {
        Preconditions::V2(v2) => (v2.min_seq_age.0, v2.min_seq_ledger_gap),
        _ => (0, 0),
    };
    let (sequence_time, sequence_ledger) = match &account.ext {
        AccountEntryExt::V1(v1) => match &v1.ext {
            AccountEntryExtensionV1Ext::V2(v2) => match &v2.ext {
                AccountEntryExtensionV2Ext::V3(v3) => (v3.seq_time.0, v3.seq_ledger),
                _ => (0, 0),
            },
            _ => (0, 0),
        },
        _ => (0, 0),
    };
    (age > ledger_time
        || ledger_time - age < sequence_time
        || gap > ledger
        || ledger - gap < sequence_ledger)
        .then_some(TransactionResultResult::TxBadMinSeqAgeOrGap)
}
#[cfg(test)]
mod tests;
