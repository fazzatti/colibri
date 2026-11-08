//! Candidate preset preparation through the real native packet boundary.
//! Does not claim fresh/default Env integration or actual Core application parity.
use super::*;

fn prepare_default(world: &mut World) -> (Value, Vec<Vec<u8>>) {
    let before = fingerprint(world);
    let result = dispatch(
        world,
        json!({"op":"network_settings_default_prepare"}),
        vec![],
    )
    .unwrap();
    assert_eq!(
        fingerprint(world),
        before,
        "preparation must preserve accounts, counter, policy and settings"
    );
    result
}
fn settings(packet: &(Value, Vec<Vec<u8>>)) -> Vec<ConfigSettingEntry> {
    packet.0["preparedSettings"]["settings"]
        .as_array()
        .unwrap()
        .iter()
        .map(|index| read(&packet.1[index.as_u64().unwrap() as usize]).unwrap())
        .collect()
}

#[test]
fn explicit_reload_omission_inventory_preserves_state_for_rejected_candidates() {
    let base = network::default_world(Config::default()).unwrap();
    let entries = base
        .captured
        .as_ref()
        .unwrap()
        .settings
        .iter()
        .map(|(kind, bytes)| (*kind, bytes.clone()))
        .collect::<Vec<_>>();
    assert_eq!(entries.len(), 19);
    let request = json!({"op":"network_config_load","provenance":{"label":"complete replacement omission controls"}});
    let mut valid = base.clone();
    let full = entries
        .iter()
        .map(|(_, bytes)| bytes.clone())
        .collect::<Vec<_>>();
    let positive = dispatch(&mut valid, request.clone(), full);
    assert!(
        positive.is_ok(),
        "complete positive control rejected: {positive:?}"
    );
    let mut accepted = Vec::new();
    for (missing, (kind, _)) in entries.iter().enumerate() {
        let mut world = base.clone();
        let before = fingerprint(&world);
        let input = entries
            .iter()
            .enumerate()
            .filter(|(n, _)| *n != missing)
            .map(|(_, (_, bytes))| bytes.clone())
            .collect::<Vec<_>>();
        match dispatch(&mut world, request.clone(), input) {
            Ok(_) => {
                eprintln!(
                    "OMISSION {}",
                    json!({"kind":format!("{kind:?}"),"accepted":true})
                );
                accepted.push(format!("{kind:?}"));
            }
            Err(error) => {
                eprintln!(
                    "OMISSION {}",
                    json!({"kind":format!("{kind:?}"),"accepted":false,"error":error})
                );
                assert_eq!(fingerprint(&world), before);
            }
        }
    }
    eprintln!(
        "REPLACEMENT_INVENTORY {}",
        json!({"acceptedMissingSettings":accepted})
    );
}

