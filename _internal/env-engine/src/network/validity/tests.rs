//! Boundaries are taken from pinned Core predicates/constants, independently of
//! the Rust port. Actual Core upgrade comparisons remain a separate gate.
use super::*;

fn settings() -> Vec<ConfigSettingEntry> {
    let text = std::fs::read_to_string(format!(
        "{}/../fixtures/complete-local-settings.json",
        env!("CARGO_MANIFEST_DIR")
    ))
    .unwrap();
    let evidence: Value = serde_json::from_str(&text).unwrap();
    let profile = evidence["profiles"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["protocol"] == PROFILE.1)
        .unwrap();
    profile["records"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| {
            let text = r["settingHex"].as_str().unwrap();
            let bytes = (0..text.len())
                .step_by(2)
                .map(|n| u8::from_str_radix(&text[n..n + 2], 16).unwrap())
                .collect::<Vec<_>>();
            read(&bytes).unwrap()
        })
        .collect()
}
fn entry(values: &[ConfigSettingEntry], id: ConfigSettingId) -> ConfigSettingEntry {
    values
        .iter()
        .find(|v| v.discriminant() == id)
        .unwrap()
        .clone()
}
fn change(entry: &ConfigSettingEntry, field: &str, value: Value) -> ConfigSettingEntry {
    let n = value.as_i64().unwrap();
    macro_rules! fields {
        ($native:ident, $($name:ident),+ $(,)?) => {
            match field { $(stringify!($name) => $native.$name = n.try_into().unwrap(),)+
                _ => panic!("unexpected fixture field {field}"), }
        };
    }
    let mut output = entry.clone();
    match &mut output {
        ConfigSettingEntry::ContractMaxSizeBytes(v)
        | ConfigSettingEntry::ContractDataKeySizeBytes(v)
        | ConfigSettingEntry::ContractDataEntrySizeBytes(v) => {
            assert!(field.is_empty());
            *v = n.try_into().unwrap();
        }
        ConfigSettingEntry::ContractComputeV0(v) => fields!(
            v,
            ledger_max_instructions,
            tx_max_instructions,
            fee_rate_per_instructions_increment,
            tx_memory_limit
        ),
        ConfigSettingEntry::ContractBandwidthV0(v) => fields!(
            v,
            ledger_max_txs_size_bytes,
            tx_max_size_bytes,
            fee_tx_size1_kb
        ),
        ConfigSettingEntry::ContractEventsV0(v) => fields!(
            v,
            tx_max_contract_events_size_bytes,
            fee_contract_events1_kb
        ),
        ConfigSettingEntry::ContractHistoricalDataV0(v) => fields!(v, fee_historical1_kb),
        ConfigSettingEntry::ContractLedgerCostExtV0(v) => {
            fields!(v, tx_max_footprint_entries, fee_write1_kb)
        }
        ConfigSettingEntry::ContractLedgerCostV0(v) => fields!(
            v,
            tx_max_disk_read_entries,
            ledger_max_disk_read_entries,
            tx_max_disk_read_bytes,
            ledger_max_disk_read_bytes,
            tx_max_write_ledger_entries,
            ledger_max_write_ledger_entries,
            tx_max_write_bytes,
            ledger_max_write_bytes,
            fee_disk_read_ledger_entry,
            fee_write_ledger_entry,
            fee_disk_read1_kb,
            soroban_state_target_size_bytes,
            rent_fee1_kb_soroban_state_size_high,
            rent_fee1_kb_soroban_state_size_low
        ),
        ConfigSettingEntry::StateArchival(v) => fields!(
            v,
            max_entry_ttl,
            min_temporary_ttl,
            min_persistent_ttl,
            persistent_rent_rate_denominator,
            temp_rent_rate_denominator,
            live_soroban_state_size_window_sample_size,
            live_soroban_state_size_window_sample_period,
            starting_eviction_scan_level,
            eviction_scan_size,
            max_entries_to_archive
        ),
        ConfigSettingEntry::ContractParallelComputeV0(v) => {
            fields!(v, ledger_max_dependent_tx_clusters)
        }
        ConfigSettingEntry::ScpTiming(v) => fields!(
            v,
            ledger_target_close_time_milliseconds,
            nomination_timeout_initial_milliseconds,
            nomination_timeout_increment_milliseconds,
            ballot_timeout_initial_milliseconds,
            ballot_timeout_increment_milliseconds
        ),
        ConfigSettingEntry::ContractExecutionLanes(v) => fields!(v, ledger_max_tx_count),
        _ => panic!("unexpected scalar fixture type"),
    }
    output
}
fn fingerprint(world: &World) -> Vec<u8> {
    let (metadata, blobs) = export(world).unwrap();
    crate::packet(metadata, blobs)
}
fn check(values: &[ConfigSettingEntry], value: ConfigSettingEntry, valid: bool, name: &str) {
    assert_eq!(
        stored(&value),
        valid,
        "Core stored predicate: {name}: {value:?}"
    );
    if !valid {
        let world = World::default();
        let original = fingerprint(&world);
        let blobs = values
            .iter()
            .map(|v| {
                xdr(if v.discriminant() == value.discriminant() {
                    &value
                } else {
                    v
                })
                .unwrap()
            })
            .collect();
        let result = complete::capture_complete(
            PROFILE.1,
            json!({"label":"invalid manual configuration boundary"}),
            blobs,
            None,
            world.config.sequence,
        );
        assert!(
            result
                .err()
                .unwrap()
                .contains("INVALID_NETWORK_CONFIGURATION"),
            "complete loader rejects before host normalization: {name}"
        );
        assert_eq!(
            fingerprint(&world),
            original,
            "invalid preparation cannot mutate a world: {name}"
        );
    }
}
fn lower(values: &[ConfigSettingEntry], base: &ConfigSettingEntry, field: &str, minimum: i64) {
    for delta in [-1, 0, 1] {
        let n = minimum + delta;
        check(
            values,
            change(base, field, json!(n)),
            delta >= 0,
            &format!("{:?}/{field}/{n}", base.discriminant()),
        );
    }
}

