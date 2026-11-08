//! Original actual-Core live Soroban admission, not application/close proof.
use super::core_reference::decode;
use super::*;
fn fixture() -> Value {
    let bytes = include_bytes!("../../../fixtures/soroban-live-queue-core.json");
    assert_eq!(
        format!("{:x}", Sha256::digest(bytes)),
        "99469173bf6bf1bfb5e8dfe1f9f13371257412455c88f6dcb270b5718b0d184d"
    );
    let data: Value = serde_json::from_slice(bytes).unwrap();
    assert_eq!(data["coreRevision"], REVISION);
    data
}
fn row<'a>(data: &'a Value, name: &str) -> &'a Value {
    data["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["protocol"] == PROFILE.1 && r["name"] == name)
        .unwrap()
}
fn initial(data: &Value, row: &Value) -> World {
    let header: LedgerHeader = read(&decode(&row["initialHeaderHex"])).unwrap();
    let mut world = World::default();
    world.config.sequence = header.ledger_seq;
    world.config.timestamp = header.scp_value.close_time.0.to_string();
    world.config.base_fee = header.base_fee;
    world.config.base_reserve = header.base_reserve;
    world.config.network = Sha256::digest(data["network"].as_str().unwrap().as_bytes()).to_vec();
    for (key, value) in row["accountKeys"]
        .as_array()
        .unwrap()
        .iter()
        .zip(row["accountsBefore"].as_array().unwrap())
    {
        let key = decode(key);
        let value = decode(value);
        validate_entry(&read(&key).unwrap(), &read(&value).unwrap(), None).unwrap();
        assert!(world.entries.insert(key, (value, None)).is_none());
    }
    let settings = row["configuration"].as_array().unwrap();
    assert_eq!(settings.len(), 15);
    world.captured = Some(
        network::capture(
            json!({"label":"actual Core live Soroban queue","ledger":header.ledger_seq}),
            settings.iter().map(|s| decode(&s["settingHex"])).collect(),
            Some(settings.iter().map(|s| decode(&s["entryHex"])).collect()),
            header.ledger_seq,
        )
        .unwrap(),
    );
    let profile = json!({"kind":"soroban-generic-logical-v5","core_revision":REVISION,"protocol":PROFILE.1,"network_id":world.config.network,
        "pool_ledger_multiplier":row["nodePoolLedgerMultiplier"],"pending_depth":4,"ban_depth":10,"tie_context":{"pointer_bits":64,"seed":"0","allocations":[]}});
    dispatch(
        &mut world,
        json!({"op":"pending_queue_configure","profile":profile}),
        vec![],
    )
    .unwrap();
    world
}
fn submit(world: &mut World, step: &Value) -> (Value, Vec<Vec<u8>>) {
    dispatch(
        world,
        json!({"op":"pending_queue_submit"}),
        vec![decode(&step["envelopeHex"])],
    )
    .unwrap()
}
fn compare(name: &str) {
    let data = fixture();
    let row = row(&data, name);
    let mut world = initial(&data, row);
    let ledger = world.entries.clone();
    let config = serde_json::to_value(&world.config).unwrap();
    for step in row["steps"].as_array().unwrap() {
        let actual = submit(&mut world, step);
        let label = step["label"].as_str().unwrap();
        assert_eq!(actual.0["status"], step["status"], "{name}/{label}");
        assert_eq!(
            actual.1[index(&actual.0, "hash").unwrap()],
            decode(&step["publicHash"])
        );
        if step["status"] == "ERROR" {
            assert_eq!(
                actual.1[index(&actual.0, "transactionResult").unwrap()],
                decode(&step["resultHex"]),
                "{name}/{label} exact error/quote"
            );
        }
        assert_eq!(world.entries, ledger);
        assert_eq!(serde_json::to_value(&world.config).unwrap(), config);
        for (key, expected) in row["accountKeys"]
            .as_array()
            .unwrap()
            .iter()
            .zip(step["accountsAfter"].as_array().unwrap())
        {
            assert_eq!(world.entries[&decode(key)].0, decode(expected));
        }
        let q = world.pending_queue.as_ref().unwrap();
        if label == "replace-and-evict-other-source" {
            let LedgerKey::Account(key) =
                read::<LedgerKey>(&decode(&row["accountKeys"][2])).unwrap()
            else {
                unreachable!()
            };
            assert_eq!(q.records.len(), 1);
            assert_eq!(q.full_fees(&key.account_id).unwrap(), 1_004_000);
            assert_eq!(q.used_resources().unwrap()[0], 2);
        }
        if label == "evict-wrapper-releases-payer" {
            let LedgerKey::Account(key) =
                read::<LedgerKey>(&decode(&row["accountKeys"][2])).unwrap()
            else {
                unreachable!()
            };
            assert_eq!(q.full_fees(&key.account_id).unwrap(), 0);
            assert_eq!(q.records.len(), 1);
        }
        let (mut meta, blobs) = export(&world).unwrap();
        assert_eq!(meta["pendingQueue"]["version"], 5);
        let mut fork = World::default();
        meta["op"] = json!("import");
        dispatch(&mut fork, meta, blobs).unwrap();
        assert_eq!(snapshot(&world), snapshot(&fork));
    }
    println!(
        "SOROBAN_QUEUE_VERIFIED profile={} case={name} admissions={}",
        PROFILE.1,
        row["steps"].as_array().unwrap().len()
    );
}
#[test]
fn core_live_priority_resources_and_invalid_candidate_atomicity() {
    compare("resource-precedence-and-live-eviction");
}
#[test]
fn core_source_limiter_precedes_replacement_proof() {
    compare("own-source-limiter-precedes-proof");
}
#[test]
fn core_wrapper_resource_discount_and_payer_release() {
    compare("replacement-resource-discount-and-payer");
}

