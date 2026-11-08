//! Exact configuration loading and explicitly synthetic fixture configuration.
use super::*;
use soroban_env_host::fees::{FeeConfiguration, RentFeeConfiguration};
mod complete;
pub(crate) mod defaults;
pub(super) use defaults::packet as prepare_default_settings;
pub(super) use defaults::world as default_world;
mod prepared;
mod validity;
pub(super) use complete::capture_complete;
pub(super) use prepared::install as install_settings;
pub(super) use prepared::packet as prepare_settings;
mod frozen;
pub(super) use frozen::{
    fee_source_blocked, transaction_blocked, transaction_blocked_by_hash, FrozenState,
};

pub(super) mod base_fee_decimal {
    use super::*;
    pub fn serialize<S: serde::Serializer>(value: &u32, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&value.to_string())
    }
    pub fn deserialize<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u32, D::Error> {
        let value = Value::deserialize(d)?;
        let n = match value {
            Value::String(s) => decimal_u64(&s),
            Value::Number(n) => n.as_u64().ok_or("base fee must be nonnegative".into()),
            _ => Err("base fee must be decimal text".into()),
        }
        .map_err(serde::de::Error::custom)?;
        u32::try_from(n).map_err(serde::de::Error::custom)
    }
}
struct SettingsSource<'a>(&'a CapturedNetwork);
impl SnapshotSource for SettingsSource<'_> {
    fn get(&self, key: &Rc<LedgerKey>) -> Result<Option<EntryWithLiveUntil>, HostError> {
        let LedgerKey::ConfigSetting(k) = key.as_ref() else {
            return Ok(None);
        };
        self.0
            .ledger_entries
            .get(&k.config_setting_id)
            .map(|bytes| {
                LedgerEntry::from_xdr(bytes, DEFAULT_XDR_RW_LIMITS)
                    .map(|entry| (Rc::new(entry), None))
                    .map_err(|_| HostError::from((ScErrorType::Value, ScErrorCode::InvalidInput)))
            })
            .transpose()
    }
}
/// Full captured/fixture entries share the configuration loader's single state.
pub(super) fn ledger_entry(w: &World, key: &LedgerKey) -> Option<Vec<u8>> {
    let LedgerKey::ConfigSetting(key) = key else {
        return None;
    };
    w.captured
        .as_ref()?
        .ledger_entries
        .get(&key.config_setting_id)
        .cloned()
}

