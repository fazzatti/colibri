mod boundaries;
mod core_reference;
mod logical_reference;
mod rpc_transition;
mod soroban_reference;
mod upgrade_reference;
use super::*;
use ed25519_dalek::{Signer as _, SigningKey};
fn snapshot(world: &World) -> Vec<u8> {
    let (meta, blobs) = export(world).unwrap();
    packet(meta, blobs)
}
fn setup(capacity: u32) -> (World, Vec<SigningKey>) {
    let mut world = World::default();
    let keys = (71..=74)
        .map(|v| SigningKey::from_bytes(&[v; 32]))
        .collect::<Vec<_>>();
    for key in &keys {
        let entry = accounts::initialize(
            fixture_signing::account_id(key),
            1_000_000_000,
            world.config.sequence,
            None,
        )
        .unwrap();
        world
            .entries
            .insert(xdr(&entry.to_key()).unwrap(), (xdr(&entry).unwrap(), None));
    }
    world.config.sequence += 1;
    world.config.classic_planning_context = Some(transaction_set::classic_selection::Context {
        ledger_sequence: world.config.sequence,
        previous_hash: [9; 32],
        maximum_operations: 2,
        maximum_bytes: 2 * 1024 * 1024,
        comparison_seed: [7; 8],
    });
    let profile = json!({"kind":"classic-generic-v1","core_revision":REVISION,"protocol":PROFILE.1,
        "network_id":world.config.network,"maximum_operations":capacity,"pending_depth":4,"ban_depth":10});
    dispatch(
        &mut world,
        json!({"op":"pending_queue_configure","profile":profile}),
        vec![],
    )
    .unwrap();
    (world, keys)
}
fn shift_queue_for_unit_test(world: &mut World) {
    let mut queue = world.pending_queue.take().unwrap();
    queue.closed(world, &[]).unwrap();
    world.pending_queue = Some(queue);
}
fn signature(key: &SigningKey, hash: &[u8]) -> DecoratedSignature {
    DecoratedSignature {
        hint: SignatureHint(key.verifying_key().to_bytes()[28..].try_into().unwrap()),
        signature: key.sign(hash).to_bytes().to_vec().try_into().unwrap(),
    }
}
fn signed(
    world: &World,
    key: &SigningKey,
    mut envelope: TransactionEnvelope,
) -> TransactionEnvelope {
    let hash = envelope_auth::envelope_hash(
        world.config.network.as_slice().try_into().unwrap(),
        &envelope,
    )
    .unwrap();
    match &mut envelope {
        TransactionEnvelope::Tx(tx) => {
            tx.signatures = vec![signature(key, &hash)].try_into().unwrap()
        }
        TransactionEnvelope::TxFeeBump(tx) => {
            tx.signatures = vec![signature(key, &hash)].try_into().unwrap()
        }
        _ => unreachable!(),
    }
    envelope
}
fn create(world: &World, key: &SigningKey, destinations: &[u8], bid: u32) -> TransactionEnvelope {
    signed(
        world,
        key,
        TransactionEnvelope::Tx(TransactionV1Envelope {
            tx: Transaction {
                source_account: MuxedAccount::Ed25519(Uint256(key.verifying_key().to_bytes())),
                fee: bid,
                seq_num: SequenceNumber((100i64 << 32) + 1),
                operations: destinations
                    .iter()
                    .map(|v| Operation {
                        source_account: None,
                        body: OperationBody::CreateAccount(CreateAccountOp {
                            destination: fixture_signing::account_id(&SigningKey::from_bytes(
                                &[*v; 32],
                            )),
                            starting_balance: 10_000_000,
                        }),
                    })
                    .collect::<Vec<_>>()
                    .try_into()
                    .unwrap(),
                ..Default::default()
            },
            signatures: VecM::default(),
        }),
    )
}
fn wrap(
    world: &World,
    inner: TransactionEnvelope,
    key: &SigningKey,
    bid: i64,
) -> TransactionEnvelope {
    let TransactionEnvelope::Tx(inner) = inner else {
        panic!("signed inner")
    };
    signed(
        world,
        key,
        TransactionEnvelope::TxFeeBump(FeeBumpTransactionEnvelope {
            tx: FeeBumpTransaction {
                fee_source: MuxedAccount::Ed25519(Uint256(key.verifying_key().to_bytes())),
                fee: bid,
                inner_tx: FeeBumpTransactionInnerTx::Tx(inner),
                ext: FeeBumpTransactionExt::V0,
            },
            signatures: VecM::default(),
        }),
    )
}
fn send(world: &mut World, envelope: &TransactionEnvelope) -> (Value, Vec<Vec<u8>>) {
    dispatch(
        world,
        json!({"op":"pending_queue_submit"}),
        vec![xdr(envelope).unwrap()],
    )
    .unwrap()
}
fn result(response: &(Value, Vec<Vec<u8>>)) -> TransactionResult {
    read(&response.1[index(&response.0, "transactionResult").unwrap()]).unwrap()
}
fn close(world: &mut World, time: u64) -> (Value, Vec<Vec<u8>>) {
    world
        .config
        .classic_planning_context
        .as_mut()
        .unwrap()
        .ledger_sequence = world.config.sequence;
    let originals = world.pending_queue.as_ref().unwrap().originals();
    let (plan, out) = dispatch(
        world,
        json!({"op":"plan_creation_batch","closingTime":time.to_string()}),
        originals,
    )
    .unwrap();
    dispatch(
        world,
        json!({"op":"apply_creation_batch"}),
        vec![out[index(&plan, "token").unwrap()].clone()],
    )
    .unwrap()
}

