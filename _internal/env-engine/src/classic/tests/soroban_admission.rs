//! Explicit fixture-cost native admission tests; actual Core comparisons are a
//! separate gate. No unit admission result certifies operation application.
use super::*;
use ed25519_dalek::{Signer as _, SigningKey};

fn capture(world: &mut World, settings: Vec<ConfigSettingEntry>) {
    world.captured = Some(
        network::capture(
            json!({"label":"explicit native admission unit inputs"}),
            settings.iter().map(|s| xdr(s).unwrap()).collect(),
            None,
            world.config.sequence,
        )
        .unwrap(),
    );
}
fn operation(kind: u8) -> Operation {
    Operation {
        source_account: None,
        body: match kind {
            0 => OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
                host_function: HostFunction::UploadContractWasm(vec![1, 2, 3].try_into().unwrap()),
                auth: VecM::default(),
            }),
            1 => OperationBody::ExtendFootprintTtl(ExtendFootprintTtlOp {
                ext: ExtensionPoint::V0,
                extend_to: 1,
            }),
            _ => OperationBody::RestoreFootprint(RestoreFootprintOp {
                ext: ExtensionPoint::V0,
            }),
        },
    }
}
fn setup(kind: u8) -> (World, SigningKey, TransactionV1Envelope) {
    let key = SigningKey::from_bytes(&[111; 32]);
    let mut world = World::default();
    add(&mut world, fixture_signing::account_id(&key), 100_000_000);
    world.config.sequence += 1;
    world.config.timestamp = "1000".into();
    let settings = super::super::super::tests::captured_settings(&world);
    capture(&mut world, settings);
    let envelope = TransactionV1Envelope {
        tx: Transaction {
            source_account: MuxedAccount::Ed25519(Uint256(key.verifying_key().to_bytes())),
            fee: 1_000_100,
            seq_num: SequenceNumber((100i64 << 32) + 1),
            cond: Preconditions::V2(Default::default()),
            operations: vec![operation(kind)].try_into().unwrap(),
            ext: TransactionExt::V1(SorobanTransactionData {
                ext: SorobanTransactionDataExt::V0,
                resources: SorobanResources {
                    footprint: LedgerFootprint::default(),
                    instructions: 100,
                    disk_read_bytes: 0,
                    write_bytes: 0,
                },
                resource_fee: 1_000_000,
            }),
            ..Default::default()
        },
        signatures: VecM::default(),
    };
    (world, key, envelope)
}
fn sign(world: &World, envelope: &mut TransactionV1Envelope, keys: &[&SigningKey]) {
    let digest = envelope_auth::envelope_hash(
        world.config.network.as_slice().try_into().unwrap(),
        &TransactionEnvelope::Tx(envelope.clone()),
    )
    .unwrap();
    envelope.signatures = keys
        .iter()
        .map(|key| DecoratedSignature {
            hint: SignatureHint(key.verifying_key().to_bytes()[28..].try_into().unwrap()),
            signature: key.sign(&digest).to_bytes().to_vec().try_into().unwrap(),
        })
        .collect::<Vec<_>>()
        .try_into()
        .unwrap();
}
fn data(envelope: &mut TransactionV1Envelope) -> &mut SorobanTransactionData {
    let TransactionExt::V1(data) = &mut envelope.tx.ext else {
        panic!("Soroban data")
    };
    data
}
fn conditions(envelope: &mut TransactionV1Envelope) -> &mut PreconditionsV2 {
    let Preconditions::V2(v2) = &mut envelope.tx.cond else {
        panic!("V2")
    };
    v2
}
fn check(world: &World, envelope: &TransactionV1Envelope) -> TransactionResult {
    let before = snapshot(world);
    let value = super::super::transaction::validate_soroban_v1(
        world,
        envelope,
        &super::super::transaction::LedgerContext::application(world).unwrap(),
        None,
    )
    .unwrap();
    assert_eq!(
        snapshot(world),
        before,
        "admission never charges/consumes/cleans/executes"
    );
    value
}
fn success(value: &TransactionResult) -> bool {
    matches!(value.result, TransactionResultResult::TxSuccess(_))
}

#[test]
fn native_soroban_admission_accepts_real_proofs_for_all_three_types_and_requires_explicit_complete_costs(
) {
    for kind in 0..3 {
        let (mut world, key, mut envelope) = setup(kind);
        sign(&world, &mut envelope, &[&key]);
        let result = check(&world, &envelope);
        assert!(success(&result));
        assert_eq!(result.fee_charged, 1_000_100);
        let before = snapshot(&world);
        world.captured = None;
        assert!(super::super::transaction::validate_soroban_v1(
            &world,
            &envelope,
            &super::super::transaction::LedgerContext::application(&world).unwrap(),
            None
        )
        .unwrap_err()
        .contains("MISSING_NATIVE_RESOURCE_CONFIGURATION"));
        assert_ne!(
            snapshot(&world),
            before,
            "only the explicit fixture edit removed configuration"
        );
        let unchanged = snapshot(&world);
        assert!(super::super::transaction::validate_soroban_v1(
            &world,
            &envelope,
            &super::super::transaction::LedgerContext::application(&world).unwrap(),
            None
        )
        .is_err());
        assert_eq!(snapshot(&world), unchanged);
    }
}