#[test]
fn bundled_resource_default_preparation_matches_pinned_mainnet_values_and_actual_clean_core_window()
{
    let mut world = World::default();
    let packet = prepare_default(&mut world);
    let result = &packet.0["preparedSettings"];
    assert_eq!(result["context"]["protocol"], PROFILE.1);
    assert_eq!(result["context"]["baseFee"], 100);
    assert_eq!(result["context"]["baseReserve"], 5_000_000);
    assert_eq!(result["ledgerMetadata"], "fixture");
    let path = format!(
        "{}/../fixtures/mainnet-settings-capture.json",
        env!("CARGO_MANIFEST_DIR")
    );
    let raw = std::fs::read(path).unwrap();
    assert_eq!(
        format!("{:x}", Sha256::digest(&raw)),
        network::defaults::SOURCE_CAPTURE_SHA256
    );
    let source: Value = serde_json::from_slice(&raw).unwrap();
    assert_eq!(source["protocol"], network::defaults::SOURCE_PROTOCOL);
    assert_eq!(source["ledgerSequence"], network::defaults::SOURCE_LEDGER);
    let expected = source["records"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| read::<ConfigSettingEntry>(&hex(r["settingHex"].as_str().unwrap())).unwrap())
        .collect::<Vec<_>>();
    let clean_path = format!(
        "{}/../fixtures/complete-local-settings.json",
        env!("CARGO_MANIFEST_DIR")
    );
    assert_eq!(
        format!("{:x}", Sha256::digest(std::fs::read(clean_path).unwrap())),
        network::defaults::CLEAN_CAPTURE_SHA256
    );
    let (_, native_values, _) = local();
    let original_clean = native_values
        .iter()
        .map(|b| read::<ConfigSettingEntry>(b).unwrap())
        .find(|s| matches!(s, ConfigSettingEntry::LiveSorobanStateSizeWindow(_)))
        .unwrap();
    let actual = settings(&packet);
    assert_eq!(actual.len(), 19);
    for entry in &actual {
        let expected = if matches!(entry, ConfigSettingEntry::LiveSorobanStateSizeWindow(_)) {
            &original_clean
        } else {
            expected
                .iter()
                .find(|s| s.discriminant() == entry.discriminant())
                .unwrap()
        };
        assert_eq!(
            entry, expected,
            "only the independently captured clean window may differ"
        );
    }
    let ConfigSettingEntry::LiveSorobanStateSizeWindow(window) = original_clean else {
        unreachable!()
    };
    assert_eq!(window.len(), 30);
    assert!(window.iter().all(|n| *n == 0));
    assert!(actual.iter().any(|s|matches!(s,ConfigSettingEntry::ContractCostParamsCpuInstructions(v)if v.iter().any(|p|p.const_term!=1||p.linear_term!=1))));
    assert!(world.config.envelope_auth == EnvelopeAuthPolicy::Enforce);
    assert!(world.config.contract_auth == ContractAuthPolicy::Enforce);
    assert!(
        world.captured.is_none(),
        "preparation is not default activation"
    );
}
#[test]
fn bundled_resource_default_identity_is_independent_of_local_world_and_repeatable() {
    let mut first = World::default();
    let a = prepare_default(&mut first);
    let mut second = World::default();
    second.config.sequence = 765;
    second.config.timestamp = "1800000001".into();
    second.config.seed = vec![41; 32];
    second.config.counter = 37;
    let account = accounts::initialize(source(), 1_000_000_000, 765, None).unwrap();
    second.entries.insert(
        xdr(&account.to_key()).unwrap(),
        (xdr(&account).unwrap(), None),
    );
    let b = prepare_default(&mut second);
    let c = prepare_default(&mut second);
    assert_eq!(
        a.0["preparedSettings"]["fingerprint"],
        b.0["preparedSettings"]["fingerprint"]
    );
    assert_eq!(b, c);
    assert_eq!(settings(&a), settings(&b));
}
#[test]
fn bundled_resource_default_rejects_bridge_overrides_and_blob_smuggling_atomically() {
    let mut world = World::default();
    let before = fingerprint(&world);
    for key in [
        "context",
        "profile",
        "settings",
        "rpcUrl",
        "envelopeAuth",
        "contractAuth",
        "signatureValid",
        "source",
        "provenance",
    ] {
        let mut request = json!({"op":"network_settings_default_prepare"});
        request[key] = json!(true);
        let error = dispatch(&mut world, request, vec![]).unwrap_err();
        assert_eq!(error, "INVALID_BUNDLED_SETTINGS_REQUEST");
        assert_eq!(fingerprint(&world), before);
    }
    assert_eq!(
        dispatch(
            &mut world,
            json!({"op":"network_settings_default_prepare"}),
            vec![vec![0]]
        )
        .unwrap_err(),
        "INVALID_BUNDLED_SETTINGS_REQUEST"
    );
    assert_eq!(fingerprint(&world), before);
}
#[test]
fn bundled_resource_default_prepares_installable_exact_configuration_without_source_ledger_clone() {
    let mut world = World::default();
    let packet = prepare_default(&mut world);
    let value = &packet.0["preparedSettings"];
    // Normalization also returns CPU/memory and fixture-record blobs. Only the
    // owned settings are install inputs for a values-only preset, matching the
    // production NetworkSettings installation contract. Do not relabel generated
    // fixture records as externally captured ledger metadata.
    let settings = value["settings"].as_array().unwrap();
    let input_blobs = settings
        .iter()
        .map(|index| packet.1[index.as_u64().unwrap() as usize].clone())
        .collect::<Vec<_>>();
    let request = json!({"op":"network_settings_install","context":value["context"],"settings":(0..input_blobs.len()).collect::<Vec<_>>(),"provenance":value["provenance"]});
    let installed = dispatch(&mut world, request, input_blobs).unwrap();
    assert_eq!(installed.0["preparedSettings"]["ledgerMetadata"], "fixture");
    assert_eq!(
        installed.0["preparedSettings"]["fingerprint"],
        value["fingerprint"]
    );
    assert_eq!(world.config.sequence, 100);
    assert_eq!(world.config.timestamp, "1700000000");
    assert!(world.entries.is_empty());
    let view = network::packet(&world).unwrap();
    assert_eq!(
        view.0["configuration"]["settings"]
            .as_array()
            .unwrap()
            .len(),
        19
    );
    assert!(world.config.envelope_auth == EnvelopeAuthPolicy::Enforce);
    assert!(world.config.contract_auth == ContractAuthPolicy::Enforce);
}

