use super::*;
use crate::classic::planning::tests::{create, setup, wrap};

fn state(world: &World) -> Vec<u8> {
    let (meta, blobs) = export(world).unwrap();
    packet(meta, blobs)
}

#[test]
fn replay_reconstruction_rejects_oversized_witness_without_consuming_the_original_plan() {
    for wrapped in [false, true] {
        let (mut world, a, _) = setup();
        let mut input = create(&world, &a, &[232], 1000);
        if wrapped {
            input = wrap(&world, input, &a, 2000);
        }
        let original = xdr(&input).unwrap();
        let (preview_reply, preview_blobs) = preview(
            &mut world,
            &json!({"closingTime":"1700000005"}),
            &[original.clone()],
        )
        .unwrap();
        let token = preview_blobs[index(&preview_reply, "token").unwrap()].clone();
        let (_, plan, proof) = world.creation_plan.clone().unwrap();
        let before = state(&world);
        let mut committed_world = world.clone();
        let committed = commit(&mut committed_world, &[token.clone()]).unwrap();
        // Private reconstruction-boundary corruption, not a claim that an
        // oversized envelope is accepted by the public submitted-XDR parser.
        assert_eq!(
            replay(
                world.clone(),
                &[vec![0; MAX_FRAME_BYTES]],
                plan.clone(),
                1_700_000_005,
                None,
                None,
                committed.clone(),
            )
            .unwrap_err(),
            "response exceeds frame limit"
        );
        assert_eq!(state(&world), before);
        assert_eq!(world.creation_plan.as_ref().unwrap().0, token);
        assert_eq!(world.creation_plan.as_ref().unwrap().2, proof);
        let reconstructed = replay(
            world.clone(),
            &[original.clone()],
            plan.clone(),
            1_700_000_005,
            None,
            None,
            committed.clone(),
        )
        .unwrap();
        assert_eq!(
            state(&world),
            before,
            "replay never commits its owned candidate"
        );
        assert_eq!(reconstructed.0["verified"], true);
        let mut forged = committed.clone();
        forged.0["rows"][0]["charged"] = json!("0");
        assert_eq!(
            replay(
                world.clone(),
                &[original.clone()],
                plan,
                1_700_000_005,
                None,
                None,
                forged
            )
            .unwrap()
            .0["verified"],
            false
        );
        assert_eq!(state(&world), before);
        assert_eq!(commit(&mut world, &[token]).unwrap(), committed);
        assert_eq!(state(&world), state(&committed_world));
        assert_eq!(committed.0["rows"][0]["success"], true);
        assert_eq!(xdr(&input).unwrap(), original);
        assert_eq!(
            verify(&world, &[bounded_packet(committed.0, committed.1).unwrap()])
                .unwrap()
                .0["verified"],
            true
        );
    }
}

#[test]
fn invalid_selected_fee_cannot_publish_or_replace_a_preview_capability() {
    for wrapped in [false, true] {
        let (mut world, a, _) = setup();
        let mut input = create(&world, &a, &[232], 1000);
        if wrapped {
            input = wrap(&world, input, &a, 2000);
        }
        let original = xdr(&input).unwrap();
        let request = json!({"closingTime":"1700000005"});
        let (expected_reply, expected_blobs) =
            preview(&mut world, &request, &[original.clone()]).unwrap();
        let (token, plan, proof) = world.creation_plan.clone().unwrap();
        let before = state(&world);
        for cached in [false, true] {
            if !cached {
                world.creation_plan = None;
            }
            let mut invalid = plan.clone();
            invalid.selection.base_fee = -1;
            assert_eq!(
                finish_preview(
                    &mut world,
                    &[input.clone()],
                    invalid,
                    proof.clone(),
                    1_700_000_005
                )
                .unwrap_err(),
                "negative selected Classic base fee"
            );
            assert_eq!(state(&world), before);
            if cached {
                assert_eq!(world.creation_plan.as_ref().unwrap().0, token);
                assert_eq!(world.creation_plan.as_ref().unwrap().2, proof);
            } else {
                assert!(world.creation_plan.is_none());
            }
            let (reply, blobs) = finish_preview(
                &mut world,
                &[input.clone()],
                plan.clone(),
                proof.clone(),
                1_700_000_005,
            )
            .unwrap();
            assert_eq!(reply, expected_reply);
            assert_eq!(blobs, expected_blobs);
            assert_eq!(xdr(&input).unwrap(), original);
        }
        let (reply, blobs) = commit(&mut world, &[token]).unwrap();
        assert_eq!(reply["rows"][0]["success"], true);
        assert_eq!(
            verify(&world, &[bounded_packet(reply, blobs).unwrap()])
                .unwrap()
                .0["verified"],
            true
        );
    }
}

