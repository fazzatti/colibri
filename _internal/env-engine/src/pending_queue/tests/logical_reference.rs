//! Explicit comparator-valid logical labels, not captured process heap replay.
use super::*;

fn logical(capacity: u32, seed: u64) -> (World, Vec<SigningKey>) {
    let (mut world, keys) = setup(capacity);
    let mut profile = world.pending_queue.take().unwrap().profile;
    profile.kind = "classic-generic-logical-v3".into();
    profile.tie_context = Some(TieContext {
        pointer_bits: 64,
        seed: seed.to_string(),
        allocations: vec![],
    });
    dispatch(
        &mut world,
        json!({"op":"pending_queue_configure","profile":profile}),
        vec![],
    )
    .unwrap();
    (world, keys)
}
fn restore(world: &World) -> World {
    let (mut meta, blobs) = export(world).unwrap();
    meta["op"] = json!("import");
    let mut out = World::default();
    dispatch(&mut out, meta, blobs).unwrap();
    assert_eq!(snapshot(world), snapshot(&out));
    out
}

#[test]
fn malformed_logical_snapshot_ownership_is_rejected_without_publishing_state() {
    let (mut world, keys) = logical(20, 0);
    let envelope = create(&world, &keys[0], &[90], 100);
    assert_eq!(send(&mut world, &envelope).0["status"], "PENDING");
    let before = snapshot(&world);
    let (meta, blobs) = export(&world).unwrap();
    let mut mutations = vec![];
    for (field, value) in [
        ("freeAllocations", Value::Null),
        ("freeAllocations", json!([0])),
        ("freeAllocations", json!([1])),
        ("freeAllocations", json!([0, 0])),
        ("allocationCursor", Value::Null),
        ("allocationCursor", json!(0)),
        ("allocationCursor", json!(u32::MAX)),
        ("allocationCursor", json!(u64::from(u32::MAX) + 1)),
    ] {
        let mut changed = meta.clone();
        changed["pendingQueue"][field] = value;
        mutations.push(changed);
    }
    for value in [Value::Null, json!(1), json!(u64::from(u32::MAX) + 1)] {
        let mut changed = meta.clone();
        changed["pendingQueue"]["records"][0]["allocation"] = value;
        mutations.push(changed);
    }
    for mut forged in mutations {
        forged["op"] = json!("import");
        assert!(dispatch(&mut world, forged, blobs.clone()).is_err());
        assert_eq!(snapshot(&world), before);
    }
    assert_eq!(snapshot(&restore(&world)), before);
}

#[test]
fn logical_release_rejects_missing_out_of_range_and_already_released_ownership() {
    let (mut world, keys) = logical(20, 0);
    let envelope = create(&world, &keys[0], &[90], 100);
    assert_eq!(send(&mut world, &envelope).0["status"], "PENDING");
    let before = snapshot(&world);
    let mut queue = world.pending_queue.as_ref().unwrap().clone();
    let owner = fixture_signing::account_id(&keys[0]);
    let removed = queue.drop_record(&owner).unwrap();
    assert!(queue.records.is_empty());
    assert_eq!(queue.free_allocations, BTreeSet::from([0]));
    let mut blobs = vec![];
    let released = export_queue(&queue, &mut blobs);
    assert!(queue.release(&removed).is_err());
    for allocation in [None, Some(queue.allocation_cursor), Some(u32::MAX)] {
        let mut forged = removed.clone();
        forged.allocation = allocation;
        assert!(queue.release(&forged).is_err());
        let mut current_blobs = vec![];
        assert_eq!(export_queue(&queue, &mut current_blobs), released);
        assert_eq!(current_blobs, blobs);
    }
    assert!(queue.drop_record(&owner).is_err());
    assert_eq!(snapshot(&world), before);
    assert_eq!(queue.allocate(&envelope).unwrap(), Some(0));
    assert!(queue.free_allocations.is_empty());
    assert_eq!(queue.allocation_cursor, 1);
}