#[test]
fn native_stored_configuration_scalar_fee_memory_size_and_cross_ledger_boundaries() {
    let values = settings();
    assert_eq!(values.len(), 19);
    for v in &values {
        assert!(stored(v), "unaltered actual Core configuration: {v:?}");
    }
    for (id, min) in [
        (ConfigSettingId::ContractMaxSizeBytes, 2_000),
        (ConfigSettingId::ContractDataKeySizeBytes, 200),
        (ConfigSettingId::ContractDataEntrySizeBytes, 2_000),
    ] {
        lower(&values, &entry(&values, id), "", min);
    }
    let mut compute = entry(&values, ConfigSettingId::ContractComputeV0);
    compute = change(&compute, "ledger_max_instructions", json!(i64::MAX));
    lower(&values, &compute, "tx_max_instructions", 2_500_000);
    lower(&values, &compute, "tx_memory_limit", 2_000_000);
    lower(&values, &compute, "fee_rate_per_instructions_increment", 0);
    let tx_instructions = match compute {
        ConfigSettingEntry::ContractComputeV0(ref v) => v.tx_max_instructions,
        _ => unreachable!(),
    };
    lower(
        &values,
        &compute,
        "ledger_max_instructions",
        tx_instructions,
    );
    let mut bandwidth = entry(&values, ConfigSettingId::ContractBandwidthV0);
    bandwidth = change(&bandwidth, "ledger_max_txs_size_bytes", json!(u32::MAX));
    lower(&values, &bandwidth, "tx_max_size_bytes", 10_000);
    lower(&values, &bandwidth, "fee_tx_size1_kb", 0);
    let tx_bytes = match bandwidth {
        ConfigSettingEntry::ContractBandwidthV0(ref v) => v.tx_max_size_bytes,
        _ => unreachable!(),
    };
    lower(
        &values,
        &bandwidth,
        "ledger_max_txs_size_bytes",
        i64::from(tx_bytes),
    );
    for (id, fields) in [
        (
            ConfigSettingId::ContractEventsV0,
            vec![
                ("tx_max_contract_events_size_bytes", 200),
                ("fee_contract_events1_kb", 0),
            ],
        ),
        (
            ConfigSettingId::ContractHistoricalDataV0,
            vec![("fee_historical1_kb", 0)],
        ),
        (
            ConfigSettingId::ContractLedgerCostExtV0,
            vec![("tx_max_footprint_entries", 3), ("fee_write1_kb", 0)],
        ),
    ] {
        let base = entry(&values, id);
        for (field, minimum) in fields {
            lower(&values, &base, field, minimum);
        }
    }
    let mut ledger = entry(&values, ConfigSettingId::ContractLedgerCostV0);
    let pairs = [
        (
            "tx_max_disk_read_entries",
            "ledger_max_disk_read_entries",
            3,
        ),
        (
            "tx_max_disk_read_bytes",
            "ledger_max_disk_read_bytes",
            3_200,
        ),
        (
            "tx_max_write_ledger_entries",
            "ledger_max_write_ledger_entries",
            2,
        ),
        ("tx_max_write_bytes", "ledger_max_write_bytes", 3_200),
    ];
    for (_, global, _) in pairs {
        ledger = change(&ledger, global, json!(u32::MAX));
    }
    for (local, global, minimum) in pairs {
        lower(&values, &ledger, local, minimum);
        let equal = change(&ledger, local, json!(100_000));
        lower(&values, &equal, global, 100_000);
    }
    for (field, min) in [
        ("fee_disk_read_ledger_entry", 0),
        ("fee_write_ledger_entry", 0),
        ("fee_disk_read1_kb", 0),
        ("soroban_state_target_size_bytes", 1),
        ("rent_fee1_kb_soroban_state_size_high", 0),
    ] {
        lower(&values, &ledger, field, min);
    }
    // Core intentionally has no sign restriction for the low rent coefficient.
    check(
        &values,
        change(&ledger, "rent_fee1_kb_soroban_state_size_low", json!(-1)),
        true,
        "low rent coefficient is not silently overrestricted",
    );
}