#[test]
fn finalization_rejects_invalid_applied_metadata_without_publishing_the_candidate() {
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
        for fault in 0..3 {
            let (mut world, a, _) = setup();
            let mut input = create(&world, &a, &[232], 1000);
            if wrapped {
                input = wrap(&world, input, &a, 2000);
            }
            let (preview, blobs) = preview(
                &mut world,
                &json!({"closingTime":"1700000005"}),
                &[xdr(&input).unwrap()],
            )
            .unwrap();
            let token = blobs[index(&preview, "token").unwrap()].clone();
            let (_, plan, proof) = world.creation_plan.clone().unwrap();
            let indices = plan.selected.clone();
            let before = state(&world);
            let mut candidate = world.clone();
            candidate.creation_plan = None;
            candidate.ledger_plan = None;
            let mut applied = planning::apply(&mut candidate, plan).unwrap();
            assert_eq!(applied.outcomes.len(), 1);
            let charged = applied.outcomes[0].result.fee_charged;
            assert!(charged > 0);
            match fault {
                1 => applied.outcomes[0].metadata = None,
                2 => applied.outcomes[0].metadata = Some(deep.clone()),
                _ => {}
            }
            let finalized = finish(candidate, applied, indices, proof, None, vec![]);
            let successful = match fault {
                0 => Some(finalized.unwrap()),
                _ => {
                    assert_eq!(
                        finalized.err().unwrap(),
                        if fault == 1 {
                            "inconsistent native batch inclusion metadata"
                        } else {
                            &depth_error
                        }
                    );
                    None
                }
            };
            assert_eq!(state(&world), before);
            assert_eq!(world.creation_plan.as_ref().unwrap().0, token);
            // The failed private finalization did not consume the public
            // capability, debit a second fee or publish the created account.
            let (reply, out) = commit(&mut world, &[token]).unwrap();
            assert_eq!(reply["rows"][0]["charged"], charged.to_string());
            assert_eq!(reply["rows"][0]["success"], true);
            if let Some((candidate, expected_reply, expected_out)) = successful {
                assert_eq!(state(&world), state(&candidate));
                assert_eq!(reply, expected_reply);
                assert_eq!(out, expected_out);
            }
            assert_eq!(
                verify(&world, &[bounded_packet(reply, out).unwrap()])
                    .unwrap()
                    .0["verified"],
                true
            );
        }
    }
}

#[test]
fn bounded_snapshot_without_room_for_a_witness_rejects_preview_atomically() {
    for wrapped in [false, true] {
        let (mut world, a, _) = setup();
        let mut input = create(&world, &a, &[232], 1000);
        if wrapped {
            input = wrap(&world, input, &a, 2000);
        }
        let original = xdr(&input).unwrap();
        // Private frame-boundary fixture, not an assertion that Core admits
        // an individual contract-data entry of this size. Only the original
        // account-creation envelope is selected or executed.
        let mut padding = LedgerEntry {
            last_modified_ledger_seq: world.config.sequence,
            data: LedgerEntryData::ContractData(ContractDataEntry {
                ext: ExtensionPoint::V0,
                contract: ScAddress::Contract(ContractId(Hash([253; 32]))),
                key: ScVal::U32(1),
                durability: ContractDataDurability::Persistent,
                val: ScVal::Bytes(ScBytes(vec![0; 1024].try_into().unwrap())),
            }),
            ext: LedgerEntryExt::V0,
        };
        let key = xdr(&padding.to_key()).unwrap();
        world
            .entries
            .insert(key.clone(), (xdr(&padding).unwrap(), Some(1000)));
        let extra = MAX_FRAME_BYTES - 64 - state(&world).len();
        let LedgerEntryData::ContractData(data) = &mut padding.data else {
            panic!("contract data")
        };
        data.val = ScVal::Bytes(ScBytes(vec![0; 1024 + extra].try_into().unwrap()));
        world
            .entries
            .insert(key.clone(), (xdr(&padding).unwrap(), Some(1000)));
        check_snapshot_capacity(&world).unwrap();
        let before = state(&world);
        assert!(before.len() <= MAX_FRAME_BYTES && before.len() >= MAX_FRAME_BYTES - 68);
        assert!(world.creation_plan.is_none());
        let request = json!({"closingTime":"1700000005"});
        assert_eq!(
            preview(&mut world, &request, &[original.clone()]).unwrap_err(),
            "response exceeds frame limit"
        );
        assert_eq!(state(&world), before);
        assert!(
            world.creation_plan.is_none(),
            "no unusable capability published"
        );
        world.entries.remove(&key);
        let before_recovery = state(&world);
        let (plan, blobs) = preview(&mut world, &request, &[original]).unwrap();
        assert_eq!(state(&world), before_recovery);
        let token = blobs[index(&plan, "token").unwrap()].clone();
        let (reply, blobs) = commit(&mut world, &[token]).unwrap();
        assert_eq!(reply["rows"][0]["success"], true);
        assert_eq!(
            verify(&world, &[bounded_packet(reply, blobs).unwrap()])
                .unwrap()
                .0["verified"],
            true
        );
    }
}

