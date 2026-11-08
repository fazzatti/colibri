//! Core a9d72b0 SurgePricingUtils and TxSetFrame::computeLaneBaseFee.
//! Copyright SDF/contributors, Apache-2.0. Creation-required generic lane only;
//! DEX/parallel Soroban selection is a separate, still unqualified dependency.
use super::*;
use std::cmp::Ordering;

/// Node-local inputs accompany the native last-closed ledger context. They are
/// world-owned, not prices or caller-selected transaction indices.
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Context {
    pub ledger_sequence: u32,
    pub previous_hash: [u8; 32],
    pub maximum_operations: u32,
    pub maximum_bytes: u32,
    /// Production Core uses allocation addresses XOR a node-local random seed.
    /// Preserve the seed as bytes, without JSON's lossy uint64 number coercion.
    pub comparison_seed: [u8; 8],
}

pub(crate) struct Candidate {
    pub inclusion_bid: i64,
    pub operations: u32,
    pub bytes: u32,
}

#[derive(Clone)]
pub(crate) struct Selection {
    pub selected: Vec<usize>,
    pub deferred: Vec<usize>,
    pub base_fee: i64,
    pub used_operations: u32,
    pub used_bytes: u32,
    /// Record actual proposer choices; this is not a consensus tie winner or
    /// the hash comparator compiled only into upstream BUILD_TESTS.
    pub allocation_tie_keys: Vec<u64>,
}

fn rate(a: &Candidate, b: &Candidate) -> Ordering {
    // Positive int64 bids times uint32 operations fit exactly in int128.
    (i128::from(a.inclusion_bid) * i128::from(b.operations))
        .cmp(&(i128::from(b.inclusion_bid) * i128::from(a.operations)))
}

/// Validated, unique-source candidates only. Validity and aggregate payer
/// affordability are owned by the Classic layer, not inferred from these bids.
pub(crate) fn select(candidates: &[Candidate], context: &Context, base_fee: u32) -> R<Selection> {
    let seed = u64::from_le_bytes(context.comparison_seed);
    let allocation_tie_keys = candidates
        .iter()
        .map(|c| (c as *const Candidate as usize as u64) ^ seed)
        .collect::<Vec<_>>();
    select_with_trace(candidates, context, base_fee, &allocation_tie_keys)
}