#[test]
fn invocation_restrictions_do_not_block_valid_memo_or_muxed_restore_and_extension_sources() {
    for kind in 0..3 {
        for mode in 0..3 {
            let (world, key, mut envelope) = setup(kind);
            if mode == 0 {
                envelope.tx.memo = Memo::Id(7);
            }
            if mode == 1 {
                envelope.tx.source_account = MuxedAccount::MuxedEd25519(MuxedAccountMed25519 {
                    id: u64::MAX,
                    ed25519: Uint256(key.verifying_key().to_bytes()),
                });
            }
            if mode == 2 {
                let mut ops = envelope.tx.operations.to_vec();
                ops[0].source_account = Some(MuxedAccount::MuxedEd25519(MuxedAccountMed25519 {
                    id: 9,
                    ed25519: Uint256(key.verifying_key().to_bytes()),
                }));
                envelope.tx.operations = ops.try_into().unwrap();
            }
            sign(&world, &mut envelope, &[&key]);
            let result = check(&world, &envelope);
            if kind == 0 {
                assert_eq!(result.result, TransactionResultResult::TxSorobanInvalid);
            } else {
                assert!(success(&result), "{kind}/{mode}: {:?}", result);
            }
        }
    }
}

#[test]
fn distinct_operation_accounts_keep_low_vs_medium_roles_and_real_multisig_state() {
    for kind in 0..3 {
        let (mut world, key, mut envelope) = setup(kind);
        let other = SigningKey::from_bytes(&[112; 32]);
        let extra = SigningKey::from_bytes(&[113; 32]);
        let oid = fixture_signing::account_id(&other);
        add(&mut world, oid.clone(), 100_000_000);
        let mut entry = load_account(&world, &oid).unwrap();
        let account = account_mut(&mut entry).unwrap();
        account.thresholds = Thresholds([0, 1, 2, 2]);
        account.num_sub_entries = 2;
        account.signers = vec![
            Signer {
                key: SignerKey::Ed25519(Uint256(other.verifying_key().to_bytes())),
                weight: 1,
            },
            Signer {
                key: SignerKey::Ed25519(Uint256(extra.verifying_key().to_bytes())),
                weight: 1,
            },
        ]
        .into_iter()
        .collect::<Vec<_>>()
        .try_into()
        .unwrap();
        let mut sorted = account.signers.to_vec();
        sorted.sort_by(|a, b| a.key.cmp(&b.key));
        account.signers = sorted.try_into().unwrap();
        world
            .entries
            .insert(account_key(&oid).unwrap(), (xdr(&entry).unwrap(), None));
        let mut ops = envelope.tx.operations.to_vec();
        ops[0].source_account = Some(MuxedAccount::Ed25519(Uint256(
            other.verifying_key().to_bytes(),
        )));
        envelope.tx.operations = ops.try_into().unwrap();
        sign(&world, &mut envelope, &[&key, &other]);
        let value = check(&world, &envelope);
        if kind == 0 {
            assert!(matches!(value.result, TransactionResultResult::TxFailed(_)));
        } else {
            assert!(success(&value));
        }
        sign(&world, &mut envelope, &[&key, &other, &extra]);
        let value = check(&world, &envelope);
        if kind == 0 {
            assert!(success(&value));
        } else {
            assert_eq!(
                value.result,
                TransactionResultResult::TxBadAuthExtra,
                "the unused extra proof is not implicitly consumed by a lower threshold"
            );
        }
    }
}

#[test]
fn soroban_v2_sequence_ledger_age_extra_proofs_and_timeout_controls_share_native_precedence() {
    let (world, key, envelope) = setup(2);
    for mode in 0..5 {
        let mut value = envelope.clone();
        match mode {
            0 => {
                value.tx.seq_num = SequenceNumber((100i64 << 32) + 10);
                conditions(&mut value).min_seq_num = Some(SequenceNumber(0));
            }
            1 => {
                conditions(&mut value).ledger_bounds = Some(LedgerBounds {
                    min_ledger: world.config.sequence + 1,
                    max_ledger: 0,
                })
            }
            2 => conditions(&mut value).min_seq_age = Duration(1001),
            3 => {
                conditions(&mut value).extra_signers = vec![SignerKey::Ed25519(Uint256([8; 32]))]
                    .try_into()
                    .unwrap()
            }
            _ => {
                conditions(&mut value).time_bounds = Some(TimeBounds {
                    min_time: TimePoint(u64::MAX),
                    max_time: TimePoint(1),
                })
            }
        }
        sign(&world, &mut value, &[&key]);
        let result = check(&world, &value);
        match mode {
            0 | 4 => assert!(success(&result)),
            1 => assert_eq!(result.result, TransactionResultResult::TxTooEarly),
            2 => assert_eq!(result.result, TransactionResultResult::TxBadMinSeqAgeOrGap),
            _ => assert_eq!(result.result, TransactionResultResult::TxBadAuth),
        }
    }
    let mut value = envelope.clone();
    data(&mut value).resources.instructions = u32::MAX;
    conditions(&mut value).extra_signers = vec![SignerKey::Ed25519(Uint256([8; 32])); 2]
        .try_into()
        .unwrap();
    assert_eq!(
        check(&world, &value).result,
        TransactionResultResult::TxMalformed,
        "duplicate extra keys precede resource ceilings even with invalid proofs"
    );
}