#[test]
fn explicit_native_context_can_be_installed_and_cleared_from_the_legacy_absent_state() {
    let (mut world, _, _) = setup();
    let context =
        serde_json::to_value(world.config.classic_planning_context.as_ref().unwrap()).unwrap();
    world.config.classic_planning_context = None;
    let before = state(&world);
    dispatch(
        &mut world,
        json!({"op":"configure","patch":{"classic_planning_context":context}}),
        vec![],
    )
    .unwrap();
    assert!(world.config.classic_planning_context.is_some());
    dispatch(
        &mut world,
        json!({"op":"configure","patch":{"classic_planning_context":null}}),
        vec![],
    )
    .unwrap();
    assert!(world.config.classic_planning_context.is_none());
    assert_eq!(
        state(&world),
        before,
        "legacy absent-field serialization must remain byte-compatible"
    );
    assert!(dispatch(
        &mut world,
        json!({"op":"configure","patch":{"unknown_planning_context":null}}),
        vec![]
    )
    .is_err());
    assert_eq!(state(&world), before);
}

#[test]
fn public_batch_capability_prices_original_inputs_and_replays_the_complete_native_result() {
    for wrapped in [false, true] {
        let (mut world, a, b) = setup();
        let mut target = create(&world, &a, &[232], 1000);
        if wrapped {
            target = wrap(&world, target, &a, 2000);
        }
        let blocker = create(&world, &b, &[234, 235], 40_000);
        let original = vec![xdr(&target).unwrap(), xdr(&blocker).unwrap()];
        let before = state(&world);
        let (plan, outputs) = dispatch(
            &mut world,
            json!({"op":"plan_creation_batch","closingTime":"1700000005"}),
            original,
        )
        .unwrap();
        assert_eq!(
            state(&world),
            before,
            "preview must leave serialized native state unchanged"
        );
        assert_eq!(plan["selected"], json!([1]));
        assert_eq!(plan["deferred"], json!([0]));
        assert_eq!(plan["componentBaseFee"], "20000");
        let token = outputs[index(&plan, "token").unwrap()].clone();
        let mut forged = token.clone();
        forged[0] ^= 1;
        assert!(dispatch(
            &mut world,
            json!({"op":"apply_creation_batch"}),
            vec![forged]
        )
        .is_err());
        assert_eq!(state(&world), before);
        let (reply, out) = dispatch(
            &mut world,
            json!({"op":"apply_creation_batch"}),
            vec![token.clone()],
        )
        .unwrap();
        assert_eq!(reply["sequence"], 102);
        assert_eq!(reply["timestamp"], "1700000005");
        assert_eq!(reply["rows"].as_array().unwrap().len(), 1);
        assert_eq!(reply["rows"][0]["inputIndex"], 1);
        assert_eq!(reply["rows"][0]["charged"], "40000");
        let wire: GeneralizedTransactionSet =
            read(&out[index(&reply, "transactionSet").unwrap()]).unwrap();
        assert_eq!(
            Sha256::digest(xdr(&wire).unwrap()).to_vec(),
            out[index(&reply, "setHash").unwrap()]
        );
        let retained = bounded_packet(reply, out).unwrap();
        let after = state(&world);
        assert_eq!(
            dispatch(
                &mut world,
                json!({"op":"verify_creation_batch"}),
                vec![retained]
            )
            .unwrap()
            .0["verified"],
            true
        );
        assert_eq!(
            state(&world),
            after,
            "historical whole-set replay must not mutate the live world"
        );
        assert!(dispatch(
            &mut world,
            json!({"op":"apply_creation_batch"}),
            vec![token]
        )
        .is_err());
        assert_eq!(
            state(&world),
            after,
            "consumed preview cannot charge another fee"
        );
    }
}

