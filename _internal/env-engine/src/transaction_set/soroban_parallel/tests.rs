use super::*;

fn key(id: u8) -> LedgerKey {
    LedgerKey::ContractCode(LedgerKeyContractCode {
        hash: Hash([id; 32]),
    })
}
fn tx(instructions: i64, read: &[u8], write: &[u8]) -> Transaction {
    Transaction {
        resources: [1, instructions, 10, 2, 3, 1, 1],
        footprint: LedgerFootprint {
            read_only: read
                .iter()
                .copied()
                .map(key)
                .collect::<Vec<_>>()
                .try_into()
                .unwrap(),
            read_write: write
                .iter()
                .copied()
                .map(key)
                .collect::<Vec<_>>()
                .try_into()
                .unwrap(),
        },
    }
}
fn limits(instructions: i64, clusters: u32) -> Limits {
    Limits {
        aggregate: [i64::MAX; 7],
        sequential_instructions: instructions,
        clusters_per_stage: clusters,
    }
}
fn envelope() -> TransactionEnvelope {
    TransactionEnvelope::Tx(TransactionV1Envelope {
        tx: crate::Transaction {
            fee: 1000,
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
                resources: SorobanResources {
                    instructions: 40,
                    disk_read_bytes: 20,
                    write_bytes: 30,
                    footprint: tx(0, &[1], &[2]).footprint,
                },
                resource_fee: 500,
                ..Default::default()
            }),
            ..Default::default()
        },
        signatures: VecM::default(),
    })
}

#[test]
fn parallel_instructions_sum_stage_maxima_not_all_transactions_or_cluster_multiplier() {
    let txs = [tx(6, &[], &[1]), tx(4, &[], &[2]), tx(3, &[], &[3])];
    let stages = vec![vec![vec![0], vec![1]], vec![vec![2]]];
    let usage = validate(&txs, &stages, &limits(9, 2)).unwrap();
    assert_eq!(usage.aggregate[1], 13);
    assert_eq!(usage.sequential_instructions, 9);
    assert_eq!(
        validate(&txs, &stages, &limits(8, 2)),
        Err(Invalid::InstructionLimit)
    );
    // Independent clusters may share a bin: its transactions are sequential.
    let packed = vec![vec![vec![0, 1]], vec![vec![2]]];
    assert_eq!(
        validate(&txs, &packed, &limits(12, 2)),
        Err(Invalid::InstructionLimit)
    );
    assert_eq!(
        validate(&txs, &packed, &limits(13, 2))
            .unwrap()
            .sequential_instructions,
        13
    );
}

#[test]
fn read_read_independence_and_all_three_cross_cluster_write_conflicts() {
    for (a_read, a_write, b_read, b_write, expected) in [
        (vec![1], vec![], vec![1], vec![], true),
        (vec![1], vec![], vec![], vec![1], false),
        (vec![], vec![1], vec![1], vec![], false),
        (vec![], vec![1], vec![], vec![1], false),
        (vec![1], vec![2], vec![3], vec![4], true),
    ] {
        let txs = [tx(2, &a_read, &a_write), tx(3, &b_read, &b_write)];
        let stages = vec![vec![vec![0], vec![1]]];
        let result = validate(&txs, &stages, &limits(5, 2));
        assert_eq!(result.is_ok(), expected);
        if !expected {
            assert_eq!(result, Err(Invalid::Conflict));
        }
        // Dependence is legal within a cluster and across sequential stages.
        assert!(validate(&txs, &vec![vec![vec![0, 1]]], &limits(5, 2)).is_ok());
        assert!(validate(&txs, &vec![vec![vec![0]], vec![vec![1]]], &limits(5, 2)).is_ok());
    }
}

#[test]
fn transitive_dependencies_cannot_hide_between_independent_clusters() {
    let txs = [tx(1, &[], &[1]), tx(1, &[1], &[2]), tx(1, &[2], &[])];
    for stages in [
        vec![vec![vec![0, 1], vec![2]]],
        vec![vec![vec![0], vec![1, 2]]],
    ] {
        assert_eq!(
            validate(&txs, &stages, &limits(3, 2)),
            Err(Invalid::Conflict)
        );
    }
    assert!(validate(&txs, &vec![vec![vec![0, 1, 2]]], &limits(3, 1)).is_ok());
}

