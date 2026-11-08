use super::*;
use std::collections::BTreeSet;

#[test]
fn actual_core_mixed_independent_clusters_match_wire_order_and_parallel_instruction_units() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../fixtures/mixed-parallel-set-core-reference.json"
    ))
    .unwrap();
    let network: [u8; 32] =
        Sha256::digest(fixture["networkPassphrase"].as_str().unwrap().as_bytes()).into();
    let decode = |value: &Value| serde_json::from_value::<Vec<u8>>(value.clone()).unwrap();
    let mut compared = 0;
    for row in fixture["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["protocol"].as_u64() == Some(u64::from(PROFILE.1)))
    {
        let header = LedgerHeader::from_xdr(decode(&row["header"]), DEFAULT_XDR_RW_LIMITS).unwrap();
        assert_eq!(header.ledger_version, PROFILE.1);
        let original_wire = decode(&row["set"]);
        let original =
            GeneralizedTransactionSet::from_xdr(&original_wire, DEFAULT_XDR_RW_LIMITS).unwrap();
        let GeneralizedTransactionSet::V1(set) = &original;
        assert_eq!(set.previous_ledger_hash, header.previous_ledger_hash);
        let TransactionPhase::V0(components) = &set.phases[0] else {
            panic!("Core Classic phase")
        };
        let mut classic = vec![];
        for component in components {
            let TxSetComponent::TxsetCompTxsMaybeDiscountedFee(component) = component;
            assert_eq!(component.base_fee, Some(i64::from(header.base_fee)));
            classic.extend(component.txs.iter().cloned());
        }
        let TransactionPhase::V1(component) = &set.phases[1] else {
            panic!("Core parallel phase")
        };
        assert_eq!(component.base_fee, Some(i64::from(header.base_fee)));
        let mut parallel = vec![];
        let mut stages = vec![];
        for stage in &component.execution_stages {
            let mut clusters = vec![];
            for cluster in stage.iter() {
                let mut ids = vec![];
                for envelope in cluster.iter() {
                    ids.push(parallel.len());
                    parallel.push(envelope.clone());
                }
                clusters.push(ids);
            }
            stages.push(clusters);
        }
        assert_eq!(classic.len(), 1);
        assert_eq!(parallel.len(), 4);
        assert_eq!(stages.len(), 1);
        assert_eq!(stages[0].len(), 4);
        assert!(stages[0].iter().all(|cluster| cluster.len() == 1));
        let selected_bytes = classic
            .iter()
            .chain(&parallel)
            .map(|e| xdr(e).unwrap())
            .collect::<BTreeSet<_>>();
        let submitted_bytes = row["candidates"]
            .as_array()
            .unwrap()
            .iter()
            .map(decode)
            .collect::<BTreeSet<_>>();
        assert_eq!(
            selected_bytes, submitted_bytes,
            "exact original signed candidates, no substitution"
        );
        let mut world = World::default();
        world.config.sequence = header.ledger_seq - 1;
        let settings = row["configurationEntries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|bytes| {
                let entry = LedgerEntry::from_xdr(decode(bytes), DEFAULT_XDR_RW_LIMITS).unwrap();
                let LedgerEntryData::ConfigSetting(setting) = entry.data else {
                    panic!("actualCore configuration")
                };
                xdr(&setting).unwrap()
            })
            .collect();
        world.captured = Some(
            network::capture(
                json!({"label":"Actual Core mixed fixed-set governance fixture"}),
                settings,
                None,
                world.config.sequence,
            )
            .unwrap(),
        );
        let limits = Limits::from_world(&world).unwrap();
        let before = export(&world).unwrap();
        let decoded = parallel
            .iter()
            .map(soroban_parallel::Transaction::from_envelope)
            .collect::<R<Vec<_>>>()
            .unwrap();
        let usage = soroban_parallel::validate(&decoded, &stages, &limits).unwrap();
        assert_eq!(usage.aggregate[0], 4);
        assert_eq!(usage.aggregate[1], 4 * limits.sequential_instructions);
        assert_eq!(
            usage.sequential_instructions,
            limits.sequential_instructions
        );
        assert_eq!(
            soroban_parallel::validate(&decoded, &vec![vec![vec![0, 1, 2, 3]]], &limits),
            Err(soroban_parallel::Invalid::InstructionLimit)
        );
        let mut observed = row["outcomes"].as_array().unwrap().clone();
        observed.sort_by_key(|outcome| outcome["applicationOrder"].as_u64().unwrap());
        let observed = observed
            .iter()
            .map(|outcome| outcome["txHash"].as_str().unwrap().to_string())
            .collect::<Vec<_>>();
        for reverse in [false, true] {
            let mut input = parallel.clone();
            let mut input_stages = stages.clone();
            if reverse {
                input.reverse();
                for index in input_stages.iter_mut().flatten().flatten() {
                    *index = input.len() - 1 - *index;
                }
            }
            let rebuilt = assemble(
                &classic,
                &input,
                &input_stages,
                set.previous_ledger_hash.0,
                i64::from(header.base_fee),
                i64::from(header.base_fee),
                &limits,
            )
            .unwrap();
            assert_eq!(xdr(&rebuilt.wire).unwrap(), original_wire);
            assert_eq!(rebuilt.hash, header.scp_value.tx_set_hash.0);
            assert_eq!(rebuilt.hash.to_vec(), decode(&row["hash"]));
            assert_eq!(rebuilt.maximum_sequences.len(), 5);
            let applied = rebuilt
                .classic_order
                .iter()
                .map(|&index| &classic[index])
                .chain(
                    rebuilt
                        .parallel_order
                        .iter()
                        .flatten()
                        .flatten()
                        .map(|&index| &input[index]),
                );
            let actual = applied
                .map(|envelope| {
                    envelope_auth::envelope_hash(network, envelope)
                        .unwrap()
                        .iter()
                        .map(|byte| format!("{byte:02x}"))
                        .collect::<String>()
                })
                .collect::<Vec<_>>();
            assert_eq!(actual,observed,"Core's observable one-based processing order; host PRNG equivalence remains separate");
        }
        assert_eq!(
            export(&world).unwrap(),
            before,
            "fixed-set reconstruction never settles fees or state"
        );
        compared += 1;
    }
    assert_eq!(
        compared, 1,
        "exact matching protocol's mixed five-transaction set"
    );
}