#[test]
fn public_batch_replay_rejects_forged_fees_rows_and_policy_without_trusting_a_caller_price() {
    let (mut world, a, _) = setup();
    let submitted = xdr(&create(&world, &a, &[232], 1000)).unwrap();
    let before = state(&world);
    assert!(dispatch(
        &mut world,
        json!({"op":"plan_creation_batch","closingTime":"1700000005","componentBaseFee":"1"}),
        vec![submitted.clone()]
    )
    .is_err());
    assert_eq!(state(&world), before);
    let (plan, out) = dispatch(
        &mut world,
        json!({"op":"plan_creation_batch","closingTime":"1700000005"}),
        vec![submitted],
    )
    .unwrap();
    let (reply, out) = dispatch(
        &mut world,
        json!({"op":"apply_creation_batch"}),
        vec![out[index(&plan, "token").unwrap()].clone()],
    )
    .unwrap();
    let after = state(&world);
    let mut forged = reply.clone();
    forged["rows"][0]["charged"] = json!("1");
    assert_eq!(
        verify(&world, &[bounded_packet(forged, out.clone()).unwrap()])
            .unwrap()
            .0["verified"],
        false
    );
    let mut forged = reply.clone();
    forged["rows"] = json!([]);
    assert_eq!(
        verify(&world, &[bounded_packet(forged, out.clone()).unwrap()])
            .unwrap()
            .0["verified"],
        false
    );
    let retained = bounded_packet(reply, out).unwrap();
    let mut other = world.clone();
    other.config.network[0] ^= 1;
    assert!(verify(&other, &[retained.clone()]).is_err());
    let mut other = world.clone();
    other.config.envelope_auth = EnvelopeAuthPolicy::Bypass;
    assert!(verify(&other, &[retained]).is_err());
    assert_eq!(state(&world), after);
}

#[test]
fn public_batch_stale_clock_context_and_restored_world_require_a_fresh_preview() {
    let (mut world, a, _) = setup();
    let input = xdr(&create(&world, &a, &[232], 1000)).unwrap();
    let (plan, out) = dispatch(
        &mut world,
        json!({"op":"plan_creation_batch","closingTime":"1700000005"}),
        vec![input.clone()],
    )
    .unwrap();
    let token = out[index(&plan, "token").unwrap()].clone();
    world.config.base_fee = 137;
    let before = state(&world);
    assert!(commit(&mut world, &[token.clone()]).is_err());
    assert_eq!(state(&world), before);
    let (mut meta, inputs) = parse_packet(&before).unwrap();
    meta["op"] = json!("import");
    dispatch(&mut world, meta, inputs).unwrap();
    assert!(commit(&mut world, &[token]).is_err());
    assert_eq!(state(&world), before);
    let (plan, out) = dispatch(
        &mut world,
        json!({"op":"plan_creation_batch","closingTime":"1700000005"}),
        vec![input],
    )
    .unwrap();
    assert_eq!(plan["componentBaseFee"], "137");
    commit(&mut world, &[out[index(&plan, "token").unwrap()].clone()]).unwrap();
    let after = state(&world);
    assert!(
        preview(&mut world, &json!({"closingTime":"1700000010"}), &[]).is_err(),
        "old predecessor/header context must not be reused after close"
    );
    assert_eq!(state(&world), after);
}

