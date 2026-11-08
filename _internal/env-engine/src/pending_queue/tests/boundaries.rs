use super::*;

#[test]
fn inspection_reports_full_shared_payer_commitments_without_consuming_pending_work() {
    let (mut world, keys) = setup(20);
    for (source, bid, destination) in [(0, 2_000, 90), (1, 3_000, 91)] {
        let inner = create(&world, &keys[source], &[destination], 1_000);
        let envelope = wrap(&world, inner, &keys[2], bid);
        assert_eq!(send(&mut world, &envelope).0["status"], "PENDING");
    }
    let before = snapshot(&world);
    let (meta, blobs) = inspect(&world).unwrap();
    assert_eq!(meta["usedOperations"], 4);
    assert_eq!(meta["commitments"].as_array().unwrap().len(), 1);
    assert_eq!(meta["commitments"][0]["fullBid"], "5000");
    let payer: AccountId =
        read(&blobs[index(&meta["commitments"][0], "account").unwrap()]).unwrap();
    assert_eq!(payer, fixture_signing::account_id(&keys[2]));
    assert_eq!(meta["snapshot"]["records"].as_array().unwrap().len(), 2);
    assert_eq!(snapshot(&world), before);
}

#[test]
fn invalid_queue_profiles_fail_atomically_before_any_pending_state_is_installed() {
    let (mut world, _) = setup(20);
    let profile = serde_json::to_value(&world.pending_queue.as_ref().unwrap().profile).unwrap();
    world.pending_queue = None;
    let before = snapshot(&world);
    let mut invalid = vec![Value::Null, json!({}), json!(false)];
    for (field, value) in [
        ("kind", json!("unrecognized-pool")),
        ("core_revision", json!("unqualified-core")),
        ("protocol", json!(0)),
        ("network_id", json!(vec![1; 32])),
        ("maximum_operations", Value::Null),
        ("maximum_operations", json!(0)),
        ("pool_ledger_multiplier", json!(1)),
        ("pending_depth", json!(0)),
        ("pending_depth", json!(1025)),
        ("ban_depth", json!(0)),
        ("ban_depth", json!(1025)),
    ] {
        let mut changed = profile.clone();
        changed[field] = value;
        invalid.push(changed);
    }
    for candidate in invalid {
        assert!(configure(
            &mut world,
            &json!({"op":"pending_queue_configure","profile":candidate})
        )
        .is_err());
        assert_eq!(snapshot(&world), before);
    }
    configure(
        &mut world,
        &json!({"op":"pending_queue_configure","profile":profile}),
    )
    .unwrap();
    assert!(world.pending_queue.is_some());
}

#[test]
fn malformed_queue_snapshot_fields_do_not_publish_partial_imports() {
    let (mut world, keys) = setup(20);
    let original = create(&world, &keys[0], &[90], 1_000);
    assert_eq!(send(&mut world, &original).0["status"], "PENDING");
    let (meta, blobs) = export(&world).unwrap();
    let before = snapshot(&world);
    let mut mutations = vec![];
    for (field, value) in [
        ("version", json!(0)),
        ("version", json!(6)),
        ("profile", json!({})),
        ("profile", Value::Null),
        ("bans", json!("not a bucket list")),
        ("evictedFee", json!({"bid":"invalid","operations":1})),
        ("evictedFee", json!({"bid":-1,"operations":1})),
        ("evictedFee", json!({"bid":1,"operations":0})),
        ("records", Value::Null),
        ("records", json!([false])),
        ("unsupported", json!(true)),
    ] {
        let mut changed = meta.clone();
        changed["pendingQueue"][field] = value;
        mutations.push(changed);
    }
    let mut duplicate_ban = meta.clone();
    duplicate_ban["pendingQueue"]["bans"][0] = json!([vec![7; 32], vec![7; 32]]);
    mutations.push(duplicate_ban);
    let mut banned_pending = meta.clone();
    banned_pending["pendingQueue"]["bans"][0] = json!([envelopes::full_hash(&original).unwrap()]);
    mutations.push(banned_pending);
    for mut forged in mutations {
        forged["op"] = json!("import");
        assert!(dispatch(&mut world, forged, blobs.clone()).is_err());
        assert_eq!(snapshot(&world), before);
    }
    let mut valid = meta;
    valid["op"] = json!("import");
    dispatch(&mut world, valid, blobs).unwrap();
    assert_eq!(snapshot(&world), before);
}