#[test]
fn original_actual_core_fixed_sets_match_full_xdr_hash_prices_sources_and_order() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../fixtures/fixed-generalized-set-core-reference.json"
    ))
    .unwrap();
    assert_eq!(
        fixture["coreRevision"],
        "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7"
    );
    let mut compared = 0;
    for row in fixture["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["protocol"].as_u64() == Some(u64::from(PROFILE.1)))
    {
        let decode = |value: &Value| serde_json::from_value::<Vec<u8>>(value.clone()).unwrap();
        let header = LedgerHeader::from_xdr(decode(&row["header"]), DEFAULT_XDR_RW_LIMITS).unwrap();
        assert_eq!(header.ledger_version, PROFILE.1);
        let original_wire = decode(&row["set"]);
        let original =
            GeneralizedTransactionSet::from_xdr(&original_wire, DEFAULT_XDR_RW_LIMITS).unwrap();
        let GeneralizedTransactionSet::V1(set) = &original;
        assert_eq!(set.previous_ledger_hash, header.previous_ledger_hash);
        let TransactionPhase::V0(classic) = &set.phases[0] else {
            panic!("Core Classic phase")
        };
        assert!(
            classic.is_empty(),
            "bounded original witnesses have no Classic application"
        );
        let TransactionPhase::V1(component) = &set.phases[1] else {
            panic!("Core parallel phase")
        };
        let mut envelopes = vec![];
        let mut stages = vec![];
        for stage in &component.execution_stages {
            let mut indices = vec![];
            for cluster in stage.iter() {
                let mut ids = vec![];
                for envelope in cluster.iter() {
                    ids.push(envelopes.len());
                    envelopes.push(envelope.clone());
                }
                indices.push(ids);
            }
            stages.push(indices);
        }
        assert_eq!(
            envelopes.len(),
            1,
            "does not qualify interacting multi-transaction sets"
        );
        assert_eq!(
            xdr(&envelopes[0]).unwrap(),
            decode(&row["originalEnvelope"])
        );
        let mut world = World::default();
        world.config.sequence = header.ledger_seq - 1;
        let configurations = row["configurationEntries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|bytes| {
                let entry = LedgerEntry::from_xdr(decode(bytes), DEFAULT_XDR_RW_LIMITS).unwrap();
                let LedgerEntryData::ConfigSetting(setting) = entry.data else {
                    panic!("actual Core configuration entry")
                };
                xdr(&setting).unwrap()
            })
            .collect();
        world.captured = Some(network::capture(
            json!({"label":"Actual Core selected-set fixture; explicit synthetic fixture predecessor, not consensus history"}),
            configurations, None, world.config.sequence,
        ).unwrap());
        let actual_limits = Limits::from_world(&world).unwrap();
        let before = export(&world).unwrap();
        let fees = transaction_fees::envelope_fees(&envelopes[0])
            .unwrap()
            .unwrap();
        let pressure = row["componentPressure"].as_bool().unwrap();
        let operations = soroban_pool_resources(&envelopes[0]).unwrap()[0];
        let price = lane_base_fees(
            header.base_fee,
            &[fees.inclusion() / operations],
            &[pressure],
        )
        .unwrap()[0];
        assert_eq!(component.base_fee, Some(price));
        let rebuilt = assemble(
            &[],
            &envelopes,
            &stages,
            set.previous_ledger_hash.0,
            i64::from(header.base_fee),
            price,
            &actual_limits,
        )
        .unwrap();
        assert_eq!(xdr(&rebuilt.wire).unwrap(), original_wire);
        assert_eq!(rebuilt.wire, original);
        assert_eq!(rebuilt.hash, header.scp_value.tx_set_hash.0);
        assert_eq!(rebuilt.hash.to_vec(), decode(&row["hash"]));
        assert_eq!(rebuilt.parallel_order, vec![vec![vec![0]]]);
        assert!(rebuilt.classic_order.is_empty());
        assert_eq!(rebuilt.maximum_sequences.len(), 1);
        assert_eq!(export(&world).unwrap(), before, "fixed-set preview is pure");
        // Observational provider order is one-based; this single-tx case is
        // not proof of host PRNG index/seed or multi-cluster application.
        assert_eq!(row["applicationOrder"], 1);
        let result =
            TransactionResult::from_xdr(decode(&row["result"]), DEFAULT_XDR_RW_LIMITS).unwrap();
        assert!(matches!(
            result.result,
            TransactionResultResult::TxSuccess(_)
        ));
        if pressure {
            assert_eq!(result.fee_charged, 10424);
        }
        let mut wrong_predecessor = set.previous_ledger_hash.0;
        wrong_predecessor[0] ^= 1;
        let wrong = assemble(
            &[],
            &envelopes,
            &stages,
            wrong_predecessor,
            i64::from(header.base_fee),
            price,
            &actual_limits,
        )
        .unwrap();
        assert_ne!(
            wrong.hash, rebuilt.hash,
            "known-bad predecessor cannot pass the commitment comparison"
        );
        compared += 1;
    }
    assert_eq!(
        compared, 2,
        "both original Core phases for this exact protocol"
    );
}