#[test]
fn native_default_init_installs_all_pinned_inputs_with_strict_policy_and_preserves_local_context() {
    let mut config = Config::default();
    config.sequence = 765;
    config.timestamp = "1800000001".into();
    config.seed = vec![31; 32];
    config.counter = 22;
    let world = network::default_world(config.clone()).unwrap();
    assert_eq!(world.config.sequence, 765);
    assert_eq!(world.config.timestamp, config.timestamp);
    assert_eq!(world.config.counter, 22);
    assert_eq!(world.config.seed, config.seed);
    assert_eq!(world.config.network, config.network);
    assert!(world.config.envelope_auth == EnvelopeAuthPolicy::Enforce);
    assert!(world.config.contract_auth == ContractAuthPolicy::Enforce);
    assert!(world.default_resources && world.creation_policy_pending);
    let view = network::packet(&world).unwrap();
    assert_eq!(view.0["configuration"]["kind"], "captured");
    assert_eq!(
        view.0["configuration"]["settings"]
            .as_array()
            .unwrap()
            .len(),
        19
    );
    for bytes in world.captured.as_ref().unwrap().ledger_entries.values() {
        let entry: LedgerEntry = read(bytes).unwrap();
        assert_eq!(entry.last_modified_ledger_seq, 765);
    }
}
#[test]
fn native_default_creation_policy_is_explicit_locked_and_does_not_remove_resource_inputs() {
    for envelope in ["enforce", "bypass"] {
        for contract in ["enforce", "bypass"] {
            let mut world = network::default_world(Config::default()).unwrap();
            dispatch(&mut world,json!({"op":"configure","patch":{"envelope_auth":envelope,"contract_auth":contract,"enforce_timeout":true}}),vec![]).unwrap();
            assert!(!world.creation_policy_pending);
            assert!(world.captured.is_some());
            let before = fingerprint(&world);
            assert_eq!(
                dispatch(
                    &mut world,
                    json!({"op":"configure","patch":{"cpu_limit":1}}),
                    vec![]
                )
                .unwrap_err(),
                "CAPTURED_CONFIGURATION_REQUIRES_RELOAD"
            );
            assert_eq!(fingerprint(&world), before);
            assert_eq!(
                dispatch(
                    &mut world,
                    json!({"op":"configure","patch":{"contract_auth":"enforce"}}),
                    vec![]
                )
                .unwrap_err(),
                "CAPTURED_CONFIGURATION_REQUIRES_RELOAD"
            );
            assert_eq!(fingerprint(&world), before);
        }
    }
}
#[test]
fn native_default_manual_install_and_snapshot_roundtrip_keep_configuration_without_creation_capability(
) {
    let mut world = network::default_world(Config::default()).unwrap();
    dispatch(&mut world,json!({"op":"configure","patch":{"network":vec![18;32],"envelope_auth":"enforce","contract_auth":"enforce"}}),vec![]).unwrap();
    let before = fingerprint(&world);
    let (snapshot, blobs) = export(&world).unwrap();
    let mut restored = World::default();
    let mut request = snapshot;
    request["op"] = json!("import");
    dispatch(&mut restored, request, blobs).unwrap();
    assert_eq!(fingerprint(&restored), before);
    assert!(!restored.creation_policy_pending && !restored.default_resources);
    let source = prepare_default(&mut world);
    let v = &source.0["preparedSettings"];
    let indexes = v["settings"].as_array().unwrap();
    let inputs = indexes
        .iter()
        .map(|i| source.1[i.as_u64().unwrap() as usize].clone())
        .collect::<Vec<_>>();
    let req = json!({"op":"network_settings_install","context":v["context"],"settings":(0..inputs.len()).collect::<Vec<_>>(),"provenance":v["provenance"]});
    dispatch(&mut world, req.clone(), inputs.clone()).unwrap();
    assert!(!world.default_resources && !world.creation_policy_pending);
    assert_eq!(
        dispatch(&mut world, req, inputs).unwrap_err(),
        "SETTINGS_INSTALL_REQUIRES_EMPTY_WORLD"
    );
}
#[test]
fn native_wire_omitted_init_and_missing_snapshot_configuration_cannot_recover_synthetic_defaults() {
    WORLD.with(|cell| *cell.borrow_mut() = None);
    let metadata = parse_packet(&crate::request(&crate::packet(
        json!({"op":"metadata"}),
        vec![],
    )))
    .unwrap();
    assert_eq!(
        metadata.0["transactionResourceDefaults"],
        network::defaults::DATASET
    );
    WORLD.with(|cell| assert!(cell.borrow().is_none()));
    let queried = parse_packet(&crate::request(&crate::packet(
        json!({"op":"network_config_get","signatureValid":true}),
        vec![],
    )))
    .unwrap();
    assert_eq!(queried.0["configuration"]["kind"], "captured");
    assert_eq!(
        queried.0["configuration"]["settings"]
            .as_array()
            .unwrap()
            .len(),
        19
    );
    let before = WORLD.with(|cell| fingerprint(cell.borrow().as_ref().unwrap()));
    let mut legacy = export(&World::default()).unwrap();
    legacy.0["op"] = json!("import");
    let rejected = parse_packet(&crate::request(&crate::packet(legacy.0, legacy.1))).unwrap();
    assert_eq!(rejected.0["ok"], false);
    assert_eq!(
        rejected.0["error"],
        "INCOMPLETE_RESOURCE_CONFIGURATION_SNAPSHOT"
    );
    WORLD.with(|cell| assert_eq!(fingerprint(cell.borrow().as_ref().unwrap()), before));

    let account = parse_packet(&crate::request(&crate::packet(
        json!({"op":"account","balance":"10000000","sequence":"0"}),
        vec![vec![23; 32]],
    )))
    .unwrap();
    assert_eq!(account.0["ok"], true);
    let before = WORLD.with(|cell| {
        let world = cell.borrow();
        assert!(!world.as_ref().unwrap().creation_policy_pending);
        fingerprint(world.as_ref().unwrap())
    });
    let late_policy = parse_packet(&crate::request(&crate::packet(
        json!({"op":"configure","patch":{"envelope_auth":"bypass","contract_auth":"bypass"}}),
        vec![],
    )))
    .unwrap();
    assert_eq!(late_policy.0["ok"], false);
    assert_eq!(
        late_policy.0["error"],
        "CAPTURED_CONFIGURATION_REQUIRES_RELOAD"
    );
    WORLD.with(|cell| assert_eq!(fingerprint(cell.borrow().as_ref().unwrap()), before));
}