#[test]
fn native_stored_archival_cluster_and_scp_timing_limits_include_equality_and_zero_controls() {
    let values = settings();
    let archival = entry(&values, ConfigSettingId::StateArchival);
    for (field, min) in [
        ("max_entry_ttl", 1_054_080),
        ("min_temporary_ttl", 16),
        ("min_persistent_ttl", 10),
        ("persistent_rent_rate_denominator", 1),
        ("temp_rent_rate_denominator", 1),
        ("live_soroban_state_size_window_sample_size", 1),
        ("live_soroban_state_size_window_sample_period", 1),
    ] {
        lower(&values, &archival, field, min);
    }
    for n in [0, 1, 10, 11, u32::MAX] {
        check(
            &values,
            change(&archival, "starting_eviction_scan_level", json!(n)),
            (1..11).contains(&n),
            "eleven physical bucket levels, start excludes zero",
        );
    }
    let maximum = match archival {
        ConfigSettingEntry::StateArchival(ref v) => v.max_entry_ttl,
        _ => unreachable!(),
    };
    for field in ["min_temporary_ttl", "min_persistent_ttl"] {
        for n in [maximum - 1, maximum, maximum + 1] {
            check(
                &values,
                change(&archival, field, json!(n)),
                n < maximum,
                "minimum TTL strictly below maximum",
            );
        }
    }
    for field in ["eviction_scan_size", "max_entries_to_archive"] {
        check(
            &values,
            change(&archival, field, json!(0)),
            true,
            "zero is a valid native minimum",
        );
    }
    let parallel = entry(&values, ConfigSettingId::ContractParallelComputeV0);
    for n in [0, 1, 127, 128, u32::MAX] {
        check(
            &values,
            change(&parallel, "ledger_max_dependent_tx_clusters", json!(n)),
            (1..128).contains(&n),
            "cluster maximum is exclusive",
        );
    }
    let timing = entry(&values, ConfigSettingId::ScpTiming);
    for (field, min, max) in [
        ("ledger_target_close_time_milliseconds", 4_000, 5_000),
        ("nomination_timeout_initial_milliseconds", 750, 2_500),
        ("nomination_timeout_increment_milliseconds", 750, 2_000),
        ("ballot_timeout_initial_milliseconds", 750, 2_500),
        ("ballot_timeout_increment_milliseconds", 750, 2_000),
    ] {
        for n in [min - 1, min, max, max + 1] {
            check(
                &values,
                change(&timing, field, json!(n)),
                (min..=max).contains(&n),
                "production timing bounds, no BUILD_TESTS bypass",
            );
        }
    }
    let lanes = entry(&values, ConfigSettingId::ContractExecutionLanes);
    check(
        &values,
        change(&lanes, "ledger_max_tx_count", json!(0)),
        true,
        "zero transaction lane capacity is native-valid",
    );
}

