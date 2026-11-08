//! Explicit execution tests are not Core resource-parity comparisons.
use super::*;

fn set(world: &mut World, limits: Value) -> R<(Value, Vec<Vec<u8>>)> {
    dispatch(
        world,
        json!({"op":"execution_budget_set","override":limits}),
        vec![],
    )
}

#[test]
fn execution_override_is_explicit_preserves_canonical_inputs_and_restores_exact_identity() {
    let mut world = network::default_world(Config::default()).unwrap();
    let original = fingerprint(&world);
    let canonical = network_config(&world).unwrap();
    let original_settings = world.captured.as_ref().unwrap().settings.clone();
    let strict = configuration_fingerprint(&world).unwrap();
    let view = dispatch(&mut world, json!({"op":"execution_budget_get"}), vec![])
        .unwrap()
        .0;
    assert!(view["executionBudget"]["override"].is_null());
    assert_eq!(
        view["executionBudget"]["effective"]["cpuInstructions"],
        canonical.tx_max_instructions
    );
    assert_eq!(
        view["executionBudget"]["effective"]["memoryBytes"],
        canonical.tx_memory_limit
    );

    let overridden = set(&mut world, json!({"cpuInstructions":0,"memoryBytes":1}))
        .unwrap()
        .0;
    assert_eq!(
        overridden["executionBudget"]["override"],
        json!({"cpuInstructions":0,"memoryBytes":1})
    );
    assert_ne!(configuration_fingerprint(&world).unwrap(), strict);
    assert_eq!(
        crate::execution_budget::config(&world)
            .unwrap()
            .tx_max_instructions,
        0
    );
    assert_eq!(
        network_config(&world).unwrap().tx_max_instructions,
        canonical.tx_max_instructions
    );
    assert_eq!(
        network_config(&world).unwrap().tx_memory_limit,
        canonical.tx_memory_limit
    );
    assert_eq!(world.captured.as_ref().unwrap().settings, original_settings);
    assert!(world.config.envelope_auth == EnvelopeAuthPolicy::Enforce);
    assert!(world.config.contract_auth == ContractAuthPolicy::Enforce);

    set(&mut world, Value::Null).unwrap();
    assert_eq!(configuration_fingerprint(&world).unwrap(), strict);
    assert_eq!(fingerprint(&world), original);
}

#[test]
fn invalid_execution_overrides_fail_atomically_without_partial_or_auth_changes() {
    let mut world = network::default_world(Config::default()).unwrap();
    set(&mut world, json!({"cpuInstructions":45,"memoryBytes":67})).unwrap();
    let before = fingerprint(&world);
    for invalid in [
        json!({}),
        json!({"cpuInstructions":1}),
        json!({"cpuInstructions":-1,"memoryBytes":1}),
        json!({"cpuInstructions":1.5,"memoryBytes":1}),
        json!({"cpuInstructions":9007199254740992u64,"memoryBytes":1}),
        json!({"cpuInstructions":1,"memoryBytes":4294967296u64}),
        json!({"cpuInstructions":1,"memoryBytes":-1}),
        json!({"cpuInstructions":1,"memoryBytes":1,"contract_auth":"bypass"}),
        json!(false),
    ] {
        assert!(set(&mut world, invalid).is_err());
        assert_eq!(fingerprint(&world), before);
    }
    for (request, blobs) in [
        (json!({"op":"execution_budget_set"}), vec![]),
        (
            json!({"op":"execution_budget_set","override":null,"signatureValid":true}),
            vec![],
        ),
        (json!({"op":"execution_budget_get","override":null}), vec![]),
        (
            json!({"op":"execution_budget_set","override":null}),
            vec![vec![1]],
        ),
    ] {
        assert_eq!(
            dispatch(&mut world, request, blobs).unwrap_err(),
            "INVALID_EXECUTION_BUDGET_REQUEST"
        );
        assert_eq!(fingerprint(&world), before);
    }
}

#[test]
fn explicit_cpu_and_memory_failures_execute_real_wasm_and_rollback_without_losing_limits() {
    let (mut world, address) = fixture();
    world.captured = network::default_world(world.config.clone())
        .unwrap()
        .captured;
    let settings = world.captured.as_ref().unwrap().settings.clone();
    let cpu = network_config(&world).unwrap().tx_max_instructions;
    let memory = network_config(&world).unwrap().tx_memory_limit;
    for limits in [
        json!({"cpuInstructions":0,"memoryBytes":memory}),
        json!({"cpuInstructions":cpu,"memoryBytes":0}),
    ] {
        set(&mut world, limits).unwrap();
        let before = fingerprint(&world);
        let failed = invoke(
            &mut world,
            contract_call(&address, "put", vec![ScVal::U32(83)]),
            "invoke",
        );
        assert_eq!(failed.0["success"], false, "{}", failed.0);
        assert!(
            failed.0["error"]
                .as_str()
                .unwrap()
                .contains("ExceededLimit"),
            "{}",
            failed.0
        );
        assert_eq!(failed.0["settlement"], json!({"kind":"none"}));
        assert_eq!(fingerprint(&world), before);
        assert_eq!(world.captured.as_ref().unwrap().settings, settings);
        set(&mut world, Value::Null).unwrap();
    }
    let applied = invoke(
        &mut world,
        contract_call(&address, "put", vec![ScVal::U32(97)]),
        "invoke",
    );
    assert_eq!(applied.0["success"], true, "{}", applied.0);
    assert_eq!(
        result_value(&invoke(
            &mut world,
            contract_call(&address, "get", vec![]),
            "invoke"
        )),
        ScVal::U32(97)
    );
}

