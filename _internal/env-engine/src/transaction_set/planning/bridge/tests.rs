use super::super::tests::{envelope, setup as base, sign, wrap};
use super::*;
use ed25519_dalek::SigningKey;

fn setup() -> (World, [SigningKey; 4]) {
    let (mut world, keys) = base();
    world.config.parallel_planning_context =
        Some(parallel_nomination::Policy::core_defaults([3; 16], [7; 8]));
    (world, keys)
}
fn state(world: &World) -> Vec<u8> {
    let (m, b) = export(world).unwrap();
    packet(m, b)
}
fn request() -> Value {
    json!({"op":"plan_ledger_batch","closingTime":"1700000005","metadata":{"fee_events":true}})
}
fn preview_token(world: &mut World, originals: Vec<Vec<u8>>) -> Vec<u8> {
    let (meta, blobs) = dispatch(world, request(), originals).unwrap();
    blobs[index(&meta, "token").unwrap()].clone()
}
fn accepted(world: &World, meta: Value, blobs: Vec<Vec<u8>>) -> bool {
    verify(world, &[bounded_packet(meta, blobs).unwrap()])
        .map(|(v, _)| v["verified"] == true)
        .unwrap_or(false)
}

#[test]
fn finalization_rejects_corrupt_settled_rows_before_any_world_or_queue_publication() {
    let mut nested = ScVal::Void;
    for _ in 0..256 {
        nested = ScVal::Vec(Some(ScVec(vec![nested].try_into().unwrap())));
    }
    let deep = TransactionMeta::V4(TransactionMetaV4 {
        events: vec![TransactionEvent {
            stage: TransactionEventStage::BeforeAllTxs,
            event: ContractEvent {
                ext: ExtensionPoint::V0,
                contract_id: None,
                type_: ContractEventType::Contract,
                body: ContractEventBody::V0(ContractEventV0 {
                    topics: VecM::default(),
                    data: nested,
                }),
            },
        }]
        .try_into()
        .unwrap(),
        ..Default::default()
    });
    let depth_error = soroban_env_host::xdr::Error::DepthLimitExceeded.to_string();
    assert_eq!(xdr(&deep).unwrap_err(), depth_error);
    for wrapped in [false, true] {
        for fault in 0..7 {
            let (mut world, keys) = setup();
            let classic = envelope(&world, &keys[0], false);
            let mut soroban = envelope(&world, &keys[1], true);
            if wrapped {
                soroban = wrap(&world, soroban, &keys[2], 1_010_000);
            }
            let token = preview_token(
                &mut world,
                vec![xdr(&classic).unwrap(), xdr(&soroban).unwrap()],
            );
            let (_, plan, proof) = world.ledger_plan.clone().unwrap();
            let before = state(&world);
            let mut out = vec![
                proof,
                xdr(&plan.selected.wire).unwrap(),
                plan.selected.hash.to_vec(),
            ];
            let selection = summary(&plan, &mut out).unwrap();
            let mut candidate = world.clone();
            candidate.creation_plan = None;
            candidate.ledger_plan = None;
            let mut settled = plan
                .reserve_fees(&candidate)
                .unwrap()
                .apply_classic(true)
                .unwrap()
                .prepare_soroban()
                .unwrap()
                .execute_bodies(transactions::SelectedMetadata {
                    fee_events: true,
                    ..Default::default()
                })
                .unwrap()
                .settle()
                .unwrap();
            assert_eq!(settled.classic_outcomes.len(), 1);
            assert_eq!(settled.soroban.len(), 1);
            let net_fee = settled.fee_pool_delta;
            match fault {
                1 => settled.classic_outcomes[0].1.included = false,
                2 => settled.classic_outcomes[0].1.metadata = None,
                3 => settled.classic_outcomes[0].1.metadata = Some(deep.clone()),
                4 => settled.soroban[0].1.metadata = deep.clone(),
                5 => {
                    settled.soroban.pop();
                }
                6 => settled.soroban[0].0.input_index = 0,
                _ => {}
            }
            let finalized = finish(settled, selection, None, out);
            let successful = if fault == 0 {
                Some(finalized.unwrap())
            } else {
                assert_eq!(
                    finalized.err().unwrap(),
                    match fault {
                        1 => "selected Classic outcome lost inclusion",
                        2 => "selected Classic metadata missing",
                        3 | 4 => &depth_error,
                        5 => "inconsistent selected Soroban result arity",
                        6 => "inconsistent selected Soroban application index",
                        _ => unreachable!(),
                    }
                );
                None
            };
            assert_eq!(state(&world), before);
            assert_eq!(world.ledger_plan.as_ref().unwrap().0, token);
            let (reply, out) = commit(&mut world, &[token]).unwrap();
            assert_eq!(reply["feePoolDelta"], net_fee.to_string());
            assert_eq!(reply["rows"].as_array().unwrap().len(), 2);
            if let Some((candidate, expected_reply, expected_out)) = successful {
                assert_eq!(state(&world), state(&candidate));
                assert_eq!(reply, expected_reply);
                assert_eq!(out, expected_out);
            }
            assert!(accepted(&world, reply, out));
        }
    }
}

