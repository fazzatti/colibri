use super::*;

#[test]
fn original_core_nomination_matches_capacity_and_production_allocation_traces() {
    let reference: Value = serde_json::from_str(include_str!(
        "../../fixtures/parallel-nomination-core-reference.json"
    ))
    .unwrap();
    let hash_key: [u8; 16] = serde_json::from_value(reference["hashKey"].clone()).unwrap();
    let mut cases = 0;
    let mut constrained = 0;
    for row in reference["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["protocol"].as_u64() == Some(u64::from(PROFILE.1)))
    {
        let candidates = row["envelopes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|bytes| {
                TransactionEnvelope::from_xdr(
                    serde_json::from_value::<Vec<u8>>(bytes.clone()).unwrap(),
                    DEFAULT_XDR_RW_LIMITS,
                )
                .unwrap()
            })
            .collect::<Vec<_>>();
        let resources: Vec<QueueResources> =
            serde_json::from_value(row["resources"].clone()).unwrap();
        for (envelope, expected) in candidates.iter().zip(&resources) {
            assert_eq!(
                soroban_parallel::Transaction::from_envelope(envelope)
                    .unwrap()
                    .resources,
                *expected,
                "original Core fixture frame resources must match native extraction"
            );
        }
        let limits = soroban_parallel::Limits {
            aggregate: serde_json::from_value(row["limits"].clone()).unwrap(),
            sequential_instructions: row["instructions"].as_i64().unwrap(),
            clusters_per_stage: row["clusters"].as_u64().unwrap() as u32,
        };
        let seed = row["seed"].as_u64().unwrap().to_le_bytes();
        let policy = Policy::core_defaults(hash_key, seed);
        let trace: Vec<u64> = serde_json::from_value(row["trace"].clone()).unwrap();
        let selected = select_with_trace(&candidates, &limits, &policy, 100, &trace).unwrap();
        let expected: soroban_parallel::Stages =
            serde_json::from_value(row["stages"].clone()).unwrap();
        assert_eq!(
            selected.stages, expected,
            "Core nomination case {cases}: {row}"
        );
        assert_eq!(selected.score, row["score"].as_i64().unwrap());
        assert_eq!(selected.allocation_tie_keys, trace);
        let included = expected
            .iter()
            .flatten()
            .flatten()
            .copied()
            .collect::<BTreeSet<_>>();
        assert_eq!(
            selected.deferred,
            (0..candidates.len())
                .filter(|id| !included.contains(id))
                .collect::<Vec<_>>()
        );
        let mut used = [0; 7];
        for id in &included {
            for (total, count) in used.iter_mut().zip(resources[*id]) {
                *total += count;
            }
        }
        assert_eq!(selected.used, used);
        if row["constrained"].as_bool().unwrap() {
            constrained += 1;
            assert!(!selected.deferred.is_empty());
        }
        cases += 1;
    }
    assert_eq!(cases, 70);
    assert!(constrained > 0 && constrained < cases);
}

fn envelope(
    id: u8,
    bid: u32,
    resource: i64,
    instructions: u32,
    write: &[u8],
) -> TransactionEnvelope {
    TransactionEnvelope::Tx(TransactionV1Envelope {
        tx: crate::Transaction {
            source_account: MuxedAccount::Ed25519(Uint256([id; 32])),
            fee: bid + resource as u32,
            seq_num: SequenceNumber(1),
            operations: vec![Operation {
                source_account: None,
                body: OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
                    host_function: HostFunction::UploadContractWasm(
                        vec![1, 2, 3].try_into().unwrap(),
                    ),
                    auth: VecM::default(),
                }),
            }]
            .try_into()
            .unwrap(),
            ext: TransactionExt::V1(SorobanTransactionData {
                resource_fee: resource,
                resources: SorobanResources {
                    instructions,
                    disk_read_bytes: 7,
                    write_bytes: 11,
                    footprint: LedgerFootprint {
                        read_only: vec![LedgerKey::Account(LedgerKeyAccount {
                            account_id: AccountId(PublicKey::PublicKeyTypeEd25519(Uint256(
                                [99; 32],
                            ))),
                        })]
                        .try_into()
                        .unwrap(),
                        read_write: write
                            .iter()
                            .map(|id| {
                                LedgerKey::ContractCode(LedgerKeyContractCode {
                                    hash: Hash([*id; 32]),
                                })
                            })
                            .collect::<Vec<_>>()
                            .try_into()
                            .unwrap(),
                    },
                },
                ..Default::default()
            }),
            ..Default::default()
        },
        signatures: VecM::default(),
    })
}
fn limits() -> soroban_parallel::Limits {
    soroban_parallel::Limits {
        aggregate: [i64::MAX; 7],
        sequential_instructions: 100,
        clusters_per_stage: 4,
    }
}
fn policy() -> Policy {
    Policy::core_defaults([3; 16], [7; 8])
}
fn wrapped(envelope: TransactionEnvelope, fee: i64) -> TransactionEnvelope {
    let TransactionEnvelope::Tx(inner) = envelope else {
        panic!("inner");
    };
    TransactionEnvelope::TxFeeBump(FeeBumpTransactionEnvelope {
        tx: FeeBumpTransaction {
            fee,
            inner_tx: FeeBumpTransactionInnerTx::Tx(inner),
            ..Default::default()
        },
        signatures: VecM::default(),
    })
}