#[test]
fn complete_selected_identity_and_no_empty_wire_components() {
    let txs = [tx(1, &[], &[]), tx(1, &[], &[])];
    for stages in [
        vec![],
        vec![vec![]],
        vec![vec![vec![]]],
        vec![vec![vec![0]]],
        vec![vec![vec![0, 0]]],
        vec![vec![vec![0, 2]]],
        vec![vec![vec![0, 1, 0]]],
    ] {
        assert_eq!(
            validate(&txs, &stages, &limits(2, 2)),
            Err(Invalid::Structure)
        );
    }
    assert!(validate(&[], &vec![], &limits(0, 0)).is_ok());
    assert!(validate(&txs, &vec![vec![vec![1, 0]]], &limits(2, 1)).is_ok());
}

#[test]
fn protocol_cluster_bound_does_not_become_node_local_stage_count_policy() {
    let txs = [tx(1, &[], &[]), tx(1, &[], &[])];
    assert_eq!(
        validate(&txs, &vec![vec![vec![0], vec![1]]], &limits(2, 1)),
        Err(Invalid::ClusterLimit)
    );
    let txs = (0..9).map(|_| tx(1, &[], &[])).collect::<Vec<_>>();
    let stages = (0..9).map(|i| vec![vec![i]]).collect();
    assert_eq!(
        validate(&txs, &stages, &limits(9, 1))
            .unwrap()
            .sequential_instructions,
        9
    );
}

#[test]
fn aggregate_dimensions_are_checked_below_at_and_above_exact_limits() {
    let txs = [tx(5, &[], &[]), tx(5, &[], &[])];
    let stages = vec![vec![vec![0], vec![1]]];
    for dim in [0, 2, 3, 4, 5, 6] {
        let total = 2 * txs[0].resources[dim];
        for offset in [-1, 0, 1] {
            let mut bounds = limits(5, 2);
            bounds.aggregate[dim] = total + offset;
            let result = validate(&txs, &stages, &bounds);
            assert_eq!(result.is_ok(), offset >= 0, "dimension{dim},offset{offset}");
            if offset < 0 {
                assert_eq!(result, Err(Invalid::ResourceLimit));
            }
        }
    }
}

#[test]
fn resource_overflow_precedes_phase_instruction_and_footprint_errors() {
    let mut txs = [tx(2, &[], &[1]), tx(3, &[], &[1])];
    txs[0].resources[2] = i64::MAX;
    let stages = vec![vec![vec![0], vec![1]]];
    assert_eq!(
        validate(&txs, &stages, &limits(1, 0)),
        Err(Invalid::ResourceOverflow)
    );
    txs[0].resources[2] = 10;
    let mut bounds = limits(1, 0);
    bounds.aggregate[0] = 1;
    assert_eq!(
        validate(&txs, &stages, &bounds),
        Err(Invalid::ResourceLimit)
    );
    bounds.aggregate[0] = 2;
    assert_eq!(validate(&txs, &stages, &bounds), Err(Invalid::ClusterLimit));
    bounds.clusters_per_stage = 2;
    assert_eq!(
        validate(&txs, &stages, &bounds),
        Err(Invalid::InstructionLimit)
    );
    bounds.sequential_instructions = 3;
    assert_eq!(validate(&txs, &stages, &bounds), Err(Invalid::Conflict));
}

#[test]
fn checked_instruction_helpers_preserve_full_int64_boundary_and_fail_closed() {
    // Private arithmetic controls test defensive limits directly; valid wire
    // instructions are uint32 and aggregate validation would reject first.
    // No synthetic huge transaction is claimed as an actual Core envelope.
    let txs = [tx(i64::MAX, &[], &[]), tx(1, &[], &[])];
    assert_eq!(
        instructions(&txs, &vec![vec![vec![0, 1]]]),
        Err(Invalid::SequentialInstructionOverflow)
    );
    assert_eq!(
        instructions(&txs, &vec![vec![vec![0]], vec![vec![1]]]),
        Err(Invalid::InstructionOverflow)
    );
    assert_eq!(
        instructions(&txs, &vec![vec![vec![0], vec![1]]]),
        Ok(i64::MAX)
    );
}