#[test]
fn admission_uses_rust_state_and_full_signed_identity_with_core_source_slot_precedence() {
    let (mut world, keys) = setup(20);
    let original = create(&world, &keys[0], &[90], 1000);
    let ledger = world.entries.clone();
    assert_eq!(send(&mut world, &original).0["status"], "PENDING");
    assert_eq!(
        world.entries, ledger,
        "pending is neither fee debit nor sequence consumption"
    );
    let before = snapshot(&world);
    assert_eq!(send(&mut world, &original).0["status"], "DUPLICATE");
    assert_eq!(snapshot(&world), before);
    let TransactionEnvelope::Tx(mut future) = original.clone() else {
        unreachable!()
    };
    future.tx.seq_num.0 += 1;
    let future = signed(&world, &keys[0], TransactionEnvelope::Tx(future));
    assert_eq!(send(&mut world, &future).0["status"], "TRY_AGAIN_LATER");
    let TransactionEnvelope::Tx(mut variant) = original.clone() else {
        unreachable!()
    };
    variant.signatures = VecM::default();
    assert_eq!(
        send(&mut world, &TransactionEnvelope::Tx(variant)).0["status"],
        "TRY_AGAIN_LATER",
        "signed identity differs, occupancy precedes native signature validation"
    );
    let TransactionEnvelope::Tx(mut older) = original.clone() else {
        unreachable!()
    };
    older.tx.seq_num.0 -= 1;
    older.signatures = VecM::default();
    assert_eq!(
        result(&send(&mut world, &TransactionEnvelope::Tx(older))).result,
        TransactionResultResult::TxBadSeq
    );
    assert_eq!(snapshot(&world), before);
    assert!(dispatch(
        &mut world,
        json!({"op":"pending_queue_submit","accepted":true}),
        vec![xdr(&original).unwrap()]
    )
    .is_err());
    assert_eq!(snapshot(&world), before);
}

#[test]
fn replacements_are_signed_atomic_full_bid_transitions_and_retain_the_original_age() {
    let (mut world, keys) = setup(20);
    let original = create(&world, &keys[0], &[90], 100);
    assert_eq!(send(&mut world, &original).0["status"], "PENDING");
    shift_queue_for_unit_test(&mut world);
    shift_queue_for_unit_test(&mut world);
    let before = snapshot(&world);
    let underbid = wrap(&world, original.clone(), &keys[1], 1999);
    let rejected = send(&mut world, &underbid);
    assert_eq!(
        result(&rejected),
        tx_error(TransactionResultResult::TxInsufficientFee, 2000)
    );
    assert_eq!(snapshot(&world), before);
    let replacement = wrap(&world, original.clone(), &keys[1], 2000);
    let TransactionEnvelope::TxFeeBump(mut bad) = replacement.clone() else {
        unreachable!()
    };
    bad.signatures = VecM::default();
    assert_eq!(
        send(&mut world, &TransactionEnvelope::TxFeeBump(bad)).0["status"],
        "ERROR"
    );
    assert_eq!(
        snapshot(&world),
        before,
        "failed proof must retain old work and commitments"
    );
    let ledger = world.entries.clone();
    assert_eq!(send(&mut world, &replacement).0["status"], "PENDING");
    let q = world.pending_queue.as_ref().unwrap();
    assert_eq!(q.records[&fixture_signing::account_id(&keys[0])].age, 2);
    assert_eq!(
        q.full_fees(&fixture_signing::account_id(&keys[0])).unwrap(),
        0
    );
    assert_eq!(
        q.full_fees(&fixture_signing::account_id(&keys[1])).unwrap(),
        2000
    );
    assert_eq!(world.entries, ledger);
    assert_eq!(
        send(&mut world, &original).0["status"],
        "DUPLICATE",
        "queued wrapper covers exact signed inner"
    );
}