#[test]
fn soroban_snapshot_binds_resources_and_rejects_unqualified_reload_atomically() {
    let data = fixture();
    let row = row(&data, "resource-precedence-and-live-eviction");
    let mut world = initial(&data, row);
    submit(&mut world, &row["steps"][0]);
    let before = snapshot(&world);
    let (meta, blobs) = export(&world).unwrap();
    for (field, value) in [
        ("version", json!(4)),
        ("resourceConfiguration", json!("forged")),
        ("freeAllocations", json!([0])),
        ("allocationCursor", json!(2)),
    ] {
        let mut bad = meta.clone();
        bad["pendingQueue"][field] = value;
        bad["op"] = json!("import");
        assert!(dispatch(&mut world, bad, blobs.clone()).is_err());
        assert_eq!(snapshot(&world), before);
    }
    let mut settings = configuration_settings(&world).unwrap();
    for setting in &mut settings {
        if let ConfigSettingEntry::ContractExecutionLanes(value) = setting {
            value.ledger_max_tx_count += 1;
        }
    }
    let input = settings.iter().map(|s| xdr(s).unwrap()).collect();
    let error = dispatch(
        &mut world,
        json!({"op":"network_config_load","provenance":{"label":"changed explicit test settings"}}),
        input,
    )
    .unwrap_err();
    assert!(error.contains("REBUILD"));
    assert_eq!(snapshot(&world), before);
    let mut q = world.pending_queue.clone().unwrap();
    assert!(q
        .closed(&world, &[])
        .unwrap_err()
        .contains("SOROBAN_QUEUE_CLOSE"));
    assert_eq!(snapshot(&world), before);
}

#[test]
fn logical_soroban_fork_owns_independent_future_allocations_and_pool_guard() {
    let data = fixture();
    let row = row(&data, "resource-precedence-and-live-eviction");
    let mut world = initial(&data, row);
    let (mut meta, blobs) = export(&world).unwrap();
    meta["op"] = json!("import");
    let mut fork = World::default();
    dispatch(&mut fork, meta, blobs).unwrap();
    for step in row["steps"].as_array().unwrap() {
        assert_eq!(submit(&mut world, step), submit(&mut fork, step));
        assert_eq!(snapshot(&world), snapshot(&fork));
    }
    let before = snapshot(&world);
    let classic = create(&world, &SigningKey::from_bytes(&[41; 32]), &[90], 1000);
    assert!(dispatch(
        &mut world,
        json!({"op":"pending_queue_submit"}),
        vec![xdr(&classic).unwrap()]
    )
    .unwrap_err()
    .contains("POOL"));
    assert_eq!(snapshot(&world), before);
    assert!(world
        .pending_queue
        .as_ref()
        .unwrap()
        .configuration_identity
        .is_some());
}

#[test]
fn classic_node_multiplier_uses_core_double_rounding_above_exact_integer_range() {
    let (mut world, _) = setup(20);
    let mut profile = world.pending_queue.take().unwrap().profile;
    profile.kind = "classic-generic-logical-ledger-v4".into();
    profile.maximum_operations = None;
    profile.pool_ledger_multiplier = Some(u32::MAX);
    profile.tie_context = Some(TieContext {
        pointer_bits: 64,
        seed: "0".into(),
        allocations: vec![],
    });
    world
        .config
        .classic_planning_context
        .as_mut()
        .unwrap()
        .maximum_operations = 2_097_153;
    let exact = 2_097_153u64 * u64::from(u32::MAX);
    let core = (f64::from(2_097_153u32) * f64::from(u32::MAX)) as i64;
    assert_ne!(core as u64, exact);
    assert_eq!(profile.operation_limit(&world).unwrap(), core as u64);
    world
        .config
        .classic_planning_context
        .as_mut()
        .unwrap()
        .maximum_operations = u32::MAX;
    assert_eq!(profile.operation_limit(&world).unwrap(), i64::MAX as u64);
}

#[test]
fn original_soroban_admission_proof_requires_the_same_resource_configuration() {
    let data = fixture();
    let row = row(&data, "resource-precedence-and-live-eviction");
    let mut world = initial(&data, row);
    assert_eq!(submit(&mut world, &row["steps"][0]).0["status"], "PENDING");
    let queue = world.pending_queue.take().unwrap();
    let record = queue.records.values().next().unwrap();
    verify_admission(
        &world,
        &record.envelope,
        &record.submitted,
        &record.admission,
        &queue.profile,
        record.allocation,
    )
    .unwrap();
    let mut settings = configuration_settings(&world).unwrap();
    for setting in &mut settings {
        if let ConfigSettingEntry::ContractExecutionLanes(value) = setting {
            value.ledger_max_tx_count += 1;
        }
    }
    dispatch(
        &mut world,
        json!({"op":"network_config_load","provenance":{"label":"proof mismatch boundary"}}),
        settings.iter().map(|s| xdr(s).unwrap()).collect(),
    )
    .unwrap();
    let before = snapshot(&world);
    assert_eq!(
        verify_admission(
            &world,
            &record.envelope,
            &record.submitted,
            &record.admission,
            &queue.profile,
            record.allocation
        )
        .unwrap_err(),
        "Soroban admission configuration requires verified queue rebuild"
    );
    assert_eq!(snapshot(&world), before);
}
