//! Core a9d72b0 TxSetFrame::computeLaneBaseFee (438-477), P28/P29.
//! Copyright Stellar Development Foundation and contributors; Apache-2.0.
//! Caller supplies native selection results, never a public caller-chosen price.
//! This arithmetic does not select transactions or qualify a Soroban batch.
use super::*;

/// Lane0 is generic. Generic pressure couples all lanes to the included global
/// minimum; limited-lane pressure then overrides only that lane. Empty lanes
/// retain Core's INT64_MAX sentinel, and callers serialize only included work.
pub(crate) fn lane_base_fees(
    ledger_base_fee: u32,
    lowest_lane_fee: &[i64],
    had_transaction_not_fitting: &[bool],
) -> R<Vec<i64>> {
    if lowest_lane_fee.is_empty()
        || lowest_lane_fee.len() != had_transaction_not_fitting.len()
        || lowest_lane_fee.iter().any(|&fee| fee < 0)
    {
        return Err("invalid native component-fee lane observations".into());
    }
    let minimum = *lowest_lane_fee.iter().min().unwrap();
    Ok(lowest_lane_fee
        .iter()
        .enumerate()
        .map(|(lane, &lowest)| {
            let mut fee = i64::from(ledger_base_fee);
            if had_transaction_not_fitting[0] {
                fee = minimum;
            }
            if lane != 0 && had_transaction_not_fitting[lane] {
                fee = lowest;
            }
            fee
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn occupancy_without_a_nonfitting_candidate_does_not_raise_component_prices() {
        for lowest in [[10000, 20000], [i64::MAX, 123], [0, i64::MAX]] {
            assert_eq!(
                lane_base_fees(137, &lowest, &[false, false]).unwrap(),
                vec![137, 137]
            );
        }
    }

    #[test]
    fn generic_pressure_and_limited_lane_pressure_preserve_distinct_markets() {
        let lowest = [900, 1700];
        for (pressure, expected) in [
            ([false, true], vec![100, 1700]),
            ([true, false], vec![900, 900]),
            ([true, true], vec![900, 1700]),
        ] {
            assert_eq!(lane_base_fees(100, &lowest, &pressure).unwrap(), expected);
        }
        assert_eq!(
            lane_base_fees(100, &[1700, 900], &[true, true]).unwrap(),
            vec![900, 900]
        );
    }

    #[test]
    fn empty_lane_sentinels_do_not_replace_a_real_included_minimum() {
        assert_eq!(
            lane_base_fees(100, &[i64::MAX, 900], &[true, false]).unwrap(),
            vec![900, 900]
        );
        assert_eq!(
            lane_base_fees(100, &[900, i64::MAX], &[false, false]).unwrap(),
            vec![100, 100]
        );
    }

    #[test]
    fn component_arithmetic_preserves_full_signed_integer_range() {
        assert_eq!(
            lane_base_fees(u32::MAX, &[i64::MAX], &[false]).unwrap(),
            vec![i64::from(u32::MAX)]
        );
        assert_eq!(
            lane_base_fees(100, &[i64::MAX], &[true]).unwrap(),
            vec![i64::MAX]
        );
    }

    #[test]
    fn malformed_private_lane_observations_are_errors_not_fabricated_fees() {
        assert!(lane_base_fees(100, &[], &[]).is_err());
        assert!(lane_base_fees(100, &[100], &[]).is_err());
        assert!(lane_base_fees(100, &[-1], &[false]).is_err());
    }

    #[test]
    fn original_core_soroban_competitor_has_ten_thousand_inclusion_component() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../fixtures/resource-component-fee-core-reference.json"
        ))
        .unwrap();
        for row in fixture["cases"].as_array().unwrap() {
            let envelope_bytes: Vec<u8> = serde_json::from_value(row["envelope"].clone()).unwrap();
            let envelope =
                TransactionEnvelope::from_xdr(&envelope_bytes, DEFAULT_XDR_RW_LIMITS).unwrap();
            let fees = transaction_fees::envelope_fees(&envelope).unwrap().unwrap();
            assert!(fees.soroban);
            assert_eq!(fees.inclusion(), 10000);
            let result_bytes: Vec<u8> = serde_json::from_value(row["result"].clone()).unwrap();
            let result = TransactionResult::from_xdr(&result_bytes, DEFAULT_XDR_RW_LIMITS).unwrap();
            assert_eq!(result.fee_charged, 10424);
            let native_component = lane_base_fees(100, &[fees.inclusion()], &[true]).unwrap()[0];
            assert_eq!(native_component, 10000);
            assert_eq!(result.fee_charged - native_component, 424);
            // This fixture qualifies partition/clearing arithmetic only.
            // Actual selection, post-set refunds and public10424/524 parity
            // remain open until native Soroban batch integration is verified.
        }
    }
}