#[test]
fn real_xdr_vector_conversion_keeps_its_bound_and_rejects_overflow_with_context() {
    for context in [
        "parallel cluster",
        "parallel stage",
        "parallel phase",
        "transaction phases",
    ] {
        assert_eq!(
            bounded::<VecM<u32, 2>, u32>(vec![1, 2], context)
                .unwrap()
                .as_vec(),
            &vec![1, 2]
        );
        assert!(bounded::<VecM<u32, 2>, u32>(vec![], context)
            .unwrap()
            .is_empty());
        assert_eq!(
            bounded::<VecM<u32, 2>, u32>(vec![1, 2, 3], context).unwrap_err(),
            format!("{context} wire capacity")
        );
    }
    assert!(bounded::<VecM<u32, 0>, u32>(vec![], "empty")
        .unwrap()
        .is_empty());
    assert_eq!(
        bounded::<VecM<u32, 0>, u32>(vec![1], "empty").unwrap_err(),
        "empty wire capacity"
    );
}

#[test]
fn full_stage_serialization_propagates_real_phase_capacity_errors_and_preserves_inputs() {
    let parallel = [envelope(1, true), envelope(2, true)];
    let before = parallel.iter().map(|e| xdr(e).unwrap()).collect::<Vec<_>>();
    let one_stage = vec![vec![vec![1, 0]]];
    let wire = wire_stages::<1>(&parallel, &one_stage).unwrap();
    assert_eq!(wire.len(), 1);
    assert_eq!(
        wire[0][0].as_vec(),
        &vec![parallel[1].clone(), parallel[0].clone()]
    );
    let two_stages = vec![vec![vec![0]], vec![vec![1]]];
    assert_eq!(
        wire_stages::<1>(&parallel, &two_stages).unwrap_err(),
        "parallel phase wire capacity"
    );
    assert!(wire_stages::<0>(&[], &vec![]).unwrap().is_empty());
    assert_eq!(
        before,
        parallel.iter().map(|e| xdr(e).unwrap()).collect::<Vec<_>>()
    );
}