#[test]
fn queue_entrypoints_reject_reconfiguration_and_wrong_envelope_arity_atomically() {
    let (mut world, keys) = setup(20);
    let envelope = create(&world, &keys[0], &[90], 1_000);
    let profile = serde_json::to_value(&world.pending_queue.as_ref().unwrap().profile).unwrap();
    let before = snapshot(&world);
    assert!(configure(
        &mut world,
        &json!({"op":"pending_queue_configure","profile":profile})
    )
    .unwrap_err()
    .contains("already configured"));
    for blobs in [
        vec![],
        vec![xdr(&envelope).unwrap(), xdr(&envelope).unwrap()],
    ] {
        assert!(
            submit(&mut world, &json!({"op":"pending_queue_submit"}), &blobs)
                .unwrap_err()
                .contains("requires one original envelope")
        );
        assert_eq!(snapshot(&world), before);
    }
    assert_eq!(send(&mut world, &envelope).0["status"], "PENDING");
}

#[test]
fn profile_guards_reject_world_protocol_and_captured_pointer_mismatches() {
    let (world, keys) = setup(20);
    let base = world.pending_queue.as_ref().unwrap().profile.clone();
    let mut wrong_world = world.clone();
    wrong_world.config.protocol += 1;
    assert!(base
        .validate(&wrong_world)
        .unwrap_err()
        .contains("invalid native queue profile"));
    let envelope = create(&world, &keys[0], &[90], 1_000);
    let mut profile = base.clone();
    profile.kind = "classic-generic-observed-v2".into();
    profile.tie_context = Some(TieContext {
        pointer_bits: 64,
        seed: "0".into(),
        allocations: vec![Allocation {
            full_hash: envelopes::full_hash(&envelope).unwrap(),
            pointer: "4096".into(),
        }],
    });
    profile.validate(&world).unwrap();
    let mut malformed = profile.clone();
    malformed.tie_context.as_mut().unwrap().pointer_bits = 32;
    assert!(malformed
        .validate(&world)
        .unwrap_err()
        .contains("context width/length"));
    for pointer in ["0", "4097"] {
        let mut malformed = profile.clone();
        malformed.tie_context.as_mut().unwrap().allocations[0].pointer = pointer.into();
        assert!(malformed
            .validate(&world)
            .unwrap_err()
            .contains("allocation pointer label"));
    }
    let mut scaled = base;
    scaled.kind = "classic-generic-logical-ledger-v4".into();
    scaled.pool_ledger_multiplier = Some(1);
    scaled.tie_context = Some(TieContext {
        pointer_bits: 64,
        seed: "0".into(),
        allocations: vec![],
    });
    assert!(scaled
        .validate(&world)
        .unwrap_err()
        .contains("invalid native queue profile"));
    scaled.maximum_operations = None;
    scaled.validate(&world).unwrap();
}

#[test]
fn malformed_fee_partitions_are_rejected_before_pool_or_authority_processing() {
    let (mut world, keys) = setup(20);
    let original = create(&world, &keys[0], &[90], 1_000);
    let negative_full = wrap(&world, original.clone(), &keys[1], -1);
    let mut soroban = inner(&original).clone();
    soroban.tx.operations = vec![Operation {
        source_account: None,
        body: OperationBody::RestoreFootprint(RestoreFootprintOp {
            ext: ExtensionPoint::V0,
        }),
    }]
    .try_into()
    .unwrap();
    soroban.tx.ext = TransactionExt::V1(SorobanTransactionData {
        resource_fee: 1_001,
        ..Default::default()
    });
    let negative_inclusion = signed(&world, &keys[0], TransactionEnvelope::Tx(soroban));
    let before = snapshot(&world);
    for envelope in [negative_full, negative_inclusion] {
        for op in ["pending_queue_submit", "rpc_pending_transition"] {
            let request = if op == "rpc_pending_transition" {
                json!({"op":op,"context":"slot"})
            } else {
                json!({"op":op})
            };
            let response = dispatch(&mut world, request, vec![xdr(&envelope).unwrap()]).unwrap();
            assert_eq!(response.0["status"], "ERROR");
            assert_eq!(
                result(&response).result,
                TransactionResultResult::TxMalformed
            );
            assert_eq!(result(&response).fee_charged, 0);
            assert_eq!(snapshot(&world), before);
        }
    }
    assert_eq!(send(&mut world, &original).0["status"], "PENDING");
}