#[test]
fn shared_payer_maximum_bid_commitments_reject_overcommit_without_releasing_other_work() {
    let (mut world, keys) = setup(20);
    let payer_id = fixture_signing::account_id(&keys[2]);
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: payer_id.clone(),
    }))
    .unwrap();
    let mut entry: LedgerEntry = read(&world.entries[&key].0).unwrap();
    let LedgerEntryData::Account(account) = &mut entry.data else {
        unreachable!()
    };
    account.balance = 10_004_000;
    world.entries.insert(key, (xdr(&entry).unwrap(), None));
    let a = wrap(&world, create(&world, &keys[0], &[90], 100), &keys[2], 2001);
    let b = wrap(&world, create(&world, &keys[1], &[91], 100), &keys[2], 2001);
    assert_eq!(send(&mut world, &a).0["status"], "PENDING");
    let before = snapshot(&world);
    assert_eq!(
        result(&send(&mut world, &b)),
        tx_error(TransactionResultResult::TxInsufficientBalance, 0)
    );
    assert_eq!(snapshot(&world), before);
    assert_eq!(
        world
            .pending_queue
            .as_ref()
            .unwrap()
            .full_fees(&payer_id)
            .unwrap(),
        2001
    );
}

#[test]
fn strict_rate_eviction_is_staged_with_bans_floors_and_explicit_unqualified_ties() {
    let (mut world, keys) = setup(2);
    let a = create(&world, &keys[0], &[90], 100);
    let b = create(&world, &keys[1], &[91], 200);
    let c = create(&world, &keys[2], &[92], 300);
    send(&mut world, &a);
    send(&mut world, &b);
    let before = snapshot(&world);
    let TransactionEnvelope::Tx(mut bad) = c.clone() else {
        unreachable!()
    };
    bad.signatures = VecM::default();
    assert_eq!(
        send(&mut world, &TransactionEnvelope::Tx(bad)).0["status"],
        "ERROR"
    );
    assert_eq!(
        snapshot(&world),
        before,
        "validation failure cannot commit the staged eviction"
    );
    let ledger = world.entries.clone();
    assert_eq!(send(&mut world, &c).0["status"], "PENDING");
    assert_eq!(world.entries, ledger);
    let q = world.pending_queue.as_ref().unwrap();
    assert_eq!(q.records.len(), 2);
    assert!(!q.records.contains_key(&source(&a)));
    assert!(q.banned(&envelopes::full_hash(&a).unwrap()));
    assert_eq!(send(&mut world, &a).0["status"], "TRY_AGAIN_LATER");
    let low = create(&world, &keys[0], &[93], 100);
    assert_eq!(
        result(&send(&mut world, &low)),
        tx_error(TransactionResultResult::TxInsufficientFee, 101)
    );
    assert!(world
        .pending_queue
        .as_ref()
        .unwrap()
        .banned(&envelopes::full_hash(&low).unwrap()));

    let (mut tied, keys) = setup(2);
    let a = create(&tied, &keys[0], &[90], 100);
    let b = create(&tied, &keys[1], &[91], 100);
    let c = create(&tied, &keys[2], &[92], 300);
    send(&mut tied, &a);
    send(&mut tied, &b);
    let before = snapshot(&tied);
    let error = dispatch(
        &mut tied,
        json!({"op":"pending_queue_submit"}),
        vec![xdr(&c).unwrap()],
    )
    .unwrap_err();
    assert!(error.contains("UNQUALIFIED_NATIVE_QUEUE_EVICTION_TIE"));
    assert_eq!(snapshot(&tied), before);
}