fn bounds() -> Limits {
    Limits {
        aggregate: [i64::MAX; 7],
        sequential_instructions: i64::MAX,
        clusters_per_stage: 8,
    }
}
fn envelope(id: u8, soroban: bool) -> TransactionEnvelope {
    let body = if soroban {
        OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
            host_function: HostFunction::UploadContractWasm(vec![id].try_into().unwrap()),
            auth: VecM::default(),
        })
    } else {
        OperationBody::CreateAccount(Default::default())
    };
    TransactionEnvelope::Tx(TransactionV1Envelope {
        tx: Transaction {
            source_account: MuxedAccount::Ed25519(Uint256([id; 32])),
            fee: if soroban { 1500 } else { 1000 },
            seq_num: SequenceNumber(i64::from(id) + 1),
            operations: vec![Operation {
                source_account: None,
                body,
            }]
            .try_into()
            .unwrap(),
            ext: if soroban {
                TransactionExt::V1(SorobanTransactionData {
                    resources: SorobanResources {
                        instructions: 7,
                        ..Default::default()
                    },
                    resource_fee: 500,
                    ..Default::default()
                })
            } else {
                TransactionExt::V0
            },
            ..Default::default()
        },
        signatures: vec![DecoratedSignature {
            hint: SignatureHint([id; 4]),
            signature: Signature(vec![id; 64].try_into().unwrap()),
        }]
        .try_into()
        .unwrap(),
    })
}
fn source(envelope: &TransactionEnvelope) -> AccountId {
    accounts::from_muxed(
        &selected_classic::inner_v1(envelope)
            .unwrap()
            .tx
            .source_account,
    )
}
fn parallel_component(set: &SelectedGeneralized) -> &ParallelTxsComponent {
    let GeneralizedTransactionSet::V1(wire) = &set.wire;
    let TransactionPhase::V1(component) = &wire.phases[1] else {
        panic!("parallel phase required")
    };
    component
}

#[test]
fn empty_parallel_phase_preserves_existing_classic_commitment_and_order() {
    for classic in [
        vec![],
        vec![envelope(1, false)],
        vec![envelope(3, false), envelope(1, false)],
    ] {
        let before = selected_classic::assemble_envelopes(&classic, [19; 32], 137).unwrap();
        let result = assemble(&classic, &[], &vec![], [19; 32], 137, 999, &bounds()).unwrap();
        assert_eq!(result.wire, before.wire);
        assert_eq!(result.hash, before.hash);
        assert_eq!(result.classic_order, before.order);
        assert_eq!(result.maximum_sequences, before.maximum_sequences);
        assert!(result.parallel_order.is_empty());
        assert_eq!(parallel_component(&result).base_fee, None);
    }
}

#[test]
fn canonical_wire_sorts_clusters_and_stages_by_full_hash_independent_of_input_order() {
    let parallel = [
        envelope(1, true),
        envelope(2, true),
        envelope(3, true),
        envelope(4, true),
    ];
    let first = assemble(
        &[],
        &parallel,
        &vec![vec![vec![0, 1], vec![2]], vec![vec![3]]],
        [7; 32],
        100,
        500,
        &bounds(),
    )
    .unwrap();
    let equivalent = assemble(
        &[],
        &parallel,
        &vec![vec![vec![3]], vec![vec![2], vec![1, 0]]],
        [7; 32],
        100,
        500,
        &bounds(),
    )
    .unwrap();
    assert_eq!(first.wire, equivalent.wire);
    assert_eq!(first.hash, equivalent.hash);
    assert_eq!(first.parallel_order, equivalent.parallel_order);
    let reversed = parallel.iter().rev().cloned().collect::<Vec<_>>();
    let mapped = assemble(
        &[],
        &reversed,
        &vec![vec![vec![3, 2], vec![1]], vec![vec![0]]],
        [7; 32],
        100,
        500,
        &bounds(),
    )
    .unwrap();
    assert_eq!(first.wire, mapped.wire);
    let component = parallel_component(&first);
    let first_hashes = component
        .execution_stages
        .iter()
        .map(|stage| {
            let cluster_first = stage
                .iter()
                .map(|cluster| {
                    let hashes = cluster
                        .iter()
                        .map(|e| envelopes::full_hash(e).unwrap())
                        .collect::<Vec<_>>();
                    assert!(hashes.windows(2).all(|pair| pair[0] < pair[1]));
                    hashes[0]
                })
                .collect::<Vec<_>>();
            assert!(cluster_first.windows(2).all(|pair| pair[0] < pair[1]));
            cluster_first[0]
        })
        .collect::<Vec<_>>();
    assert!(first_hashes.windows(2).all(|pair| pair[0] < pair[1]));
}