#[test]
fn admission_replay_retains_the_enforced_clock_and_rejects_an_expired_witness() {
    let (mut world, keys) = setup(20);
    world.config.enforce_timeout = true;
    let mut original = inner(&create(&world, &keys[0], &[90], 1_000)).clone();
    original.tx.cond = Preconditions::Time(TimeBounds {
        min_time: TimePoint(50),
        max_time: TimePoint(150),
    });
    let envelope = signed(&world, &keys[0], TransactionEnvelope::Tx(original));
    let response = dispatch(
        &mut world,
        json!({"op":"pending_queue_submit","localTime":"100"}),
        vec![xdr(&envelope).unwrap()],
    )
    .unwrap();
    assert_eq!(response.0["status"], "PENDING");
    let (mut meta, blobs) = export(&world).unwrap();
    let before = snapshot(&world);
    let n = index(&meta["pendingQueue"]["records"][0], "admission").unwrap();
    let (mut witness, nested) = parse_packet(&blobs[n]).unwrap();
    assert_eq!(witness["pendingAdmission"]["localTime"], "100");
    witness["pendingAdmission"]["localTime"] = json!("200");
    let mut forged = blobs.clone();
    forged[n] = packet(witness, nested);
    meta["op"] = json!("import");
    assert!(dispatch(&mut world, meta.clone(), forged)
        .unwrap_err()
        .contains("inconsistent original native pending admission"));
    assert_eq!(snapshot(&world), before);
    let (mut malformed_clock, nested) = parse_packet(&blobs[n]).unwrap();
    malformed_clock["pendingAdmission"]["localTime"] = json!("not-a-clock");
    let mut malformed = blobs.clone();
    malformed[n] = packet(malformed_clock, nested);
    let error = dispatch(&mut world, meta.clone(), malformed).unwrap_err();
    assert_eq!(error, "expected canonical unsigned decimal string");
    assert_eq!(snapshot(&world), before);
    dispatch(&mut world, meta, blobs).unwrap();
    assert_eq!(snapshot(&world), before);
}

#[test]
fn independently_valid_admission_witnesses_cannot_forge_duplicate_sources_or_capacity() {
    for (capacity, second_source, expected) in [
        (20, 0, "inconsistent pending record, identity, age or ban"),
        (1, 1, "queue exceeds native pool capacity"),
    ] {
        let (mut first, keys) = setup(capacity);
        let mut second = first.clone();
        let a = create(&first, &keys[0], &[90], 1_000);
        let b = create(&second, &keys[second_source], &[91], 1_000);
        assert_eq!(send(&mut first, &a).0["status"], "PENDING");
        assert_eq!(send(&mut second, &b).0["status"], "PENDING");
        let before = snapshot(&first);
        let mut blobs = vec![];
        let mut combined = export_queue(first.pending_queue.as_ref().unwrap(), &mut blobs);
        let other = export_queue(second.pending_queue.as_ref().unwrap(), &mut blobs);
        import_queue(&first, &combined, &blobs).unwrap();
        combined["records"]
            .as_array_mut()
            .unwrap()
            .push(other["records"][0].clone());
        let error = import_queue(&first, &combined, &blobs).err().unwrap();
        assert_eq!(error, expected);
        assert_eq!(snapshot(&first), before);
    }
}