#[test]
fn mixed_preview_commit_and_complete_replay_preserve_original_wrapped_inputs() {
    for wrapped in [false, true] {
        let (mut world, keys) = setup();
        let classic = envelope(&world, &keys[0], false);
        let mut soroban = envelope(&world, &keys[1], true);
        if wrapped {
            soroban = wrap(&world, soroban, &keys[2], 1_010_000);
        }
        let originals = vec![xdr(&soroban).unwrap(), xdr(&classic).unwrap()];
        let before = state(&world);
        let token = preview_token(&mut world, originals.clone());
        assert_eq!(
            state(&world),
            before,
            "preview is read-only, including counters"
        );
        let (meta, blobs) = dispatch(
            &mut world,
            json!({"op":"apply_ledger_batch"}),
            vec![token.clone()],
        )
        .unwrap();
        assert_eq!(meta["sequence"], 102);
        assert_eq!(meta["timestamp"], "1700000005");
        let rows = meta["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["market"], "classic");
        assert_eq!(rows[0]["inputIndex"], 1);
        assert_eq!(rows[1]["market"], "soroban");
        assert_eq!(rows[1]["inputIndex"], 0);
        let mut fees = 0i64;
        for (i, row) in rows.iter().enumerate() {
            assert_eq!(row["transactionIndex"], i);
            assert_eq!(row["success"], true);
            let result: TransactionResult =
                read(&blobs[index(row, "transactionResult").unwrap()]).unwrap();
            assert_eq!(row["charged"], result.fee_charged.to_string());
            fees += result.fee_charged;
            let _: TransactionMeta = read(&blobs[index(row, "transactionMeta").unwrap()]).unwrap();
        }
        assert_eq!(meta["feePoolDelta"], fees.to_string());
        let (witness, inputs) = parse_packet(&blobs[0]).unwrap();
        assert_eq!(
            network::indexed_blobs(&witness["ledgerBatch"]["envelopes"], &inputs).unwrap(),
            originals
        );
        let after = state(&world);
        assert!(accepted(&world, meta, blobs));
        assert_eq!(state(&world), after);
        assert!(commit(&mut world, &[token]).is_err());
        assert_eq!(state(&world), after);
    }
}

#[test]
fn plan_capability_rejects_forgery_stale_state_and_restore_without_mutation() {
    for mutation in 0..3 {
        let (mut world, keys) = setup();
        let originals = vec![xdr(&envelope(&world, &keys[0], true)).unwrap()];
        let token = preview_token(&mut world, originals);
        let before = state(&world);
        let mut forged = token.clone();
        forged[0] ^= 1;
        assert!(commit(&mut world, &[forged]).is_err());
        assert!(commit(&mut world, &[]).is_err());
        assert_eq!(state(&world), before);
        match mutation {
            0 => world.config.counter += 1,
            1 => {
                world
                    .config
                    .parallel_planning_context
                    .as_mut()
                    .unwrap()
                    .hash_key[0] ^= 1
            }
            _ => world.config.base_fee += 1,
        }
        let changed = state(&world);
        assert!(commit(&mut world, &[token.clone()])
            .unwrap_err()
            .contains("stale"));
        assert_eq!(state(&world), changed);
        let (mut meta, blobs) = parse_packet(&changed).unwrap();
        meta["op"] = json!("import");
        dispatch(&mut world, meta, blobs).unwrap();
        assert!(commit(&mut world, &[token])
            .unwrap_err()
            .contains("missing"));
        assert_eq!(state(&world), changed);
    }
}

#[test]
fn complete_replay_rejects_fee_metadata_result_trace_and_policy_forgery() {
    let (mut world, keys) = setup();
    let input = xdr(&envelope(&world, &keys[0], true)).unwrap();
    let token = preview_token(&mut world, vec![input]);
    let (meta, blobs) = commit(&mut world, &[token]).unwrap();
    let after = state(&world);
    for key in ["feePoolDelta", "rows", "selection"] {
        let mut forged = meta.clone();
        forged[key] = json!("forged");
        assert!(!accepted(&world, forged, blobs.clone()));
    }
    for field in [
        "transactionResult",
        "transactionMeta",
        "feeChanges",
        "postFeeChanges",
        "application",
    ] {
        let mut forged = blobs.clone();
        let id = index(&meta["rows"][0], field).unwrap();
        forged[id][0] ^= 1;
        assert!(!accepted(&world, meta.clone(), forged));
    }
    for key in ["sorobanAllocationTieKeys", "classicAllocationTieKeys"] {
        let (mut proof, inputs) = parse_packet(&blobs[0]).unwrap();
        proof["ledgerBatch"][key] = json!(["1", "1"]);
        let mut forged = blobs.clone();
        forged[0] = bounded_packet(proof, inputs).unwrap();
        assert!(!accepted(&world, meta.clone(), forged));
    }
    for policy in 0..3 {
        let mut changed = world.clone();
        match policy {
            0 => changed.config.network[0] ^= 1,
            1 => changed.config.envelope_auth = EnvelopeAuthPolicy::Bypass,
            _ => changed.config.contract_auth = ContractAuthPolicy::Bypass,
        }
        assert!(!accepted(&changed, meta.clone(), blobs.clone()));
    }
    assert_eq!(state(&world), after);
}

#[test]
fn explicit_node_context_roundtrips_and_invalid_planning_inputs_fail_closed() {
    let (mut world, keys) = setup();
    let policy =
        serde_json::to_value(world.config.parallel_planning_context.as_ref().unwrap()).unwrap();
    world.config.parallel_planning_context = None;
    let before = state(&world);
    assert!(preview(&mut world, &request(), &[])
        .unwrap_err()
        .contains("absent"));
    assert!(commit(&mut world, &[vec![]]).is_err());
    assert!(verify(&world, &[]).is_err());
    for bad in [
        json!({"minimum_stages":0,"maximum_stages":4,"byte_allowance":1,"hash_key":vec![0u8;16],"comparison_seed":vec![0u8;8]}),
        json!({"minimum_stages":3,"maximum_stages":1,"byte_allowance":1,"hash_key":vec![0u8;16],"comparison_seed":vec![0u8;8]}),
    ] {
        assert!(dispatch(
            &mut world,
            json!({"op":"configure","patch":{"parallel_planning_context":bad}}),
            vec![]
        )
        .is_err());
        assert_eq!(state(&world), before);
    }
    dispatch(
        &mut world,
        json!({"op":"configure","patch":{"parallel_planning_context":policy}}),
        vec![],
    )
    .unwrap();
    let current = state(&world);
    for key in ["selected", "componentBaseFee", "capacity", "valid"] {
        let mut bad = request();
        bad[key] = json!(1);
        assert!(preview(&mut world, &bad, &[]).is_err());
    }
    let mut bad = request();
    bad["metadata"] = json!({"disableAuth":true});
    assert!(preview(&mut world, &bad, &[]).is_err());
    assert!(preview(&mut world, &json!({"op":"plan_ledger_batch"}), &[]).is_err());
    assert!(preview(&mut world, &request(), &[vec![0]]).is_err());
    assert_eq!(state(&world), current);
    let input = xdr(&envelope(&world, &keys[0], true)).unwrap();
    let token = preview_token(&mut world, vec![input]);
    dispatch(
        &mut world,
        json!({"op":"configure","patch":{"parallel_planning_context":null}}),
        vec![],
    )
    .unwrap();
    assert_eq!(state(&world), before);
    assert!(commit(&mut world, &[token]).is_err());
}

#[test]
fn rejected_and_capacity_deferred_candidates_keep_distinct_native_dispositions() {
    let (mut world, keys) = setup();
    world
        .config
        .classic_planning_context
        .as_mut()
        .unwrap()
        .maximum_operations = 1;
    let first = envelope(&world, &keys[0], false);
    let mut second = envelope(&world, &keys[1], false);
    let TransactionEnvelope::Tx(inner) = &mut second else {
        panic!("v1")
    };
    inner.tx.fee = 200;
    sign(&world, &mut second, &keys[1]);
    let mut invalid = envelope(&world, &keys[2], true);
    let TransactionEnvelope::Tx(inner) = &mut invalid else {
        panic!("v1")
    };
    inner.signatures = VecM::default();
    let inputs = [first, second, invalid]
        .iter()
        .map(|e| xdr(e).unwrap())
        .collect();
    let (meta, out) = dispatch(&mut world, request(), inputs).unwrap();
    assert_eq!(meta["selection"]["classic"], json!([1]));
    assert_eq!(meta["selection"]["deferred"], json!([0]));
    assert_eq!(meta["selection"]["rejected"][0]["inputIndex"], 2);
    assert_eq!(meta["selection"]["rejected"][0]["reason"], "validation");
    let token = out[index(&meta, "token").unwrap()].clone();
    let (meta, out) = commit(&mut world, &[token]).unwrap();
    assert_eq!(meta["rows"].as_array().unwrap().len(), 1);
    assert_eq!(meta["rows"][0]["charged"], "200");
    assert!(accepted(&world, meta, out));
}

#[test]
fn unqualified_native_soroban_queue_close_rolls_back_fees_bodies_and_pending_state() {
    let (mut world, keys) = setup();
    let profile = json!({"kind":"soroban-generic-logical-v5","core_revision":"a9d72b0cac3a89ebbcf926af449ac73089e0f8f7","protocol":PROFILE.1,
        "network_id":world.config.network,"pool_ledger_multiplier":2,"pending_depth":4,"ban_depth":10,
        "tie_context":{"pointer_bits":64,"seed":"0","allocations":[]}});
    dispatch(
        &mut world,
        json!({"op":"pending_queue_configure","profile":profile}),
        vec![],
    )
    .unwrap();
    let input = xdr(&envelope(&world, &keys[0], true)).unwrap();
    let submitted = dispatch(
        &mut world,
        json!({"op":"pending_queue_submit"}),
        vec![input.clone()],
    )
    .unwrap();
    assert_eq!(submitted.0["status"], "PENDING");
    assert!(preview(&mut world, &request(), &[])
        .unwrap_err()
        .contains("pending snapshot"));
    let token = preview_token(&mut world, vec![input]);
    let before = state(&world);
    assert!(commit(&mut world, &[token.clone()])
        .unwrap_err()
        .contains("UNQUALIFIED_NATIVE_SOROBAN_QUEUE_CLOSE"));
    assert_eq!(state(&world), before);
    assert!(
        world.ledger_plan.is_some(),
        "failed commit preserves preview"
    );
    assert!(commit(&mut world, &[token]).is_err());
    assert_eq!(state(&world), before);
}

#[test]
fn header_upgrade_is_staged_after_transactions_and_retained_in_exact_replay() {
    let (mut world, keys) = setup();
    let input = xdr(&envelope(&world, &keys[0], true)).unwrap();
    let mut req = request();
    req["ledgerUpgrade"] = json!({"baseFee":137,"maxTxSetSize":7});
    let before = state(&world);
    let (plan, out) = dispatch(&mut world, req, vec![input]).unwrap();
    assert_eq!(state(&world), before);
    let token = out[index(&plan, "token").unwrap()].clone();
    let (meta, out) = commit(&mut world, &[token]).unwrap();
    assert_eq!(meta["selection"]["sorobanBaseFee"], "100");
    assert_eq!(world.config.base_fee, 137);
    assert_eq!(
        world
            .config
            .classic_planning_context
            .as_ref()
            .unwrap()
            .maximum_operations,
        7
    );
    assert!(accepted(&world, meta, out));
}

#[test]
fn omitted_metadata_and_explicit_local_clock_preserve_strict_replay_kind_checks() {
    let (mut world, keys) = setup();
    world.config.enforce_timeout = true;
    let input = xdr(&envelope(&world, &keys[0], true)).unwrap();
    let before = state(&world);
    let (plan, out) = preview(
        &mut world,
        &json!({
            "closingTime":"1700000005", "localTime":"1700000000"
        }),
        &[input],
    )
    .unwrap();
    assert_eq!(state(&world), before);
    let (meta, blobs) = commit(&mut world, &[out[index(&plan, "token").unwrap()].clone()]).unwrap();
    let (proof, inputs) = parse_packet(&blobs[0]).unwrap();
    assert_eq!(proof["ledgerBatch"]["localTime"], "1700000000");
    let after = state(&world);
    assert!(accepted(&world, meta.clone(), blobs.clone()));
    let mut wrong = meta.clone();
    wrong["kind"] = json!("classic-account-creation-batch");
    assert!(
        verify(&world, &[bounded_packet(wrong, blobs.clone()).unwrap()])
            .unwrap_err()
            .contains("invalid native ledger receipt")
    );
    let mut wrong_proof = proof;
    wrong_proof["ledgerBatch"]["kind"] = json!("native-ledger-batch-unknown");
    let mut forged = blobs;
    forged[0] = bounded_packet(wrong_proof, inputs).unwrap();
    assert!(verify(&world, &[bounded_packet(meta, forged).unwrap()])
        .unwrap_err()
        .contains("invalid native ledger witness"));
    assert_eq!(state(&world), after);
}

#[test]
fn result_encoding_guards_reject_lost_inclusion_and_misaligned_soroban_outputs() {
    let mut outcome = classic::SelectedOutcome {
        included: false,
        result: TransactionResult {
            fee_charged: 100,
            result: TransactionResultResult::TxBadSeq,
            ext: TransactionResultExt::V0,
        },
        metadata: None,
        fee_changes: LedgerEntryChanges(VecM::default()),
    };
    assert_eq!(
        classic_metadata(&outcome).unwrap_err(),
        "selected Classic outcome lost inclusion"
    );
    outcome.included = true;
    assert_eq!(
        classic_metadata(&outcome).unwrap_err(),
        "selected Classic metadata missing"
    );
    outcome.metadata = Some(TransactionMeta::V4(Default::default()));
    assert_eq!(
        classic_metadata(&outcome).unwrap(),
        outcome.metadata.as_ref().unwrap()
    );
    for count in [0, 1, 7] {
        assert_eq!(check_soroban_arity(count, count), Ok(()));
    }
    for (positions, outcomes) in [(0, 1), (1, 0), (2, 1)] {
        assert_eq!(
            check_soroban_arity(positions, outcomes).unwrap_err(),
            "inconsistent selected Soroban result arity"
        );
    }
    assert_eq!(check_soroban_index(7, 7), Ok(()));
    assert_eq!(
        check_soroban_index(0, 1).unwrap_err(),
        "inconsistent selected Soroban application index"
    );
    assert_eq!(
        check_soroban_index(1, 0).unwrap_err(),
        "inconsistent selected Soroban application index"
    );
}

#[test]
fn shared_payer_rejections_are_encoded_without_fees_or_sequence_effects() {
    let (mut world, keys) = setup();
    let inputs = [false, true]
        .into_iter()
        .enumerate()
        .map(|(i, soroban)| {
            xdr(&wrap(
                &world,
                envelope(&world, &keys[i], soroban),
                &keys[2],
                600_000_000,
            ))
            .unwrap()
        })
        .collect::<Vec<_>>();
    let original_entries = world.entries.clone();
    let before = state(&world);
    let (plan, out) = preview(&mut world, &request(), &inputs).unwrap();
    assert_eq!(state(&world), before);
    assert_eq!(
        plan["selection"]["rejected"],
        json!([
            {"inputIndex":1,"reason":"shared-payer-balance"}
        ])
    );
    // The Classic candidate was evaluated before the Soroban bid was added.
    // Its valid full bid is retained across phases; only the later candidate fails.
    let token = out[index(&plan, "token").unwrap()].clone();
    let (reply, blobs) = commit(&mut world, &[token]).unwrap();
    assert_eq!(reply["rows"].as_array().unwrap().len(), 1);
    assert_eq!(reply["rows"][0]["inputIndex"], 0);
    assert_eq!(reply["rows"][0]["charged"], "200");
    let untouched = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: fixture_signing::account_id(&keys[1]),
    }))
    .unwrap();
    assert_eq!(world.entries[&untouched], original_entries[&untouched]);
    assert!(accepted(&world, reply, blobs));
}