#[test]
fn original_core_mixed_sets_are_nominated_from_all_signed_candidates_without_forced_stages() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../fixtures/mixed-parallel-set-core-reference.json"
    ))
    .unwrap();
    let decode = |v: &Value| serde_json::from_value::<Vec<u8>>(v.clone()).unwrap();
    let mut count = 0;
    for row in fixture["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["protocol"].as_u64() == Some(u64::from(PROFILE.1)))
    {
        let header = LedgerHeader::from_xdr(decode(&row["header"]), DEFAULT_XDR_RW_LIMITS).unwrap();
        let mut world = World::default();
        world.config.sequence = header.ledger_seq - 1;
        let settings = row["configurationEntries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| {
                let entry = LedgerEntry::from_xdr(decode(v), DEFAULT_XDR_RW_LIMITS).unwrap();
                let LedgerEntryData::ConfigSetting(setting) = entry.data else {
                    panic!("setting")
                };
                xdr(&setting).unwrap()
            })
            .collect();
        world.captured = Some(
            network::capture(
                json!({"label":"Original Core mixed nomination"}),
                settings,
                None,
                world.config.sequence,
            )
            .unwrap(),
        );
        let limits = soroban_parallel::Limits::from_world(&world).unwrap();
        let before = export(&world).unwrap();
        let candidates = row["candidates"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| TransactionEnvelope::from_xdr(decode(v), DEFAULT_XDR_RW_LIMITS).unwrap())
            .collect::<Vec<_>>();
        let (parallel, classic): (Vec<_>, Vec<_>) = candidates.into_iter().partition(|tx| {
            transaction_fees::envelope_fees(tx)
                .unwrap()
                .unwrap()
                .soroban
        });
        assert_eq!((parallel.len(), classic.len()), (4, 1));
        for reverse in [false, true] {
            let mut input = parallel.clone();
            if reverse {
                input.reverse();
            }
            let selected = select(&input, &limits, &policy(), header.base_fee).unwrap();
            assert!(selected.deferred.is_empty());
            assert_eq!(selected.base_fee, i64::from(header.base_fee));
            assert_eq!(selected.stages.len(), 1);
            assert_eq!(selected.stages[0].len(), 4);
            let actual = selected_parallel::assemble(
                &classic,
                &input,
                &selected.stages,
                header.previous_ledger_hash.0,
                i64::from(header.base_fee),
                selected.base_fee,
                &limits,
            )
            .unwrap();
            assert_eq!(xdr(&actual.wire).unwrap(), decode(&row["set"]));
            assert_eq!(actual.hash.to_vec(), decode(&row["hash"]));
        }
        assert_eq!(
            export(&world).unwrap(),
            before,
            "nomination cannot settle or mutate"
        );
        count += 1;
    }
    assert_eq!(count, 1);
}