#[test]
fn an_individually_oversized_candidate_is_banned_without_debit_or_partial_admission() {
    let (mut world, keys) = setup(1);
    let oversized = create(&world, &keys[0], &[90, 91], 1_000);
    let entries = world.entries.clone();
    let config = serde_json::to_value(&world.config).unwrap();
    let response = send(&mut world, &oversized);
    assert_eq!(response.0["status"], "TRY_AGAIN_LATER");
    assert!(response.0["transactionResult"].is_null());
    let queue = world.pending_queue.as_ref().unwrap();
    assert!(queue.records.is_empty());
    assert!(queue.banned(&envelopes::full_hash(&oversized).unwrap()));
    assert_eq!(world.entries, entries);
    assert_eq!(serde_json::to_value(&world.config).unwrap(), config);
    let fitting = create(&world, &keys[0], &[90], 1_000);
    assert_eq!(send(&mut world, &fitting).0["status"], "PENDING");
    assert_eq!(world.entries, entries);
}

#[test]
fn captured_snapshot_rejects_wrong_identity_cursor_and_live_pointer_aliasing() {
    let (mut world, keys) = setup(20);
    let envelopes = [
        create(&world, &keys[0], &[90], 1_000),
        create(&world, &keys[1], &[91], 1_000),
    ];
    let mut profile = world.pending_queue.take().unwrap().profile;
    profile.kind = "classic-generic-observed-v2".into();
    profile.tie_context = Some(TieContext {
        pointer_bits: 64,
        seed: "0".into(),
        allocations: envelopes
            .iter()
            .enumerate()
            .map(|(i, e)| Allocation {
                full_hash: envelopes::full_hash(e).unwrap(),
                pointer: ((i + 1) * 4096).to_string(),
            })
            .collect(),
    });
    world.pending_queue = Some(Queue::new(&world, profile).unwrap());
    for envelope in &envelopes {
        assert_eq!(send(&mut world, envelope).0["status"], "PENDING");
    }
    let before = snapshot(&world);
    let mut blobs = vec![];
    let valid = export_queue(world.pending_queue.as_ref().unwrap(), &mut blobs);
    let mut cursor = valid.clone();
    cursor["allocationCursor"] = json!(3);
    assert!(import_queue(&world, &cursor, &blobs)
        .err()
        .unwrap()
        .contains("cursor exceeds context"));
    let mut identity = valid.clone();
    let first_allocation = valid["records"][0]["allocation"].as_u64().unwrap() as usize;
    identity["profile"]["tie_context"]["allocations"][first_allocation]["full_hash"] =
        json!(vec![0; 32]);
    assert!(import_queue(&world, &identity, &blobs)
        .err()
        .unwrap()
        .contains("allocation identity/cursor"));
    let mut aliases = valid.clone();
    aliases["profile"]["tie_context"]["allocations"][1]["pointer"] = json!("4096");
    let altered: Profile = serde_json::from_value(aliases["profile"].clone()).unwrap();
    let digest = altered.digest().unwrap();
    let mut forged = blobs.clone();
    for row in aliases["records"].as_array().unwrap() {
        let n = index(row, "admission").unwrap();
        let (mut meta, nested) = parse_packet(&forged[n]).unwrap();
        meta["pendingAdmission"]["priorityContext"]["profileDigest"] = json!(digest);
        forged[n] = packet(meta, nested);
    }
    assert_eq!(
        import_queue(&world, &aliases, &forged).err().unwrap(),
        "duplicate live native allocation label"
    );
    import_queue(&world, &valid, &blobs).unwrap();
    assert_eq!(snapshot(&world), before);
}

#[test]
fn priority_context_width_and_count_bounds_require_no_large_allocation() {
    for count in [0, 1, u32::MAX as usize] {
        validate_priority_context_shape(64, count).unwrap();
    }
    assert_eq!(
        validate_priority_context_shape(32, 0).unwrap_err(),
        "invalid native priority context width/length"
    );
    #[cfg(target_pointer_width = "64")]
    assert_eq!(
        validate_priority_context_shape(64, u32::MAX as usize + 1).unwrap_err(),
        "invalid native priority context width/length"
    );
}