#[test]
fn included_operation_failure_has_false_success_real_fee_and_replayable_rollback() {
    let (mut world, keys) = setup();
    let mut input = envelope(&world, &keys[0], false);
    let TransactionEnvelope::Tx(inner) = &mut input else {
        panic!("v1")
    };
    let mut operations = inner.tx.operations.to_vec();
    operations[0].body = OperationBody::CreateAccount(CreateAccountOp {
        destination: fixture_signing::account_id(&keys[2]),
        starting_balance: 10_000_000,
    });
    inner.tx.operations = operations.try_into().unwrap();
    sign(&world, &mut input, &keys[0]);
    let destination = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: fixture_signing::account_id(&keys[2]),
    }))
    .unwrap();
    let saved = world.entries[&destination].clone();
    let token = preview_token(&mut world, vec![xdr(&input).unwrap()]);
    let (reply, blobs) = commit(&mut world, &[token]).unwrap();
    let row = &reply["rows"][0];
    assert_eq!(row["success"], false);
    assert_eq!(row["phase"], "applied");
    assert_eq!(row["charged"], "100");
    assert_eq!(reply["feePoolDelta"], "100");
    let result: TransactionResult = read(&blobs[index(row, "transactionResult").unwrap()]).unwrap();
    assert_eq!(
        result.result,
        TransactionResultResult::TxFailed(
            vec![OperationResult::OpInner(OperationResultTr::CreateAccount(
                CreateAccountResult::AlreadyExist
            ))]
            .try_into()
            .unwrap()
        )
    );
    assert_eq!(world.entries[&destination], saved);
    assert!(accepted(&world, reply, blobs));
}

