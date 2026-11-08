//! Pure fresh-empty-Soroban-pool decision, not a pending queue implementation.
//! Core a9d72b0 TransactionQueue::canAdd orders incoming fee guard, capacity,
//! then overlay transaction validation. No fabricated result on capacity retry.
use super::*;

#[derive(Debug, PartialEq, Eq)]
pub(super) enum EmptyPoolAdmission {
    Result(TransactionResult),
    TryAgainLater,
}

pub(super) fn empty_soroban_pool(
    world: &World,
    envelope: &TransactionEnvelope,
    clock: &transaction::LedgerContext,
    local_time: Option<u64>,
    pool_ledger_multiplier: u32,
) -> R<EmptyPoolAdmission> {
    operation_support::envelope(envelope)?;
    if let Some(error) = transaction_set::incoming_fee_error(envelope)? {
        return Ok(EmptyPoolAdmission::Result(error));
    }
    if !transaction_set::fits_empty_soroban_pool(world, envelope, pool_ledger_multiplier)? {
        return Ok(EmptyPoolAdmission::TryAgainLater);
    }
    let result = match envelope {
        TransactionEnvelope::Tx(inner) => {
            transaction::validate_soroban_v1(world, inner, clock, local_time)?
        }
        TransactionEnvelope::TxFeeBump(outer) => {
            fee_bump::validate(world, outer, clock, local_time)?
        }
        TransactionEnvelope::TxV0(_) => {
            return Err("empty Soroban pool requires canonical envelope".into())
        }
    };
    Ok(EmptyPoolAdmission::Result(result))
}