pub(super) fn indexed_blobs(indices: &Value, blobs: &[Vec<u8>]) -> R<Vec<Vec<u8>>> {
    indices
        .as_array()
        .ok_or("invalid configuration entry indexes")?
        .iter()
        .map(|i| {
            let n = i
                .as_u64()
                .filter(|n| *n < MAX_BLOBS as u64)
                .ok_or("invalid configuration entry index")?;
            blob(blobs, n as usize).map(|b| b.to_vec())
        })
        .collect()
}
pub(super) fn configuration_settings(w: &World) -> R<Vec<ConfigSettingEntry>> {
    w.captured
        .as_ref()
        .map(|c| c.settings.values().map(|b| read(b)).collect())
        .unwrap_or_else(|| Ok(vec![]))
}
fn validate(c: &NetworkConfig) -> R<()> {
    let f = &c.fee_configuration;
    let r = &c.rent_fee_configuration;
    if c.tx_max_instructions <= 0
        || c.tx_max_instructions as u64 > MAX_SAFE_INTEGER
        || c.tx_memory_limit == 0
        || c.min_temp_entry_ttl == 0
        || c.min_persistent_entry_ttl == 0
        || c.min_temp_entry_ttl > c.max_entry_ttl
        || c.min_persistent_entry_ttl > c.max_entry_ttl
        || r.persistent_rent_rate_denominator <= 0
        || r.temporary_rent_rate_denominator <= 0
        || [
            f.fee_per_instruction_increment,
            f.fee_per_disk_read_entry,
            f.fee_per_write_entry,
            f.fee_per_disk_read_1kb,
            f.fee_per_write_1kb,
            f.fee_per_historical_1kb,
            f.fee_per_contract_event_1kb,
            f.fee_per_transaction_size_1kb,
            r.fee_per_rent_1kb,
            r.fee_per_write_1kb,
            r.fee_per_write_entry,
        ]
        .iter()
        .any(|p| *p < 0)
    {
        return Err("INVALID_NETWORK_CONFIGURATION".into());
    }
    Budget::try_from_configs(
        c.tx_max_instructions as u64,
        c.tx_memory_limit as u64,
        c.cpu_cost_params.clone(),
        c.memory_cost_params.clone(),
    )
    .map_err(|e| format!("INVALID_NETWORK_CONFIGURATION: {e:?}"))?;
    Ok(())
}
pub(super) fn network_config(w: &World) -> R<NetworkConfig> {
    let cfg = if let Some(c) = &w.captured {
        NetworkConfig::load_from_snapshot(&SettingsSource(c))
            .map_err(|e| format!("INVALID_NETWORK_CONFIGURATION: {e:#}"))?
    } else {
        config(&w.config)?
    };
    validate(&cfg)?;
    Ok(cfg)
}
pub(super) fn ledger_info(w: &World) -> R<LedgerInfo> {
    let mut info = super::info(&w.config)?;
    network_config(w)?.fill_config_fields_in_ledger_info(&mut info);
    Ok(info)
}
fn fee_json(f: &FeeConfiguration) -> Value {
    json!({
    "fee_per_instruction_increment":f.fee_per_instruction_increment.to_string(),"fee_per_disk_read_entry":f.fee_per_disk_read_entry.to_string(),"fee_per_write_entry":f.fee_per_write_entry.to_string(),"fee_per_disk_read_1kb":f.fee_per_disk_read_1kb.to_string(),"fee_per_write_1kb":f.fee_per_write_1kb.to_string(),"fee_per_historical_1kb":f.fee_per_historical_1kb.to_string(),"fee_per_contract_event_1kb":f.fee_per_contract_event_1kb.to_string(),"fee_per_transaction_size_1kb":f.fee_per_transaction_size_1kb.to_string()})
}
fn rent_json(f: &RentFeeConfiguration) -> Value {
    json!({"fee_per_rent_1kb":f.fee_per_rent_1kb.to_string(),"fee_per_write_1kb":f.fee_per_write_1kb.to_string(),"fee_per_write_entry":f.fee_per_write_entry.to_string(),"persistent_rent_rate_denominator":f.persistent_rent_rate_denominator.to_string(),"temporary_rent_rate_denominator":f.temporary_rent_rate_denominator.to_string()})
}
fn parameters(c: &NetworkConfig) -> Value {
    json!({"txMaxInstructions":c.tx_max_instructions.to_string(),"txMemoryLimit":c.tx_memory_limit,"minTempEntryTtl":c.min_temp_entry_ttl,"minPersistentEntryTtl":c.min_persistent_entry_ttl,"maxEntryTtl":c.max_entry_ttl,"feeConfiguration":fee_json(&c.fee_configuration),"rentFeeConfiguration":rent_json(&c.rent_fee_configuration)})
}
pub(super) fn configuration_fingerprint(w: &World) -> R<String> {
    let base = canonical_configuration_fingerprint(w)?;
    let Some(limits) = &w.execution_budget_override else {
        return Ok(base);
    };
    let mut hash = Sha256::new();
    hash.update(b"colibri-explicit-execution-budget-v1");
    hash.update(base.as_bytes());
    hash.update(serde_json::to_vec(limits).map_err(json_error)?);
    Ok(hash.finalize().iter().map(|b| format!("{b:02x}")).collect())
}
fn canonical_configuration_fingerprint(w: &World) -> R<String> {
    if w.captured.as_ref().is_some_and(|c| c.prepared) {
        return prepared::world_fingerprint(w);
    }
    let c = network_config(w)?;
    let mut hash = Sha256::new();
    hash.update(xdr(&c.cpu_cost_params)?);
    hash.update(xdr(&c.memory_cost_params)?);
    hash.update(serde_json::to_vec(&parameters(&c)).map_err(json_error)?);
    hash.update(w.config.base_fee.to_le_bytes());
    if let Some(c) = &w.captured {
        for bytes in c.settings.values() {
            hash.update(bytes)
        }
    }
    Ok(hash.finalize().iter().map(|b| format!("{b:02x}")).collect())
}
pub(super) fn packet(w: &World) -> R<(Value, Vec<Vec<u8>>)> {
    let c = network_config(w)?;
    let mut blobs = vec![];
    let mut params = parameters(&c);
    params["cpuCostParams"] = json!(push(&mut blobs, xdr(&c.cpu_cost_params)?));
    params["memoryCostParams"] = json!(push(&mut blobs, xdr(&c.memory_cost_params)?));
    let (kind, provenance, settings) = if let Some(c) = &w.captured {
        (
            "captured",
            c.provenance.clone(),
            c.settings
                .values()
                .map(|v| push(&mut blobs, v.clone()))
                .collect::<Vec<_>>(),
        )
    } else {
        ("synthetic", json!({"label":"synthetic-all-one-v1"}), vec![])
    };
    let (ledger_metadata, ledger_entries) = if let Some(c) = &w.captured {
        (
            c.ledger_metadata,
            c.ledger_entries
                .values()
                .map(|v| push(&mut blobs, v.clone()))
                .collect::<Vec<_>>(),
        )
    } else {
        ("none", vec![])
    };
    Ok((
        json!({"ok":true,"configuration":{"kind":kind,"fingerprint":configuration_fingerprint(w)?,"provenance":provenance,"baseFee":w.config.base_fee.to_string(),"reservePolicy":"zero-fixture","settings":settings,"ledgerEntries":ledger_entries,"ledgerMetadata":ledger_metadata,"parameters":params,"executionBudgetOverride":w.execution_budget_override}}),
        blobs,
    ))
}
pub(super) fn capture(
    provenance: Value,
    blobs: Vec<Vec<u8>>,
    entries: Option<Vec<Vec<u8>>>,
    sequence: u32,
) -> R<CapturedNetwork> {
    let fields = provenance
        .as_object()
        .ok_or("invalid configuration provenance")?;
    if fields
        .keys()
        .any(|k| !matches!(k.as_str(), "label" | "source" | "ledger"))
        || provenance["label"]
            .as_str()
            .is_none_or(|s| s.is_empty() || s.len() > 256)
        || fields
            .get("source")
            .is_some_and(|s| s.as_str().is_none_or(|s| s.len() > 2048))
        || fields
            .get("ledger")
            .is_some_and(|n| n.as_u64().is_none_or(|n| n > u32::MAX as u64))
    {
        return Err("invalid configuration provenance".into());
    }
    let mut settings = BTreeMap::new();
    for bytes in blobs {
        let entry: ConfigSettingEntry = read(&bytes)?;
        let unsupported = match &entry {
            ConfigSettingEntry::FrozenLedgerKeysDelta(v) => {
                !v.keys_to_freeze.is_empty() || !v.keys_to_unfreeze.is_empty()
            }
            ConfigSettingEntry::FreezeBypassTxsDelta(v) => {
                !v.add_txs.is_empty() || !v.remove_txs.is_empty()
            }
            _ => false,
        };
        if unsupported {
            return Err(
                "UNSUPPORTED_NETWORK_CONFIGURATION: active freeze settings require Core".into(),
            );
        }
        if settings.insert(entry.discriminant(), bytes).is_some() {
            return Err("duplicate configuration setting".into());
        }
    }
    for id in [
        ConfigSettingId::ContractMaxSizeBytes,
        ConfigSettingId::ContractDataKeySizeBytes,
        ConfigSettingId::ContractDataEntrySizeBytes,
    ] {
        if !settings.contains_key(&id) {
            return Err(format!("missing configuration setting {id:?}"));
        }
    }
    let ledger_metadata = if entries.is_some() {
        "captured"
    } else {
        "fixture"
    };
    let mut ledger_entries = BTreeMap::new();
    if let Some(entries) = entries {
        for bytes in entries {
            let entry: LedgerEntry = read(&bytes)?;
            let LedgerEntryData::ConfigSetting(setting) = &entry.data else {
                return Err("configuration ledger entry has wrong kind".into());
            };
            let id = setting.discriminant();
            if settings.get(&id) != Some(&xdr(setting)?) {
                return Err("configuration ledger entry disagrees with setting".into());
            }
            if ledger_entries.insert(id, bytes).is_some() {
                return Err("duplicate configuration ledger entry".into());
            }
        }
        if ledger_entries.len() != settings.len() {
            return Err("configuration ledger entries must cover all settings".into());
        }
    } else {
        for (id, bytes) in &settings {
            ledger_entries.insert(*id, fixture_setting_entry(bytes, sequence)?);
        }
    }
    let frozen = FrozenState::from_settings(&settings)?;
    let captured = CapturedNetwork {
        settings,
        ledger_entries,
        ledger_metadata,
        provenance,
        frozen,
        prepared: false,
    };
    let cfg = NetworkConfig::load_from_snapshot(&SettingsSource(&captured))
        .map_err(|e| format!("INVALID_NETWORK_CONFIGURATION: {e:#}"))?;
    validate(&cfg)?;
    Ok(captured)
}

