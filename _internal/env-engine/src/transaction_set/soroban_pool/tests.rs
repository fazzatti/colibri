use super::*;

#[test]
fn unsigned_resource_limits_preserve_core_rounding_and_saturation_without_signed_rejection() {
    for (value, multiplier, expected) in [
        (0, 0, 0),
        (u64::from(u32::MAX), 1, i64::from(u32::MAX)),
        (9_007_199_254_740_993, 1, 9_007_199_254_740_992),
        (9_007_199_254_740_995, 1, 9_007_199_254_740_996),
        (i64::MAX as u64 - 512, 1, i64::MAX - 1023),
        (i64::MAX as u64, 2, i64::MAX),
        (u64::from(u32::MAX), u32::MAX, i64::MAX),
        (u64::MAX, 0, 0),
        (u64::MAX, 1, i64::MAX),
    ] {
        assert_eq!(scaled_nonnegative(value, multiplier), expected);
        if value <= i64::MAX as u64 {
            assert_eq!(scaled(value as i64, multiplier).unwrap(), expected);
        }
    }
    assert_eq!(
        scaled(-1, 1).unwrap_err(),
        "invalid negative native ledger resource limit"
    );
}

fn fixture() -> (World, TransactionEnvelope) {
    let world = World::default();
    let inner = TransactionV1Envelope {
        tx: Transaction {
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
                    footprint: LedgerFootprint {
                        read_only: vec![LedgerKey::Account(LedgerKeyAccount::default())]
                            .try_into()
                            .unwrap(),
                        read_write: vec![
                            LedgerKey::ContractCode(LedgerKeyContractCode::default()),
                            LedgerKey::Account(LedgerKeyAccount {
                                account_id: AccountId(PublicKey::PublicKeyTypeEd25519(Uint256(
                                    [1; 32],
                                ))),
                            }),
                        ]
                        .try_into()
                        .unwrap(),
                    },
                },
                resource_fee: 500,
                ext: SorobanTransactionDataExt::V1(SorobanResourcesExtV0 {
                    archived_soroban_entries: vec![0].try_into().unwrap(),
                }),
            }),
            ..Default::default()
        },
        signatures: VecM::default(),
    };
    let envelope = TransactionEnvelope::TxFeeBump(FeeBumpTransactionEnvelope {
        tx: FeeBumpTransaction {
            fee: 1200,
            inner_tx: FeeBumpTransactionInnerTx::Tx(inner),
            ..Default::default()
        },
        signatures: VecM::default(),
    });
    (world, envelope)
}

fn with_limits(world: &mut World, limits: Resources, clusters: u32) {
    let mut settings = crate::tests::captured_settings(&World::default());
    for setting in &mut settings {
        match setting {
            ConfigSettingEntry::ContractComputeV0(v) => v.ledger_max_instructions = limits[1],
            ConfigSettingEntry::ContractBandwidthV0(v) => {
                v.ledger_max_txs_size_bytes = limits[2] as u32
            }
            ConfigSettingEntry::ContractLedgerCostV0(v) => {
                v.ledger_max_disk_read_bytes = limits[3] as u32;
                v.ledger_max_write_bytes = limits[4] as u32;
                v.ledger_max_disk_read_entries = limits[5] as u32;
                v.ledger_max_write_ledger_entries = limits[6] as u32;
            }
            _ => {}
        }
    }
    settings.extend([
        ConfigSettingEntry::ContractExecutionLanes(ConfigSettingContractExecutionLanesV0 {
            ledger_max_tx_count: limits[0] as u32,
        }),
        ConfigSettingEntry::ContractParallelComputeV0(ConfigSettingContractParallelComputeV0 {
            ledger_max_dependent_tx_clusters: clusters,
        }),
    ]);
    world.captured = Some(
        network::capture(
            json!({"label":"explicit empty-pool capacity unit inputs, not Core witnesses"}),
            settings
                .iter()
                .map(|setting| xdr(setting).unwrap())
                .collect(),
            None,
            world.config.sequence,
        )
        .unwrap(),
    );
}

fn inner_mut(envelope: &mut TransactionEnvelope) -> &mut TransactionV1Envelope {
    match envelope {
        TransactionEnvelope::Tx(inner) => inner,
        TransactionEnvelope::TxFeeBump(outer) => match &mut outer.tx.inner_tx {
            FeeBumpTransactionInnerTx::Tx(inner) => inner,
        },
        _ => unreachable!(),
    }
}

#[test]
fn all_seven_native_pool_dimensions_enforce_below_at_above_inclusive_limits() {
    let (mut world, envelope) = fixture();
    let requested = requested(&envelope).unwrap();
    assert!(requested.iter().all(|value| *value > 1));
    // Deliberately controlled ledger-side bounds, separate from later
    // transaction-limit validation. Every dimension alone can cause retry.
    for dimension in 0..7 {
        for offset in [-1, 0, 1] {
            let mut limits = [1_000_000; 7];
            limits[dimension] = requested[dimension] + offset;
            with_limits(&mut world, limits, 1);
            let before = export(&world).unwrap();
            assert_eq!(
                fits_empty_pool(&world, &envelope, 1).unwrap(),
                offset >= 0,
                "dimension{dimension}, offset{offset}"
            );
            assert_eq!(export(&world).unwrap(), before);
        }
    }
}