#[test]
fn full_wrapper_bid_partition_and_nondivisible_rate_drive_capacity_and_price() {
    let ordinary = envelope(1, 501, 100_000, 1, &[1]);
    let wrapper = wrapped(envelope(2, 100, 1000, 1, &[2]), 2001);
    let mut bounds = limits();
    bounds.aggregate[0] = 2;
    let selected =
        select_with_trace(&[wrapper, ordinary], &bounds, &policy(), 100, &[100, 1]).unwrap();
    assert_eq!(
        selected
            .stages
            .iter()
            .flatten()
            .flatten()
            .copied()
            .collect::<Vec<_>>(),
        vec![1]
    );
    assert_eq!(selected.deferred, vec![0]);
    assert_eq!(selected.base_fee, 501);
    assert_eq!(selected.score, 501);
    assert_eq!(selected.used[0], 1);
}

#[test]
fn aggregate_boundaries_and_node_bytes_skip_gaps_without_false_exact_full_surge() {
    let txs = [
        envelope(1, 1000, 100, 7, &[1]),
        envelope(2, 700, 100, 7, &[2]),
    ];
    let a = soroban_parallel::Transaction::from_envelope(&txs[0])
        .unwrap()
        .resources;
    let b = soroban_parallel::Transaction::from_envelope(&txs[1])
        .unwrap()
        .resources;
    for dim in [0, 2, 3, 4, 5, 6] {
        assert!(a[dim] > 0 && b[dim] > 0);
        for delta in [-1, 0, 1] {
            let mut bounds = limits();
            bounds.aggregate[dim] = a[dim] + b[dim] + delta;
            let selected = select_with_trace(&txs, &bounds, &policy(), 100, &[1, 2]).unwrap();
            assert_eq!(
                selected.deferred,
                if delta < 0 { vec![1] } else { vec![] },
                "dimension {dim}"
            );
            assert_eq!(selected.base_fee, if delta < 0 { 1000 } else { 100 });
        }
    }
    let mut node = policy();
    node.byte_allowance = (a[2] + b[2] - 1) as u32;
    let selected = select_with_trace(&txs, &limits(), &node, 100, &[1, 2]).unwrap();
    assert_eq!(selected.deferred, vec![1]);
    let mut bounds = limits();
    bounds.sequential_instructions = 6;
    let input = [
        envelope(1, 9000, 100, 7, &[1]),
        envelope(2, 700, 100, 6, &[2]),
    ];
    let selected = select_with_trace(&input, &bounds, &policy(), 100, &[1, 2]).unwrap();
    assert_eq!(
        selected.deferred,
        vec![0],
        "non-fitting high bid does not hide later candidate"
    );
    assert_eq!(selected.base_fee, 700);
    bounds.aggregate[0] = 0;
    let selected = select(&input, &bounds, &policy(), 137).unwrap();
    assert_eq!(selected.deferred, vec![0, 1]);
    assert_eq!(selected.base_fee, 137);
    assert!(selected.stages.is_empty());
    let selected = select(&[], &limits(), &policy(), 137).unwrap();
    assert_eq!(selected.base_fee, 137);
    assert_eq!(selected.used, [0; 7]);
}

#[test]
fn production_allocation_ties_and_replay_are_explicit_node_choices() {
    let txs = [
        envelope(1, 500, 100, 1, &[1]),
        envelope(2, 500, 100, 1, &[2]),
    ];
    let mut bounds = limits();
    bounds.aggregate[0] = 1;
    let mut node = policy();
    node.comparison_seed = [0; 8];
    let first = select(&txs, &bounds, &node, 100).unwrap();
    assert_eq!(
        select_with_trace(&txs, &bounds, &node, 100, &first.allocation_tie_keys).unwrap(),
        first
    );
    node.comparison_seed = [255; 8];
    let second = select(&txs, &bounds, &node, 100).unwrap();
    assert_ne!(first.deferred, second.deferred);
    assert_eq!(first.base_fee, 500);
    assert_eq!(second.base_fee, 500);
}

