use super::super::metadata as native_metadata;
use super::super::transaction as candidate;
use super::*;
use ed25519_dalek::{Signer as _, SigningKey};
use std::collections::BTreeSet;

fn vectors() -> Value {
    let path = std::env::var("COLIBRI_CREATE_ACCOUNT_VECTORS").unwrap_or_else(|_| {
        format!(
            "{}/../fixtures/create-account-core.json",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    serde_json::from_str(
        &std::fs::read_to_string(path).expect("complete Core transaction witnesses required"),
    )
    .unwrap()
}
fn signing_world() -> (World, SigningKey, TransactionV1Envelope) {
    let mut world = World::default();
    let key = fixture_signing::unit_key();
    let source = fixture_signing::account_id(&key);
    add(&mut world, source.clone(), 100_000_000);
    let envelope = TransactionV1Envelope {
        tx: Transaction {
            source_account: MuxedAccount::Ed25519(Uint256(key.verifying_key().to_bytes())),
            fee: 100,
            seq_num: SequenceNumber((100i64 << 32) + 1),
            cond: Preconditions::None,
            memo: Memo::None,
            operations: vec![Operation {
                source_account: None,
                body: OperationBody::CreateAccount(CreateAccountOp {
                    destination: id(55),
                    starting_balance: 10_000_000,
                }),
            }]
            .try_into()
            .unwrap(),
            ext: TransactionExt::V0,
        },
        signatures: VecM::default(),
    };
    (world, key, envelope)
}
fn sign(world: &World, key: &SigningKey, envelope: &mut TransactionV1Envelope) {
    let hash = envelope_auth::envelope_hash(
        world.config.network.as_slice().try_into().unwrap(),
        &TransactionEnvelope::Tx(envelope.clone()),
    )
    .unwrap();
    let public = key.verifying_key().to_bytes();
    envelope.signatures = vec![DecoratedSignature {
        hint: SignatureHint(public[28..].try_into().unwrap()),
        signature: key.sign(&hash).to_bytes().to_vec().try_into().unwrap(),
    }]
    .try_into()
    .unwrap();
}

#[test]
fn pending_admission_context_preserves_original_proofs_without_waiving_live_revalidation() {
    let (mut world, key, mut envelope) = signing_world();
    envelope.tx.fee = 1000;
    sign(&world, &key, &mut envelope);
    let wire = xdr(&TransactionEnvelope::Tx(envelope.clone())).unwrap();
    let admission = dispatch(
        &mut world,
        json!({"op":"validate_creation_transaction"}),
        vec![wire.clone()],
    )
    .unwrap();
    let witness = admission.1[index(&admission.0, "admissionWitness").unwrap()].clone();
    let source = fixture_signing::account_id(&key);
    let source_key = account_key(&source).unwrap();
    let mut revoked = load_account(&world, &source).unwrap();
    account_mut(&mut revoked).unwrap().thresholds.0 = [0, 1, 1, 1];
    world
        .entries
        .insert(source_key.clone(), (xdr(&revoked).unwrap(), None));
    world.config.base_fee = 137;
    let before = snapshot(&world);
    let decision = dispatch(
        &mut world,
        json!({"op":"verify_creation_admission"}),
        vec![wire.clone(), witness.clone()],
    )
    .unwrap();
    assert_eq!(decision.0["consistent"], true);
    assert_eq!(decision.0["envelopeAuth"], "enforce");
    assert_eq!(snapshot(&world), before);
    assert_eq!(
        dispatch(
            &mut world,
            json!({"op":"verify_creation_proof"}),
            vec![wire.clone()]
        )
        .unwrap()
        .0["proof"],
        "rejected"
    );
    let current = dispatch(
        &mut world,
        json!({"op":"validate_creation_transaction","context":"collection"}),
        vec![wire.clone()],
    )
    .unwrap();
    assert_eq!(current.0["accepted"], false);
    assert_eq!(current.0["charged"], "0");
    let result: TransactionResult = read(&current.1[0]).unwrap();
    assert!(matches!(result.result, TransactionResultResult::TxBadAuth));
    assert_eq!(snapshot(&world), before);
    let mut different = envelope.clone();
    different.tx.fee += 1;
    sign(&world, &key, &mut different);
    assert_eq!(
        dispatch(
            &mut world,
            json!({"op":"verify_creation_admission"}),
            vec![
                xdr(&TransactionEnvelope::Tx(different)).unwrap(),
                witness.clone()
            ]
        )
        .unwrap()
        .0["consistent"],
        false
    );
    account_mut(&mut revoked).unwrap().seq_num.0 += 1;
    world
        .entries
        .insert(source_key.clone(), (xdr(&revoked).unwrap(), None));
    assert_eq!(
        dispatch(
            &mut world,
            json!({"op":"verify_creation_admission"}),
            vec![wire.clone(), witness.clone()]
        )
        .unwrap()
        .0["consistent"],
        false
    );
    account_mut(&mut revoked).unwrap().seq_num.0 -= 1;
    world
        .entries
        .insert(source_key.clone(), (xdr(&revoked).unwrap(), None));
    envelope.signatures = VecM::default();
    assert_eq!(
        dispatch(
            &mut world,
            json!({"op":"verify_creation_admission"}),
            vec![xdr(&TransactionEnvelope::Tx(envelope)).unwrap(), witness]
        )
        .unwrap()
        .0["consistent"],
        false
    );
    world.entries.remove(&source_key);
    assert_eq!(
        dispatch(
            &mut world,
            json!({"op":"verify_creation_admission"}),
            vec![
                wire.clone(),
                admission.1[index(&admission.0, "admissionWitness").unwrap()].clone()
            ]
        )
        .unwrap()
        .0["consistent"],
        false
    );
    assert!(dispatch(
        &mut world,
        json!({"op":"verify_creation_admission"}),
        vec![wire]
    )
    .is_err());
}

#[test]
fn pending_v2_admission_remains_restorable_across_nomination_exclusion_and_clock_changes() {
    let (mut world, key, mut envelope) = signing_world();
    envelope.tx.seq_num.0 = 101i64 << 32;
    envelope.tx.cond = Preconditions::V2(PreconditionsV2 {
        time_bounds: None,
        ledger_bounds: None,
        min_seq_num: Some(SequenceNumber(0)),
        min_seq_age: Duration(0),
        min_seq_ledger_gap: 0,
        extra_signers: VecM::default(),
    });
    sign(&world, &key, &mut envelope);
    let wire = xdr(&TransactionEnvelope::Tx(envelope)).unwrap();
    let admission = dispatch(
        &mut world,
        json!({"op":"validate_creation_transaction"}),
        vec![wire.clone()],
    )
    .unwrap();
    assert_eq!(admission.0["accepted"], true);
    let witness = admission.1[index(&admission.0, "admissionWitness").unwrap()].clone();
    world.config.sequence = 101;
    world.config.timestamp = "1800000000".into();
    let before = snapshot(&world);
    assert_eq!(
        dispatch(
            &mut world,
            json!({"op":"verify_creation_admission"}),
            vec![wire.clone(), witness]
        )
        .unwrap()
        .0["consistent"],
        true
    );
    assert_eq!(
        dispatch(
            &mut world,
            json!({"op":"validate_creation_transaction","context":"collection"}),
            vec![wire]
        )
        .unwrap()
        .0["accepted"],
        false
    );
    assert_eq!(snapshot(&world), before);
}

#[test]
fn explicit_envelope_bypass_reports_no_verified_proof_and_keeps_native_fee_and_state_rules() {
    let (mut world, key, envelope) = signing_world();
    let wire = xdr(&TransactionEnvelope::Tx(envelope.clone())).unwrap();
    let strict = dispatch(
        &mut world,
        json!({"op":"verify_creation_proof"}),
        vec![wire.clone()],
    )
    .unwrap();
    assert_eq!(strict.0["proof"], "rejected");
    world.config.envelope_auth = EnvelopeAuthPolicy::Bypass;
    let before = snapshot(&world);
    let decision = dispatch(
        &mut world,
        json!({"op":"verify_creation_proof"}),
        vec![wire.clone()],
    )
    .unwrap();
    assert_eq!(decision.0["proof"], "bypassed");
    assert_eq!(decision.0["envelopeAuth"], "bypass");
    assert!(decision.0.get("verified").is_none());
    let admission = dispatch(
        &mut world,
        json!({"op":"validate_creation_transaction"}),
        vec![wire.clone()],
    )
    .unwrap();
    assert_eq!(admission.0["accepted"], true);
    assert_eq!(snapshot(&world), before);
    for (fee, sequence, source, expected) in [
        (
            99,
            envelope.tx.seq_num.0,
            envelope.tx.source_account.clone(),
            TransactionResultResult::TxInsufficientFee,
        ),
        (
            100,
            envelope.tx.seq_num.0 + 1,
            envelope.tx.source_account.clone(),
            TransactionResultResult::TxBadSeq,
        ),
        (
            100_000_000,
            envelope.tx.seq_num.0,
            envelope.tx.source_account.clone(),
            TransactionResultResult::TxInsufficientBalance,
        ),
        (
            100,
            envelope.tx.seq_num.0,
            MuxedAccount::Ed25519(Uint256([201; 32])),
            TransactionResultResult::TxNoAccount,
        ),
    ] {
        let mut invalid = envelope.clone();
        invalid.tx.fee = fee;
        invalid.tx.seq_num.0 = sequence;
        invalid.tx.source_account = source;
        let reply = dispatch(
            &mut world,
            json!({"op":"validate_creation_transaction"}),
            vec![xdr(&TransactionEnvelope::Tx(invalid)).unwrap()],
        )
        .unwrap();
        let result: TransactionResult = read(&reply.1[0]).unwrap();
        assert_eq!(result.result, expected);
        assert_eq!(snapshot(&world), before);
    }
    world.config.sequence += 1;
    let applied = dispatch(
        &mut world,
        json!({"op":"apply_creation_transaction"}),
        vec![wire],
    )
    .unwrap();
    assert_eq!(applied.0["phase"], "applied");
    assert_eq!(applied.0["charged"], "100");
    assert_eq!(applied.0["envelopeAuth"], "bypass");
    assert_eq!(
        account(&load_account(&world, &fixture_signing::account_id(&key)).unwrap())
            .unwrap()
            .balance,
        89_999_900
    );
    let replay_blobs = vec![
        xdr(&TransactionEnvelope::Tx(envelope)).unwrap(),
        applied.1[index(&applied.0, "replayWitness").unwrap()].clone(),
        applied.1[index(&applied.0, "transactionResult").unwrap()].clone(),
        applied.1[index(&applied.0, "transactionMeta").unwrap()].clone(),
        applied.1[index(&applied.0, "feeChanges").unwrap()].clone(),
    ];
    assert_eq!(
        dispatch(
            &mut world,
            json!({"op":"verify_creation_transaction"}),
            replay_blobs.clone()
        )
        .unwrap()
        .0["verified"],
        true
    );
    world.config.envelope_auth = EnvelopeAuthPolicy::Enforce;
    assert!(dispatch(
        &mut world,
        json!({"op":"verify_creation_transaction"}),
        replay_blobs
    )
    .unwrap_err()
    .contains("policy mismatch"));
}

#[test]
fn public_creation_bridge_uses_real_signatures_fees_and_native_metadata_without_host_budgets() {
    let (mut world, key, mut envelope) = signing_world();
    sign(&world, &key, &mut envelope);
    let wire = xdr(&TransactionEnvelope::Tx(envelope)).unwrap();
    let before = snapshot(&world);
    let admission = dispatch(
        &mut world,
        json!({"op":"validate_creation_transaction"}),
        vec![wire.clone()],
    )
    .unwrap();
    assert_eq!(admission.0["accepted"], true);
    assert_eq!(admission.0["charged"], "0");
    assert_eq!(snapshot(&world), before);
    world.config.sequence += 1;
    world.config.cpu_limit = 1;
    world.config.memory_limit = 1;
    let output = dispatch(
        &mut world,
        json!({"op":"apply_creation_transaction"}),
        vec![wire],
    )
    .unwrap();
    assert_eq!(output.0["phase"], "applied");
    assert_eq!(output.0["success"], true);
    assert_eq!(output.0["charged"], "100");
    let result: TransactionResult =
        read(&output.1[output.0["transactionResult"].as_u64().unwrap() as usize]).unwrap();
    assert_eq!(result.fee_charged, 100);
    assert!(matches!(
        result.result,
        TransactionResultResult::TxSuccess(_)
    ));
    let meta: TransactionMeta =
        read(&output.1[output.0["transactionMeta"].as_u64().unwrap() as usize]).unwrap();
    let TransactionMeta::V4(meta) = meta else {
        panic!("native v4")
    };
    assert!(meta.soroban_meta.is_none());
    assert_eq!(meta.operations.len(), 1);
    let destination = load_account(&world, &id(55)).unwrap();
    assert_eq!(account(&destination).unwrap().balance, 10_000_000);
    assert_eq!(account(&destination).unwrap().seq_num.0, 101i64 << 32);
    let source = load_account(&world, &fixture_signing::account_id(&key)).unwrap();
    assert_eq!(account(&source).unwrap().balance, 89_999_900);
    assert_eq!(account(&source).unwrap().seq_num.0, (100i64 << 32) + 1);
    assert_eq!(metadata()["classicTransactions"], "account-creation-v1");
}

#[test]
fn public_creation_bridge_keeps_admission_quote_distinct_from_debit_and_included_rollback() {
    let (mut world, key, mut envelope) = signing_world();
    let unsigned = xdr(&TransactionEnvelope::Tx(envelope.clone())).unwrap();
    let before = snapshot(&world);
    let admission = dispatch(
        &mut world,
        json!({"op":"validate_creation_transaction"}),
        vec![unsigned.clone()],
    )
    .unwrap();
    assert_eq!(admission.0["accepted"], false);
    assert_eq!(admission.0["charged"], "0");
    let result: TransactionResult = read(&admission.1[0]).unwrap();
    assert!(matches!(result.result, TransactionResultResult::TxBadAuth));
    assert_eq!(result.fee_charged, 100);
    let rejected = dispatch(
        &mut world,
        json!({"op":"apply_creation_transaction"}),
        vec![unsigned],
    )
    .unwrap();
    assert_eq!(rejected.0["phase"], "rejected");
    assert_eq!(rejected.0["charged"], "0");
    assert!(rejected.0["transactionMeta"].is_null());
    assert_eq!(snapshot(&world), before);
    let mut operations = envelope.tx.operations.to_vec();
    if let OperationBody::CreateAccount(op) = &mut operations[0].body {
        op.starting_balance = 9_999_999;
    } else {
        unreachable!()
    }
    envelope.tx.operations = operations.try_into().unwrap();
    sign(&world, &key, &mut envelope);
    world.config.sequence += 1;
    let failed = dispatch(
        &mut world,
        json!({"op":"apply_creation_transaction"}),
        vec![xdr(&TransactionEnvelope::Tx(envelope)).unwrap()],
    )
    .unwrap();
    assert_eq!(failed.0["phase"], "applied");
    assert_eq!(failed.0["success"], false);
    assert_eq!(failed.0["charged"], "100");
    assert!(!world.entries.contains_key(&account_key(&id(55)).unwrap()));
    let source = load_account(&world, &fixture_signing::account_id(&key)).unwrap();
    assert_eq!(account(&source).unwrap().balance, 99_999_900);
    assert_eq!(account(&source).unwrap().seq_num.0, (100i64 << 32) + 1);
}

#[test]
fn creation_native_replay_checks_original_envelope_and_every_retained_byte_without_mutation() {
    let (mut world, key, mut envelope) = signing_world();
    sign(&world, &key, &mut envelope);
    let wire = xdr(&TransactionEnvelope::Tx(envelope)).unwrap();
    world.config.sequence += 1;
    let (reply, output) = dispatch(
        &mut world,
        json!({"op":"apply_creation_transaction","localTime":"123"}),
        vec![wire.clone()],
    )
    .unwrap();
    let inputs = vec![
        wire,
        output[index(&reply, "replayWitness").unwrap()].clone(),
        output[index(&reply, "transactionResult").unwrap()].clone(),
        output[index(&reply, "transactionMeta").unwrap()].clone(),
        output[index(&reply, "feeChanges").unwrap()].clone(),
    ];
    let before = snapshot(&world);
    assert_eq!(
        dispatch(
            &mut world,
            json!({"op":"verify_creation_transaction"}),
            inputs.clone()
        )
        .unwrap()
        .0["verified"],
        true
    );
    assert_eq!(snapshot(&world), before);
    for field in 0..5 {
        let mut changed = inputs.clone();
        changed[field].push(0);
        let decision = dispatch(
            &mut world,
            json!({"op":"verify_creation_transaction"}),
            changed,
        );
        assert!(
            decision.is_err() || decision.unwrap().0["verified"] == false,
            "tampered field{field}"
        );
        assert_eq!(snapshot(&world), before);
    }
    let mut changed = inputs;
    let mut result: TransactionResult = read(&changed[2]).unwrap();
    result.fee_charged += 1;
    changed[2] = xdr(&result).unwrap();
    assert_eq!(
        dispatch(
            &mut world,
            json!({"op":"verify_creation_transaction"}),
            changed
        )
        .unwrap()
        .0["verified"],
        false
    );
    assert_eq!(snapshot(&world), before);
}

#[test]
fn creation_pending_proof_is_pure_and_independent_of_changed_admission_fee() {
    let (mut world, key, mut envelope) = signing_world();
    let unsigned = xdr(&TransactionEnvelope::Tx(envelope.clone())).unwrap();
    sign(&world, &key, &mut envelope);
    let signed = xdr(&TransactionEnvelope::Tx(envelope)).unwrap();
    world.config.base_fee = 200;
    let before = snapshot(&world);
    assert_eq!(
        dispatch(
            &mut world,
            json!({"op":"verify_creation_proof"}),
            vec![signed.clone()]
        )
        .unwrap()
        .0["proof"],
        "verified"
    );
    assert_eq!(
        dispatch(
            &mut world,
            json!({"op":"verify_creation_proof"}),
            vec![unsigned]
        )
        .unwrap()
        .0["proof"],
        "rejected"
    );
    assert_eq!(
        dispatch(
            &mut world,
            json!({"op":"validate_creation_transaction"}),
            vec![signed]
        )
        .unwrap()
        .0["accepted"],
        false
    );
    assert_eq!(snapshot(&world), before);
}

#[test]
fn creation_queue_collection_keeps_current_fee_and_nomination_predicate_separate_from_admission() {
    let (mut world, key, mut envelope) = signing_world();
    sign(&world, &key, &mut envelope);
    let wire = xdr(&TransactionEnvelope::Tx(envelope.clone())).unwrap();
    let before = snapshot(&world);
    let admission = dispatch(
        &mut world,
        json!({"op":"validate_creation_transaction"}),
        vec![wire.clone()],
    )
    .unwrap();
    assert_eq!(admission.0["accepted"], true);
    assert_eq!(admission.0["context"], "admission");
    let collected = dispatch(
        &mut world,
        json!({"op":"validate_creation_transaction","context":"collection"}),
        vec![wire.clone()],
    )
    .unwrap();
    assert_eq!(collected.0["collectable"], true);
    assert_eq!(snapshot(&world), before);
    world.config.base_fee = 200;
    let before = snapshot(&world);
    let rejected = dispatch(
        &mut world,
        json!({"op":"validate_creation_transaction","context":"collection"}),
        vec![wire.clone()],
    )
    .unwrap();
    assert_eq!(rejected.0["accepted"], false);
    assert_eq!(rejected.0["charged"], "0");
    assert!(matches!(
        read::<TransactionResult>(&rejected.1[0]).unwrap().result,
        TransactionResultResult::TxInsufficientFee
    ));
    assert_eq!(snapshot(&world), before);
    world.config.base_fee = 100;
    let source = fixture_signing::account_id(&key);
    let mut entry = load_account(&world, &source).unwrap();
    account_mut(&mut entry).unwrap().seq_num.0 = (101i64 << 32) - 1;
    world
        .entries
        .insert(account_key(&source).unwrap(), (xdr(&entry).unwrap(), None));
    envelope.tx.seq_num.0 = 101i64 << 32;
    sign(&world, &key, &mut envelope);
    let wire = xdr(&TransactionEnvelope::Tx(envelope)).unwrap();
    let before = snapshot(&world);
    for context in ["admission", "collection"] {
        let result = dispatch(
            &mut world,
            json!({"op":"validate_creation_transaction","context":context}),
            vec![wire.clone()],
        )
        .unwrap();
        assert_eq!(result.0["accepted"], true);
        assert_eq!(result.0["collectable"], false);
        assert_eq!(snapshot(&world), before);
    }
    assert!(dispatch(
        &mut world,
        json!({"op":"validate_creation_transaction","context":true}),
        vec![wire]
    )
    .is_err());
    assert_eq!(snapshot(&world), before);
}

pub(super) fn assert_metadata(actual: &TransactionMeta, expected: &TransactionMeta, name: &str) {
    let (TransactionMeta::V4(actual), TransactionMeta::V4(expected)) = (actual, expected) else {
        panic!("complete native V4 metadata required: {name}")
    };
    assert_eq!(actual.ext, expected.ext, "metadata extension: {name}");
    assert_eq!(
        native_metadata::grouped(&actual.tx_changes_before),
        native_metadata::grouped(&expected.tx_changes_before),
        "native pre-operation changes: {name}"
    );
    assert_eq!(
        actual.operations.len(),
        expected.operations.len(),
        "operation metadata including rollback: {name}"
    );
    for (index, (actual, expected)) in actual
        .operations
        .iter()
        .zip(expected.operations.iter())
        .enumerate()
    {
        assert_eq!(
            actual.ext, expected.ext,
            "operation extension {index}: {name}"
        );
        assert_eq!(
            native_metadata::grouped(&actual.changes),
            native_metadata::grouped(&expected.changes),
            "all operation change fields and per-key order {index}: {name}"
        );
        assert_eq!(
            actual.events, expected.events,
            "complete ordered operation events {index}: {name}"
        );
    }
    assert_eq!(
        native_metadata::grouped(&actual.tx_changes_after),
        native_metadata::grouped(&expected.tx_changes_after),
        "post-operation changes: {name}"
    );
    assert_eq!(
        actual.soroban_meta, expected.soroban_meta,
        "no fabricated Soroban resource metadata: {name}"
    );
    assert_eq!(
        actual.events, expected.events,
        "ordered native transaction events: {name}"
    );
    assert_eq!(
        actual.diagnostic_events, expected.diagnostic_events,
        "native diagnostic events: {name}"
    );
}

#[test]
fn original_core_envelopes_match_complete_transaction_results_and_final_native_state() {
    let data = vectors();
    assert_eq!(
        data["coreSha256"],
        "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14"
    );
    assert_eq!(data["testingHighLimits"], false);
    let rows = data["cases"].as_array().unwrap();
    let mut count = 0;
    for row in rows.iter().filter(|row| row["protocol"] == PROFILE.1) {
        let name = row["name"].as_str().unwrap();
        let mut world = World::default();
        world.config.sequence = row["ledger"].as_u64().unwrap().try_into().unwrap();
        world.config.timestamp = row["timestamp"]
            .as_str()
            .expect("actual close clock required")
            .into();
        world.config.network = hex(row["networkIdHex"].as_str().unwrap());
        for entry in row["beforeTransaction"]
            .as_array()
            .expect("actual pre-fee capture required, never reverse a fee")
        {
            let key = hex(entry["keyHex"].as_str().unwrap());
            let value = hex(entry["entryHex"].as_str().unwrap());
            validate_entry(&read(&key).unwrap(), &read(&value).unwrap(), None).unwrap();
            assert!(world.entries.insert(key, (value, None)).is_none());
        }
        let configuration = serde_json::to_value(&world.config).unwrap();
        let envelope: TransactionEnvelope =
            read(&hex(row["envelopeHex"].as_str().unwrap())).unwrap();
        let TransactionEnvelope::Tx(envelope) = envelope else {
            panic!("ordinary Core envelope")
        };
        let events = row["classicEventsEnabled"]
            .as_bool()
            .expect("explicit Core event setting");
        let actual = candidate::apply_v1_with_events(&mut world, envelope, None, events).unwrap();
        assert!(actual.included, "{name}");
        let expected: TransactionResult =
            read(&hex(row["transactionResultHex"].as_str().unwrap())).unwrap();
        assert_eq!(
            actual.result, expected,
            "full original result/operation results/fee: {name}"
        );
        let fee_changes = LedgerEntryChanges(
            row["feeProcessingHex"]
                .as_array()
                .unwrap()
                .iter()
                .map(|change| read(&hex(change.as_str().unwrap())).unwrap())
                .collect::<Vec<_>>()
                .try_into()
                .unwrap(),
        );
        assert_eq!(
            native_metadata::grouped(&actual.fee_changes),
            native_metadata::grouped(&fee_changes),
            "every native fee-processing field: {name}"
        );
        assert_metadata(
            actual.metadata.as_ref().expect("included native metadata"),
            &read(&hex(row["transactionMetaHex"].as_str().unwrap())).unwrap(),
            name,
        );
        let entries: BTreeMap<_, _> = row["after"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| {
                (
                    hex(entry["keyHex"].as_str().unwrap()),
                    (hex(entry["entryHex"].as_str().unwrap()), None),
                )
            })
            .collect();
        assert_eq!(entries.len(), row["after"].as_array().unwrap().len());
        assert_eq!(
            world.entries, entries,
            "every native field and consumed sequence: {name}"
        );
        assert_eq!(
            serde_json::to_value(&world.config).unwrap(),
            configuration,
            "no host budget/counter/clock or implicit ledger close: {name}"
        );
        let repeated = candidate::apply_v1(
            &mut world,
            read::<TransactionEnvelope>(&hex(row["envelopeHex"].as_str().unwrap()))
                .and_then(|e| match e {
                    TransactionEnvelope::Tx(e) => Ok(e),
                    _ => Err("v1".into()),
                })
                .unwrap(),
            None,
        )
        .unwrap();
        assert!(!repeated.included);
        assert!(repeated.metadata.is_none());
        assert!(repeated.fee_changes.0.is_empty());
        assert_eq!(repeated.result.result, TransactionResultResult::TxBadSeq);
        assert_eq!(world.entries, entries);
        count += 1;
    }
    assert_eq!(
        count, 42,
        "every selected Core case in both event modes must execute"
    );
}

#[test]
fn signature_fee_sequence_clock_and_operation_rejections_are_pure() {
    for (case, code) in [
        ("unsigned", TransactionResultResult::TxBadAuth),
        ("wrong-proof", TransactionResultResult::TxBadAuth),
        ("fee", TransactionResultResult::TxInsufficientFee),
        ("sequence", TransactionResultResult::TxBadSeq),
        ("balance", TransactionResultResult::TxInsufficientBalance),
        ("extra", TransactionResultResult::TxBadAuthExtra),
    ] {
        let (mut world, key, mut envelope) = signing_world();
        match case {
            "fee" => envelope.tx.fee = 99,
            "sequence" => envelope.tx.seq_num.0 += 1,
            "balance" => {
                let source = accounts::from_muxed(&envelope.tx.source_account);
                let mut e = load_account(&world, &source).unwrap();
                account_mut(&mut e).unwrap().balance = 10_000_099;
                world
                    .entries
                    .insert(account_key(&source).unwrap(), (xdr(&e).unwrap(), None));
            }
            _ => {}
        }
        if case != "unsigned" {
            sign(&world, &key, &mut envelope);
        }
        if case == "wrong-proof" {
            sign(&world, &SigningKey::from_bytes(&[2; 32]), &mut envelope);
        }
        if case == "extra" {
            let proof = envelope.signatures[0].clone();
            envelope.signatures = vec![proof.clone(), proof].try_into().unwrap();
        }
        let before = snapshot(&world);
        let result = candidate::apply_v1(&mut world, envelope, None).unwrap();
        assert!(!result.included, "{case}");
        assert!(
            result.metadata.is_none(),
            "no included metadata on rejected {case}"
        );
        assert!(
            result.fee_changes.0.is_empty(),
            "no fee processing on rejected {case}"
        );
        assert_eq!(
            result.result.fee_charged, 100,
            "Core validation nominal fee, without any debit: {case}"
        );
        assert_eq!(result.result.result, code, "{case}");
        assert_eq!(snapshot(&world), before);
    }
    let (mut world, key, mut envelope) = signing_world();
    envelope.tx.cond = Preconditions::Time(TimeBounds {
        min_time: TimePoint(10),
        max_time: TimePoint(20),
    });
    sign(&world, &key, &mut envelope);
    world.config.enforce_timeout = true;
    let before = snapshot(&world);
    assert!(candidate::apply_v1(&mut world, envelope.clone(), None).is_err());
    assert_eq!(snapshot(&world), before);
    for (clock, code) in [
        (9, TransactionResultResult::TxTooEarly),
        (21, TransactionResultResult::TxTooLate),
    ] {
        let result = candidate::apply_v1(&mut world, envelope.clone(), Some(clock)).unwrap();
        assert_eq!(result.result.result, code);
        assert_eq!(snapshot(&world), before);
    }
    world.config.enforce_timeout = false;
    assert!(
        candidate::apply_v1(&mut world, envelope, None)
            .unwrap()
            .included
    );
}

#[test]
fn sponsorship_contexts_enforce_recursion_completion_and_failure_rollback() {
    use candidate::Sponsorships;
    let mut contexts = Sponsorships::default();
    let success = OperationResult::OpInner(OperationResultTr::BeginSponsoringFutureReserves(
        BeginSponsoringFutureReservesResult::Success,
    ));
    assert_eq!(contexts.begin(&id(1), &id(2)).unwrap(), success);
    assert_eq!(
        contexts.begin(&id(3), &id(2)).unwrap(),
        OperationResult::OpInner(OperationResultTr::BeginSponsoringFutureReserves(
            BeginSponsoringFutureReservesResult::AlreadySponsored
        ))
    );
    for (source, destination) in [(id(2), id(4)), (id(4), id(1))] {
        assert_eq!(
            contexts.begin(&source, &destination).unwrap(),
            OperationResult::OpInner(OperationResultTr::BeginSponsoringFutureReserves(
                BeginSponsoringFutureReservesResult::Recursive
            ))
        );
    }
    assert_eq!(contexts.begin(&id(1), &id(3)).unwrap(), success);
    assert_eq!(
        contexts.end(&id(2)).unwrap(),
        OperationResult::OpInner(OperationResultTr::EndSponsoringFutureReserves(
            EndSponsoringFutureReservesResult::Success
        ))
    );
    assert_eq!(
        contexts.end(&id(3)).unwrap(),
        OperationResult::OpInner(OperationResultTr::EndSponsoringFutureReserves(
            EndSponsoringFutureReservesResult::Success
        ))
    );
    assert_eq!(
        contexts.end(&id(3)).unwrap(),
        OperationResult::OpInner(OperationResultTr::EndSponsoringFutureReserves(
            EndSponsoringFutureReservesResult::NotSponsored
        ))
    );
    let (mut world, key, mut envelope) = signing_world();
    let source = accounts::from_muxed(&envelope.tx.source_account);
    envelope.tx.operations = vec![Operation {
        source_account: None,
        body: OperationBody::BeginSponsoringFutureReserves(BeginSponsoringFutureReservesOp {
            sponsored_id: id(99),
        }),
    }]
    .try_into()
    .unwrap();
    sign(&world, &key, &mut envelope);
    let result = candidate::apply_v1(&mut world, envelope, None).unwrap();
    assert!(result.included);
    assert_eq!(
        result.result.result,
        TransactionResultResult::TxBadSponsorship
    );
    assert_eq!(
        account(&load_account(&world, &source).unwrap())
            .unwrap()
            .balance,
        99_999_900
    );
}

#[test]
fn rejected_validation_fee_quote_uses_operation_count_independently_of_bid_or_debit() {
    for operations in [1usize, 2, 100] {
        for bid in [0, 99, 100, 1_000, u32::MAX] {
            let (mut world, _, mut envelope) = signing_world();
            envelope.tx.fee = bid;
            envelope.tx.operations = vec![envelope.tx.operations[0].clone(); operations]
                .try_into()
                .unwrap();
            let before = snapshot(&world);
            let result = candidate::apply_v1(&mut world, envelope, None).unwrap();
            assert!(!result.included);
            assert_eq!(
                result.result.fee_charged,
                100 * operations as i64,
                "native validation quote, bid {bid}, operations {operations}"
            );
            assert!(result.metadata.is_none());
            assert!(result.fee_changes.0.is_empty());
            assert_eq!(
                snapshot(&world),
                before,
                "nominal validation fee never debits or advances sequence"
            );
        }
    }
}

#[test]
fn matching_preauth_signer_cleanup_retains_native_sponsor_and_failure_phases() {
    for fail in [false, true] {
        let (mut world, _, mut envelope) = signing_world();
        let source = accounts::from_muxed(&envelope.tx.source_account);
        if fail {
            add(&mut world, id(55), 10_000_000);
        }
        add(&mut world, id(77), 30_000_000);
        let hash = envelope_auth::envelope_hash(
            world.config.network.as_slice().try_into().unwrap(),
            &TransactionEnvelope::Tx(envelope.clone()),
        )
        .unwrap();
        let mut owner = load_account(&world, &source).unwrap();
        let native = account_mut(&mut owner).unwrap();
        native.thresholds = Thresholds([0, 1, 1, 1]);
        native.num_sub_entries = 1;
        native.signers = vec![Signer {
            key: SignerKey::PreAuthTx(Uint256(hash)),
            weight: 1,
        }]
        .try_into()
        .unwrap();
        let v2 = accounts::prepare_v2(native).unwrap();
        v2.num_sponsored = 1;
        v2.signer_sponsoring_i_ds = vec![SponsorshipDescriptor(Some(id(77)))]
            .try_into()
            .unwrap();
        world
            .entries
            .insert(account_key(&source).unwrap(), (xdr(&owner).unwrap(), None));
        let mut sponsor = load_account(&world, &id(77)).unwrap();
        accounts::prepare_v2(account_mut(&mut sponsor).unwrap())
            .unwrap()
            .num_sponsoring = 1;
        world.entries.insert(
            account_key(&id(77)).unwrap(),
            (xdr(&sponsor).unwrap(), None),
        );
        envelope.signatures = VecM::default();
        let result = candidate::apply_v1(&mut world, envelope, None).unwrap();
        assert!(result.included);
        assert_eq!(result.result.fee_charged, 100);
        assert_eq!(
            matches!(result.result.result, TransactionResultResult::TxFailed(_)),
            fail
        );
        let owner = load_account(&world, &source).unwrap();
        let native = account(&owner).unwrap();
        assert!(native.signers.is_empty());
        assert_eq!(native.num_sub_entries, 0);
        assert_eq!(accounting::sponsorship(native), (0, 0));
        assert_eq!(native.seq_num.0, (100i64 << 32) + 1);
        assert_eq!(
            accounting::sponsorship(account(&load_account(&world, &id(77)).unwrap()).unwrap()),
            (0, 0)
        );
    }
}

#[test]
fn cleanup_failure_and_wrong_role_cannot_publish_partial_native_state() {
    let mut world = World::default();
    add(&mut world, id(1), 100_000_000);
    let mut entry = load_account(&world, &id(1)).unwrap();
    let native = account_mut(&mut entry).unwrap();
    native.signers = vec![Signer {
        key: SignerKey::PreAuthTx(Uint256([9; 32])),
        weight: 1,
    }]
    .try_into()
    .unwrap();
    world
        .entries
        .insert(account_key(&id(1)).unwrap(), (xdr(&entry).unwrap(), None));
    let before = snapshot(&world);
    let roles = BTreeSet::from([id(1)]);
    assert!(candidate::remove_one_time(&mut world, &roles, [9; 32]).is_err());
    assert_eq!(snapshot(&world), before);
    candidate::remove_one_time(&mut world, &BTreeSet::from([id(99)]), [9; 32]).unwrap();
    assert_eq!(snapshot(&world), before);
    let signatures = VecM::default();
    let mut checker = envelope_auth::SignatureChecker::new([1; 32], &signatures);
    let operation = Operation {
        source_account: None,
        body: OperationBody::CreateAccount(CreateAccountOp {
            destination: id(2),
            starting_balance: 10_000_000,
        }),
    };
    let wrong = load_account(&world, &id(1)).unwrap();
    assert!(envelope_auth::operation_proof(
        &mut checker,
        &id(9),
        &operation,
        Some(account(&wrong).unwrap())
    )
    .is_err());
}

#[test]
fn shared_ordinary_fee_authority_keeps_resource_allowance_separate_from_inclusion() {
    for operations in [1, 2, 100] {
        for base in [1, 100, u32::MAX] {
            let quoted = transaction_fees::inclusion(u32::MAX, 0, base, operations).unwrap();
            assert_eq!(quoted.required, i64::from(base) * operations as i64);
            assert_eq!(quoted.bid, i64::from(u32::MAX));
            assert_eq!(quoted.charged, quoted.bid.min(quoted.required));
        }
    }
    let q = transaction_fees::inclusion(1100, 1000, 100, 1).unwrap();
    assert_eq!((q.bid, q.required, q.charged), (100, 100, 100));
    for (fee, allowance, count) in [(0, 1, 1), (100, -1, 1), (100, 0, 0), (100, 0, 101)] {
        assert!(transaction_fees::inclusion(fee, allowance, 100, count).is_err());
    }
}

#[test]
fn common_thresholds_and_extra_signer_proofs_keep_distinct_native_roles() {
    let operation = |body| Operation {
        source_account: None,
        body,
    };
    let set = SetOptionsOp::default();
    assert!(matches!(
        envelope_auth::operation_threshold(&operation(OperationBody::SetOptions(set.clone())))
            .unwrap(),
        envelope_auth::Threshold::Medium
    ));
    for field in 0..5 {
        let mut set = set.clone();
        match field {
            0 => set.master_weight = Some(0),
            1 => set.low_threshold = Some(0),
            2 => set.med_threshold = Some(0),
            3 => set.high_threshold = Some(0),
            _ => {
                set.signer = Some(Signer {
                    key: SignerKey::HashX(Uint256([1; 32])),
                    weight: 0,
                })
            }
        }
        assert!(matches!(
            envelope_auth::operation_threshold(&operation(OperationBody::SetOptions(set))).unwrap(),
            envelope_auth::Threshold::High
        ));
    }
    assert!(matches!(
        envelope_auth::operation_threshold(&operation(OperationBody::AccountMerge(
            MuxedAccount::Ed25519(Uint256([1; 32]))
        )))
        .unwrap(),
        envelope_auth::Threshold::High
    ));
    let key = SigningKey::from_bytes(&[19; 32]);
    let public = key.verifying_key().to_bytes();
    let proof = DecoratedSignature {
        hint: SignatureHint(public[28..].try_into().unwrap()),
        signature: key.sign(&[17; 32]).to_bytes().to_vec().try_into().unwrap(),
    };
    let signatures: VecM<DecoratedSignature, 20> = vec![proof].try_into().unwrap();
    let mut checker = envelope_auth::SignatureChecker::new([17; 32], &signatures);
    let mut conditions = PreconditionsV2 {
        time_bounds: None,
        ledger_bounds: None,
        min_seq_num: None,
        min_seq_age: Duration(0),
        min_seq_ledger_gap: 0,
        extra_signers: VecM::default(),
    };
    assert!(envelope_auth::extra_signers(
        &mut checker,
        &Preconditions::V2(conditions.clone())
    ));
    conditions.extra_signers = vec![SignerKey::Ed25519(Uint256(public))]
        .try_into()
        .unwrap();
    assert!(envelope_auth::extra_signers(
        &mut checker,
        &Preconditions::V2(conditions.clone())
    ));
    assert!(checker.all_signatures_used());
    conditions.extra_signers = vec![
        SignerKey::Ed25519(Uint256(public)),
        SignerKey::Ed25519(Uint256([29; 32])),
    ]
    .try_into()
    .unwrap();
    assert!(!envelope_auth::extra_signers(
        &mut checker,
        &Preconditions::V2(conditions)
    ));
}
