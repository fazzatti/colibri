use super::*;

fn encoded(world: &World) -> Vec<u8> {
    let (meta, blobs) = export(world).unwrap();
    bounded_packet(meta, blobs).unwrap()
}

#[test]
fn local_defaults_are_domain_separated_and_manual_inputs_are_preserved() {
    let mut first = Config::default();
    initialize(&mut first);
    let context = first.classic_planning_context.as_ref().unwrap();
    assert_ne!(context.previous_hash, [0; 32]);
    assert_eq!(context.maximum_bytes, 2 * 1024 * 1024);
    assert_eq!(
        serde_json::to_value(first.planning_origin).unwrap(),
        "local-fixture-v1"
    );
    let previous_hash = context.previous_hash;
    let expected = serde_json::to_value(&first).unwrap();
    initialize(&mut first);
    assert_eq!(serde_json::to_value(&first).unwrap(), expected);
    let mut second = Config::default();
    initialize(&mut second);
    assert_eq!(serde_json::to_value(&second).unwrap(), expected);
    for change in 0..3 {
        let mut altered = Config::default();
        match change {
            0 => altered.network[0] ^= 1,
            1 => altered.seed[0] ^= 1,
            _ => altered.sequence += 1,
        }
        initialize(&mut altered);
        assert_ne!(
            altered.classic_planning_context.unwrap().previous_hash,
            previous_hash
        );
    }
    // Both full and partial manual contexts are explicit caller choices; no
    // silently invented companion policy or overwritten captured header.
    for keep_classic in [false, true] {
        let mut manual = first.clone();
        manual.planning_origin = None;
        if keep_classic {
            manual.parallel_planning_context = None;
        } else {
            manual.classic_planning_context = None;
        }
        let before = serde_json::to_value(&manual).unwrap();
        initialize(&mut manual);
        assert_eq!(serde_json::to_value(&manual).unwrap(), before);
    }
}

#[test]
fn local_origin_requires_both_native_contexts_and_cannot_be_configured() {
    let world = network::default_world(Config::default()).unwrap();
    for missing in 0..2 {
        let mut invalid = world.config.clone();
        if missing == 0 {
            invalid.classic_planning_context = None;
        } else {
            invalid.parallel_planning_context = None;
        }
        assert_eq!(
            validate(&invalid).unwrap_err(),
            "incomplete local planner context"
        );
        let mut changed = World {
            config: invalid,
            ..World::default()
        };
        let before = encoded(&changed);
        assert!(closed(&mut changed, &[9; 32]).is_err());
        assert_eq!(encoded(&changed), before);
    }
    let mut config = world.config.clone();
    assert_eq!(
        reconfigure(
            &world.config,
            &mut config,
            &json!({"planning_origin":"local-fixture-v1"})
        )
        .unwrap_err(),
        "planner origin is native-owned"
    );
    let mut changed = world.clone();
    let before = encoded(&changed);
    assert!(dispatch(
        &mut changed,
        json!({"op":"configure","patch":{"planning_origin":null}}),
        vec![]
    )
    .is_err());
    assert_eq!(encoded(&changed), before);
    let mut invalid = world.config.clone();
    invalid.classic_planning_context = None;
    let old = invalid.clone();
    invalid.sequence += 1;
    assert_eq!(
        reconfigure(&old, &mut invalid, &json!({"sequence":101})).unwrap_err(),
        "missing local planner context"
    );
}

#[test]
fn local_clock_domain_changes_reanchor_but_manual_headers_remain_explicit() {
    let world = network::default_world(Config::default()).unwrap();
    let original = world
        .config
        .classic_planning_context
        .as_ref()
        .unwrap()
        .previous_hash;
    for patch in [
        json!({"sequence":101}),
        json!({"timestamp":"1700000001"}),
        json!({"network":vec![8u8;32]}),
        json!({"seed":vec![9u8;32]}),
    ] {
        let mut changed = world.clone();
        dispatch(
            &mut changed,
            json!({"op":"configure","patch":patch}),
            vec![],
        )
        .unwrap();
        let context = changed.config.classic_planning_context.as_ref().unwrap();
        assert_eq!(context.ledger_sequence, changed.config.sequence);
        assert_eq!(context.maximum_operations, 1000);
        assert_ne!(context.previous_hash, original);
    }
    let mut counter_only = world.clone();
    dispatch(
        &mut counter_only,
        json!({"op":"configure","patch":{"counter":"12"}}),
        vec![],
    )
    .unwrap();
    assert_eq!(
        counter_only
            .config
            .classic_planning_context
            .as_ref()
            .unwrap()
            .previous_hash,
        original
    );
    for field in ["classic_planning_context", "parallel_planning_context"] {
        let mut manual = world.clone();
        let mut patch = serde_json::Map::new();
        patch.insert(field.into(), Value::Null);
        dispatch(&mut manual, json!({"op":"configure","patch":patch}), vec![]).unwrap();
        assert!(manual.config.planning_origin.is_none());
        let before = encoded(&manual);
        closed(&mut manual, &[9; 32]).unwrap();
        assert_eq!(encoded(&manual), before);
    }
}

#[test]
fn local_closed_commitment_binds_state_and_set_and_survives_snapshot_replay() {
    let world = network::default_world(Config::default()).unwrap();
    let mut first = world.clone();
    let mut second = world.clone();
    first.config.sequence += 1;
    second.config.sequence += 1;
    closed(&mut first, &[1; 32]).unwrap();
    closed(&mut second, &[2; 32]).unwrap();
    assert_ne!(
        first
            .config
            .classic_planning_context
            .as_ref()
            .unwrap()
            .previous_hash,
        second
            .config
            .classic_planning_context
            .as_ref()
            .unwrap()
            .previous_hash
    );
    let (mut meta, blobs) = export(&first).unwrap();
    meta["op"] = json!("import");
    let mut restored = World::default();
    dispatch(&mut restored, meta, blobs).unwrap();
    assert_eq!(encoded(&restored), encoded(&first));
    first.config.sequence += 1;
    restored.config.sequence += 1;
    closed(&mut first, &[3; 32]).unwrap();
    closed(&mut restored, &[3; 32]).unwrap();
    assert_eq!(encoded(&restored), encoded(&first));
    let mut changed_state = world.clone();
    changed_state.config.base_reserve += 1;
    closed(&mut changed_state, &[1; 32]).unwrap();
    let mut unchanged_state = world.clone();
    closed(&mut unchanged_state, &[1; 32]).unwrap();
    assert_ne!(
        changed_state
            .config
            .classic_planning_context
            .unwrap()
            .previous_hash,
        unchanged_state
            .config
            .classic_planning_context
            .unwrap()
            .previous_hash
    );
}