#[test]
fn profile_digest_preserves_json_bytes_and_propagates_real_serializer_errors() {
    let (world, _) = setup(20);
    let profile = &world.pending_queue.as_ref().unwrap().profile;
    let encoded = serde_json::to_vec(profile).unwrap();
    assert_eq!(
        profile.digest().unwrap(),
        <[u8; 32]>::from(Sha256::digest(&encoded))
    );
    // Profile's current fields are JSON-compatible. Exercise the private error
    // propagation seam with a real backend rejection, not a fake/OOM failure or
    // a claim that an unsupported map is a public queue profile.
    let unsupported = BTreeMap::from([(vec![1u8, 2], 3u8)]);
    let rejected = serde_json::to_vec(&unsupported);
    let expected = rejected.as_ref().unwrap_err().to_string();
    assert!(expected.contains("key must be a string"));
    assert_eq!(digest_serialized_profile(rejected).unwrap_err(), expected);
}

#[test]
fn resource_eviction_guard_rejects_overflow_and_unbacked_totals_without_mutation() {
    let (world, keys) = setup(20);
    let envelope = create(&world, &keys[0], &[90], 1_000);
    let incoming = rate(&envelope).unwrap();
    let queue = world.pending_queue.as_ref().unwrap();
    let before = snapshot(&world);
    let one = [1, 0, 0, 0, 0, 0, 0];
    assert_eq!(
        queue
            .evictions_for_resources(&envelope, &incoming, [i64::MAX, 0, 0, 0, 0, 0, 0], one, one)
            .unwrap(),
        Err(None)
    );
    assert_eq!(
        queue
            .evictions_for_resources(&envelope, &incoming, one, one, one)
            .unwrap_err(),
        "inconsistent native queue resource total"
    );
    assert_eq!(
        queue
            .evictions_for_resources(&envelope, &incoming, [0; 7], one, one)
            .unwrap(),
        Ok(vec![])
    );
    assert_eq!(snapshot(&world), before);
}

#[test]
fn final_record_insertion_retains_independent_pool_and_fee_guards() {
    let (mut world, keys) = setup(20);
    let original = create(&world, &keys[0], &[90], 1_000);
    assert_eq!(send(&mut world, &original).0["status"], "PENDING");
    let populated = world.pending_queue.as_ref().unwrap();
    let record = populated.records.values().next().unwrap().clone();
    for (resource_fee, soroban_pool) in [(100, false), (1_001, true)] {
        let mut queue = populated.clone();
        queue.records.clear();
        if soroban_pool {
            queue.profile.kind = "soroban-generic-logical-v5".into();
        }
        let mut changed = record.clone();
        let mut tx = inner(&changed.envelope).clone();
        tx.tx.operations = vec![Operation {
            source_account: None,
            body: OperationBody::RestoreFootprint(RestoreFootprintOp {
                ext: ExtensionPoint::V0,
            }),
        }]
        .try_into()
        .unwrap();
        tx.tx.ext = TransactionExt::V1(SorobanTransactionData {
            resource_fee,
            ..Default::default()
        });
        changed.envelope = signed(&world, &keys[0], TransactionEnvelope::Tx(tx));
        changed.submitted = xdr(&changed.envelope).unwrap();
        let fees = transaction_fees::envelope_fees(&changed.envelope)
            .unwrap()
            .unwrap();
        let hash = envelopes::full_hash(&changed.envelope).unwrap();
        let before = queue.clone();
        let mut seen = BTreeSet::new();
        assert_eq!(
            queue
                .restore_record(changed, &fees, hash, &mut seen)
                .unwrap_err(),
            "inconsistent pending record, identity, age or ban"
        );
        assert!(queue == before);
        assert!(seen.is_empty());
    }
    let mut queue = populated.clone();
    queue.records.clear();
    let fees = transaction_fees::envelope_fees(&record.envelope)
        .unwrap()
        .unwrap();
    let hash = envelopes::full_hash(&record.envelope).unwrap();
    let mut seen = BTreeSet::new();
    queue
        .restore_record(record, &fees, hash, &mut seen)
        .unwrap();
    assert!(queue == *populated);
    assert_eq!(seen, BTreeSet::from([hash]));
}

