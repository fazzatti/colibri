//! Native packet contract for settings preparation, not public factory/default
//! or WASM consumer qualification. Exact semantic inputs come from real Core.
use super::*;

fn request(full: bool) -> (World, Value, Vec<Vec<u8>>) {
    let (sequence, mut values, entries) = local();
    let mut world = World::default();
    world.config.sequence = sequence;
    world.config.base_fee = 999;
    world.config.counter = 37;
    let account = accounts::initialize(source(), 1_000_000_000, sequence, None).unwrap();
    world.entries.insert(
        xdr(&account.to_key()).unwrap(),
        (xdr(&account).unwrap(), None),
    );
    let mut req = json!({"op":"network_settings_prepare","context":{"protocol":PROFILE.1,"networkId":vec![19;32],"baseFee":100,"baseReserve":5_000_000},
        "settings":(0..values.len()).collect::<Vec<_>>(),"provenance":{"label":"manual complete native settings"}});
    if full {
        req["ledgerEntries"] =
            json!((values.len()..values.len() + entries.len()).collect::<Vec<_>>());
        values.extend(entries);
    }
    (world, req, values)
}
fn prepare(world: &mut World, req: Value, blobs: Vec<Vec<u8>>) -> (Value, Vec<Vec<u8>>) {
    let before = fingerprint(world);
    let input_req = req.clone();
    let input_blobs = blobs.clone();
    let result = dispatch(world, req.clone(), blobs.clone()).unwrap();
    assert_eq!(
        fingerprint(world),
        before,
        "preparing does not install config, charge, clear state or consume counters"
    );
    assert_eq!(req, input_req);
    assert_eq!(blobs, input_blobs);
    result
}
fn reject(world: &mut World, req: Value, blobs: Vec<Vec<u8>>, code: &str) {
    let before = fingerprint(world);
    let error = dispatch(world, req, blobs).unwrap_err();
    assert!(error.contains(code), "expected {code}, got {error}");
    assert_eq!(fingerprint(world), before, "rejected preparation is atomic");
}

#[test]
fn complete_installation_applies_exact_native_context_without_cloning_the_source_world() {
    for full in [false, true] {
        let (_, mut req, blobs) = request(full);
        req["op"] = json!("network_settings_install");
        req["context"]["baseFee"] = json!(513);
        req["context"]["baseReserve"] = json!(20_000_001);
        let mut world = World::default();
        world.config.sequence = 401;
        world.config.timestamp = "1800000001".into();
        world.config.seed = vec![24; 32];
        world.config.enforce_timeout = true;
        let expected = network::prepare_settings(&world, &req, &blobs).unwrap();
        let installed = dispatch(&mut world, req.clone(), blobs.clone()).unwrap();
        assert_eq!(installed, expected);
        assert_eq!(world.config.network, vec![19; 32]);
        assert_eq!(world.config.base_fee, 513);
        assert_eq!(world.config.base_reserve, 20_000_001);
        assert_eq!(
            network::ledger_info(&world).unwrap().base_reserve,
            20_000_001
        );
        assert_eq!(world.config.sequence, 401);
        assert_eq!(world.config.timestamp, "1800000001");
        assert_eq!(world.config.seed, vec![24; 32]);
        assert!(world.config.enforce_timeout);
        assert_eq!(world.config.counter, 0);
        assert!(
            world.entries.is_empty() && world.archive.is_empty() && world.ttl_entries.is_empty()
        );
        assert!(world.captured.as_ref().unwrap().prepared);
        let query = network::packet(&world).unwrap();
        assert_eq!(
            query.0["configuration"]["fingerprint"],
            installed.0["preparedSettings"]["fingerprint"]
        );
        for field in ["settings", "ledgerEntries"] {
            let a = query.0["configuration"][field]
                .as_array()
                .unwrap()
                .iter()
                .map(|n| query.1[n.as_u64().unwrap() as usize].clone())
                .collect::<Vec<_>>();
            let b = installed.0["preparedSettings"][field]
                .as_array()
                .unwrap()
                .iter()
                .map(|n| installed.1[n.as_u64().unwrap() as usize].clone())
                .collect::<Vec<_>>();
            assert_eq!(a, b);
        }
        let before = fingerprint(&world);
        reject(
            &mut world,
            req,
            blobs,
            "SETTINGS_INSTALL_REQUIRES_EMPTY_WORLD",
        );
        assert_eq!(fingerprint(&world), before);
        let original = network::configuration_fingerprint(&world).unwrap();
        let raw = network::configuration_settings(&world).unwrap();
        dispatch(
            &mut world,
            json!({"op":"configure","patch":{"sequence":9999,"timestamp":"1800000050"}}),
            vec![],
        )
        .unwrap();
        assert_eq!(
            network::configuration_fingerprint(&world).unwrap(),
            original
        );
        assert_eq!(
            network::configuration_settings(&world).unwrap(),
            raw,
            "local time/growth must not resample the fixed initial pricing window"
        );
        world.config.base_reserve += 1;
        assert_ne!(
            network::configuration_fingerprint(&world).unwrap(),
            original,
            "reserve context is part of actual execution identity"
        );
    }
}