#[test]
fn application_sorts_transactions_and_stages_using_commitment_xor_not_bid_order() {
    let classic = [envelope(5, false), envelope(6, false), envelope(7, false)];
    let parallel = [
        envelope(1, true),
        envelope(2, true),
        envelope(3, true),
        envelope(4, true),
    ];
    let stages = vec![vec![vec![0, 1], vec![2]], vec![vec![3]]];
    let set = assemble(&classic, &parallel, &stages, [17; 32], 100, 333, &bounds()).unwrap();
    let classic_keys = set
        .classic_order
        .iter()
        .map(|&i| xor_key(envelopes::full_hash(&classic[i]).unwrap(), set.hash))
        .collect::<Vec<_>>();
    assert!(classic_keys.windows(2).all(|p| p[0] < p[1]));
    let mut first_keys = vec![];
    for stage in &set.parallel_order {
        for cluster in stage {
            let keys = cluster
                .iter()
                .map(|&i| xor_key(envelopes::full_hash(&parallel[i]).unwrap(), set.hash))
                .collect::<Vec<_>>();
            assert!(keys.windows(2).all(|p| p[0] < p[1]));
        }
        first_keys.push(xor_key(
            envelopes::full_hash(&parallel[stage[0][0]]).unwrap(),
            set.hash,
        ));
        // Cluster order stays the wire order, even after intra-cluster XOR
        // sorting. Compare identities, not the first transaction after shuffle.
        let identities = stage
            .iter()
            .map(|cluster| {
                let mut ids = cluster.clone();
                ids.sort_unstable();
                ids
            })
            .collect::<Vec<_>>();
        let wire_stage = parallel_component(&set)
            .execution_stages
            .iter()
            .find(|wire_stage| {
                let wire_ids = wire_stage
                    .iter()
                    .flat_map(|cluster| cluster.iter())
                    .map(source)
                    .collect::<BTreeSet<_>>();
                let apply_ids = stage
                    .iter()
                    .flatten()
                    .map(|&i| source(&parallel[i]))
                    .collect::<BTreeSet<_>>();
                wire_ids == apply_ids
            })
            .unwrap();
        let wire_identities = wire_stage
            .iter()
            .map(|cluster| {
                let mut ids = cluster
                    .iter()
                    .map(|e| parallel.iter().position(|p| p == e).unwrap())
                    .collect::<Vec<_>>();
                ids.sort_unstable();
                ids
            })
            .collect::<Vec<_>>();
        assert_eq!(identities, wire_identities);
    }
    assert!(first_keys.windows(2).all(|p| p[0] < p[1]));
}

