//! Complete P28/P29 input loading for the forthcoming prepared-settings API.
//! Source: Core a9d72b0 NetworkConfig initialization/loading. This guarantees
//! completeness, profile identity, native stored-value predicates and upstream
//! host/simulation normalization. Delta upgrades/bucket state remain distinct.
use super::*;

pub(super) const REQUIRED: [ConfigSettingId; 19] = [
    ConfigSettingId::ContractMaxSizeBytes,
    ConfigSettingId::ContractComputeV0,
    ConfigSettingId::ContractLedgerCostV0,
    ConfigSettingId::ContractHistoricalDataV0,
    ConfigSettingId::ContractEventsV0,
    ConfigSettingId::ContractBandwidthV0,
    ConfigSettingId::ContractCostParamsCpuInstructions,
    ConfigSettingId::ContractCostParamsMemoryBytes,
    ConfigSettingId::ContractDataKeySizeBytes,
    ConfigSettingId::ContractDataEntrySizeBytes,
    ConfigSettingId::StateArchival,
    ConfigSettingId::ContractExecutionLanes,
    ConfigSettingId::LiveSorobanStateSizeWindow,
    ConfigSettingId::EvictionIterator,
    ConfigSettingId::ContractParallelComputeV0,
    ConfigSettingId::ContractLedgerCostExtV0,
    ConfigSettingId::ScpTiming,
    ConfigSettingId::FrozenLedgerKeys,
    ConfigSettingId::FreezeBypassTxs,
];

/// No synthetic fallback or profile relabeling. Optional ledger records retain
/// their actual bytes; values-only input uses explicitly labeled local fixture
/// records through capture(), never a fabricated claim of RPC ledger metadata.
pub(crate) fn capture_complete(
    protocol: u32,
    provenance: Value,
    blobs: Vec<Vec<u8>>,
    entries: Option<Vec<Vec<u8>>>,
    local_sequence: u32,
) -> R<CapturedNetwork> {
    if protocol != PROFILE.1 {
        return Err("INCOMPATIBLE_NETWORK_SETTINGS_PROTOCOL".into());
    }
    let mut seen = std::collections::BTreeSet::new();
    for bytes in &blobs {
        let entry: ConfigSettingEntry = read(bytes)?;
        let kind = entry.discriminant();
        if !REQUIRED.contains(&kind) {
            return Err(format!("NON_STORED_NETWORK_CONFIGURATION: {kind:?}"));
        }
        if !seen.insert(kind) {
            return Err("duplicate complete configuration setting".into());
        }
        if !validity::stored(&entry) {
            return Err(format!("INVALID_NETWORK_CONFIGURATION: {kind:?}"));
        }
    }
    for kind in REQUIRED {
        if !seen.contains(&kind) {
            return Err(format!("INCOMPLETE_NETWORK_CONFIGURATION: {kind:?}"));
        }
    }
    capture(provenance, blobs, entries, local_sequence)
}