fn attempt(score: i64, stages: usize) -> Attempt {
    Attempt {
        score,
        stages: vec![vec![vec![0]]; stages],
        remaining: [0; 7],
        constrained: false,
    }
}
#[test]
fn stage_tolerance_prefers_fewer_actual_stages_and_preserves_first_equal_choice() {
    assert_eq!(
        choose(vec![attempt(10000, 3), attempt(9990, 1)])
            .unwrap()
            .score,
        9990
    );
    assert_eq!(
        choose(vec![attempt(10000, 3), attempt(9989, 1)])
            .unwrap()
            .score,
        10000
    );
    assert_eq!(
        choose(vec![attempt(10000, 1), attempt(10001, 1)])
            .unwrap()
            .score,
        10000
    );
    let maximum = (1i64 << 53) + 17;
    let edge = (maximum as f64 * 0.999) as i64;
    assert_eq!(
        choose(vec![attempt(maximum, 3), attempt(edge, 1)])
            .unwrap()
            .score,
        edge
    );
    assert_eq!(
        choose(vec![attempt(maximum, 3), attempt(edge - 1, 1)])
            .unwrap()
            .score,
        maximum
    );
    assert!(choose(vec![]).is_err());
    assert!(choose(vec![attempt(-1, 1)]).is_err());
}

#[test]
fn invalid_policy_limits_and_trace_fail_closed_without_selection() {
    let txs = [
        envelope(1, 500, 100, 1, &[1]),
        envelope(2, 500, 100, 1, &[2]),
    ];
    for case in 0..7 {
        let mut node = policy();
        let mut bounds = limits();
        let mut trace = vec![1, 2];
        match case {
            0 => node.minimum_stages = 0,
            1 => node.minimum_stages = 5,
            2 => bounds.sequential_instructions = -1,
            3 => bounds.clusters_per_stage = 0,
            4 => bounds.aggregate[2] = -1,
            5 => trace.pop().map(|_| ()).unwrap(),
            _ => trace[1] = trace[0],
        }
        assert!(
            select_with_trace(&txs, &bounds, &node, 100, &trace).is_err(),
            "case {case}"
        );
    }
    let valid = envelope(1, 100, 100, 1, &[1]);
    let mut negative_bid = valid.clone();
    let TransactionEnvelope::Tx(ref mut inner) = negative_bid else {
        panic!()
    };
    inner.tx.fee = 0;
    let mut bad_resource = valid.clone();
    let TransactionEnvelope::Tx(ref mut inner) = bad_resource else {
        panic!()
    };
    let TransactionExt::V1(ref mut data) = inner.tx.ext else {
        panic!()
    };
    data.resource_fee = (1i64 << 50) + 1;
    let mut classic = valid.clone();
    let TransactionEnvelope::Tx(ref mut inner) = classic else {
        panic!()
    };
    let mut operations = inner.tx.operations.to_vec();
    operations[0].body = OperationBody::CreateAccount(CreateAccountOp {
        destination: AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([9; 32]))),
        starting_balance: 10,
    });
    inner.tx.operations = operations.try_into().unwrap();
    for tx in [
        negative_bid,
        bad_resource,
        classic,
        wrapped(valid, -1),
        TransactionEnvelope::TxV0(Default::default()),
    ] {
        assert!(select(&[tx], &limits(), &policy(), 100).is_err());
    }
}

#[test]
fn impossible_native_fee_aggregate_and_invalid_cluster_input_are_atomic_errors() {
    let input = [envelope(1, 100, 0, 1, &[1]), envelope(2, 100, 0, 1, &[2])];
    let txs = input
        .iter()
        .map(soroban_parallel::Transaction::from_envelope)
        .collect::<R<Vec<_>>>()
        .unwrap();
    let prepared = parallel_conflicts::prepare(&txs, &[0; 16]).unwrap();
    let fees = [
        Fees {
            bid: i64::MAX,
            operations: 1,
        },
        Fees {
            bid: i64::MAX,
            operations: 1,
        },
    ];
    assert_eq!(
        one_stage_count(&prepared, &txs, &fees, &[0, 1], &limits(), [i64::MAX; 7], 1)
            .err()
            .unwrap(),
        "native parallel nomination fee aggregate overflow"
    );
    let mut bounds = limits();
    bounds.clusters_per_stage = 0;
    assert!(one_stage_count(&prepared, &txs, &fees, &[0, 1], &bounds, [i64::MAX; 7], 1).is_err());
}