#[test]
fn admission_proof_cannot_be_reused_with_a_different_current_protocol() {
    let (mut world, keys) = setup(20);
    let envelope = create(&world, &keys[0], &[90], 1_000);
    assert_eq!(send(&mut world, &envelope).0["status"], "PENDING");
    let queue = world.pending_queue.as_ref().unwrap();
    let record = queue.records.values().next().unwrap();
    let mut other = world.clone();
    other.config.protocol += 1;
    let before = snapshot(&other);
    assert_eq!(
        verify_admission(
            &other,
            &record.envelope,
            &record.submitted,
            &record.admission,
            &queue.profile,
            record.allocation
        )
        .unwrap_err(),
        "native pending admission profile/policy mismatch"
    );
    assert_eq!(snapshot(&other), before);
    verify_admission(
        &world,
        &record.envelope,
        &record.submitted,
        &record.admission,
        &queue.profile,
        record.allocation,
    )
    .unwrap();
}

#[test]
fn closing_other_source_does_not_remove_a_valid_pending_record() {
    let (mut world, keys) = setup(20);
    let pending = create(&world, &keys[0], &[90], 1_000);
    let applied = create(&world, &keys[1], &[91], 1_000);
    assert_eq!(send(&mut world, &pending).0["status"], "PENDING");
    let before = snapshot(&world);
    let mut queue = world.pending_queue.as_ref().unwrap().clone();
    queue.closed(&world, &[applied.clone()]).unwrap();
    assert_eq!(queue.records.len(), 1);
    assert_eq!(
        queue.records[&source(&pending)].submitted,
        xdr(&pending).unwrap()
    );
    assert_eq!(queue.records[&source(&pending)].age, 1);
    assert!(!queue.banned(&envelopes::full_hash(&pending).unwrap()));
    assert!(queue.banned(&envelopes::full_hash(&applied).unwrap()));
    assert_eq!(snapshot(&world), before);
}

#[test]
fn revalidation_does_not_discard_an_admitted_next_ledger_starting_sequence() {
    let (mut world, keys) = setup(20);
    let next = accounts::starting_sequence(world.config.sequence + 1).unwrap();
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: fixture_signing::account_id(&keys[0]),
    }))
    .unwrap();
    let mut entry: LedgerEntry = read(&world.entries[&key].0).unwrap();
    let LedgerEntryData::Account(account) = &mut entry.data else {
        panic!("account fixture")
    };
    account.seq_num = SequenceNumber(next - 1);
    world.entries.get_mut(&key).unwrap().0 = xdr(&entry).unwrap();
    let mut tx = inner(&create(&world, &keys[0], &[90], 1_000)).clone();
    tx.tx.seq_num = SequenceNumber(next);
    let envelope = signed(&world, &keys[0], TransactionEnvelope::Tx(tx));
    assert_eq!(send(&mut world, &envelope).0["status"], "PENDING");
    assert!(!transaction_set::collectable(next, world.config.sequence).unwrap());
    let before = snapshot(&world);
    let mut queue = world.pending_queue.as_ref().unwrap().clone();
    let original = queue.clone();
    queue.revalidate(&world).unwrap();
    assert!(queue == original);
    assert_eq!(snapshot(&world), before);
}

#[test]
fn canonical_inner_requires_v0_conversion_before_private_queue_access() {
    let original = TransactionEnvelope::TxV0(TransactionV0Envelope::default());
    let panic = std::panic::catch_unwind(|| inner(&original)).unwrap_err();
    let message = panic
        .downcast_ref::<String>()
        .map(String::as_str)
        .or_else(|| panic.downcast_ref::<&str>().copied())
        .unwrap();
    assert!(message.contains("canonical ingress"));
    let canonical = envelopes::canonical(&original);
    let TransactionEnvelope::Tx(converted) = &canonical else {
        panic!("V0 ingress must convert to V1")
    };
    assert_eq!(inner(&canonical), converted);
}