#[test]
fn execution_override_snapshot_roundtrip_and_independent_worlds_preserve_isolation() {
    let mut world = network::default_world(Config::default()).unwrap();
    let other = network::default_world(Config::default()).unwrap();
    let original_other = fingerprint(&other);
    set(&mut world, json!({"cpuInstructions":13,"memoryBytes":17})).unwrap();
    let before = fingerprint(&world);
    let (mut request, blobs) = export(&world).unwrap();
    assert_eq!(
        request["executionBudgetOverride"],
        json!({"cpuInstructions":13,"memoryBytes":17})
    );
    request["op"] = json!("import");
    let mut fork = World::default();
    dispatch(&mut fork, request.clone(), blobs.clone()).unwrap();
    assert_eq!(fingerprint(&fork), before);
    request["executionBudgetOverride"]["memoryBytes"] = json!(-1);
    assert_eq!(
        dispatch(&mut fork, request, blobs).unwrap_err(),
        "INVALID_EXECUTION_BUDGET_OVERRIDE"
    );
    assert_eq!(fingerprint(&fork), before);
    set(&mut fork, Value::Null).unwrap();
    assert_ne!(fingerprint(&fork), before);
    assert_eq!(fingerprint(&world), before);
    assert_eq!(fingerprint(&other), original_other);
}

#[test]
fn budget_packet_rejects_wrong_operation_and_disguised_missing_override_atomically() {
    let mut world = network::default_world(Config::default()).unwrap();
    let before = fingerprint(&world);
    for request in [
        Value::Null,
        json!([]),
        json!({"op":"wrong"}),
        json!({"op":"execution_budget_set","unrecognized":null}),
    ] {
        assert_eq!(
            crate::execution_budget::packet(&mut world, &request, &[]).unwrap_err(),
            "INVALID_EXECUTION_BUDGET_REQUEST"
        );
        assert_eq!(fingerprint(&world), before);
    }
}

#[test]
fn budget_change_preserves_classic_queue_and_rejects_soroban_identity_changes_atomically() {
    for soroban in [false, true] {
        let mut world = network::default_world(Config::default()).unwrap();
        let profile = if soroban {
            json!({"kind":"soroban-generic-logical-v5","core_revision":"a9d72b0cac3a89ebbcf926af449ac73089e0f8f7",
                "protocol":PROFILE.1,"network_id":world.config.network,"pool_ledger_multiplier":1,
                "pending_depth":4,"ban_depth":10,
                "tie_context":{"pointer_bits":64,"seed":"0","allocations":[]}})
        } else {
            json!({"kind":"classic-generic-v1","core_revision":"a9d72b0cac3a89ebbcf926af449ac73089e0f8f7",
                "protocol":PROFILE.1,"network_id":world.config.network,"maximum_operations":2,
                "pending_depth":4,"ban_depth":10})
        };
        dispatch(
            &mut world,
            json!({"op":"pending_queue_configure","profile":profile}),
            vec![],
        )
        .unwrap();
        let before = fingerprint(&world);
        let settings = world.captured.as_ref().unwrap().settings.clone();
        let queue = dispatch(&mut world, json!({"op":"pending_queue_inspect"}), vec![]).unwrap();
        // Exercise an identity-preserving mutation before the changed-identity control.
        set(&mut world, Value::Null).unwrap();
        assert_eq!(fingerprint(&world), before);
        let result = set(&mut world, json!({"cpuInstructions":1,"memoryBytes":1}));
        if soroban {
            assert_eq!(
                result.unwrap_err(),
                "UNQUALIFIED_NATIVE_SOROBAN_QUEUE_REBUILD: resource configuration changed"
            );
            assert_eq!(fingerprint(&world), before);
        } else {
            result.unwrap();
            assert_eq!(
                dispatch(&mut world, json!({"op":"pending_queue_inspect"}), vec![]).unwrap(),
                queue
            );
            set(&mut world, Value::Null).unwrap();
            assert_eq!(fingerprint(&world), before);
        }
        assert_eq!(world.captured.as_ref().unwrap().settings, settings);
        assert!(world.config.envelope_auth == EnvelopeAuthPolicy::Enforce);
        assert!(world.config.contract_auth == ContractAuthPolicy::Enforce);
    }
}