#[test]
fn queue_snapshot_import_fails_closed_and_keeps_original_admission_state_and_fork_isolation() {
    let (mut world, keys) = setup(20);
    let original = create(&world, &keys[0], &[90], 1000);
    send(&mut world, &original);
    let (meta, blobs) = export(&world).unwrap();
    assert_eq!(meta["schema"], 4);
    let before = snapshot(&world);
    let mut fork = World::default();
    let mut restore = meta.clone();
    restore["op"] = json!("import");
    dispatch(&mut fork, restore, blobs.clone()).unwrap();
    assert_eq!(snapshot(&fork), before);
    shift_queue_for_unit_test(&mut fork);
    assert_ne!(snapshot(&fork), before);
    assert_eq!(snapshot(&world), before);
    for variant in [
        "schema",
        "version",
        "age",
        "duplicate-source",
        "ban-depth",
        "policy",
        "binding",
        "unknown",
    ] {
        let mut forged = meta.clone();
        let mut input = blobs.clone();
        forged["op"] = json!("import");
        match variant {
            "schema" => forged["schema"] = json!(3),
            "version" => forged["pendingQueue"]["version"] = json!(2),
            "age" => forged["pendingQueue"]["records"][0]["age"] = json!(4),
            "duplicate-source" => {
                let row = forged["pendingQueue"]["records"][0].clone();
                forged["pendingQueue"]["records"]
                    .as_array_mut()
                    .unwrap()
                    .push(row);
            }
            "ban-depth" => {
                forged["pendingQueue"]["bans"].as_array_mut().unwrap().pop();
            }
            "policy" => forged["config"]["envelope_auth"] = json!("bypass"),
            "binding" => {
                let n = index(&forged["pendingQueue"]["records"][0], "envelope").unwrap();
                let TransactionEnvelope::Tx(mut tx) = original.clone() else {
                    unreachable!()
                };
                tx.signatures = VecM::default();
                input[n] = xdr(&TransactionEnvelope::Tx(tx)).unwrap();
            }
            "unknown" => forged["pendingQueue"]["records"][0]["accepted"] = json!(true),
            _ => unreachable!(),
        }
        assert!(dispatch(&mut world, forged, input).is_err(), "{variant}");
        assert_eq!(snapshot(&world), before, "{variant}");
    }
    let result = dispatch(
        &mut world,
        json!({"op":"configure","patch":{"network":vec![9;32]}}),
        vec![],
    );
    assert!(result.is_err());
    assert_eq!(snapshot(&world), before);
    for (policy, value) in [("envelope_auth", "bypass"), ("contract_auth", "bypass")] {
        let patch = serde_json::Map::from_iter([(policy.to_owned(), json!(value))]);
        assert!(dispatch(&mut world, json!({"op":"configure","patch":patch}), vec![]).is_err());
        assert_eq!(
            snapshot(&world),
            before,
            "queue policy cannot change after creation"
        );
    }
    for field in ["envelopePolicy", "contractPolicy"] {
        let mut forged = meta.clone();
        forged["op"] = json!("import");
        forged["pendingQueue"][field] = json!("bypass");
        assert!(dispatch(&mut world, forged, blobs.clone()).is_err());
        assert_eq!(snapshot(&world), before, "forged queue policy marker");
    }
}