#[test]
fn native_soroban_declared_limits_and_fee_shape_are_pure_protocol_rejections() {
    for dimension in 0..3 {
        for amount in [99, 100, 101] {
            let (mut world, key, mut envelope) = setup(0);
            let mut settings = configuration_settings(&world).unwrap();
            for setting in &mut settings {
                match setting {
                    ConfigSettingEntry::ContractComputeV0(v) if dimension == 0 => {
                        v.tx_max_instructions = 100
                    }
                    ConfigSettingEntry::ContractLedgerCostV0(v) if dimension == 1 => {
                        v.tx_max_disk_read_bytes = 100
                    }
                    ConfigSettingEntry::ContractLedgerCostV0(v) if dimension == 2 => {
                        v.tx_max_write_bytes = 100
                    }
                    _ => {}
                }
            }
            capture(&mut world, settings);
            match dimension {
                0 => data(&mut envelope).resources.instructions = amount,
                1 => data(&mut envelope).resources.disk_read_bytes = amount,
                _ => data(&mut envelope).resources.write_bytes = amount,
            }
            sign(&world, &mut envelope, &[&key]);
            let result = check(&world, &envelope);
            if amount <= 100 {
                assert!(success(&result), "{dimension}/{amount}: {result:?}");
            } else {
                assert_eq!(result.result, TransactionResultResult::TxSorobanInvalid);
            }
        }
    }
    let (world, key, envelope) = setup(2);
    for allowance in [-1, (1i64 << 50) + 1, 1_000_101, 0] {
        let mut value = envelope.clone();
        data(&mut value).resource_fee = allowance;
        sign(&world, &mut value, &[&key]);
        let result = check(&world, &value);
        if allowance < 0 || allowance > (1i64 << 50) {
            assert_eq!(result.result, TransactionResultResult::TxMalformed);
            assert_eq!(result.fee_charged, 0);
        } else {
            assert_eq!(result.result, TransactionResultResult::TxSorobanInvalid);
            assert_eq!(result.fee_charged, allowance + 100);
        }
    }
}

#[test]
fn wasm_size_check_is_native_failed_result_after_proofs_without_a_capability_workaround() {
    for maximum in [2, 3, 4] {
        let (mut world, key, mut envelope) = setup(0);
        let mut settings = configuration_settings(&world).unwrap();
        for s in &mut settings {
            if let ConfigSettingEntry::ContractMaxSizeBytes(v) = s {
                *v = maximum;
            }
        }
        capture(&mut world, settings);
        sign(&world, &mut envelope, &[&key]);
        let result = check(&world, &envelope);
        if maximum >= 3 {
            assert!(success(&result));
        } else {
            assert_eq!(
                result.result,
                TransactionResultResult::TxFailed(
                    vec![OperationResult::OpInner(
                        OperationResultTr::InvokeHostFunction(InvokeHostFunctionResult::Success(
                            Hash([0; 32])
                        ))
                    )]
                    .try_into()
                    .unwrap()
                )
            );
            envelope.signatures = VecM::default();
            assert_eq!(
                check(&world, &envelope).result,
                TransactionResultResult::TxBadAuth,
                "real source proof failure precedes upload shape failure"
            );
        }
    }
}