/// Replay recorded node-local allocation choices, never a supplied price or
/// selected-index list. This establishes consistency, not historical origin or
/// a uniquely prescribed live-network winner for equal fee rates.
pub(crate) fn select_with_trace(
    candidates: &[Candidate],
    context: &Context,
    base_fee: u32,
    trace: &[u64],
) -> R<Selection> {
    if candidates
        .iter()
        .any(|c| c.operations == 0 || c.inclusion_bid < 0)
        || trace.len() != candidates.len()
        || trace
            .iter()
            .copied()
            .collect::<std::collections::BTreeSet<_>>()
            .len()
            != trace.len()
    {
        return Err("invalid native Classic selection resources or trace".into());
    }
    let allocation_tie_keys = trace.to_vec();
    let total_operations = candidates
        .iter()
        .map(|c| u64::from(c.operations))
        .sum::<u64>();
    let total_bytes = candidates.iter().map(|c| u64::from(c.bytes)).sum::<u64>();
    // Core's all-fit fast path does not run an auction, even at exact capacity.
    let all_fit = total_operations <= u64::from(context.maximum_operations)
        && total_bytes <= u64::from(context.maximum_bytes);
    let mut priority = (0..candidates.len()).collect::<Vec<_>>();
    if !all_fit {
        priority.sort_unstable_by(|&a, &b| {
            rate(&candidates[b], &candidates[a])
                .then_with(|| allocation_tie_keys[b].cmp(&allocation_tie_keys[a]))
        });
    }
    let mut selection = Selection {
        selected: vec![],
        deferred: vec![],
        base_fee: i64::from(base_fee),
        used_operations: 0,
        used_bytes: 0,
        allocation_tie_keys,
    };
    let mut lowest_fee = i64::MAX;
    for index in priority {
        let c = &candidates[index];
        if c.operations > context.maximum_operations - selection.used_operations
            || c.bytes > context.maximum_bytes - selection.used_bytes
        {
            selection.deferred.push(index);
            continue; // Native allowGaps: inspect subsequent smaller candidates.
        }
        selection.used_operations += c.operations;
        selection.used_bytes += c.bytes;
        selection.selected.push(index);
        // P20+ component rounding is DOWN; ranking above does not truncate.
        lowest_fee = lowest_fee.min(c.inclusion_bid / i64::from(c.operations));
    }
    if !selection.selected.is_empty() {
        selection.base_fee = transaction_set::lane_base_fees(
            base_fee,
            &[lowest_fee],
            &[!selection.deferred.is_empty()],
        )?[0];
    }
    Ok(selection)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn context(operations: u32, bytes: u32) -> Context {
        Context {
            ledger_sequence: 101,
            previous_hash: [9; 32],
            maximum_operations: operations,
            maximum_bytes: bytes,
            comparison_seed: [7; 8],
        }
    }
    fn candidate(bid: i64, operations: u32, bytes: u32) -> Candidate {
        Candidate {
            inclusion_bid: bid,
            operations,
            bytes,
        }
    }
    #[test]
    fn actual_f06_competitor_clears_at_twenty_thousand_and_defers_original_target() {
        for target_operations in [1, 2] {
            let c = [
                candidate(1000 * i64::from(target_operations), target_operations, 200),
                candidate(40_000, 2, 300),
            ];
            let selected = select(&c, &context(2, 10_000), 100).unwrap();
            assert_eq!(selected.selected, vec![1]);
            assert_eq!(selected.deferred, vec![0]);
            assert_eq!(selected.base_fee, 20_000);
            assert_eq!(selected.used_operations, 2);
            let next = select(&c[..1], &context(2, 10_000), 137).unwrap();
            assert_eq!(next.selected, vec![0]);
            assert_eq!(next.base_fee, 137);
        }
    }
    #[test]
    fn exact_capacity_without_competition_is_not_surge_and_bytes_can_be_binding() {
        let c = [candidate(5000, 1, 100), candidate(4000, 1, 100)];
        assert_eq!(select(&c, &context(2, 200), 137).unwrap().base_fee, 137);
        let selected = select(&c, &context(2, 199), 137).unwrap();
        assert_eq!(selected.selected, vec![0]);
        assert_eq!(selected.base_fee, 5000);
    }
    #[test]
    fn priority_uses_wide_cross_products_and_clearing_rounds_down_separately() {
        let c = [candidate(1001, 2, 10), candidate(501, 1, 10)];
        let s = select(&c, &context(2, 100), 100).unwrap();
        assert_eq!(s.selected, vec![1]);
        assert_eq!(s.base_fee, 501);
        let c = [
            candidate(i64::MAX, 101, 10),
            candidate(i64::MAX - 1, 100, 10),
        ];
        assert_eq!(
            select(&c, &context(101, 100), 100).unwrap().selected,
            vec![1]
        );
        let c = [candidate(1001, 2, 10), candidate(499, 1, 10)];
        assert_eq!(select(&c, &context(2, 100), 100).unwrap().base_fee, 500);
    }
    #[test]
    fn skips_nonfitting_gaps_and_empty_sets_do_not_invent_a_price() {
        let c = [
            candidate(4000, 4, 40),
            candidate(1500, 2, 20),
            candidate(600, 1, 10),
        ];
        let s = select(&c, &context(3, 100), 100).unwrap();
        assert_eq!(s.selected, vec![1, 2]);
        assert_eq!(s.deferred, vec![0]);
        assert_eq!(s.base_fee, 600);
        let s = select(&c, &context(0, 0), 137).unwrap();
        assert!(s.selected.is_empty());
        assert_eq!(s.base_fee, 137);
        assert_eq!(select(&[], &context(0, 0), 137).unwrap().base_fee, 137);
        assert!(select(&[candidate(0, 0, 1)], &context(2, 100), 100).is_err());
        assert!(select(&[candidate(-1, 1, 1)], &context(2, 100), 100).is_err());
    }
    #[test]
    fn production_tie_uses_recorded_address_xor_seed_not_transaction_hash() {
        let c = [candidate(1000, 1, 10), candidate(2000, 2, 20)];
        let mut winners = vec![];
        // Complementary uint64 seeds invert the actual allocation-key order.
        // Both are valid proposer inputs, not a fabricated transaction hash.
        for seed in [0u64, u64::MAX] {
            let mut config = context(2, 100);
            config.comparison_seed = seed.to_le_bytes();
            let s = select(&c, &config, 100).unwrap();
            let expected = if s.allocation_tie_keys[0] > s.allocation_tie_keys[1] {
                0
            } else {
                1
            };
            assert_eq!(s.selected, vec![expected]);
            assert_eq!(s.base_fee, 1000);
            winners.push(expected);
        }
        assert_ne!(winners[0], winners[1]);
    }

    #[test]
    fn captured_tie_trace_rejects_wrong_arity_and_duplicate_allocations() {
        let c = [candidate(1000, 1, 10), candidate(1000, 1, 10)];
        for trace in [vec![], vec![1], vec![1, 1], vec![1, 2, 3]] {
            assert!(select_with_trace(&c, &context(1, 100), 100, &trace).is_err());
        }
        for (trace, winner) in [(vec![1, 2], 1), (vec![2, 1], 0)] {
            let selected = select_with_trace(&c, &context(1, 100), 100, &trace).unwrap();
            assert_eq!(selected.selected, vec![winner]);
            assert_eq!(selected.deferred, vec![1 - winner]);
            assert_eq!(selected.base_fee, 1000);
            assert_eq!(selected.allocation_tie_keys, trace);
        }
    }
}