#[test]
fn mixed_batch_commits_supported_classic_queue_without_losing_pending_ownership() {
    let (mut world, keys) = setup();
    let profile = json!({"kind":"classic-generic-v1","core_revision":"a9d72b0cac3a89ebbcf926af449ac73089e0f8f7",
        "protocol":PROFILE.1,"network_id":world.config.network,"maximum_operations":20,"pending_depth":4,"ban_depth":10});
    dispatch(
        &mut world,
        json!({"op":"pending_queue_configure","profile":profile}),
        vec![],
    )
    .unwrap();
    let input = xdr(&envelope(&world, &keys[0], false)).unwrap();
    let submitted = dispatch(
        &mut world,
        json!({"op":"pending_queue_submit"}),
        vec![input.clone()],
    )
    .unwrap();
    assert_eq!(submitted.0["status"], "PENDING");
    let before_preview = state(&world);
    let pending_before = world.pending_queue.as_ref().unwrap().originals();
    let token = preview_token(&mut world, vec![input]);
    assert_eq!(
        state(&world),
        before_preview,
        "preview preserves the complete queued world"
    );
    assert_eq!(
        world.pending_queue.as_ref().unwrap().originals(),
        pending_before
    );
    let (reply, blobs) = commit(&mut world, &[token]).unwrap();
    assert!(world.pending_queue.as_ref().unwrap().originals().is_empty());
    assert_eq!(reply["rows"].as_array().unwrap().len(), 1);
    assert!(accepted(&world, reply, blobs));
}