#[test]
fn private_allocation_lookup_rejects_both_profile_record_mismatches_without_mutation() {
    let (mut world, keys) = setup(20);
    let envelope = create(&world, &keys[0], &[90], 1_000);
    assert_eq!(send(&mut world, &envelope).0["status"], "PENDING");
    let populated = world.pending_queue.as_ref().unwrap();
    let record = populated.records.values().next().unwrap();
    assert_eq!(populated.pointer(record).unwrap(), 0);
    for context_present in [false, true] {
        let mut queue = populated.clone();
        let mut changed = record.clone();
        if context_present {
            queue.profile.tie_context = Some(TieContext {
                pointer_bits: 64,
                seed: "0".into(),
                allocations: vec![],
            });
            changed.allocation = None;
        } else {
            changed.allocation = Some(0);
        }
        let before = queue.clone();
        assert_eq!(
            queue.pointer(&changed).unwrap_err(),
            "native allocation profile mismatch"
        );
        assert!(queue == before);
    }
    assert_eq!(populated.pointer(record).unwrap(), 0);
}

#[test]
fn queue_revalidation_rejects_starting_sequence_overflow_without_losing_pending_work() {
    let (mut world, keys) = setup(20);
    let envelope = create(&world, &keys[0], &[90], 1_000);
    assert_eq!(send(&mut world, &envelope).0["status"], "PENDING");
    let mut queue = world.pending_queue.as_ref().unwrap().clone();
    let original = queue.clone();
    let mut overflow = world.clone();
    overflow.config.sequence = i32::MAX as u32;
    let before = snapshot(&overflow);
    assert_eq!(
        queue.revalidate(&overflow).unwrap_err(),
        "overflowed getStartingSequenceNumber"
    );
    assert!(queue == original);
    assert_eq!(snapshot(&overflow), before);
    queue.revalidate(&world).unwrap();
    assert!(queue == original);
}

#[test]
fn oversized_admission_witness_rolls_back_queue_fees_and_sequence_and_can_retry() {
    let (mut world, keys) = setup(20);
    let envelope = create(&world, &keys[0], &[90], 1_000);
    let initial = world.clone();
    // Individually decodable entries form a world larger than the unchanged
    // transport frame limit. This is a bounded ~16 MiB in-memory capacity test,
    // not a new network limit or a claim that oversized snapshots are admitted.
    for index in 0..=MAX_FRAME_BYTES / 65_536 {
        let entry = LedgerEntry {
            last_modified_ledger_seq: world.config.sequence,
            data: LedgerEntryData::ContractData(ContractDataEntry {
                ext: ExtensionPoint::V0,
                contract: ScAddress::Contract(ContractId(Hash([90; 32]))),
                key: ScVal::U32(index as u32),
                durability: ContractDataDurability::Persistent,
                val: ScVal::Bytes(vec![0; 65_536].try_into().unwrap()),
            }),
            ext: LedgerEntryExt::V0,
        };
        let encoded = xdr(&entry).unwrap();
        assert_eq!(read::<LedgerEntry>(&encoded).unwrap(), entry);
        world.entries.insert(
            xdr(&entry.to_key()).unwrap(),
            (encoded, Some(world.config.sequence + 100)),
        );
    }
    let before = snapshot(&world);
    assert!(before.len() > MAX_FRAME_BYTES);
    assert_eq!(
        submit(
            &mut world,
            &json!({"op":"pending_queue_submit"}),
            &[xdr(&envelope).unwrap()]
        )
        .unwrap_err(),
        "response exceeds frame limit"
    );
    assert_eq!(snapshot(&world), before);
    assert!(world.pending_queue.as_ref().unwrap().records.is_empty());
    world.entries = initial.entries.clone();
    assert_eq!(send(&mut world, &envelope).0["status"], "PENDING");
    for key in keys {
        let account = xdr(&LedgerKey::Account(LedgerKeyAccount {
            account_id: fixture_signing::account_id(&key),
        }))
        .unwrap();
        assert_eq!(world.entries[&account], initial.entries[&account]);
    }
}