#[test]
fn large_resource_allowance_never_outbids_a_higher_inclusion_rate() {
    // These are nomination-rule vectors, not signed admission/Core witnesses.
    // Full resource allowances differ while declared resources and wire sizes do
    // not; only the actual inclusion bid per operation may decide priority.
    for resource in [1_000, 1_000_000, 1_000_000_000] {
        for fee_bump in [false, true] {
            let low = if fee_bump {
                wrapped(envelope(1, 100, resource, 1, &[1]), resource + 201)
            } else {
                envelope(1, 100, resource, 1, &[1])
            };
            let high = envelope(2, 101, 100, 1, &[2]);
            let low_fees = transaction_fees::envelope_fees(&low).unwrap().unwrap();
            let high_fees = transaction_fees::envelope_fees(&high).unwrap().unwrap();
            assert!(low_fees.full > high_fees.full);
            assert_eq!(low_fees.resource, resource);
            assert_eq!(low_fees.inclusion(), if fee_bump { 201 } else { 100 });
            let mut bounds = limits();
            bounds.aggregate[0] = if fee_bump { 2 } else { 1 };
            let input = [low, high];
            let original = input.clone();
            for trace in [[1, 2], [2, 1]] {
                let selected = select_with_trace(&input, &bounds, &policy(), 100, &trace).unwrap();
                assert_eq!(
                    selected
                        .stages
                        .iter()
                        .flatten()
                        .flatten()
                        .copied()
                        .collect::<Vec<_>>(),
                    vec![1]
                );
                assert_eq!(selected.deferred, vec![0]);
                assert_eq!(selected.base_fee, 101);
                assert_eq!(selected.score, 101);
                assert_eq!(selected.used[0], 1);
                assert_eq!(
                    input, original,
                    "nomination preserves every original envelope"
                );
            }
        }
    }
}

#[test]
fn fee_partition_preserves_classic_full_bids_and_exact_soroban_container_bounds() {
    for full in [0, 137, u32::MAX] {
        let classic = TransactionEnvelope::Tx(TransactionV1Envelope {
            tx: crate::Transaction {
                fee: full,
                operations: vec![Operation {
                    source_account: None,
                    body: OperationBody::SetOptions(Default::default()),
                }]
                .try_into()
                .unwrap(),
                ..Default::default()
            },
            signatures: VecM::default(),
        });
        for outer in [None, Some(i64::MAX)] {
            let input = outer.map_or_else(|| classic.clone(), |fee| wrapped(classic.clone(), fee));
            let partition = transaction_fees::envelope_fees(&input).unwrap().unwrap();
            assert_eq!(partition.full, outer.unwrap_or(i64::from(full)));
            assert_eq!(partition.resource, 0);
            assert_eq!(partition.inclusion(), partition.full);
            assert_eq!(partition.inner_inclusion, i64::from(full));
            assert!(!partition.soroban);
        }
    }
    for allowance in [-1, 0, 1i64 << 50, (1i64 << 50) + 1] {
        let mut inner = envelope(3, 0, 0, 1, &[3]);
        let TransactionEnvelope::Tx(ref mut envelope) = inner else {
            panic!("ordinary")
        };
        let TransactionExt::V1(ref mut data) = envelope.tx.ext else {
            panic!("resources")
        };
        data.resource_fee = allowance;
        let input = wrapped(inner, (1i64 << 50) + 200);
        let partition = transaction_fees::envelope_fees(&input).unwrap();
        if (0..=1i64 << 50).contains(&allowance) {
            let partition = partition.expect("inclusive encoded resource boundary");
            assert_eq!(partition.resource, allowance);
            assert_eq!(partition.inclusion(), (1i64 << 50) + 200 - allowance);
            assert_eq!(partition.inner_inclusion, -allowance);
            assert!(partition.soroban);
            assert!(
                fee_admission::error(&input).unwrap().is_none(),
                "valid outer fee partition does not reject an allowed wrapped inner deficit"
            );
        } else {
            assert!(partition.is_none());
            let rejected = fee_admission::error(&input).unwrap().unwrap();
            assert_eq!(rejected.result, TransactionResultResult::TxMalformed);
            assert_eq!(rejected.fee_charged, 0);
        }
    }
}