#[test]
fn batch_packet_arity_and_version_upgrade_pairing_fail_without_state_changes() {
    let (mut world, a, _) = setup();
    let input = xdr(&create(&world, &a, &[232], 1000)).unwrap();
    let (plan, blobs) =
        preview(&mut world, &json!({"closingTime":"1700000005"}), &[input]).unwrap();
    let token = blobs[index(&plan, "token").unwrap()].clone();
    let before = state(&world);
    for invalid in [vec![], vec![token.clone(), token.clone()]] {
        assert!(commit(&mut world, &invalid)
            .unwrap_err()
            .contains("opaque preview"));
        assert_eq!(state(&world), before);
    }
    let (receipt, blobs) = commit(&mut world, &[token]).unwrap();
    let after = state(&world);
    let retained = bounded_packet(receipt.clone(), blobs.clone()).unwrap();
    for invalid in [vec![], vec![retained.clone(), retained.clone()]] {
        assert!(verify(&world, &invalid)
            .unwrap_err()
            .contains("complete retained"));
        assert_eq!(state(&world), after);
    }
    let mut wrong_kind = receipt.clone();
    wrong_kind["kind"] = json!("native-ledger-batch");
    assert!(verify(
        &world,
        &[bounded_packet(wrong_kind, blobs.clone()).unwrap()]
    )
    .unwrap_err()
    .contains("invalid native creation batch receipt"));
    for (kind, patch) in [
        ("unknown", Value::Null),
        ("native-creation-batch-v1", json!({"baseReserve":6_000_000})),
        ("native-creation-batch-upgrade-v2", Value::Null),
    ] {
        let (mut witness, inputs) = parse_packet(&blobs[0]).unwrap();
        witness["creationBatch"]["kind"] = json!(kind);
        witness["creationBatch"]["ledgerUpgrade"] = patch;
        let mut forged = blobs.clone();
        forged[0] = bounded_packet(witness, inputs).unwrap();
        assert!(
            verify(&world, &[bounded_packet(receipt.clone(), forged).unwrap()])
                .unwrap_err()
                .contains("invalid native creation batch witness")
        );
        assert_eq!(state(&world), after);
    }
    assert_eq!(verify(&world, &[retained]).unwrap().0["verified"], true);
    assert_eq!(state(&world), after);
}

#[test]
fn explicit_local_clock_and_reserve_upgrade_replay_after_old_reserve_application() {
    let (mut world, a, _) = setup();
    world.config.enforce_timeout = true;
    let input = xdr(&create(&world, &a, &[232], 1000)).unwrap();
    let before = state(&world);
    let (plan, out) = preview(
        &mut world,
        &json!({
            "closingTime":"1700000005", "localTime":"1700000000",
            "ledgerUpgrade":{"baseReserve":6_000_000}
        }),
        &[input],
    )
    .unwrap();
    assert_eq!(state(&world), before);
    let (receipt, out) =
        commit(&mut world, &[out[index(&plan, "token").unwrap()].clone()]).unwrap();
    assert_eq!(world.config.base_reserve, 6_000_000);
    assert_eq!(
        receipt["rows"][0]["success"], true,
        "creation uses the old 5M reserve"
    );
    assert_eq!(receipt["rows"][0]["charged"], "100");
    let (witness, _) = parse_packet(&out[0]).unwrap();
    assert_eq!(witness["creationBatch"]["localTime"], "1700000000");
    assert_eq!(
        witness["creationBatch"]["kind"],
        "native-creation-batch-upgrade-v2"
    );
    let after = state(&world);
    assert_eq!(
        verify(&world, &[bounded_packet(receipt, out).unwrap()])
            .unwrap()
            .0["verified"],
        true
    );
    assert_eq!(state(&world), after);
}

#[test]
fn private_batch_rows_preserve_rejections_and_reject_inconsistent_internal_metadata() {
    assert_eq!(check_application_arity(0, 0), Ok(()));
    assert_eq!(check_application_arity(2, 2), Ok(()));
    assert_eq!(
        check_application_arity(2, 1).unwrap_err(),
        "inconsistent native batch application order"
    );
    let envelope = TransactionEnvelope::Tx(Default::default());
    let originals = [xdr(&envelope).unwrap()];
    let outcome = |included, metadata| transaction::Outcome {
        included,
        result: TransactionResult {
            fee_charged: 100,
            result: if included {
                TransactionResultResult::TxSuccess(VecM::default())
            } else {
                TransactionResultResult::TxBadSeq
            },
            ext: TransactionResultExt::V0,
        },
        metadata,
        fee_changes: LedgerEntryChanges(VecM::default()),
    };
    for included in [false, true] {
        for queued in [false, true] {
            let value = outcome(
                included,
                included.then(|| TransactionMeta::V4(Default::default())),
            );
            let mut blobs = vec![];
            let (row, retained) = outcome_row(
                0,
                &value,
                queued.then_some(originals.as_slice()),
                &mut blobs,
            )
            .unwrap();
            assert_eq!(row["phase"], if included { "applied" } else { "rejected" });
            assert_eq!(row["success"], included);
            assert_eq!(row["charged"], if included { "100" } else { "0" });
            assert_eq!(retained, (included && queued).then(|| envelope.clone()));
            let actual: TransactionResult =
                read(&blobs[index(&row, "transactionResult").unwrap()]).unwrap();
            assert_eq!(
                actual, value.result,
                "nominal rejection quote is not an actual debit"
            );
        }
    }
    for value in [
        outcome(true, None),
        outcome(false, Some(TransactionMeta::V4(Default::default()))),
    ] {
        assert_eq!(
            outcome_row(0, &value, None, &mut vec![]).unwrap_err(),
            "inconsistent native batch inclusion metadata"
        );
    }
}