#[test]
fn container_count_is_distinct_from_signed_inner_bytes_and_declared_resources() {
    let (_, mut envelope) = fixture();
    let first = requested(&envelope).unwrap();
    assert_eq!(
        [first[0], first[1], first[3], first[4], first[5], first[6]],
        [2, 40, 20, 30, 3, 2]
    );
    let bytes = xdr(&TransactionEnvelope::Tx(inner_mut(&mut envelope).clone()))
        .unwrap()
        .len() as i64;
    assert_eq!(first[2], bytes);
    assert!(xdr(&envelope).unwrap().len() as i64 > bytes);
    let inner = inner_mut(&mut envelope);
    let mut operations = inner.tx.operations.to_vec();
    operations.push(operations[0].clone());
    inner.tx.operations = operations.try_into().unwrap();
    let wrapper = requested(&envelope).unwrap();
    let ordinary = requested(&TransactionEnvelope::Tx(inner_mut(&mut envelope).clone())).unwrap();
    assert_eq!(wrapper[0], 3);
    assert_eq!(
        ordinary[0], 1,
        "Core ordinary Soroban count stays1 before shape validation"
    );
    assert_eq!(
        &wrapper[1..],
        &ordinary[1..],
        "wrapper delegates actual inner resources"
    );
}

#[test]
fn disk_reads_count_classic_plus_archive_indices_or_restore_rw_not_live_soroban_keys() {
    let (_, mut envelope) = fixture();
    let TransactionExt::V1(data) = &mut inner_mut(&mut envelope).tx.ext else {
        unreachable!()
    };
    data.ext = SorobanTransactionDataExt::V0;
    assert_eq!(requested(&envelope).unwrap()[5], 2);
    inner_mut(&mut envelope).tx.operations = vec![Operation {
        source_account: None,
        body: OperationBody::RestoreFootprint(RestoreFootprintOp::default()),
    }]
    .try_into()
    .unwrap();
    assert_eq!(
        requested(&envelope).unwrap()[5],
        2,
        "restore counts all RW and ignores RO"
    );
}

#[test]
fn captured_pool_limits_require_complete_inputs_and_scale_instruction_clusters_saturating() {
    let (mut world, envelope) = fixture();
    assert!(fits_empty_pool(&world, &envelope, 2)
        .unwrap_err()
        .contains("MISSING_NATIVE_POOL_CONFIGURATION"));
    with_limits(&mut world, [10, 40, 1_000_000, 100, 100, 100, 100], 0);
    assert_eq!(
        ledger_limits(&world).unwrap()[1],
        40,
        "Core max(clusters,1)"
    );
    with_limits(&mut world, [10, 40, 1_000_000, 100, 100, 100, 100], 3);
    assert_eq!(ledger_limits(&world).unwrap()[1], 120);
    with_limits(&mut world, [10, i64::MAX, 1_000_000, 100, 100, 100, 100], 2);
    assert_eq!(ledger_limits(&world).unwrap()[1], i64::MAX);
    assert!(
        fits_empty_pool(&world, &envelope, 0).is_err(),
        "Core node option minimum1"
    );
    with_limits(&mut world, [10, -1, 1_000_000, 100, 100, 100, 100], 2);
    assert!(ledger_limits(&world).is_err());
}

#[test]
fn node_scaling_matches_core_double_rounding_and_signed64_saturation() {
    assert_eq!(
        scaled(9_007_199_254_740_993, 1).unwrap(),
        9_007_199_254_740_992
    );
    assert_eq!(
        scaled(9_007_199_254_740_995, 1).unwrap(),
        9_007_199_254_740_996
    );
    assert_eq!(scaled(i64::MAX - 512, 1).unwrap(), i64::MAX - 1023);
    assert_eq!(scaled(i64::MAX - 511, 1).unwrap(), i64::MAX);
    assert_eq!(scaled(i64::MAX, 2).unwrap(), i64::MAX);
    assert_eq!(scaled(1, u32::MAX).unwrap(), i64::from(u32::MAX));
    assert!(scaled(-1, 2).is_err());
}

#[test]
fn pool_capacity_rejects_classic_legacy_or_missing_data_as_tool_input_errors() {
    assert!(requested(&TransactionEnvelope::TxV0(Default::default())).is_err());
    assert!(requested(&TransactionEnvelope::Tx(Default::default())).is_err());
    let (_, mut envelope) = fixture();
    inner_mut(&mut envelope).tx.ext = TransactionExt::V0;
    assert!(requested(&envelope).is_err());
    inner_mut(&mut envelope).tx.operations = vec![Operation {
        source_account: None,
        body: OperationBody::SetOptions(Default::default()),
    }]
    .try_into()
    .unwrap();
    assert!(requested(&envelope).is_err());
}