#[test]
fn malformed_mixed_close_decimals_fail_without_preview_or_history_mutation() {
    let (mut world, keys) = setup();
    let before = state(&world);
    for text in ["not-a-time", "-1", "18446744073709551616"] {
        let mut invalid = request();
        invalid["closingTime"] = json!(text);
        assert!(preview(&mut world, &invalid, &[]).is_err());
        assert_eq!(state(&world), before);
        assert!(world.ledger_plan.is_none());
    }
    let input = xdr(&envelope(&world, &keys[0], true)).unwrap();
    let token = preview_token(&mut world, vec![input]);
    let (reply, blobs) = commit(&mut world, &[token]).unwrap();
    let after = state(&world);
    for text in ["not-a-time", "-1", "18446744073709551616"] {
        let mut forged = blobs.clone();
        let (mut witness, inputs) = parse_packet(&forged[0]).unwrap();
        witness["ledgerBatch"]["closingTime"] = json!(text);
        forged[0] = bounded_packet(witness, inputs).unwrap();
        assert!(verify(&world, &[bounded_packet(reply.clone(), forged).unwrap()]).is_err());
        assert_eq!(state(&world), after);
    }
}

#[test]
fn fresh_public_world_has_complete_native_planning_defaults_without_manual_configuration() {
    let mut world = network::default_world(Config::default()).unwrap();
    assert!(world.config.envelope_auth == EnvelopeAuthPolicy::Enforce);
    assert!(world.config.contract_auth == ContractAuthPolicy::Enforce);
    assert!(world.captured.as_ref().unwrap().prepared);
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../fixtures/mainnet-settings-capture.json"
    ))
    .unwrap();
    let header_bytes = fixture["headerHex"]
        .as_str()
        .unwrap()
        .as_bytes()
        .chunks_exact(2)
        .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
        .collect::<Vec<_>>();
    let header: LedgerHeader = read(&header_bytes).unwrap();
    assert_eq!(header.max_tx_set_size, 1000);
    let context = world
        .config
        .classic_planning_context
        .as_ref()
        .expect("T01: fresh normal world must install native Classic planner inputs");
    assert_eq!(context.ledger_sequence, world.config.sequence);
    assert_eq!(context.maximum_operations, header.max_tx_set_size);
    assert!(context.maximum_bytes > 0);
    let policy = world
        .config
        .parallel_planning_context
        .as_ref()
        .expect("T01: fresh normal world must install native parallel builder policy");
    assert_eq!(
        (
            policy.minimum_stages,
            policy.maximum_stages,
            policy.byte_allowance
        ),
        (1, 4, 2 * 1024 * 1024)
    );
    let before = state(&world);
    let (plan, blobs) = preview(&mut world, &request(), &[]).unwrap();
    assert_eq!(state(&world), before, "default preview must remain pure");
    let token = blobs[index(&plan, "token").unwrap()].clone();
    let (reply, _) = commit(&mut world, &[token]).unwrap();
    assert_eq!(reply["rows"], json!([]));
    assert_eq!(reply["feePoolDelta"], "0");
    let next = json!({"op":"plan_ledger_batch","closingTime":"1700000010"});
    let before = state(&world);
    let (plan, blobs) = preview(&mut world, &next, &[]).unwrap();
    assert_eq!(state(&world), before, "subsequent preview must remain pure");
    let token = blobs[index(&plan, "token").unwrap()].clone();
    let (reply, _) = commit(&mut world, &[token]).unwrap();
    assert_eq!(reply["sequence"], 102);
    assert_eq!(reply["feePoolDelta"], "0");
}
