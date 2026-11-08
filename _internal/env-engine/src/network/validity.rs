// Copyright Stellar Development Foundation and contributors; Apache-2.0.
//! Stored configuration predicates from Core a9d72b0 NetworkConfig.cpp1324–1590,
//! isValidCostParams2816 and NetworkConfig.h23–76, for supported P28/P29 only.
//! Upgradeability, delta application and physical bucket evolution are distinct.
use super::*;

pub(super) fn stored(entry: &ConfigSettingEntry) -> bool {
    match entry {
        ConfigSettingEntry::ContractMaxSizeBytes(n) => *n >= 2_000,
        ConfigSettingEntry::ContractDataKeySizeBytes(n) => *n >= 200,
        ConfigSettingEntry::ContractDataEntrySizeBytes(n) => *n >= 2_000,
        ConfigSettingEntry::ContractCostParamsCpuInstructions(params)
        | ConfigSettingEntry::ContractCostParamsMemoryBytes(params) => {
            params.len() == ContractCostType::Bn254G1Msm as usize + 1
                && params
                    .iter()
                    .all(|p| p.const_term >= 0 && p.linear_term >= 0)
        }
        ConfigSettingEntry::ContractComputeV0(v) => {
            v.fee_rate_per_instructions_increment >= 0
                && v.tx_max_instructions >= 2_500_000
                && v.ledger_max_instructions >= v.tx_max_instructions
                && v.tx_memory_limit >= 2_000_000
        }
        ConfigSettingEntry::ContractBandwidthV0(v) => {
            v.fee_tx_size1_kb >= 0
                && v.tx_max_size_bytes >= 10_000
                && v.ledger_max_txs_size_bytes >= v.tx_max_size_bytes
        }
        ConfigSettingEntry::ContractHistoricalDataV0(v) => v.fee_historical1_kb >= 0,
        ConfigSettingEntry::ContractEventsV0(v) => {
            v.tx_max_contract_events_size_bytes >= 200 && v.fee_contract_events1_kb >= 0
        }
        ConfigSettingEntry::ContractLedgerCostV0(v) => {
            v.tx_max_disk_read_entries >= 3
                && v.ledger_max_disk_read_entries >= v.tx_max_disk_read_entries
                && v.tx_max_disk_read_bytes >= 3_200
                && v.ledger_max_disk_read_bytes >= v.tx_max_disk_read_bytes
                && v.tx_max_write_ledger_entries >= 2
                && v.ledger_max_write_ledger_entries >= v.tx_max_write_ledger_entries
                && v.tx_max_write_bytes >= 3_200
                && v.ledger_max_write_bytes >= v.tx_max_write_bytes
                && v.fee_disk_read_ledger_entry >= 0
                && v.fee_write_ledger_entry >= 0
                && v.fee_disk_read1_kb >= 0
                && v.soroban_state_target_size_bytes > 0
                && v.rent_fee1_kb_soroban_state_size_high >= 0
            // Core imposes no sign check on the low rent coefficient here.
            // Growth factor is uint32: its >=0 predicate is guaranteed by XDR.
        }
        ConfigSettingEntry::ContractLedgerCostExtV0(v) => {
            v.tx_max_footprint_entries >= 3 && v.fee_write1_kb >= 0
        }
        ConfigSettingEntry::StateArchival(v) => {
            v.max_entry_ttl >= 1_054_080
                && v.min_temporary_ttl >= 16
                && v.min_persistent_ttl >= 10
                && v.persistent_rent_rate_denominator > 0
                && v.temp_rent_rate_denominator > 0
                && v.live_soroban_state_size_window_sample_size >= 1
                && (1..11).contains(&v.starting_eviction_scan_level)
                && v.live_soroban_state_size_window_sample_period >= 1
                && v.max_entry_ttl > v.min_persistent_ttl
                && v.max_entry_ttl > v.min_temporary_ttl
            // maxEntriesToArchive and evictionScanSize minima are zero.
        }
        ConfigSettingEntry::ContractParallelComputeV0(v) => {
            (1..128).contains(&v.ledger_max_dependent_tx_clusters)
        }
        ConfigSettingEntry::ScpTiming(v) => {
            (4_000..=5_000).contains(&v.ledger_target_close_time_milliseconds)
                && (750..=2_500).contains(&v.nomination_timeout_initial_milliseconds)
                && (750..=2_000).contains(&v.nomination_timeout_increment_milliseconds)
                && (750..=2_500).contains(&v.ballot_timeout_initial_milliseconds)
                && (750..=2_000).contains(&v.ballot_timeout_increment_milliseconds)
            // No Core BUILD_TESTS ignore-ledger-time-upgrade-bounds override.
        }
        ConfigSettingEntry::ContractExecutionLanes(_)
        | ConfigSettingEntry::LiveSorobanStateSizeWindow(_)
        | ConfigSettingEntry::EvictionIterator(_)
        | ConfigSettingEntry::FrozenLedgerKeys(_)
        | ConfigSettingEntry::FreezeBypassTxs(_) => true,
        ConfigSettingEntry::FrozenLedgerKeysDelta(_)
        | ConfigSettingEntry::FreezeBypassTxsDelta(_) => false,
    }
}

#[cfg(test)]
mod tests;