/// Wrap a synthetic setting in its explicit fixture ledger context. Captured
/// ledger entries take the separate byte-preserving path above.
fn fixture_setting_entry(bytes: &[u8], sequence: u32) -> R<Vec<u8>> {
    let setting: ConfigSettingEntry = read(bytes)?;
    xdr(&LedgerEntry {
        last_modified_ledger_seq: sequence,
        data: LedgerEntryData::ConfigSetting(setting),
        ext: LedgerEntryExt::V0,
    })
}

#[cfg(test)]
mod fixture_entry_tests {
    use super::*;

    #[test]
    fn setting_fixture_preserves_value_and_sequence_and_rejects_corrupt_xdr() {
        let setting = ConfigSettingEntry::ContractMaxSizeBytes(12345);
        let encoded = xdr(&setting).unwrap();
        for sequence in [0, 7, u32::MAX] {
            let entry: LedgerEntry =
                read(&fixture_setting_entry(&encoded, sequence).unwrap()).unwrap();
            assert_eq!(entry.last_modified_ledger_seq, sequence);
            assert_eq!(entry.data, LedgerEntryData::ConfigSetting(setting.clone()));
            assert_eq!(entry.ext, LedgerEntryExt::V0);
        }
        let mut trailing = encoded.clone();
        trailing.push(0);
        for corrupt in [vec![], vec![0xff; 4], trailing] {
            assert!(fixture_setting_entry(&corrupt, 7).is_err());
        }
        assert_eq!(encoded, xdr(&setting).unwrap());
    }
}