#[test]
fn arbitrary_future_ingress_uses_explicit_xor_order_without_a_captured_tape() {
    for seed in [0, 0x2000] {
        let (mut world, keys) = logical(2, seed);
        let a = create(&world, &keys[0], &[90], 100);
        let b = create(&world, &keys[1], &[91], 100);
        let c = create(&world, &keys[2], &[92], 1000);
        assert_eq!(send(&mut world, &a).0["status"], "PENDING");
        assert_eq!(send(&mut world, &b).0["status"], "PENDING");
        let before = snapshot(&world);
        let TransactionEnvelope::Tx(mut invalid) = c.clone() else {
            unreachable!()
        };
        invalid.signatures = VecM::default();
        assert_eq!(
            result(&send(&mut world, &TransactionEnvelope::Tx(invalid))).result,
            TransactionResultResult::TxBadAuth
        );
        assert_eq!(
            snapshot(&world),
            before,
            "invalid proposal cannot allocate or evict"
        );
        assert_eq!(send(&mut world, &c).0["status"], "PENDING");
        let first_is_lower = (logical_pointer(0) ^ seed) < (logical_pointer(1) ^ seed);
        let q = world.pending_queue.as_ref().unwrap();
        assert_eq!(
            q.records
                .contains_key(&fixture_signing::account_id(&keys[0])),
            !first_is_lower
        );
        assert_eq!(
            q.records
                .contains_key(&fixture_signing::account_id(&keys[1])),
            first_is_lower
        );
        assert_eq!(
            q.allocation_cursor, 3,
            "new object is allocated before eviction releases an old one"
        );
        assert_eq!(
            q.free_allocations,
            BTreeSet::from([if first_is_lower { 0 } else { 1 }])
        );
        let mut fork = restore(&world);
        let d = create(&world, &keys[3], &[93], 1000);
        assert_eq!(send(&mut world, &d), send(&mut fork, &d));
        assert_eq!(snapshot(&world), snapshot(&fork));
        let q = world.pending_queue.as_ref().unwrap();
        assert_eq!(
            q.allocation_cursor, 3,
            "released slot is reused for an unknown future signed envelope"
        );
        assert!(q
            .profile
            .tie_context
            .as_ref()
            .unwrap()
            .allocations
            .is_empty());
    }
}

#[test]
fn replacement_allocates_before_release_and_preserves_age_commitments_and_proofs() {
    let (mut world, keys) = logical(20, 0);
    let original = create(&world, &keys[0], &[90], 100);
    assert_eq!(send(&mut world, &original).0["status"], "PENDING");
    shift_queue_for_unit_test(&mut world);
    let replacement = wrap(&world, original.clone(), &keys[1], 2000);
    let TransactionEnvelope::TxFeeBump(mut invalid) = replacement.clone() else {
        unreachable!()
    };
    invalid.signatures = VecM::default();
    let before = snapshot(&world);
    assert_eq!(
        send(&mut world, &TransactionEnvelope::TxFeeBump(invalid)).0["status"],
        "ERROR"
    );
    assert_eq!(snapshot(&world), before);
    assert_eq!(send(&mut world, &replacement).0["status"], "PENDING");
    let q = world.pending_queue.as_ref().unwrap();
    let id = fixture_signing::account_id(&keys[0]);
    assert_eq!(q.records[&id].allocation, Some(1));
    assert_eq!(q.records[&id].age, 1);
    assert_eq!(q.free_allocations, BTreeSet::from([0]));
    assert_eq!(q.full_fees(&id).unwrap(), 0);
    assert_eq!(
        q.full_fees(&fixture_signing::account_id(&keys[1])).unwrap(),
        2000
    );
    let mut fork = restore(&world);
    let next = create(&world, &keys[2], &[91], 100);
    assert_eq!(send(&mut world, &next), send(&mut fork, &next));
    assert_eq!(snapshot(&world), snapshot(&fork));
    assert_eq!(
        world.pending_queue.as_ref().unwrap().records[&fixture_signing::account_id(&keys[2])]
            .allocation,
        Some(0)
    );
}

#[test]
fn real_close_expiry_and_revalidation_release_slots_without_affecting_ledger_semantics() {
    let (mut world, keys) = logical(20, u64::MAX);
    let a = create(&world, &keys[0], &[90], 100);
    let b = create(&world, &keys[1], &[91], 100);
    send(&mut world, &a);
    send(&mut world, &b);
    let mut fork = restore(&world);
    let time = world.config.timestamp.parse::<u64>().unwrap() + 5;
    let a = close(&mut world, time);
    let b = close(&mut fork, time);
    assert_eq!(a.0, b.0);
    for field in ["transactionSet", "setHash"] {
        assert_eq!(
            a.1[index(&a.0, field).unwrap()],
            b.1[index(&b.0, field).unwrap()]
        );
    }
    for row in a.0["rows"].as_array().unwrap() {
        for field in ["transactionResult", "feeChanges"] {
            let i = index(row, field).unwrap();
            assert_eq!(a.1[i], b.1[i]);
        }
        let i = index(row, "transactionMeta").unwrap();
        assert_eq!(
            super::core_reference::normalized_metadata(read(&a.1[i]).unwrap()),
            super::core_reference::normalized_metadata(read(&b.1[i]).unwrap()),
            "all metadata fields, events, phases and same-key order are retained"
        );
    }
    for (state, receipt) in [(&mut world, a), (&mut fork, b)] {
        let before = snapshot(state);
        assert_eq!(
            dispatch(
                state,
                json!({"op":"verify_creation_batch"}),
                vec![bounded_packet(receipt.0, receipt.1).unwrap()]
            )
            .unwrap()
            .0["verified"],
            true
        );
        assert_eq!(snapshot(state), before);
    }
    assert_eq!(snapshot(&world), snapshot(&fork));
    let q = world.pending_queue.as_ref().unwrap();
    assert!(q.records.is_empty());
    assert_eq!(q.free_allocations, BTreeSet::from([0, 1]));
    let future = create(&world, &keys[2], &[92], 100);
    send(&mut world, &future);
    let ledger = world.entries.clone();
    for _ in 0..4 {
        shift_queue_for_unit_test(&mut world);
    }
    assert!(world.pending_queue.as_ref().unwrap().records.is_empty());
    assert_eq!(
        world.entries, ledger,
        "aging neither charges fees nor consumes sequence"
    );
    assert_eq!(
        world.pending_queue.as_ref().unwrap().free_allocations,
        BTreeSet::from([0, 1])
    );
    let (mut world, keys) = logical(20, 0);
    let a = create(&world, &keys[0], &[90], 100);
    send(&mut world, &a);
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: fixture_signing::account_id(&keys[0]),
    }))
    .unwrap();
    let mut entry: LedgerEntry = read(&world.entries[&key].0).unwrap();
    let LedgerEntryData::Account(account) = &mut entry.data else {
        unreachable!()
    };
    account.seq_num.0 += 1;
    world.entries.insert(key, (xdr(&entry).unwrap(), None));
    shift_queue_for_unit_test(&mut world);
    assert!(world.pending_queue.as_ref().unwrap().records.is_empty());
    assert_eq!(
        world.pending_queue.as_ref().unwrap().free_allocations,
        BTreeSet::from([0])
    );
    restore(&world);
}

