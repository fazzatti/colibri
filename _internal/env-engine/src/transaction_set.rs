//! Native queue-to-nomination boundary at Core a9d72b0, P28/P29.
//! TransactionQueue::getTransactions, copyright SDF/contributors, Apache-2.0.
//! This predicate neither validates admission nor grants selection/application.
use super::*;
mod fee_admission;
pub(super) use fee_admission::error as incoming_fee_error;
mod soroban_pool;
pub(super) use soroban_pool::fits_empty_pool as fits_empty_soroban_pool;
pub(super) use soroban_pool::{
    ledger_limits as soroban_pool_limits, requested as soroban_pool_resources,
    scaled_limits as scaled_soroban_pool_limits,
    scaled_nonnegative as scale_nonnegative_queue_resource, Resources as QueueResources,
};
pub(crate) mod classic_selection;
mod cluster_sort;
mod component_fees;
mod ledger_key_hash;
pub(crate) mod local_context;
mod parallel_conflicts;
mod parallel_nomination;
pub(crate) use parallel_nomination::Policy as ParallelPlanningContext;
mod parallel_packing;
pub(crate) mod planning;
pub(crate) use component_fees::lane_base_fees;
mod selected_classic;
pub(crate) mod selected_parallel;
mod short_hash;
pub(crate) mod soroban_parallel;
pub(super) use selected_classic::{
    assemble as assemble_selected_classic, assemble_envelopes, SelectedClassic,
};

/// Core retains a queued transaction whose sequence is the next ledger's
/// starting sequence, but omits it from that ledger's nomination candidates.
/// This predicate alone does not establish subsequent retention or validity.
/// No fee/sequence/signer effect occurs
/// merely because a queue accepted it or an empty ledger closed meanwhile.
pub(super) fn collectable(sequence: i64, last_closed: u32) -> R<bool> {
    // The upstream nextLedgerSeq is uint32_t; starting-sequence conversion then
    // explicitly throws above INT32_MAX. Preserve those widths independently.
    let next = last_closed.wrapping_add(1);
    Ok(sequence != accounts::starting_sequence(next)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn queue_acceptance_does_not_imply_nomination_or_consume_one_time_signers() {
        let sequence = 101i64 << 32;
        assert!(!collectable(sequence, 100).unwrap());
        assert!(
            collectable(sequence, 101).unwrap(),
            "later candidate still needs validation"
        );
        for candidate in [i64::MIN, -1, 0, sequence - 1, sequence + 1, i64::MAX] {
            assert!(
                collectable(candidate, 100).unwrap(),
                "this is not admission"
            );
        }
    }
    #[test]
    fn nomination_preserves_upstream_unsigned_addition_and_checked_sequence_conversion() {
        let last = i32::MAX as u32 - 1;
        assert!(!collectable(i64::from(i32::MAX) << 32, last).unwrap());
        assert!(collectable(1, last + 1).is_err());
        assert!(!collectable(0, u32::MAX).unwrap());
        assert!(collectable(1, u32::MAX).unwrap());
    }
}