#[test]
fn original_core_soroban_admission_matches_original_rejections_positive_pending_and_pure_state() {
    let path = std::env::var("COLIBRI_SOROBAN_ADMISSION_VECTORS").unwrap_or_else(|_| {
        format!(
            "{}/../fixtures/soroban-admission-core.json",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    compare_original_admission(
        &path,
        include_str!("../../../fixtures/soroban-admission-cases.json"),
        AdmissionCorpus::Ordinary,
    );
}

#[derive(Clone, Copy)]
enum AdmissionCorpus {
    Ordinary,
    Wrapped,
    PoolBoundaries,
}
#[test]
fn original_core_empty_soroban_pool_boundaries_match_all_seven_dimensions_and_result_phases() {
    let path = std::env::var("COLIBRI_SOROBAN_POOL_VECTORS").unwrap_or_else(|_| {
        format!(
            "{}/../fixtures/soroban-pool-core.json",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    compare_original_admission(
        &path,
        include_str!("../../../fixtures/soroban-pool-cases.json"),
        AdmissionCorpus::PoolBoundaries,
    );
}
fn compare_original_admission(path: &str, catalog: &str, corpus: AdmissionCorpus) {
    let pool = matches!(corpus, AdmissionCorpus::PoolBoundaries);
    let wrappers = matches!(corpus, AdmissionCorpus::Wrapped);
    let oracle: Value = serde_json::from_str(
        &std::fs::read_to_string(path)
            .expect("all original Core Soroban admission cases required; never skip"),
    )
    .unwrap();
    assert_eq!(oracle["schema"], 1);
    assert_eq!(
        oracle["coreRevision"],
        "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7"
    );
    assert_eq!(
        oracle["coreSha256"],
        "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14"
    );
    assert_eq!(oracle["testingHighLimits"], false);
    let required: std::collections::BTreeSet<String> = serde_json::from_str::<Vec<String>>(catalog)
        .unwrap()
        .into_iter()
        .collect();
    assert_eq!(
        required.len(),
        match corpus {
            AdmissionCorpus::Ordinary => 127,
            AdmissionCorpus::Wrapped => 148,
            AdmissionCorpus::PoolBoundaries => 117,
        }
    );
    assert_eq!(oracle["casesPerProtocol"], required.len());
    if wrappers {
        assert_eq!(oracle["inputMode"], "fee-bump");
    }
    if pool {
        assert_eq!(oracle["inputMode"], "fresh-empty-pool-boundaries");
    }
    assert_eq!(
        oracle["caseNames"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_str().unwrap().to_owned())
            .collect::<std::collections::BTreeSet<_>>(),
        required
    );
    let rows = oracle["cases"].as_array().unwrap();
    assert_eq!(rows.len(), required.len() * 2);
    for protocol in [28, 29] {
        assert_eq!(
            rows.iter().filter(|r| r["protocol"] == protocol).count(),
            required.len()
        );
    }
    let mut seen = std::collections::BTreeSet::new();
    let (mut accepted, mut rejected, mut retried) = (0, 0, 0);
    for row in rows.iter().filter(|r| r["protocol"] == PROFILE.1) {
        let name = row["name"].as_str().unwrap();
        let wrapper = if pool {
            let mode = row["inputMode"].as_str().unwrap();
            assert!(["ordinary", "fee-bump"].contains(&mode));
            assert!(name.starts_with(mode));
            mode == "fee-bump"
        } else {
            wrappers
        };
        assert!(seen.insert(name.to_owned()));
        let header: LedgerHeader =
            read(&hex(row["admission"]["headerHex"].as_str().unwrap())).unwrap();
        assert_eq!(header.ledger_version, PROFILE.1);
        assert_eq!(row["admission"]["ledger"], header.ledger_seq);
        assert_eq!(row["admission"]["validationLedger"], header.ledger_seq + 1);
        assert_eq!(
            row["admission"]["timestamp"].as_str().unwrap(),
            header.scp_value.close_time.0.to_string()
        );
        let mut world = World::default();
        world.config.sequence = header.ledger_seq;
        world.config.timestamp = header.scp_value.close_time.0.to_string();
        world.config.base_fee = header.base_fee;
        world.config.network = hex(row["networkIdHex"].as_str().unwrap());
        assert_eq!(
            header.base_reserve,
            info(&world.config).unwrap().base_reserve
        );
        assert_eq!(row["baseReserve"], header.base_reserve);
        for entry in row["beforeTransaction"].as_array().unwrap() {
            let key = hex(entry["keyHex"].as_str().unwrap());
            let bytes = hex(entry["entryHex"].as_str().unwrap());
            validate_entry(&read(&key).unwrap(), &read(&bytes).unwrap(), None).unwrap();
            assert!(world.entries.insert(key, (bytes, None)).is_none());
        }
        let records = row["configuration"].as_array().unwrap();
        assert_eq!(records.len(), if wrapper || pool { 15 } else { 13 });
        let settings = records
            .iter()
            .map(|r| hex(r["settingHex"].as_str().unwrap()))
            .collect();
        let entries = records
            .iter()
            .map(|r| hex(r["entryHex"].as_str().unwrap()))
            .collect();
        world.captured = Some(
            network::capture(
                json!({"label":"actual Core original Soroban admission",
            "ledger":header.ledger_seq}),
                settings,
                Some(entries),
                header.ledger_seq,
            )
            .unwrap(),
        );
        let envelope: TransactionEnvelope =
            read(&hex(row["envelopeHex"].as_str().unwrap())).unwrap();
        let before = snapshot(&world);
        let clock = super::super::transaction::LedgerContext {
            header_sequence: header.ledger_seq,
            validation_sequence: header.ledger_seq + 1,
            close_time: header.scp_value.close_time.0,
        };
        if pool {
            let resources = transaction_set::soroban_pool_resources(&envelope).unwrap();
            let limits = transaction_set::soroban_pool_limits(&world).unwrap();
            let scaled = limits.map(|value| (value as f64 * 2.0) as i64);
            assert_eq!(
                row["resources"],
                json!(resources),
                "all actual requested dimensions: {name}"
            );
            assert_eq!(
                row["poolLimits"],
                json!(scaled),
                "all captured scaled dimensions: {name}"
            );
            let dimension = row["dimension"].as_u64().unwrap() as usize;
            let offset = row["offset"].as_i64().unwrap();
            assert!(dimension < 7 && (-1..=1).contains(&offset));
            assert_eq!(
                resources[dimension],
                scaled[dimension] + offset * if dimension == 2 { 4 } else { 1 },
                "real encoding boundary; byte offsets are nearest multiples of4: {name}"
            );
            assert_eq!(row["queuePolicy"]["emptyPool"], true);
            assert_eq!(row["queuePolicy"]["poolLedgerMultiplier"], 2);
        }
        let actual = match (&envelope, wrapper) {
            (TransactionEnvelope::Tx(inner), false) => {
                if pool {
                    super::super::admission::empty_soroban_pool(&world, &envelope, &clock, None, 2)
                        .unwrap()
                } else {
                    super::super::admission::EmptyPoolAdmission::Result(
                        super::super::transaction::validate_soroban_queue_v1(
                            &world, inner, &clock, None,
                        )
                        .unwrap(),
                    )
                }
            }
            (TransactionEnvelope::TxFeeBump(outer), true) => {
                let FeeBumpTransactionInnerTx::Tx(inner) = &outer.tx.inner_tx;
                let inner_bytes = xdr(&TransactionEnvelope::Tx(inner.clone())).unwrap();
                assert_eq!(
                    inner_bytes,
                    hex(row["innerEnvelopeHex"].as_str().unwrap()),
                    "original signed inner retained: {name}"
                );
                assert_eq!(row["innerResourceBytes"], inner_bytes.len());
                assert_eq!(row["outerWireBytes"], xdr(&envelope).unwrap().len());
                assert!(xdr(&envelope).unwrap().len() > inner_bytes.len());
                assert_eq!(row["queuePolicy"]["emptyPool"], true);
                assert_eq!(row["queuePolicy"]["poolLedgerMultiplier"], 2);
                assert_eq!(
                    row["queuePolicy"]["multiplierSource"],
                    "Core a9d72b0 Config.cpp default; generated config has no override"
                );
                super::super::admission::empty_soroban_pool(&world, &envelope, &clock, None, 2)
                    .unwrap()
            }
            _ => panic!("original native container type required: {name}"),
        };
        match (row["status"].as_str().unwrap(), actual) {
            ("PENDING", super::super::admission::EmptyPoolAdmission::Result(actual)) => {
                accepted += 1;
                assert!(
                    if wrapper {
                        matches!(
                            actual.result,
                            TransactionResultResult::TxFeeBumpInnerSuccess(_)
                        )
                    } else {
                        matches!(actual.result, TransactionResultResult::TxSuccess(_))
                    },
                    "actual Core positive admission, not applied result parity: {name}: {actual:?}"
                );
                assert!(
                    row["resultHex"].is_null(),
                    "do not fabricate a Core result on PENDING"
                );
            }
            ("ERROR", super::super::admission::EmptyPoolAdmission::Result(actual)) => {
                rejected += 1;
                let expected: TransactionResult =
                    read(&hex(row["resultHex"].as_str().unwrap())).unwrap();
                assert_eq!(
                    actual, expected,
                    "all original rejection/result/nominal-fee fields: {name}"
                );
            }
            ("TRY_AGAIN_LATER", super::super::admission::EmptyPoolAdmission::TryAgainLater) => {
                retried += 1;
                assert!(
                    row["resultHex"].is_null(),
                    "Core capacity retry has no result"
                );
                if !pool {
                    assert!(wrapper);
                    assert!(
                        [
                            "fee-bump-invoke-two-soroban-ops",
                            "fee-bump-invoke-mixed-ops"
                        ]
                        .contains(&name),
                        "every original retry case accounted exactly"
                    );
                    assert!(
                        row["resultHex"].is_null(),
                        "Core capacity retry has no result"
                    );
                    let TransactionEnvelope::TxFeeBump(outer) = &envelope else {
                        unreachable!()
                    };
                    // Same original wire, different explicit phase. Do not replace
                    // the capacity decision with this later protocol rejection.
                    let direct =
                        super::super::fee_bump::validate(&world, outer, &clock, None).unwrap();
                    assert_eq!(direct.fee_charged, 1_000_000_300);
                    let TransactionResultResult::TxFeeBumpInnerFailed(pair) = direct.result else {
                        panic!("later malformed inner result must remain on original wrapper")
                    };
                    assert_eq!(pair.result.fee_charged, 0);
                    assert_eq!(
                        pair.result.result,
                        InnerTransactionResultResult::TxMalformed
                    );
                }
            }
            other => panic!("actual Core/native admission mismatch {other:?}: {name}"),
        }
        assert_eq!(
            snapshot(&world),
            before,
            "neither admission result consumes fees,seq,signers or storage: {name}"
        );
    }
    assert_eq!(seen, required);
    assert!(accepted > 0 && rejected > 0);
    if pool {
        assert!(retried > 0);
    } else {
        assert_eq!(retried, if wrappers { 2 } else { 0 });
    }
}

#[test]
fn original_queue_fee_rejection_does_not_replace_later_direct_transaction_result_or_its_quote() {
    let (world, key, mut envelope) = setup(0);
    envelope.tx.fee = 999_999;
    sign(&world, &mut envelope, &[&key]);
    let original = xdr(&TransactionEnvelope::Tx(envelope.clone())).unwrap();
    let before = snapshot(&world);
    let direct = check(&world, &envelope);
    assert_eq!(direct.result, TransactionResultResult::TxSorobanInvalid);
    assert_eq!(direct.fee_charged, 1_000_100);
    let queued = super::super::transaction::validate_soroban_queue_v1(
        &world,
        &envelope,
        &super::super::transaction::LedgerContext::application(&world).unwrap(),
        None,
    )
    .unwrap();
    assert_eq!(queued.result, TransactionResultResult::TxMalformed);
    assert_eq!(queued.fee_charged, 0);
    assert_eq!(
        snapshot(&world),
        before,
        "both distinct phases leave all native state unchanged"
    );
    assert_eq!(
        xdr(&TransactionEnvelope::Tx(envelope)).unwrap(),
        original,
        "the same proof and body reach both phases"
    );
}

fn wrapped(
    world: &World,
    inner: TransactionV1Envelope,
    payer: &SigningKey,
    fee: i64,
) -> FeeBumpTransactionEnvelope {
    let mut wrapper = FeeBumpTransactionEnvelope {
        tx: FeeBumpTransaction {
            fee_source: MuxedAccount::Ed25519(Uint256(payer.verifying_key().to_bytes())),
            fee,
            inner_tx: FeeBumpTransactionInnerTx::Tx(inner),
            ext: FeeBumpTransactionExt::V0,
        },
        signatures: VecM::default(),
    };
    let digest = envelope_auth::envelope_hash(
        world.config.network.as_slice().try_into().unwrap(),
        &TransactionEnvelope::TxFeeBump(wrapper.clone()),
    )
    .unwrap();
    wrapper.signatures = vec![DecoratedSignature {
        hint: SignatureHint(payer.verifying_key().to_bytes()[28..].try_into().unwrap()),
        signature: payer.sign(&digest).to_bytes().to_vec().try_into().unwrap(),
    }]
    .try_into()
    .unwrap();
    wrapper
}
fn check_wrapper(
    world: &World,
    envelope: &FeeBumpTransactionEnvelope,
    queue: bool,
) -> TransactionResult {
    let before = snapshot(world);
    let clock = super::super::transaction::LedgerContext::application(world).unwrap();
    let value = if queue {
        super::super::fee_bump::validate_for_queue(world, envelope, &clock, None)
    } else {
        super::super::fee_bump::validate(world, envelope, &clock, None)
    }
    .unwrap();
    assert_eq!(
        snapshot(world),
        before,
        "real wrapper admission never charges, consumes or executes"
    );
    value
}
fn wrapper_payer(world: &mut World) -> SigningKey {
    let payer = SigningKey::from_bytes(&[114; 32]);
    add(world, fixture_signing::account_id(&payer), 20_000_000_000);
    payer
}
#[test]
fn all_soroban_wrapped_inner_freeze_checks_use_outer_hash_without_waiving_inner_proofs() {
    for kind in 0..3 {
        let (mut world, source, mut inner) = setup(kind);
        let payer = wrapper_payer(&mut world);
        sign(&world, &mut inner, &[&source]);
        let outer = wrapped(&world, inner.clone(), &payer, 1_000_200);
        let network = world.config.network.as_slice().try_into().unwrap();
        let inner_hash =
            Hash(envelope_auth::envelope_hash(network, &TransactionEnvelope::Tx(inner)).unwrap());
        let outer_hash = Hash(
            envelope_auth::envelope_hash(network, &TransactionEnvelope::TxFeeBump(outer.clone()))
                .unwrap(),
        );
        for (bypass, accepted) in [
            (vec![], false),
            (vec![inner_hash.clone()], false),
            (vec![outer_hash.clone()], true),
            (vec![inner_hash.clone(), outer_hash.clone()], true),
        ] {
            let mut settings = crate::tests::captured_settings(&world);
            settings.extend([
                ConfigSettingEntry::FrozenLedgerKeys(FrozenLedgerKeys {
                    keys: vec![EncodedLedgerKey(
                        account_key(&fixture_signing::account_id(&source))
                            .unwrap()
                            .try_into()
                            .unwrap(),
                    )]
                    .try_into()
                    .unwrap(),
                }),
                ConfigSettingEntry::FreezeBypassTxs(FreezeBypassTxs {
                    tx_hashes: bypass.try_into().unwrap(),
                }),
            ]);
            capture(&mut world, settings);
            let result = check_wrapper(&world, &outer, true);
            if accepted {
                assert!(matches!(
                    result.result,
                    TransactionResultResult::TxFeeBumpInnerSuccess(_)
                ));
                let mut missing = outer.clone();
                let FeeBumpTransactionInnerTx::Tx(inner) = &mut missing.tx.inner_tx;
                inner.signatures = VecM::default();
                let FeeBumpTransactionInnerTx::Tx(inner) = missing.tx.inner_tx;
                let resigned = wrapped(&world, inner, &payer, 1_000_200);
                let changed_hash = Hash(
                    envelope_auth::envelope_hash(
                        network,
                        &TransactionEnvelope::TxFeeBump(resigned.clone()),
                    )
                    .unwrap(),
                );
                let mut current = configuration_settings(&world).unwrap();
                for setting in &mut current {
                    if let ConfigSettingEntry::FreezeBypassTxs(value) = setting {
                        value.tx_hashes = vec![changed_hash.clone()].try_into().unwrap();
                    }
                }
                capture(&mut world, current);
                let actual = check_wrapper(&world, &resigned, true);
                let TransactionResultResult::TxFeeBumpInnerFailed(pair) = actual.result else {
                    panic!("real inner proof remains mandatory")
                };
                assert_eq!(pair.result.result, InnerTransactionResultResult::TxBadAuth);
                assert_eq!(pair.result.fee_charged, 0);
            } else {
                let TransactionResultResult::TxFeeBumpInnerFailed(pair) = result.result else {
                    panic!("unfrozen payer reaches inner freeze check")
                };
                assert_eq!(
                    pair.result.result,
                    InnerTransactionResultResult::TxFrozenKeyAccessed
                );
                assert_eq!(pair.result.fee_charged, 0);
            }
        }
    }
}
#[test]
fn fresh_pool_fee_capacity_and_direct_malformed_are_distinct_pure_phases() {
    use super::super::admission::{empty_soroban_pool, EmptyPoolAdmission};
    let (mut world, key, mut inner) = setup(0);
    let payer = wrapper_payer(&mut world);
    let mut settings = super::super::super::tests::captured_settings(&world);
    for setting in &mut settings {
        if let ConfigSettingEntry::ContractLedgerCostV0(limits) = setting {
            limits.ledger_max_disk_read_entries = 100;
            limits.ledger_max_write_ledger_entries = 100;
            limits.ledger_max_disk_read_bytes = 100_000;
            limits.ledger_max_write_bytes = 100_000;
        }
    }
    settings.extend([
        ConfigSettingEntry::ContractExecutionLanes(ConfigSettingContractExecutionLanesV0 {
            ledger_max_tx_count: 1,
        }),
        ConfigSettingEntry::ContractParallelComputeV0(ConfigSettingContractParallelComputeV0 {
            ledger_max_dependent_tx_clusters: 1,
        }),
    ]);
    capture(&mut world, settings);
    inner.tx.operations = vec![operation(0), operation(0)].try_into().unwrap();
    sign(&world, &mut inner, &[&key]);
    let outer = wrapped(&world, inner.clone(), &payer, 1_000_300);
    let original = TransactionEnvelope::TxFeeBump(outer.clone());
    let before = snapshot(&world);
    let clock = super::super::transaction::LedgerContext::application(&world).unwrap();
    assert_eq!(
        empty_soroban_pool(&world, &original, &clock, None, 2).unwrap(),
        EmptyPoolAdmission::TryAgainLater,
        "capacity3 exceeds2 before malformed validation"
    );
    let direct = check_wrapper(&world, &outer, false);
    let TransactionResultResult::TxFeeBumpInnerFailed(pair) = direct.result else {
        panic!("direct inner result")
    };
    assert_eq!(
        pair.result.result,
        InnerTransactionResultResult::TxMalformed
    );
    assert_eq!(pair.result.fee_charged, 0);
    // Explicitly different node configuration, not a substitute Core witness.
    assert_eq!(
        empty_soroban_pool(&world, &original, &clock, None, 3).unwrap(),
        EmptyPoolAdmission::Result(check_wrapper(&world, &outer, false))
    );
    let ordinary = TransactionEnvelope::Tx(inner);
    let EmptyPoolAdmission::Result(result) =
        empty_soroban_pool(&world, &ordinary, &clock, None, 2).unwrap()
    else {
        panic!("ordinary malformed Soroban counts1 and reaches validation")
    };
    assert_eq!(result.result, TransactionResultResult::TxMalformed);
    let mut invalid = outer.clone();
    invalid.signatures = VecM::default();
    assert_eq!(
        empty_soroban_pool(
            &world,
            &TransactionEnvelope::TxFeeBump(invalid.clone()),
            &clock,
            None,
            2
        )
        .unwrap(),
        EmptyPoolAdmission::TryAgainLater,
        "capacity precedes real outer proof checking"
    );
    invalid.tx.fee = 999_999;
    assert_eq!(
        empty_soroban_pool(
            &world,
            &TransactionEnvelope::TxFeeBump(invalid),
            &clock,
            None,
            2
        )
        .unwrap(),
        EmptyPoolAdmission::Result(TransactionResult {
            fee_charged: 0,
            result: TransactionResultResult::TxMalformed,
            ext: TransactionResultExt::V0,
        }),
        "negative actual outer inclusion is rejected even before capacity"
    );
    assert_eq!(
        snapshot(&world),
        before,
        "all phases preserve full ledger and account state"
    );
}
#[test]
fn actual_soroban_wrappers_pay_u32_exceeding_resource_allowances_without_waiving_either_proof() {
    for kind in 0..3 {
        let (mut world, key, mut inner) = setup(kind);
        let payer = wrapper_payer(&mut world);
        let source = fixture_signing::account_id(&key);
        let mut entry = load_account(&world, &source).unwrap();
        account_mut(&mut entry).unwrap().balance = 10_000_000;
        world
            .entries
            .insert(account_key(&source).unwrap(), (xdr(&entry).unwrap(), None));
        let resource = i64::from(u32::MAX) + 1;
        data(&mut inner).resource_fee = resource;
        inner.tx.fee = 0;
        sign(&world, &mut inner, &[&key]);
        assert_eq!(
            check(&world, &inner).result,
            TransactionResultResult::TxSorobanInvalid,
            "an ordinary inner alone does not own the wrapper payer's resources"
        );
        let outer = wrapped(&world, inner.clone(), &payer, resource + 200);
        let result = check_wrapper(&world, &outer, true);
        assert_eq!(result.fee_charged, resource + 200);
        let TransactionResultResult::TxFeeBumpInnerSuccess(pair) = result.result else {
            panic!("actual wrapper resource admission")
        };
        assert_eq!(pair.result.fee_charged, 0);
        assert_eq!(
            pair.transaction_hash.0,
            envelope_auth::envelope_hash(
                world.config.network.as_slice().try_into().unwrap(),
                &TransactionEnvelope::Tx(inner.clone())
            )
            .unwrap()
        );
        let mut bad_outer = outer.clone();
        bad_outer.signatures = VecM::default();
        assert_eq!(
            check_wrapper(&world, &bad_outer, true).result,
            TransactionResultResult::TxBadAuth
        );
        inner.signatures = VecM::default();
        let bad_inner = wrapped(&world, inner, &payer, resource + 200);
        let result = check_wrapper(&world, &bad_inner, true);
        let TransactionResultResult::TxFeeBumpInnerFailed(pair) = result.result else {
            panic!("independent original inner proof required")
        };
        assert_eq!(pair.result.fee_charged, 0);
        assert_eq!(
            read::<TransactionResultResult>(&xdr(&pair.result.result).unwrap()).unwrap(),
            TransactionResultResult::TxBadAuth
        );
    }
}

#[test]
fn soroban_wrapper_minimum_rate_and_queue_quotes_partition_resources_from_inclusion_exactly() {
    let (mut world, key, mut inner) = setup(2);
    let payer = wrapper_payer(&mut world);
    let resource = 1_000_000;
    inner.tx.fee = 0;
    sign(&world, &mut inner, &[&key]);
    let below = wrapped(&world, inner.clone(), &payer, resource - 1);
    let direct = check_wrapper(&world, &below, false);
    assert_eq!(direct.result, TransactionResultResult::TxInsufficientFee);
    assert_eq!(direct.fee_charged, resource + 200);
    let queue = check_wrapper(&world, &below, true);
    assert_eq!(queue.result, TransactionResultResult::TxMalformed);
    assert_eq!(queue.fee_charged, 0);
    for bid in [0, 199, 200] {
        let result = check_wrapper(
            &world,
            &wrapped(&world, inner.clone(), &payer, resource + bid),
            true,
        );
        if bid < 200 {
            assert_eq!(result.result, TransactionResultResult::TxInsufficientFee);
            assert_eq!(result.fee_charged, resource + 200);
        } else {
            assert!(matches!(
                result.result,
                TransactionResultResult::TxFeeBumpInnerSuccess(_)
            ));
        }
    }
    inner.tx.fee = 1_001_000;
    sign(&world, &mut inner, &[&key]);
    let insufficient = check_wrapper(
        &world,
        &wrapped(&world, inner.clone(), &payer, resource + 1999),
        true,
    );
    assert_eq!(
        insufficient.result,
        TransactionResultResult::TxInsufficientFee
    );
    assert_eq!(
        insufficient.fee_charged, 2000,
        "Core's rate-failure override quotes required inclusion only"
    );
    let equal = check_wrapper(
        &world,
        &wrapped(&world, inner, &payer, resource + 2000),
        true,
    );
    assert!(
        matches!(
            equal.result,
            TransactionResultResult::TxFeeBumpInnerSuccess(_)
        ),
        "native equality of inclusion rates is accepted"
    );
}

#[test]
fn original_full_signed_wrapper_uses_core_delegated_inner_resource_byte_count() {
    let (mut world, key, mut inner) = setup(2);
    let payer = wrapper_payer(&mut world);
    sign(&world, &mut inner, &[&key]);
    let size = xdr(&TransactionEnvelope::Tx(inner.clone())).unwrap().len();
    let outer = wrapped(&world, inner, &payer, 1_000_200);
    let original = xdr(&TransactionEnvelope::TxFeeBump(outer.clone())).unwrap();
    assert!(original.len() > size);
    for maximum in [size, size - 1] {
        let mut settings = configuration_settings(&world).unwrap();
        for s in &mut settings {
            if let ConfigSettingEntry::ContractBandwidthV0(v) = s {
                v.tx_max_size_bytes = maximum as u32;
            }
        }
        capture(&mut world, settings);
        let result = check_wrapper(&world, &outer, true);
        if maximum == size {
            assert!(matches!(result.result,TransactionResultResult::TxFeeBumpInnerSuccess(_)),
            "Core delegates resource/fee size from the real container, not outer transport bytes");
        } else {
            let TransactionResultResult::TxFeeBumpInnerFailed(pair) = result.result else {
                panic!("actual inner byte ceiling enforced")
            };
            assert_eq!(
                read::<TransactionResultResult>(&xdr(&pair.result.result).unwrap()).unwrap(),
                TransactionResultResult::TxSorobanInvalid
            );
        }
        assert_eq!(
            xdr(&TransactionEnvelope::TxFeeBump(outer.clone())).unwrap(),
            original,
            "the test always submits the complete original wrapper and both proof domains"
        );
    }
}

#[test]
fn original_core_soroban_wrappers_match_full_parent_inner_results_proofs_resources_and_pure_state()
{
    let path = std::env::var("COLIBRI_SOROBAN_FEE_BUMP_VECTORS").unwrap_or_else(|_| {
        format!(
            "{}/../fixtures/soroban-fee-bump-core.json",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    compare_original_admission(
        &path,
        include_str!("../../../fixtures/soroban-fee-bump-cases.json"),
        AdmissionCorpus::Wrapped,
    );
}

#[test]
fn parent_rate_failure_precedes_inner_resource_floor_and_a_separate_valid_parent_reaches_it() {
    let (mut world, key, mut inner) = setup(0);
    let payer = wrapper_payer(&mut world);
    data(&mut inner).resource_fee = 0;
    inner.tx.fee = 1_000_000_100;
    sign(&world, &mut inner, &[&key]);
    let original = wrapped(&world, inner.clone(), &payer, 200);
    let original_bytes = xdr(&TransactionEnvelope::TxFeeBump(original.clone())).unwrap();
    let result = check_wrapper(&world, &original, true);
    assert_eq!(result.result, TransactionResultResult::TxInsufficientFee);
    assert_eq!(
        result.fee_charged, 2_000_000_200,
        "native parent rate comparison precedes the independently insufficient inner allowance"
    );
    let distinct = wrapped(&world, inner, &payer, 2_000_000_200);
    let result = check_wrapper(&world, &distinct, true);
    let TransactionResultResult::TxFeeBumpInnerFailed(pair) = result.result else {
        panic!("valid parent reaches inner resource floor")
    };
    assert_eq!(pair.result.fee_charged, 0);
    assert_eq!(
        read::<TransactionResultResult>(&xdr(&pair.result.result).unwrap()).unwrap(),
        TransactionResultResult::TxSorobanInvalid
    );
    assert_eq!(
        xdr(&TransactionEnvelope::TxFeeBump(original)).unwrap(),
        original_bytes,
        "the original failing input is retained, not increased or replaced"
    );
}