#[test]
fn installation_rejects_nonempty_or_invalid_inputs_atomically() {
    let (mut occupied, mut req, blobs) = request(false);
    req["op"] = json!("network_settings_install");
    reject(
        &mut occupied,
        req.clone(),
        blobs.clone(),
        "SETTINGS_INSTALL_REQUIRES_EMPTY_WORLD",
    );
    let mut used = World::default();
    used.config.counter = 1;
    reject(
        &mut used,
        req.clone(),
        blobs.clone(),
        "SETTINGS_INSTALL_REQUIRES_EMPTY_WORLD",
    );
    let mut orphan = World::default();
    orphan.ttl_entries.insert(vec![1], vec![2]);
    reject(
        &mut orphan,
        req.clone(),
        blobs.clone(),
        "SETTINGS_INSTALL_REQUIRES_EMPTY_WORLD",
    );
    assert_eq!(orphan.ttl_entries.get(&vec![1]), Some(&vec![2]));
    for field in ["baseFee", "baseReserve"] {
        let mut bad = req.clone();
        bad["context"][field] = json!(0);
        reject(
            &mut World::default(),
            bad,
            blobs.clone(),
            "INVALID_SETTINGS_CONTEXT",
        );
    }
    let mut bad = req.clone();
    bad["settings"].as_array_mut().unwrap().pop();
    reject(
        &mut World::default(),
        bad,
        blobs.clone(),
        "INVALID_SETTINGS_BLOB_OWNERSHIP",
    );
    let mut bad = req;
    bad["context"]["protocol"] = json!(PROFILE.1 + 1);
    reject(
        &mut World::default(),
        bad,
        blobs,
        "INCOMPATIBLE_NETWORK_SETTINGS_PROTOCOL",
    );
}

#[test]
fn installed_complete_settings_snapshot_restore_is_exact_and_keeps_worlds_independent() {
    let (_, mut req, blobs) = request(false);
    req["op"] = json!("network_settings_install");
    let mut world = World::default();
    dispatch(&mut world, req, blobs).unwrap();
    let identity = network::configuration_fingerprint(&world).unwrap();
    let (meta, data) = export(&world).unwrap();
    assert_eq!(meta["networkConfiguration"]["preparedSettings"], true);
    let mut other = World::default();
    snapshot_import(&mut other, meta.clone(), data.clone()).unwrap();
    assert_eq!(fingerprint(&other), fingerprint(&world));
    assert_eq!(
        network::configuration_fingerprint(&other).unwrap(),
        identity
    );
    other.config.base_reserve += 1;
    assert_ne!(
        network::configuration_fingerprint(&other).unwrap(),
        identity
    );
    assert_eq!(
        network::configuration_fingerprint(&world).unwrap(),
        identity
    );
    for invalid in [json!(false), json!("true"), json!(null)] {
        let mut bad = meta.clone();
        bad["networkConfiguration"]["preparedSettings"] = invalid;
        let before = fingerprint(&other);
        assert!(snapshot_import(&mut other, bad, data.clone()).is_err());
        assert_eq!(fingerprint(&other), before);
    }
    let mut missing = meta;
    missing["networkConfiguration"]["settings"]
        .as_array_mut()
        .unwrap()
        .pop();
    let before = fingerprint(&other);
    assert!(snapshot_import(&mut other, missing, data)
        .unwrap_err()
        .contains("INCOMPLETE_NETWORK_CONFIGURATION"));
    assert_eq!(fingerprint(&other), before);
    assert_eq!(metadata()["networkSettingsInstallation"], "empty-world-v1");
}