#[test]
fn native_cost_tables_require_exact_profile_length_and_each_nonnegative_coefficient() {
    let values = settings();
    for id in [
        ConfigSettingId::ContractCostParamsCpuInstructions,
        ConfigSettingId::ContractCostParamsMemoryBytes,
    ] {
        let base = entry(&values, id);
        let params = match &base {
            ConfigSettingEntry::ContractCostParamsCpuInstructions(v)
            | ConfigSettingEntry::ContractCostParamsMemoryBytes(v) => v.to_vec(),
            _ => unreachable!(),
        };
        let build = |items: Vec<ContractCostParamEntry>| {
            if id == ConfigSettingId::ContractCostParamsCpuInstructions {
                ConfigSettingEntry::ContractCostParamsCpuInstructions(items.try_into().unwrap())
            } else {
                ConfigSettingEntry::ContractCostParamsMemoryBytes(items.try_into().unwrap())
            }
        };
        assert_eq!(params.len(), ContractCostType::Bn254G1Msm as usize + 1);
        let mut short = params.clone();
        short.pop();
        check(&values, build(short), false, "short cost table");
        let mut long = params.clone();
        long.push(params[0].clone());
        check(
            &values,
            build(long),
            false,
            "extra cost type is not this protocol",
        );
        for index in 0..params.len() {
            for linear in [false, true] {
                for n in [-1, 0, i64::MAX] {
                    let mut changed = params.clone();
                    if linear {
                        changed[index].linear_term = n;
                    } else {
                        changed[index].const_term = n;
                    }
                    check(
                        &values,
                        build(changed),
                        n >= 0,
                        &format!("{id:?}/{index}/linear={linear}/{n}"),
                    );
                }
            }
        }
    }
}

