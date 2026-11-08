//! Actual Core production comparator context, with no hash-order substitute.
use super::core_reference::decode;
use super::lifecycle_reference::{compare_row, initial_world};
use super::*;
fn data() -> Value {
    let bytes = include_bytes!("../../../fixtures/classic-queue-production-core.json");
    assert_eq!(
        format!("{:x}", Sha256::digest(bytes)),
        "6568dfade50ef3761ed7fc53676f6f3a99c9231dbbf573d5a2d49afd7ab599b5"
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
fn submit(world: &mut World, step: &Value) -> (Value, Vec<Vec<u8>>) {
    dispatch(
        world,
        json!({"op":"pending_queue_submit"}),
        vec![decode(&step["envelopeXdr"])],
    )
    .unwrap()
}
#[test]
fn core_production_pointer_xor_eviction() {
    let data = data();
    compare_row(
        "production-equal-rate-choice",
        row(&data, "production-equal-rate-choice"),
        data["network"].as_str().unwrap(),
    );
}
#[test]
fn core_unique_rate_floor_invalid_candidate_and_close_reset() {
    let data = data();
    compare_row(
        "unique-rate-floor-and-invalid-candidate",
        row(&data, "unique-rate-floor-and-invalid-candidate"),
        data["network"].as_str().unwrap(),
    );
}
#[test]
fn captured_priority_context_survives_restore_fork_and_invalid_proposals() {
    let data = data();
    let row = row(&data, "production-equal-rate-choice");
    let steps = row["steps"].as_array().unwrap();
    let mut world = initial_world(row, data["network"].as_str().unwrap());
    for step in &steps[..2] {
        assert_eq!(submit(&mut world, step).0["status"], "PENDING");
    }
    let before = snapshot(&world);
    let mut invalid: TransactionEnvelope = read(&decode(&steps[2]["envelopeXdr"])).unwrap();
    let TransactionEnvelope::Tx(tx) = &mut invalid else {
        unreachable!()
    };
    tx.signatures = VecM::default();
    let rejected = dispatch(
        &mut world,
        json!({"op":"pending_queue_submit"}),
        vec![xdr(&invalid).unwrap()],
    )
    .unwrap();
    assert_eq!(rejected.0["status"], "ERROR");
    assert!(matches!(
        result(&rejected).result,
        TransactionResultResult::TxBadAuth
    ));
    assert_eq!(
        snapshot(&world),
        before,
        "invalid candidate cannot consume allocation/evict/change bans or fees"
    );
    let (meta, blobs) = export(&world).unwrap();
    assert_eq!(meta["pendingQueue"]["version"], 2);
    assert_eq!(meta["pendingQueue"]["allocationCursor"], 2);
    let mut fork = World::default();
    let mut request = meta;
    request["op"] = json!("import");
    dispatch(&mut fork, request, blobs).unwrap();
    for step in &steps[2..] {
        let a = submit(&mut world, step);
        let b = submit(&mut fork, step);
        assert_eq!(a, b);
        assert_eq!(a.0["status"], step["submitted"]["status"]);
        assert_eq!(snapshot(&world), snapshot(&fork));
    }
    assert_eq!(world.pending_queue.as_ref().unwrap().allocation_cursor, 4);
    let mut future: TransactionEnvelope =
        read(&decode(&steps.last().unwrap()["envelopeXdr"])).unwrap();
    let TransactionEnvelope::Tx(tx) = &mut future else {
        unreachable!()
    };
    tx.tx.fee = 10000;
    let key = SigningKey::from_bytes(&[145; 32]);
    future = signed(&world, &key, future);
    let before = snapshot(&world);
    let error = dispatch(
        &mut world,
        json!({"op":"pending_queue_submit"}),
        vec![xdr(&future).unwrap()],
    )
    .unwrap_err();
    assert!(error.contains("allocation context exhausted"));
    assert_eq!(
        snapshot(&world),
        before,
        "exhausted observed context cannot silently use hash order or evict"
    );
}
#[test]
fn malformed_priority_snapshot_rejects_without_mutating_live_world() {
    let data = data();
    let row = row(&data, "production-equal-rate-choice");
    let mut world = initial_world(row, data["network"].as_str().unwrap());
    for step in &row["steps"].as_array().unwrap()[..2] {
        submit(&mut world, step);
    }
    let (meta, blobs) = export(&world).unwrap();
    let before = snapshot(&world);
    let mut bad = vec![];
    let mut request = meta.clone();
    request["pendingQueue"]["allocationCursor"] = json!(0);
    bad.push(request);
    let mut request = meta.clone();
    request["pendingQueue"]["version"] = json!(1);
    bad.push(request);
    let mut request = meta.clone();
    request["pendingQueue"]["records"][0]["allocation"] = json!(99);
    bad.push(request);
    let mut request = meta.clone();
    request["pendingQueue"]["profile"]["tie_context"]["seed"] = json!("18446744073709551616");
    bad.push(request);
    let mut request = meta.clone();
    let seed = decimal_u64(
        meta["pendingQueue"]["profile"]["tie_context"]["seed"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    request["pendingQueue"]["profile"]["tie_context"]["seed"] = json!((seed ^ 1).to_string());
    bad.push(request);
    let mut request = meta.clone();
    request["pendingQueue"]["profile"]["tie_context"]["allocations"][0]["pointer"] = json!("3");
    bad.push(request);
    let mut request = meta.clone();
    request["pendingQueue"]["profile"]["tie_context"] = Value::Null;
    bad.push(request);
    for mut request in bad {
        request["op"] = json!("import");
        assert!(dispatch(&mut world, request, blobs.clone()).is_err());
        assert_eq!(snapshot(&world), before);
    }
}
#[test]
fn wrong_or_aliasing_future_allocation_rejects_atomically() {
    let data = data();
    let original = row(&data, "production-equal-rate-choice");
    for alias in [false, true] {
        let mut row = original.clone();
        if alias {
            row["profile"]["tie_context"]["allocations"][2]["pointer"] =
                row["profile"]["tie_context"]["allocations"][0]["pointer"].clone();
        } else {
            row["profile"]["tie_context"]["allocations"][2]["full_hash"] = json!(vec![0u8; 32]);
        }
        let mut world = initial_world(&row, data["network"].as_str().unwrap());
        let steps = row["steps"].as_array().unwrap();
        for step in &steps[..2] {
            submit(&mut world, step);
        }
        let before = snapshot(&world);
        assert!(dispatch(
            &mut world,
            json!({"op":"pending_queue_submit"}),
            vec![decode(&steps[2]["envelopeXdr"])]
        )
        .is_err());
        assert_eq!(snapshot(&world), before);
    }
}