#[test]
fn private_upgrade_serialization_retains_value_and_propagates_the_original_error() {
    let expected = json!({"baseFee":200,"baseReserve":6000000});
    let patch = upgrade(&expected).unwrap().unwrap();
    assert_eq!(
        upgrade_json(serde_json::to_value(&patch)).unwrap(),
        expected
    );
    let error = serde_json::from_str::<Value>("{").unwrap_err();
    let message = error.to_string();
    assert_eq!(upgrade_json(Err(error)).unwrap_err(), message);
}

#[test]
fn malformed_classic_close_decimals_fail_without_preview_or_history_mutation() {
    let (mut world, a, _) = setup();
    let before = state(&world);
    for text in ["not-a-time", "-1", "18446744073709551616"] {
        assert!(preview(&mut world, &json!({"closingTime":text}), &[]).is_err());
        assert_eq!(state(&world), before);
        assert!(world.creation_plan.is_none());
    }
    let input = xdr(&create(&world, &a, &[232], 1000)).unwrap();
    let (plan, output) =
        preview(&mut world, &json!({"closingTime":"1700000005"}), &[input]).unwrap();
    let token = output[index(&plan, "token").unwrap()].clone();
    let (reply, blobs) = commit(&mut world, &[token]).unwrap();
    let after = state(&world);
    for text in ["not-a-time", "-1", "18446744073709551616"] {
        let mut forged = blobs.clone();
        let witness_index = index(&reply, "witness").unwrap();
        let (mut witness, inputs) = parse_packet(&forged[witness_index]).unwrap();
        witness["creationBatch"]["closingTime"] = json!(text);
        forged[witness_index] = bounded_packet(witness, inputs).unwrap();
        assert!(verify(&world, &[bounded_packet(reply.clone(), forged).unwrap()]).is_err());
        assert_eq!(state(&world), after);
    }
}

#[test]
fn retained_replay_rejects_nonadvancing_clocks_and_incomplete_allocation_traces() {
    for wrapped in [false, true] {
        let (mut world, source, payer) = setup();
        let mut envelope = create(&world, &source, &[232], 1000);
        if wrapped {
            envelope = wrap(&world, envelope, &payer, 2000);
        }
        let original_envelope = xdr(&envelope).unwrap();
        let (plan, output) = preview(
            &mut world,
            &json!({"closingTime":"1700000005"}),
            &[original_envelope.clone()],
        )
        .unwrap();
        let token = output[index(&plan, "token").unwrap()].clone();
        let (reply, blobs) = commit(&mut world, &[token]).unwrap();
        let after = state(&world);
        let witness_index = index(&reply, "witness").unwrap();
        let (original_witness, original_inputs) = parse_packet(&blobs[witness_index]).unwrap();
        let original_candidates = network::indexed_blobs(
            &original_witness["creationBatch"]["envelopes"],
            &original_inputs,
        )
        .unwrap();
        assert_eq!(original_candidates, vec![original_envelope]);

        for (field, value, expected) in [
            (
                "closingTime",
                json!("1700000000"),
                "ledger close time must advance",
            ),
            ("closingTime", json!("0"), "ledger close time must advance"),
            (
                "allocationTieKeys",
                json!([]),
                "invalid native Classic selection resources or trace",
            ),
        ] {
            let mut witness = original_witness.clone();
            witness["creationBatch"][field] = value;
            let mut forged = blobs.clone();
            forged[witness_index] = bounded_packet(witness, original_inputs.clone()).unwrap();
            assert_eq!(
                verify(&world, &[bounded_packet(reply.clone(), forged).unwrap()]).unwrap_err(),
                expected
            );
            assert_eq!(
                state(&world),
                after,
                "untrusted replay context cannot publish fees, accounts or clock changes"
            );
        }
        let retained = bounded_packet(reply, blobs).unwrap();
        assert_eq!(verify(&world, &[retained]).unwrap().0["verified"], true);
        assert_eq!(state(&world), after);
    }
}