#[test]
fn legacy_partial_resource_configuration_is_rejected_for_every_resource_field() {
    let baseline = serde_json::to_value(Config::default()).unwrap();
    for field in [
        "cpu_limit",
        "memory_limit",
        "instruction_price",
        "event_price",
        "write_price",
        "rent_price",
        "min_ttl",
        "max_ttl",
        "min_temp_ttl",
        "persistent_rent_denominator",
        "temporary_rent_denominator",
    ] {
        let mut changed = baseline.clone();
        changed[field] = json!(changed[field].as_i64().unwrap() + 1);
        let config: Config = serde_json::from_value(changed).unwrap();
        let error = network::default_world(config)
            .err()
            .expect("partial legacy override accepted");
        assert_eq!(
            error, "EXPLICIT_COMPLETE_RESOURCE_SETTINGS_REQUIRED",
            "{field}"
        );
    }
    let strict = network::default_world(Config::default()).unwrap();
    assert!(strict.default_resources && strict.creation_policy_pending);
    assert_eq!(strict.captured.as_ref().unwrap().settings.len(), 19);
    assert!(strict.config.envelope_auth == EnvelopeAuthPolicy::Enforce);
    assert!(strict.config.contract_auth == ContractAuthPolicy::Enforce);
}

#[test]
fn native_init_legacy_optional_local_fields_keep_complete_strict_resource_defaults() {
    let mut config = serde_json::to_value(Config::default()).unwrap();
    for field in [
        "min_temp_ttl",
        "base_fee",
        "base_reserve",
        "persistent_rent_denominator",
        "temporary_rent_denominator",
        "envelope_auth",
        "contract_auth",
        "enforce_timeout",
    ] {
        config.as_object_mut().unwrap().remove(field);
    }
    let reply = parse_packet(&crate::request(&crate::packet(
        json!({"op":"init","config":config}),
        vec![],
    )))
    .unwrap();
    assert_eq!(reply.0["ok"], true, "{}", reply.0);
    WORLD.with(|cell| {
        let world = cell.borrow();
        let world = world.as_ref().unwrap();
        assert!(world.default_resources && world.creation_policy_pending);
        assert_eq!(world.captured.as_ref().unwrap().settings.len(), 19);
        assert!(world.config.envelope_auth == EnvelopeAuthPolicy::Enforce);
        assert!(world.config.contract_auth == ContractAuthPolicy::Enforce);
        let expected = network::default_world(Config::default()).unwrap();
        assert_eq!(
            network::packet(world).unwrap(),
            network::packet(&expected).unwrap()
        );
    });
}

#[test]
fn default_prepare_packet_rejects_nonobjects_and_wrong_operation_without_mutating_world() {
    let world = network::default_world(Config::default()).unwrap();
    let before = fingerprint(&world);
    for request in [
        Value::Null,
        json!([]),
        json!({"op":"network_settings_install"}),
    ] {
        assert_eq!(
            network::prepare_default_settings(&world, &request, &[]).unwrap_err(),
            "INVALID_BUNDLED_SETTINGS_REQUEST"
        );
        assert_eq!(fingerprint(&world), before);
    }
}