#[test]
fn logical_snapshot_rejects_aliases_holes_and_mixed_policies_atomically() {
    let (mut world, keys) = logical(20, 0);
    let a = create(&world, &keys[0], &[90], 100);
    send(&mut world, &a);
    let replacement = wrap(&world, a, &keys[1], 2000);
    send(&mut world, &replacement);
    let (meta, blobs) = export(&world).unwrap();
    assert_eq!(meta["pendingQueue"]["version"], 3);
    let before = snapshot(&world);
    for (field, value) in [
        ("freeAllocations", json!([0, 0])),
        ("freeAllocations", json!([2])),
        ("freeAllocations", json!([1])),
        ("freeAllocations", json!([])),
        ("allocationCursor", json!(3)),
        ("allocationCursor", json!(u32::MAX)),
        ("version", json!(2)),
    ] {
        let mut bad = meta.clone();
        bad["pendingQueue"][field] = value;
        bad["op"] = json!("import");
        assert!(dispatch(&mut world, bad, blobs.clone()).is_err(), "{field}");
        assert_eq!(snapshot(&world), before);
    }
    let mut bad = meta.clone();
    bad["pendingQueue"]["profile"]["tie_context"]["allocations"] =
        json!([{"full_hash":vec![0u8;32],"pointer":"4096"}]);
    bad["op"] = json!("import");
    assert!(dispatch(&mut world, bad, blobs).is_err());
    assert_eq!(snapshot(&world), before);
    restore(&world);
}

#[test]
fn logical_allocation_keeps_exact_core_unique_rate_and_close_results() {
    let bytes = include_bytes!("../../../fixtures/classic-queue-production-core.json");
    assert_eq!(
        format!("{:x}", Sha256::digest(bytes)),
        "6568dfade50ef3761ed7fc53676f6f3a99c9231dbbf573d5a2d49afd7ab599b5"
    );
    let data: Value = serde_json::from_slice(bytes).unwrap();
    let mut row = data["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| {
            r["protocol"] == PROFILE.1 && r["name"] == "unique-rate-floor-and-invalid-candidate"
        })
        .unwrap()
        .clone();
    row["profile"]["kind"] = json!("classic-generic-logical-v3");
    row["profile"]["tie_context"] =
        json!({"pointer_bits":64,"seed":"18446744073709551615","allocations":[]});
    super::lifecycle_reference::compare_row(
        "logical-unique-rate-floor-and-invalid-candidate",
        &row,
        data["network"].as_str().unwrap(),
    );
}

#[test]
fn logical_replacement_payers_and_close_match_actual_core_witnesses() {
    for name in [
        "ordinary-to-feebump-and-payer-replacement",
        "same-payer-replacement",
        "included-ban-and-valid-next-sequence",
    ] {
        super::core_reference::compare_logical_case(name);
    }
}

#[test]
fn logical_label_bounds_are_aligned_injective_and_cursor_overflow_is_atomic() {
    assert_eq!(LOGICAL_BASE & ((1u64 << 44) - 1), 0);
    for index in [0, 1, 2, 63, 65535, u32::MAX - 1] {
        let label = logical_pointer(index);
        assert_eq!(label % 4096, 0);
        assert_eq!(label >> 44, LOGICAL_BASE >> 44);
        assert_eq!((label & ((1u64 << 44) - 1)) >> 12, u64::from(index) + 1);
    }
    let (mut world, keys) = logical(20, 0);
    let a = create(&world, &keys[0], &[90], 100);
    let q = world.pending_queue.as_mut().unwrap();
    q.allocation_cursor = u32::MAX;
    let before = q.clone();
    assert!(q.allocate(&a).is_err());
    assert!(q == &before);
}