#[test]
fn actual_inner_envelope_extraction_preserves_wrapper_count_and_bytes() {
    let ordinary = envelope();
    let TransactionEnvelope::Tx(inner) = &ordinary else {
        unreachable!()
    };
    let wrapper = TransactionEnvelope::TxFeeBump(FeeBumpTransactionEnvelope {
        tx: FeeBumpTransaction {
            fee: 1200,
            inner_tx: FeeBumpTransactionInnerTx::Tx(inner.clone()),
            ..Default::default()
        },
        signatures: VecM::default(),
    });
    let plain = Transaction::from_envelope(&ordinary).unwrap();
    let wrapped = Transaction::from_envelope(&wrapper).unwrap();
    assert_eq!(plain.resources[0], 1);
    assert_eq!(wrapped.resources[0], 2);
    assert_eq!(plain.resources[1..], wrapped.resources[1..]);
    assert_eq!(plain.resources[2] as usize, xdr(&ordinary).unwrap().len());
    assert_eq!(plain.footprint, wrapped.footprint);
    for candidate in [ordinary, wrapper] {
        let decoded = Transaction::from_envelope(&candidate).unwrap();
        let used = validate(&[decoded], &vec![vec![vec![0]]], &limits(40, 1)).unwrap();
        assert_eq!(used.sequential_instructions, 40);
    }
    assert!(Transaction::from_envelope(&TransactionEnvelope::TxV0(Default::default())).is_err());
    let mut malformed = envelope();
    let TransactionEnvelope::Tx(inner) = &mut malformed else {
        unreachable!()
    };
    inner.tx.ext = TransactionExt::V0;
    assert!(Transaction::from_envelope(&malformed).is_err());
    let TransactionEnvelope::Tx(inner) = &mut malformed else {
        unreachable!()
    };
    inner.tx.ext = TransactionExt::V1(Default::default());
    inner.tx.operations = VecM::default();
    assert!(Transaction::from_envelope(&malformed).is_err());
}

#[test]
fn captured_configuration_shares_unscaled_authority_without_mutating_world() {
    let mut world = World::default();
    let mut settings = crate::tests::captured_settings(&world);
    settings.retain(|s| {
        !matches!(
            s,
            ConfigSettingEntry::ContractExecutionLanes(_)
                | ConfigSettingEntry::ContractParallelComputeV0(_)
        )
    });
    let mut instructions = None;
    for setting in &mut settings {
        if let ConfigSettingEntry::ContractComputeV0(v) = setting {
            v.ledger_max_instructions = 11;
            instructions = Some(11);
        }
    }
    assert_eq!(instructions, Some(11));
    settings.extend([
        ConfigSettingEntry::ContractExecutionLanes(ConfigSettingContractExecutionLanesV0 {
            ledger_max_tx_count: 9,
        }),
        ConfigSettingEntry::ContractParallelComputeV0(ConfigSettingContractParallelComputeV0 {
            ledger_max_dependent_tx_clusters: 3,
        }),
    ]);
    world.captured = Some(
        network::capture(
            json!({"label":"explicit unit bounds; not a Core witness"}),
            settings.iter().map(|s| xdr(s).unwrap()).collect(),
            None,
            world.config.sequence,
        )
        .unwrap(),
    );
    let before = export(&world).unwrap();
    let actual = Limits::from_world(&world).unwrap();
    assert_eq!(actual.sequential_instructions, 11);
    assert_eq!(actual.clusters_per_stage, 3);
    assert_eq!(actual.aggregate[0], 9);
    assert_eq!(actual.aggregate[1], i64::MAX);
    assert_eq!(soroban_pool::ledger_limits(&world).unwrap()[1], 33);
    assert!(soroban_pool::scaled_limits(&world, 0).is_err());
    assert_eq!(export(&world).unwrap(), before);
    world.captured = None;
    // Defaults have no claimed native execution-lane/parallel capture.
    assert!(Limits::from_world(&world).is_err());
}