#[test]
fn payer_assessment_rejects_missing_malformed_and_nonaccount_state_before_queue_mutation() {
    let (world, keys) = setup(20);
    let ids = keys
        .iter()
        .map(fixture_signing::account_id)
        .collect::<Vec<_>>();
    let eligible = vec![
        (ids[0].clone(), ids[2].clone()),
        (ids[1].clone(), ids[2].clone()),
    ];
    let affordable = BTreeMap::from([(ids[2].clone(), 2_000)]);
    let before = snapshot(&world);
    assert!(unaffordable_sources(&world, vec![], &BTreeMap::new())
        .unwrap()
        .is_empty());
    assert!(unaffordable_sources(&world, eligible.clone(), &affordable)
        .unwrap()
        .is_empty());
    let excessive = BTreeMap::from([(ids[2].clone(), i64::MAX)]);
    assert_eq!(
        unaffordable_sources(&world, eligible.clone(), &excessive).unwrap(),
        BTreeSet::from([ids[0].clone(), ids[1].clone()])
    );
    assert_eq!(snapshot(&world), before);
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: ids[2].clone(),
    }))
    .unwrap();
    let mut missing = world.clone();
    missing.entries.remove(&key);
    let missing_before = snapshot(&missing);
    assert_eq!(
        unaffordable_sources(&missing, eligible.clone(), &affordable).unwrap_err(),
        "validated retained payer missing"
    );
    assert_eq!(snapshot(&missing), missing_before);
    let mut malformed = world.clone();
    malformed.entries.get_mut(&key).unwrap().0 = vec![0, 0];
    let malformed_before = snapshot(&malformed);
    let decode_error = read::<LedgerEntry>(&[0, 0]).unwrap_err();
    assert_eq!(
        unaffordable_sources(&malformed, eligible.clone(), &affordable).unwrap_err(),
        decode_error
    );
    assert_eq!(snapshot(&malformed), malformed_before);
    let mut wrong_kind = world.clone();
    let mut entry: LedgerEntry = read(&wrong_kind.entries[&key].0).unwrap();
    entry.data = LedgerEntryData::Ttl(TtlEntry {
        key_hash: Hash([0; 32]),
        live_until_ledger_seq: 200,
    });
    let account_error =
        accounting::available_balance(&entry, wrong_kind.config.base_reserve).unwrap_err();
    wrong_kind.entries.get_mut(&key).unwrap().0 = xdr(&entry).unwrap();
    let wrong_before = snapshot(&wrong_kind);
    assert_eq!(
        unaffordable_sources(&wrong_kind, eligible.clone(), &affordable).unwrap_err(),
        account_error
    );
    assert_eq!(snapshot(&wrong_kind), wrong_before);
    assert!(unaffordable_sources(&world, eligible, &affordable)
        .unwrap()
        .is_empty());
    assert_eq!(snapshot(&world), before);
}

#[test]
fn admission_witness_binds_original_state_policies_and_full_signed_identity() {
    let (mut world, keys) = setup(20);
    let original = create(&world, &keys[0], &[90], 1_000);
    assert_eq!(send(&mut world, &original).0["status"], "PENDING");
    let (meta, blobs) = export(&world).unwrap();
    let before = snapshot(&world);
    let n = index(&meta["pendingQueue"]["records"][0], "admission").unwrap();
    let (witness, nested) = parse_packet(&blobs[n]).unwrap();
    let mut mutations = vec![];
    for (field, value) in [("schema", json!(4)), ("pendingQueue", json!({}))] {
        let mut changed = witness.clone();
        changed[field] = value;
        mutations.push(changed);
    }
    for (field, value) in [
        ("version", json!(2)),
        ("fullHash", json!(vec![0; 32])),
        ("submittedHash", json!(vec![0; 32])),
        ("priorityContext", json!({"allocation":0})),
    ] {
        let mut changed = witness.clone();
        changed["pendingAdmission"][field] = value;
        mutations.push(changed);
    }
    for (field, value) in [
        ("network", json!(vec![1; 32])),
        ("envelope_auth", json!("bypass")),
        ("contract_auth", json!("bypass")),
    ] {
        let mut changed = witness.clone();
        changed["config"][field] = value;
        mutations.push(changed);
    }
    for witness in mutations {
        let mut input = blobs.clone();
        input[n] = packet(witness, nested.clone());
        let mut forged = meta.clone();
        forged["op"] = json!("import");
        assert!(dispatch(&mut world, forged, input).is_err());
        assert_eq!(snapshot(&world), before);
    }
    let mut valid = meta;
    valid["op"] = json!("import");
    dispatch(&mut world, valid, blobs).unwrap();
    assert_eq!(snapshot(&world), before);
}