#[test]
fn every_signed_envelope_byte_and_predecessor_bind_the_set_commitment() {
    let mut parallel = vec![envelope(1, true), envelope(2, true)];
    let stages = vec![vec![vec![0, 1]]];
    let before = parallel.iter().map(|e| xdr(e).unwrap()).collect::<Vec<_>>();
    let first = assemble(&[], &parallel, &stages, [2; 32], 100, 777, &bounds()).unwrap();
    let repeated = assemble(&[], &parallel, &stages, [2; 32], 100, 777, &bounds()).unwrap();
    assert_eq!(first.hash, repeated.hash);
    assert_eq!(
        before,
        parallel.iter().map(|e| xdr(e).unwrap()).collect::<Vec<_>>()
    );
    let predecessor = assemble(&[], &parallel, &stages, [3; 32], 100, 777, &bounds()).unwrap();
    assert_ne!(first.hash, predecessor.hash);
    let TransactionEnvelope::Tx(inner) = &mut parallel[0] else {
        unreachable!()
    };
    let body = inner.tx.clone();
    inner.signatures = vec![DecoratedSignature {
        hint: SignatureHint([8; 4]),
        signature: Signature(vec![9; 64].try_into().unwrap()),
    }]
    .try_into()
    .unwrap();
    assert_eq!(inner.tx, body);
    let changed = assemble(&[], &parallel, &stages, [2; 32], 100, 777, &bounds()).unwrap();
    assert_ne!(
        changed.hash, first.hash,
        "signature bytes belong to full envelope hash"
    );
    let round_trip =
        GeneralizedTransactionSet::from_xdr(xdr(&changed.wire).unwrap(), DEFAULT_XDR_RW_LIMITS)
            .unwrap();
    assert_eq!(round_trip, changed.wire);
    assert_eq!(
        changed.hash,
        <[u8; 32]>::from(Sha256::digest(xdr(&round_trip).unwrap()))
    );
}

#[test]
fn source_identity_is_unique_across_phases_and_fee_bump_uses_inner_source() {
    let classic = [envelope(1, false)];
    let same_source = [envelope(1, true)];
    assert!(assemble(
        &classic,
        &same_source,
        &vec![vec![vec![0]]],
        [0; 32],
        100,
        100,
        &bounds()
    )
    .err()
    .unwrap()
    .contains("across phases"));
    let duplicate = [envelope(2, true), envelope(2, true)];
    assert!(assemble(
        &[],
        &duplicate,
        &vec![vec![vec![0, 1]]],
        [0; 32],
        100,
        100,
        &bounds()
    )
    .is_err());
    let ordinary = envelope(2, true);
    let TransactionEnvelope::Tx(inner) = ordinary else {
        unreachable!()
    };
    let wrapper = TransactionEnvelope::TxFeeBump(FeeBumpTransactionEnvelope {
        tx: FeeBumpTransaction {
            fee_source: MuxedAccount::Ed25519(Uint256([1; 32])),
            fee: 2000,
            inner_tx: FeeBumpTransactionInnerTx::Tx(inner),
            ..Default::default()
        },
        signatures: VecM::default(),
    });
    let result = assemble(
        &classic,
        &[wrapper],
        &vec![vec![vec![0]]],
        [0; 32],
        100,
        100,
        &bounds(),
    )
    .unwrap();
    assert_eq!(result.maximum_sequences.len(), 2);
    assert_eq!(result.maximum_sequences[&source(&classic[0])], 2);
    assert_eq!(
        result.maximum_sequences[&AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([2; 32])))],
        3
    );
}

#[test]
fn phase_markets_keep_separate_component_prices_and_reject_invalid_shapes() {
    let classic = [envelope(1, false)];
    let parallel = [envelope(2, true)];
    let stages = vec![vec![vec![0]]];
    let result = assemble(&classic, &parallel, &stages, [5; 32], 137, 10000, &bounds()).unwrap();
    let GeneralizedTransactionSet::V1(wire) = &result.wire;
    let TransactionPhase::V0(components) = &wire.phases[0] else {
        panic!("classic phase")
    };
    let TxSetComponent::TxsetCompTxsMaybeDiscountedFee(component) = &components[0];
    assert_eq!(component.base_fee, Some(137));
    assert_eq!(parallel_component(&result).base_fee, Some(10000));
    assert!(assemble(&classic, &parallel, &stages, [5; 32], 137, -1, &bounds()).is_err());
    assert!(assemble(&classic, &parallel, &stages, [5; 32], -1, 137, &bounds()).is_err());
    assert!(assemble(&parallel, &[], &vec![], [5; 32], 100, 100, &bounds()).is_err());
    assert!(assemble(&[], &classic, &stages, [5; 32], 100, 100, &bounds()).is_err());
    assert!(assemble(
        &[],
        &parallel,
        &vec![vec![vec![1]]],
        [5; 32],
        100,
        100,
        &bounds()
    )
    .is_err());
    let mut restricted = bounds();
    restricted.sequential_instructions = 6;
    assert!(assemble(&[], &parallel, &stages, [5; 32], 100, 100, &restricted).is_err());
}