#[test]
fn actual_core_governance_matches_stored_predicates_and_all_post_upgrade_records() {
    let path = std::env::var("COLIBRI_SETTINGS_VALIDITY_CORE_ORACLE").unwrap_or_else(|_| {
        format!(
            "{}/../fixtures/settings-validity-core.json",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    let evidence: Value = serde_json::from_str(
        &std::fs::read_to_string(path)
            .expect("all original actual Core setting witnesses required; never skip"),
    )
    .unwrap();
    let catalog: Value = serde_json::from_str(include_str!(
        "../../../fixtures/settings-validity-cases.json"
    ))
    .unwrap();
    let catalog = catalog.as_array().unwrap();
    assert_eq!(catalog.len(), 175);
    let names = catalog
        .iter()
        .map(|c| c["name"].as_str().unwrap().to_owned())
        .collect::<std::collections::BTreeSet<_>>();
    assert_eq!(names.len(), 175);
    assert_eq!(evidence["schema"], 1);
    assert_eq!(
        evidence["coreRevision"],
        "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7"
    );
    assert_eq!(
        evidence["coreSha256"],
        "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14"
    );
    assert_eq!(evidence["testingHighLimits"], false);
    assert_eq!(evidence["casesPerProtocol"], 175);
    assert_eq!(
        evidence["caseNames"]
            .as_array()
            .unwrap()
            .iter()
            .map(|n| n.as_str().unwrap().to_owned())
            .collect::<std::collections::BTreeSet<_>>(),
        names
    );
    let rows = evidence["cases"].as_array().unwrap();
    assert_eq!(rows.len(), 350);
    for protocol in [28, 29] {
        assert_eq!(
            rows.iter().filter(|r| r["protocol"] == protocol).count(),
            175
        );
    }
    let mut seen = std::collections::BTreeSet::new();
    let (mut accepted, mut rejected) = (0, 0);
    let decode = |text: &Value| {
        let text = text.as_str().unwrap();
        assert_eq!(text.len() % 2, 0);
        (0..text.len())
            .step_by(2)
            .map(|n| u8::from_str_radix(&text[n..n + 2], 16).unwrap())
            .collect::<Vec<_>>()
    };
    for row in rows.iter().filter(|r| r["protocol"] == PROFILE.1) {
        let name = row["name"].as_str().unwrap();
        assert!(seen.insert(name.to_owned()));
        let spec = catalog.iter().find(|c| c["name"] == name).unwrap();
        assert_eq!(row["specification"], *spec);
        let requested: ConfigSettingEntry = read(&decode(&row["requestedHex"])).unwrap();
        assert_eq!(row["settingId"], requested.discriminant() as i32);
        assert_eq!(row["settingId"], spec["settingId"]);
        let observed = row["accepted"].as_bool().unwrap();
        assert_eq!(
            stored(&requested),
            observed,
            "actual Core config validity, unchanged candidate: {name}"
        );
        let header: LedgerHeader = read(&decode(&row["headerHex"])).unwrap();
        assert_eq!(header.ledger_version, PROFILE.1);
        let upgrades = header
            .scp_value
            .upgrades
            .iter()
            .map(|u| read::<LedgerUpgrade>(u.0.as_slice()).unwrap())
            .collect::<Vec<_>>();
        let reference: ConfigUpgradeSetKey = read(&decode(&row["upgradeReferenceHex"])).unwrap();
        let mut count = 0;
        for upgrade in upgrades {
            if let LedgerUpgrade::Config(key) = upgrade {
                assert_eq!(key, reference, "original native upgrade reference: {name}");
                count += 1;
            }
        }
        assert_eq!(
            count,
            usize::from(observed),
            "real header disambiguates accepted no-op: {name}"
        );
        let upgrade: ConfigUpgradeSet = read(&decode(&row["upgradeSetHex"])).unwrap();
        assert_eq!(upgrade.updated_entry.len(), 2);
        assert_eq!(upgrade.updated_entry[0], requested);
        let digest: [u8; 32] = Sha256::digest(xdr(&upgrade).unwrap()).into();
        assert_eq!(reference.content_hash, Hash(digest));
        let ConfigSettingEntry::FrozenLedgerKeysDelta(delta) = &upgrade.updated_entry[1] else {
            panic!("legitimate empty delta provides upgradeNeeded")
        };
        assert!(delta.keys_to_freeze.is_empty() && delta.keys_to_unfreeze.is_empty());
        if observed {
            accepted += 1;
            assert!(row["adminError"].is_null());
            assert_eq!(
                decode(&row["afterHex"]),
                decode(&row["requestedHex"]),
                "exact applied value: {name}"
            );
        } else {
            rejected += 1;
            assert!(row["adminError"]
                .as_str()
                .unwrap()
                .contains("Error setting configUpgradeSet"));
            assert_eq!(
                decode(&row["afterHex"]),
                decode(&row["beforeHex"]),
                "no rejected candidate state: {name}"
            );
        }
        let records = row["configuration"].as_array().unwrap();
        assert_eq!(records.len(), 19);
        let values = records
            .iter()
            .map(|r| decode(&r["settingHex"]))
            .collect::<Vec<_>>();
        let entries = records.iter().map(|r| decode(&r["entryHex"])).collect();
        let captured = complete::capture_complete(
            PROFILE.1,
            json!({"label":format!("actual Core post-upgrade settings: {name}")}),
            values.clone(),
            Some(entries),
            header.ledger_seq,
        )
        .unwrap();
        assert_eq!(captured.settings.len(), 19);
        assert_eq!(captured.ledger_metadata, "captured");
        let ConfigSettingEntry::FrozenLedgerKeys(frozen) =
            read(&captured.settings[&ConfigSettingId::FrozenLedgerKeys]).unwrap()
        else {
            panic!("actual native frozen list")
        };
        assert!(
            frozen.keys.is_empty(),
            "empty governance marker does not mock freezing/auth: {name}"
        );
        if !observed {
            let invalid = values
                .iter()
                .map(|v| {
                    let current: ConfigSettingEntry = read(v).unwrap();
                    if current.discriminant() == requested.discriminant() {
                        xdr(&requested).unwrap()
                    } else {
                        v.clone()
                    }
                })
                .collect();
            assert!(
                complete::capture_complete(
                    PROFILE.1,
                    json!({"label":"original rejected Core candidate"}),
                    invalid,
                    None,
                    header.ledger_seq
                )
                .err()
                .unwrap()
                .contains("INVALID_NETWORK_CONFIGURATION"),
                "complete native preparation rejects the same original value: {name}"
            );
        }
    }
    assert_eq!(seen, names);
    assert!(accepted > 0 && rejected > 0);
}

#[test]
fn loaded_execution_configuration_keeps_independent_budget_ttl_and_price_guards() {
    // Unit proof of the final loaded-configuration guard, independent of the
    // upstream decoder's earlier checks. This is not a new Core parity claim.
    let world = super::super::default_world(Config::default()).unwrap();
    let fresh = || super::super::network_config(&world).unwrap();
    let baseline = fresh();
    super::super::validate(&baseline).unwrap();
    let mut invalid = Vec::new();
    for instructions in [-1, 0, (MAX_SAFE_INTEGER + 1) as i64] {
        let mut config = fresh();
        config.tx_max_instructions = instructions;
        invalid.push(config);
    }
    let mut config = fresh();
    config.tx_memory_limit = 0;
    invalid.push(config);
    for temporary in [false, true] {
        for ttl in [0, baseline.max_entry_ttl + 1] {
            let mut config = fresh();
            if temporary {
                config.min_temp_entry_ttl = ttl;
            } else {
                config.min_persistent_entry_ttl = ttl;
            }
            invalid.push(config);
        }
        for denominator in [-1, 0] {
            let mut config = fresh();
            if temporary {
                config
                    .rent_fee_configuration
                    .temporary_rent_rate_denominator = denominator;
            } else {
                config
                    .rent_fee_configuration
                    .persistent_rent_rate_denominator = denominator;
            }
            invalid.push(config);
        }
    }
    for field in 0..11 {
        let mut config = fresh();
        let f = &mut config.fee_configuration;
        let r = &mut config.rent_fee_configuration;
        let price = match field {
            0 => &mut f.fee_per_instruction_increment,
            1 => &mut f.fee_per_disk_read_entry,
            2 => &mut f.fee_per_write_entry,
            3 => &mut f.fee_per_disk_read_1kb,
            4 => &mut f.fee_per_write_1kb,
            5 => &mut f.fee_per_historical_1kb,
            6 => &mut f.fee_per_contract_event_1kb,
            7 => &mut f.fee_per_transaction_size_1kb,
            8 => &mut r.fee_per_rent_1kb,
            9 => &mut r.fee_per_write_1kb,
            _ => &mut r.fee_per_write_entry,
        };
        *price = -1;
        invalid.push(config);
    }
    for config in invalid {
        assert_eq!(
            super::super::validate(&config).unwrap_err(),
            "INVALID_NETWORK_CONFIGURATION"
        );
    }
    // The host model constructor checks coefficients. Exact table length is
    // enforced by stored-settings validation above, not by Budget itself.
    for cpu in [false, true] {
        for constant in [false, true] {
            let mut config = fresh();
            let params = if cpu {
                &mut config.cpu_cost_params
            } else {
                &mut config.memory_cost_params
            };
            let mut values = params.to_vec();
            if constant {
                values[0].const_term = -1;
            } else {
                values[0].linear_term = -1;
            }
            *params = ContractCostParams(values.try_into().unwrap());
            assert!(super::super::validate(&config)
                .unwrap_err()
                .starts_with("INVALID_NETWORK_CONFIGURATION:"));
        }
    }
    super::super::validate(&baseline).unwrap();
}

#[test]
fn settings_snapshot_source_never_supplies_accounts_and_rejects_corrupt_setting_records() {
    let world = super::super::default_world(Config::default()).unwrap();
    let captured = world.captured.as_ref().unwrap();
    let source = super::super::SettingsSource(captured);
    let account = Rc::new(LedgerKey::Account(LedgerKeyAccount {
        account_id: fixture_signing::account_id(&fixture_signing::unit_key()),
    }));
    assert!(source.get(&account).unwrap().is_none());
    let id = ConfigSettingId::ContractMaxSizeBytes;
    let key = Rc::new(LedgerKey::ConfigSetting(LedgerKeyConfigSetting {
        config_setting_id: id,
    }));
    let (entry, ttl) = source.get(&key).unwrap().unwrap();
    assert!(ttl.is_none());
    assert_eq!(
        entry.data,
        LedgerEntryData::ConfigSetting(read(&captured.settings[&id]).unwrap())
    );
    let mut corrupted = captured.clone();
    corrupted.ledger_entries.insert(id, vec![255]);
    let error = super::super::SettingsSource(&corrupted)
        .get(&key)
        .unwrap_err();
    let message = format!("{error:?}");
    assert!(
        message.contains("Value") && message.contains("InvalidInput"),
        "{message}"
    );
    assert!(source.get(&key).unwrap().is_some());
}