#[test]
fn real_native_close_owns_removal_aging_bans_replay_and_stale_candidate_rejection() {
    let (mut world, keys) = setup(20);
    let deferred = create(&world, &keys[0], &[90, 91, 92], 1000);
    let included = create(&world, &keys[1], &[93, 94], 40_000);
    send(&mut world, &deferred);
    send(&mut world, &included);
    let before = snapshot(&world);
    assert!(dispatch(
        &mut world,
        json!({"op":"plan_creation_batch","closingTime":"1700000005"}),
        vec![xdr(&included).unwrap()]
    )
    .is_err());
    assert_eq!(snapshot(&world), before);
    let (reply, out) = close(&mut world, 1_700_000_005);
    let receipt = bounded_packet(reply, out).unwrap();
    let after = snapshot(&world);
    assert_eq!(
        dispatch(
            &mut world,
            json!({"op":"verify_creation_batch"}),
            vec![receipt]
        )
        .unwrap()
        .0["verified"],
        true
    );
    assert_eq!(snapshot(&world), after);
    let q = world.pending_queue.as_ref().unwrap();
    assert_eq!(q.records.len(), 1);
    assert_eq!(q.records[&source(&deferred)].age, 1);
    assert!(q.banned(&envelopes::full_hash(&included).unwrap()));
    for n in 2..=4 {
        close(&mut world, 1_700_000_000 + n * 5);
    }
    let q = world.pending_queue.as_ref().unwrap();
    assert!(q.records.is_empty());
    assert!(q.banned(&envelopes::full_hash(&deferred).unwrap()));
    assert_eq!(q.full_fees(&source(&deferred)).unwrap(), 0);
    for n in 5..=13 {
        close(&mut world, 1_700_000_000 + n * 5);
    }
    assert!(world
        .pending_queue
        .as_ref()
        .unwrap()
        .banned(&envelopes::full_hash(&deferred).unwrap()));
    close(&mut world, 1_700_000_070);
    assert!(!world
        .pending_queue
        .as_ref()
        .unwrap()
        .banned(&envelopes::full_hash(&deferred).unwrap()));
    assert_eq!(send(&mut world, &deferred).0["status"], "PENDING");

    let inputs = world.pending_queue.as_ref().unwrap().originals();
    world
        .config
        .classic_planning_context
        .as_mut()
        .unwrap()
        .ledger_sequence = world.config.sequence;
    let (plan, out) = dispatch(
        &mut world,
        json!({"op":"plan_creation_batch","closingTime":"1700000080"}),
        inputs,
    )
    .unwrap();
    let token = out[index(&plan, "token").unwrap()].clone();
    let fresh = create(&world, &keys[2], &[95], 1000);
    send(&mut world, &fresh);
    let state = snapshot(&world);
    assert!(dispatch(
        &mut world,
        json!({"op":"apply_creation_batch"}),
        vec![token]
    )
    .is_err());
    assert_eq!(
        snapshot(&world),
        state,
        "new native admission invalidates earlier selected preview"
    );
}

mod lifecycle_reference;

#[test]
fn post_close_revalidation_removes_all_overcommitted_payer_work_without_ledger_debits() {
    let (mut world, keys) = setup(20);
    let a = wrap(&world, create(&world, &keys[0], &[90], 100), &keys[2], 400);
    let b = wrap(&world, create(&world, &keys[1], &[91], 100), &keys[2], 400);
    let unrelated = create(&world, &keys[3], &[92], 100);
    for tx in [&a, &b, &unrelated] {
        assert_eq!(send(&mut world, tx).0["status"], "PENDING");
    }
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: fixture_signing::account_id(&keys[2]),
    }))
    .unwrap();
    let mut entry: LedgerEntry = read(&world.entries[&key].0).unwrap();
    let LedgerEntryData::Account(account) = &mut entry.data else {
        unreachable!()
    };
    account.balance = 2 * i64::from(world.config.base_reserve) + 500;
    world.entries.insert(key, (xdr(&entry).unwrap(), None));
    world.config.sequence += 1;
    let ledger = world.entries.clone();
    let mut queue = world.pending_queue.take().unwrap();
    queue.closed(&world, &[]).unwrap();
    world.pending_queue = Some(queue);
    assert_eq!(
        world.entries, ledger,
        "pending removal does not charge or consume sequence"
    );
    assert_eq!(world.pending_queue.as_ref().unwrap().records.len(), 1);
    for tx in [&a, &b] {
        assert_eq!(send(&mut world, tx).0["status"], "TRY_AGAIN_LATER");
    }
    assert_eq!(send(&mut world, &unrelated).0["status"], "DUPLICATE");
    let state = snapshot(&world);
    let (meta, blobs) = export(&world).unwrap();
    let mut restored = World::default();
    let mut request = meta;
    request["op"] = json!("import");
    dispatch(&mut restored, request, blobs).unwrap();
    assert_eq!(snapshot(&restored), state);
}

mod production_reference;
