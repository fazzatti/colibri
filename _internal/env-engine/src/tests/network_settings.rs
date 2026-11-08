//! Native input completeness/normalization proof, not whole prepared-settings,
//! Core upgrade validation, pristine defaults or public-network execution proof.
use super::*;
mod defaults;
mod execution_budget;
mod prepared;

fn hex(text: &str) -> Vec<u8> {
    assert_eq!(text.len() % 2, 0);
    (0..text.len())
        .step_by(2)
        .map(|n| u8::from_str_radix(&text[n..n + 2], 16).unwrap())
        .collect()
}

fn local() -> (u32, Vec<Vec<u8>>, Vec<Vec<u8>>) {
    let path = std::env::var("COLIBRI_COMPLETE_LOCAL_SETTINGS").unwrap_or_else(|_| {
        format!(
            "{}/../fixtures/complete-local-settings.json",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    let value: Value = serde_json::from_str(
        &std::fs::read_to_string(path).expect("complete original native settings required"),
    )
    .unwrap();
    assert_eq!(value["schema"], 1);
    assert_eq!(
        value["coreRevision"],
        "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7"
    );
    assert_eq!(
        value["coreSha256"],
        "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14"
    );
    let profiles = value["profiles"].as_array().unwrap();
    assert_eq!(profiles.len(), 2);
    for p in [28, 29] {
        assert_eq!(profiles.iter().filter(|v| v["protocol"] == p).count(), 1);
    }
    let row = profiles
        .iter()
        .find(|v| v["protocol"] == PROFILE.1)
        .unwrap();
    let header: LedgerHeader = read(&hex(row["headerHex"].as_str().unwrap())).unwrap();
    assert_eq!(header.ledger_version, PROFILE.1);
    assert_eq!(row["ledgerSequence"], header.ledger_seq);
    let records = row["records"].as_array().unwrap();
    assert_eq!(records.len(), 19);
    (
        header.ledger_seq,
        records
            .iter()
            .map(|r| hex(r["settingHex"].as_str().unwrap()))
            .collect(),
        records
            .iter()
            .map(|r| hex(r["entryHex"].as_str().unwrap()))
            .collect(),
    )
}
fn load(
    protocol: u32,
    sequence: u32,
    values: Vec<Vec<u8>>,
    entries: Option<Vec<Vec<u8>>>,
) -> R<CapturedNetwork> {
    network::capture_complete(
        protocol,
        json!({"label":"exact complete native inputs"}),
        values,
        entries,
        sequence,
    )
}
#[test]
fn complete_exact_profile_native_records_load_without_substitution_or_mutation() {
    let (sequence, values, entries) = local();
    let before = World::default();
    let fingerprint_before = fingerprint(&before);
    let captured = load(PROFILE.1, sequence, values.clone(), Some(entries.clone())).unwrap();
    assert_eq!(captured.settings.len(), 19);
    assert_eq!(captured.ledger_metadata, "captured");
    let mut actual_values = captured.settings.values().cloned().collect::<Vec<_>>();
    let mut actual_entries = captured
        .ledger_entries
        .values()
        .cloned()
        .collect::<Vec<_>>();
    let (mut values, mut entries) = (values, entries);
    actual_values.sort();
    values.sort();
    actual_entries.sort();
    entries.sort();
    assert_eq!(actual_values, values);
    assert_eq!(actual_entries, entries);
    assert_eq!(fingerprint(&before), fingerprint_before);
}
#[test]
fn every_missing_complete_setting_and_duplicate_is_rejected_atomically() {
    let (sequence, values, _) = local();
    let before = World::default();
    let original = fingerprint(&before);
    for index in 0..values.len() {
        let mut missing = values.clone();
        missing.remove(index);
        assert!(load(PROFILE.1, sequence, missing, None)
            .err()
            .unwrap()
            .contains("INCOMPLETE_NETWORK_CONFIGURATION"));
        let mut duplicate = values.clone();
        duplicate.push(values[index].clone());
        assert!(load(PROFILE.1, sequence, duplicate, None)
            .err()
            .unwrap()
            .contains("duplicate"));
        assert_eq!(fingerprint(&before), original);
    }
    assert!(load(PROFILE.1, sequence, vec![], None).is_err());
}
#[test]
fn complete_settings_keep_protocol_corruption_and_full_record_failures_explicit() {
    let (sequence, values, entries) = local();
    assert!(load(
        if PROFILE.1 == 28 { 29 } else { 28 },
        sequence,
        values.clone(),
        Some(entries.clone())
    )
    .err()
    .unwrap()
    .contains("INCOMPATIBLE_NETWORK_SETTINGS_PROTOCOL"));
    let mut corrupt = values.clone();
    corrupt[0] = vec![255];
    assert!(load(PROFILE.1, sequence, corrupt, None).is_err());
    let mut short = entries.clone();
    short.pop();
    assert!(load(PROFILE.1, sequence, values.clone(), Some(short)).is_err());
    let mut wrong = entries;
    wrong[0] = values[0].clone();
    assert!(load(PROFILE.1, sequence, values.clone(), Some(wrong)).is_err());
    for delta in [
        ConfigSettingEntry::FrozenLedgerKeysDelta(Default::default()),
        ConfigSettingEntry::FreezeBypassTxsDelta(Default::default()),
    ] {
        let mut extra = values.clone();
        extra.push(xdr(&delta).unwrap());
        assert!(load(PROFILE.1, sequence, extra, None)
            .err()
            .unwrap()
            .contains("NON_STORED_NETWORK_CONFIGURATION"));
    }
}
#[test]
fn values_only_complete_input_has_explicit_fixture_metadata_and_frozen_initial_window() {
    let (sequence, values, _) = local();
    let captured = load(PROFILE.1, sequence, values, None).unwrap();
    assert_eq!(
        captured.ledger_metadata, "fixture",
        "never label missing full native/RPC metadata as captured"
    );
    let mut world = World::default();
    world.captured = Some(captured);
    let initial = network::packet(&world).unwrap().0["configuration"]["parameters"].clone();
    let window = world.captured.as_ref().unwrap().settings
        [&ConfigSettingId::LiveSorobanStateSizeWindow]
        .clone();
    world.config.sequence += 1000;
    world.config.timestamp = "1800000000".into();
    let entry = accounts::initialize(source(), 100_000_000, world.config.sequence, None).unwrap();
    world
        .entries
        .insert(xdr(&entry.to_key()).unwrap(), (xdr(&entry).unwrap(), None));
    assert_eq!(
        network::packet(&world).unwrap().0["configuration"]["parameters"],
        initial
    );
    assert_eq!(
        world.captured.as_ref().unwrap().settings[&ConfigSettingId::LiveSorobanStateSizeWindow],
        window
    );
}
#[test]
fn actual_mainnet_capture_requires_matching_profile_preserves_values_and_claims_no_full_metadata() {
    let path = std::env::var("COLIBRI_MAINNET_SETTINGS_CAPTURE").unwrap_or_else(|_| {
        format!(
            "{}/../fixtures/mainnet-settings-capture.json",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    let value: Value = serde_json::from_str(
        &std::fs::read_to_string(path).expect("actual Mainnet capture required, never skip"),
    )
    .unwrap();
    assert_eq!(value["kind"], "unvalidated-rpc-settings-evidence");
    assert_eq!(
        value["networkPassphrase"],
        "Public Global Stellar Network ; September 2015"
    );
    assert_eq!(value["protocol"], 29);
    let header: LedgerHeader = read(&hex(value["headerHex"].as_str().unwrap())).unwrap();
    assert_eq!(header.ledger_version, 29);
    assert_eq!(value["ledgerSequence"], header.ledger_seq);
    let digest = Sha256::digest(xdr(&header).unwrap());
    assert_eq!(
        value["ledgerHash"],
        digest
            .iter()
            .map(|n| format!("{n:02x}"))
            .collect::<String>()
    );
    let records = value["records"].as_array().unwrap();
    assert_eq!(records.len(), 19);
    let values = records
        .iter()
        .map(|v| hex(v["settingHex"].as_str().unwrap()))
        .collect::<Vec<_>>();
    let result = load(
        header.ledger_version,
        World::default().config.sequence,
        values.clone(),
        None,
    );
    if PROFILE.1 != header.ledger_version {
        assert!(
            result
                .err()
                .unwrap()
                .contains("INCOMPATIBLE_NETWORK_SETTINGS_PROTOCOL"),
            "historical profile cannot relabel current Mainnet parameters"
        );
    } else {
        let captured = result.unwrap();
        assert_eq!(captured.ledger_metadata, "fixture");
        let mut actual = captured.settings.values().cloned().collect::<Vec<_>>();
        let mut expected = values;
        actual.sort();
        expected.sort();
        assert_eq!(
            actual, expected,
            "all original coefficients/window/limits retained"
        );
    }
}

#[test]
fn capture_provenance_enforces_types_and_utf8_byte_boundaries() {
    let (sequence, values, _) = local();
    for provenance in [
        Value::Null,
        json!([]),
        json!({}),
        json!({"label":false}),
        json!({"label":""}),
        json!({"label":"x".repeat(257)}),
        json!({"label":"é".repeat(129)}),
        json!({"label":"valid","unknown":true}),
        json!({"label":"valid","source":false}),
        json!({"label":"valid","source":"x".repeat(2049)}),
        json!({"label":"valid","ledger":-1}),
        json!({"label":"valid","ledger":1.5}),
        json!({"label":"valid","ledger":"1"}),
        json!({"label":"valid","ledger":u32::MAX as u64+1}),
    ] {
        assert_eq!(
            network::capture(provenance, values.clone(), None, sequence)
                .err()
                .unwrap(),
            "invalid configuration provenance"
        );
    }
    for label in ["x".repeat(256), "é".repeat(128)] {
        let provenance = json!({"label":label,"source":"x".repeat(2048),"ledger":u32::MAX});
        let captured =
            network::capture(provenance.clone(), values.clone(), None, sequence).unwrap();
        assert_eq!(captured.provenance, provenance);
        assert_eq!(captured.ledger_metadata, "fixture");
        assert_eq!(captured.settings.len(), values.len());
    }
}

#[test]
fn legacy_capture_duplicate_and_active_delta_inputs_remain_fail_closed() {
    let (sequence, values, _) = local();
    let provenance = json!({"label":"native capture guard control; not an upgrade"});
    network::capture(provenance.clone(), values.clone(), None, sequence).unwrap();
    let mut duplicate = values.clone();
    duplicate.push(values[0].clone());
    assert_eq!(
        network::capture(provenance.clone(), duplicate, None, sequence)
            .err()
            .unwrap(),
        "duplicate configuration setting"
    );
    let key = EncodedLedgerKey(
        xdr(&LedgerKey::Account(LedgerKeyAccount {
            account_id: source(),
        }))
        .unwrap()
        .try_into()
        .unwrap(),
    );
    for remove in [false, true] {
        let mut entry = ConfigSettingEntry::FrozenLedgerKeysDelta(Default::default());
        let ConfigSettingEntry::FrozenLedgerKeysDelta(delta) = &mut entry else {
            unreachable!()
        };
        if remove {
            delta.keys_to_unfreeze = vec![key.clone()].try_into().unwrap();
        } else {
            delta.keys_to_freeze = vec![key.clone()].try_into().unwrap();
        }
        let mut input = values.clone();
        input.push(xdr(&entry).unwrap());
        assert_eq!(
            network::capture(provenance.clone(), input, None, sequence)
                .err()
                .unwrap(),
            "UNSUPPORTED_NETWORK_CONFIGURATION: active freeze settings require Core"
        );
        let mut entry = ConfigSettingEntry::FreezeBypassTxsDelta(Default::default());
        let ConfigSettingEntry::FreezeBypassTxsDelta(delta) = &mut entry else {
            unreachable!()
        };
        if remove {
            delta.remove_txs = vec![Hash([19; 32])].try_into().unwrap();
        } else {
            delta.add_txs = vec![Hash([19; 32])].try_into().unwrap();
        }
        let mut input = values.clone();
        input.push(xdr(&entry).unwrap());
        assert_eq!(
            network::capture(provenance.clone(), input, None, sequence)
                .err()
                .unwrap(),
            "UNSUPPORTED_NETWORK_CONFIGURATION: active freeze settings require Core"
        );
    }
    network::capture(provenance, values, None, sequence).unwrap();
}

#[test]
fn unloaded_native_fixture_queries_cannot_claim_captured_or_canonical_defaults() {
    let fixture = World::default();
    let before = fingerprint(&fixture);
    let (meta, blobs) = network::packet(&fixture).unwrap();
    let view = &meta["configuration"];
    assert_eq!(view["kind"], "synthetic");
    assert_eq!(view["ledgerMetadata"], "none");
    assert_eq!(view["provenance"]["label"], "synthetic-all-one-v1");
    assert!(view["settings"].as_array().unwrap().is_empty());
    assert!(view["ledgerEntries"].as_array().unwrap().is_empty());
    assert_eq!(
        view["parameters"]["txMaxInstructions"],
        fixture.config.cpu_limit.to_string()
    );
    assert_eq!(
        view["parameters"]["txMemoryLimit"],
        fixture.config.memory_limit
    );
    assert_eq!(blobs.len(), 2);
    assert_eq!(fingerprint(&fixture), before);
    let strict = network::default_world(Config::default()).unwrap();
    let strict = network::packet(&strict).unwrap().0;
    assert_eq!(strict["configuration"]["kind"], "captured");
    assert_eq!(
        strict["configuration"]["settings"]
            .as_array()
            .unwrap()
            .len(),
        19
    );
}