#[test]
fn native_preparation_preserves_exact_complete_bytes_and_explicit_record_origin_without_installing()
{
    for full in [false, true] {
        let (mut world, req, blobs) = request(full);
        let original_request = req.clone();
        let context = req["context"].clone();
        let (meta, output) = prepare(&mut world, req, blobs.clone());
        let row = &meta["preparedSettings"];
        assert_eq!(row["schema"], 1);
        assert_eq!(row["context"], context);
        assert_eq!(row["pricingWindow"], "fixed-input");
        let id = row["fingerprint"].as_str().unwrap();
        assert_eq!(id.len(), 64);
        assert!(id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
        assert_eq!(
            row["ledgerMetadata"],
            if full { "captured" } else { "fixture" }
        );
        let refs = row["settings"].as_array().unwrap();
        assert_eq!(refs.len(), 19);
        let mut actual = refs
            .iter()
            .map(|n| output[n.as_u64().unwrap() as usize].clone())
            .collect::<Vec<_>>();
        let mut original = blobs[..19].to_vec();
        actual.sort();
        original.sort();
        assert_eq!(actual, original);
        let entries = row["ledgerEntries"].as_array().unwrap();
        assert_eq!(entries.len(), 19);
        let mut actual_records = entries
            .iter()
            .map(|n| output[n.as_u64().unwrap() as usize].clone())
            .collect::<Vec<_>>();
        if full {
            let mut expected = blobs[19..].to_vec();
            actual_records.sort();
            expected.sort();
            assert_eq!(actual_records, expected);
        } else {
            for bytes in actual_records {
                let entry: LedgerEntry = read(&bytes).unwrap();
                assert_eq!(entry.last_modified_ledger_seq, world.config.sequence);
                assert_eq!(entry.ext, LedgerEntryExt::V0);
                assert!(matches!(entry.data, LedgerEntryData::ConfigSetting(_)));
            }
        }
        for field in ["cpuCostParams", "memoryCostParams"] {
            let bytes = &output[row["parameters"][field].as_u64().unwrap() as usize];
            let costs: ContractCostParams = read(bytes).unwrap();
            assert_eq!(costs.len(), ContractCostType::Bn254G1Msm as usize + 1);
        }
        assert_eq!(
            metadata()["networkSettingsPreparation"],
            "complete-stored-v1"
        );
        // Optional durable interop evidence; every assertion above runs with
        // or without recording. This never substitutes a packet/test backend.
        if let Ok(directory) = std::env::var("COLIBRI_PREPARED_SETTINGS_FRAME_DIR") {
            let (framed_meta, framed_blobs) =
                parse_packet(&crate::packet(meta.clone(), output.clone())).unwrap();
            let path = format!(
                "{directory}/native-prepared-p{}-{}.json",
                PROFILE.1,
                if full { "full" } else { "values" }
            );
            std::fs::write(path, serde_json::to_vec(&json!({"schema":1,"protocol":PROFILE.1,"sequence":world.config.sequence,
                "request":original_request,"inputBlobs":blobs,"responseMeta":framed_meta,"responseBlobs":framed_blobs})).unwrap()).unwrap();
        }
    }
}

#[test]
fn prepared_identity_is_canonical_and_binds_profile_network_prices_and_entire_window() {
    let (mut world, req, blobs) = request(false);
    let baseline = prepare(&mut world, req.clone(), blobs.clone()).0["preparedSettings"]
        ["fingerprint"]
        .clone();
    let mut reordered = req.clone();
    reordered["settings"].as_array_mut().unwrap().reverse();
    reordered["provenance"] = json!({"label":"same values from another descriptive source","source":"untrusted metadata","ledger":1});
    world.config.sequence += 10;
    world.config.timestamp = "1800000000".into();
    world.config.counter += 1;
    assert_eq!(prepare(&mut world, reordered, blobs.clone()).0["preparedSettings"]["fingerprint"], baseline, "input ordering, source labels and unrelated local world state do not change pricing identity");
    let (_, full, full_blobs) = request(true);
    assert_eq!(
        prepare(&mut world, full, full_blobs).0["preparedSettings"]["fingerprint"],
        baseline,
        "full-entry metadata does not change the same execution parameters"
    );
    for field in ["networkId", "baseFee", "baseReserve"] {
        let mut changed = req.clone();
        changed["context"][field] = if field == "networkId" {
            json!(vec![20; 32])
        } else {
            json!(101)
        };
        assert_ne!(
            prepare(&mut world, changed, blobs.clone()).0["preparedSettings"]["fingerprint"],
            baseline,
            "context {field} is bound"
        );
    }
    let mut changed = blobs.clone();
    for bytes in &mut changed {
        let mut setting: ConfigSettingEntry = read(bytes).unwrap();
        if let ConfigSettingEntry::LiveSorobanStateSizeWindow(window) = &mut setting {
            let mut values = window.to_vec();
            assert!(!values.is_empty());
            values[0] += 1;
            *window = values.try_into().unwrap();
            *bytes = xdr(&setting).unwrap();
        }
    }
    assert_ne!(
        prepare(&mut world, req, changed).0["preparedSettings"]["fingerprint"],
        baseline,
        "actual initial window is included, never silently zeroed"
    );
}

#[test]
fn preparation_rejects_missing_mixed_unknown_and_noncanonical_context_fields_atomically() {
    let (mut world, req, blobs) = request(false);
    for field in ["rpcUrl", "source", "values", "unrecognized"] {
        let mut bad = req.clone();
        bad[field] = json!("mixed acquisition");
        reject(
            &mut world,
            bad,
            blobs.clone(),
            "UNKNOWN_PREPARED_SETTINGS_FIELD",
        );
    }
    for field in ["protocol", "networkId", "baseFee", "baseReserve"] {
        let mut bad = req.clone();
        bad["context"].as_object_mut().unwrap().remove(field);
        reject(&mut world, bad, blobs.clone(), "INVALID_SETTINGS_CONTEXT");
    }
    let mut bad = req.clone();
    bad["context"]["rpcUrl"] = json!("mixed input");
    reject(&mut world, bad, blobs.clone(), "INVALID_SETTINGS_CONTEXT");
    for field in ["baseFee", "baseReserve"] {
        for value in [
            json!(0),
            json!(-1),
            json!(1.5),
            json!(4_294_967_296u64),
            json!("100"),
            Value::Null,
        ] {
            let mut bad = req.clone();
            bad["context"][field] = value;
            reject(&mut world, bad, blobs.clone(), "INVALID_SETTINGS_CONTEXT");
        }
        for value in [1, u32::MAX] {
            let mut good = req.clone();
            good["context"][field] = json!(value);
            prepare(&mut world, good, blobs.clone());
        }
    }
    for value in [
        json!(vec![0; 31]),
        json!(vec![0; 33]),
        json!(vec![256; 32]),
        json!("not raw bytes"),
    ] {
        let mut bad = req.clone();
        bad["context"]["networkId"] = value;
        reject(&mut world, bad, blobs.clone(), "INVALID_SETTINGS_CONTEXT");
    }
    let mut bad = req;
    bad["context"]["protocol"] = json!(if PROFILE.1 == 28 { 29 } else { 28 });
    reject(
        &mut world,
        bad,
        blobs,
        "INCOMPATIBLE_NETWORK_SETTINGS_PROTOCOL",
    );
}

#[test]
fn preparation_reuses_semantic_rejections_and_requires_exact_blob_ownership_and_metadata() {
    let (mut world, req, blobs) = request(false);
    let mut extra = blobs.clone();
    extra.push(vec![255]);
    reject(
        &mut world,
        req.clone(),
        extra,
        "INVALID_SETTINGS_BLOB_OWNERSHIP",
    );
    let mut alias = req.clone();
    alias["settings"][18] = json!(0);
    reject(
        &mut world,
        alias,
        blobs.clone(),
        "INVALID_SETTINGS_BLOB_OWNERSHIP",
    );
    let mut outside = req.clone();
    outside["settings"][18] = json!(19);
    reject(&mut world, outside, blobs.clone(), "missing blob 19");
    let mut missing = req.clone();
    missing["settings"].as_array_mut().unwrap().pop();
    reject(
        &mut world,
        missing,
        blobs[..18].to_vec(),
        "INCOMPLETE_NETWORK_CONFIGURATION",
    );
    let mut duplicate = blobs.clone();
    duplicate[18] = duplicate[0].clone();
    reject(
        &mut world,
        req.clone(),
        duplicate,
        "duplicate complete configuration",
    );
    let mut bad_settings = blobs.clone();
    for bytes in &mut bad_settings {
        let mut setting: ConfigSettingEntry = read(bytes).unwrap();
        if let ConfigSettingEntry::ContractMaxSizeBytes(n) = &mut setting {
            *n = 1;
            *bytes = xdr(&setting).unwrap();
        }
    }
    reject(
        &mut world,
        req.clone(),
        bad_settings,
        "INVALID_NETWORK_CONFIGURATION",
    );
    let mut bad_provenance = req.clone();
    bad_provenance["provenance"]["unexpected"] = json!(true);
    reject(
        &mut world,
        bad_provenance,
        blobs.clone(),
        "invalid configuration provenance",
    );
    let (_, full, mut full_blobs) = request(true);
    full_blobs[19] = full_blobs[20].clone();
    reject(
        &mut world,
        full,
        full_blobs,
        "duplicate configuration ledger entry",
    );
}

#[test]
fn complete_binary_request_boundary_consumes_validated_framing_and_keeps_unknown_fields_strict() {
    for full in [false, true] {
        let (mut world, req, blobs) = request(full);
        let (meta, output) = prepare(&mut world, req.clone(), blobs.clone());
        let expected = crate::packet(meta, output);
        assert_eq!(
            parse_packet(&crate::request(&crate::packet(
                json!({"op":"init"}),
                vec![]
            )))
            .unwrap()
            .0["ok"],
            true
        );
        assert_eq!(
            parse_packet(&crate::request(&crate::packet(
                json!({"op":"configure","patch":{"sequence":world.config.sequence}}),
                vec![]
            )))
            .unwrap()
            .0["ok"],
            true
        );
        let before = crate::request(&crate::packet(json!({"op":"export"}), vec![]));
        let encoded = crate::packet(req.clone(), blobs.clone());
        let actual = crate::request(&encoded);
        assert_eq!(
            actual, expected,
            "full native ABI, exact semantic metadata plus validated transport framing"
        );
        assert_eq!(
            crate::request(&crate::packet(json!({"op":"export"}), vec![])),
            before
        );
        let mut unknown = req;
        unknown["rpcUrl"] = json!("forbidden mixed acquisition field");
        let reply = crate::request(&crate::packet(unknown, blobs));
        let (error, _) = parse_packet(&reply).unwrap();
        assert_eq!(error["ok"], false);
        assert!(error["error"]
            .as_str()
            .unwrap()
            .contains("UNKNOWN_PREPARED_SETTINGS_FIELD"));
        assert_eq!(
            crate::request(&crate::packet(json!({"op":"export"}), vec![])),
            before
        );
        let truncated = &encoded[..encoded.len() - 1];
        assert_eq!(
            parse_packet(&crate::request(truncated)).unwrap().0["ok"],
            false,
            "framing is still validated before stripping its metadata"
        );
        assert_eq!(
            crate::request(&crate::packet(json!({"op":"export"}), vec![])),
            before
        );
    }
    assert_eq!(
        parse_packet(&crate::request(&crate::packet(
            json!({"op":"init"}),
            vec![]
        )))
        .unwrap()
        .0["ok"],
        true
    );
}

#[test]
fn settings_install_rejects_archive_only_world_and_preserves_the_archived_witness() {
    let (_, mut req, blobs) = request(false);
    req["op"] = json!("network_settings_install");
    let (fixture, _) = fixture();
    let (key, (bytes, _)) = fixture
        .entries
        .iter()
        .find(|(key, _)| matches!(read::<LedgerKey>(key).unwrap(), LedgerKey::ContractCode(_)))
        .unwrap();
    let mut world = World::default();
    world.config.sequence = 201;
    world.archive.insert(
        key.clone(),
        ArchivedEntry {
            entry: bytes.clone(),
            live_until: 200,
            archived_at: 201,
        },
    );
    assert!(world.entries.is_empty() && world.ttl_entries.is_empty());
    reject(
        &mut world,
        req,
        blobs,
        "SETTINGS_INSTALL_REQUIRES_EMPTY_WORLD",
    );
    assert_eq!(world.archive[key].entry, *bytes);
    assert_eq!(world.archive[key].live_until, 200);
}

#[test]
fn settings_install_preserves_matching_classic_queue_and_rejects_changed_network_atomically() {
    for matching in [false, true] {
        let (_, mut req, blobs) = request(false);
        req["op"] = json!("network_settings_install");
        let mut world = World::default();
        world.config.network = vec![19; 32];
        let profile = json!({"kind":"classic-generic-v1","core_revision":"a9d72b0cac3a89ebbcf926af449ac73089e0f8f7",
            "protocol":PROFILE.1,"network_id":world.config.network,"maximum_operations":2,
            "pending_depth":4,"ban_depth":10});
        dispatch(
            &mut world,
            json!({"op":"pending_queue_configure","profile":profile}),
            vec![],
        )
        .unwrap();
        let queue = dispatch(&mut world, json!({"op":"pending_queue_inspect"}), vec![]).unwrap();
        if matching {
            dispatch(&mut world, req, blobs).unwrap();
            assert!(world.captured.as_ref().unwrap().prepared);
            assert_eq!(
                dispatch(&mut world, json!({"op":"pending_queue_inspect"}), vec![]).unwrap(),
                queue
            );
            assert!(world.config.envelope_auth == EnvelopeAuthPolicy::Enforce);
            assert!(world.config.contract_auth == ContractAuthPolicy::Enforce);
        } else {
            req["context"]["networkId"] = json!(vec![20; 32]);
            reject(
                &mut world,
                req,
                blobs,
                "incompatible or invalid native queue profile",
            );
        }
    }
}
