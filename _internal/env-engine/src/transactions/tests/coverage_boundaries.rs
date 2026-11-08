use super::*;

#[test]
fn private_inclusion_quote_preserves_fee_partition_and_rejects_invalid_inputs() {
    let world = world(10_000);
    let before = snapshot(&world);
    let TransactionEnvelope::Tx(input) = envelope(restore(), vec![], 1_000, 1_100) else {
        panic!("ordinary envelope")
    };
    let TransactionExt::V1(data) = &input.tx.ext else {
        panic!("resource data")
    };
    let quoted = inclusion_quote(&world, &input.tx, data).unwrap();
    assert_eq!(quoted.bid, 100);
    assert_eq!(quoted.required, i64::from(world.config.base_fee));
    assert_eq!(quoted.charged, quoted.bid.min(quoted.required));
    for allowance in [-1, 1_101, i64::MAX] {
        let mut invalid = data.clone();
        invalid.resource_fee = allowance;
        assert_eq!(
            inclusion_quote(&world, &input.tx, &invalid).err().unwrap(),
            "invalid ordinary inclusion fee inputs"
        );
    }
    let mut empty = input.tx.clone();
    empty.operations = VecM::default();
    assert_eq!(
        inclusion_quote(&world, &empty, data).err().unwrap(),
        "invalid ordinary inclusion fee inputs"
    );
    assert_eq!(snapshot(&world), before);
}

#[test]
fn private_refund_metadata_serialization_is_atomic_and_zero_refund_has_no_changes() {
    let mut world = world(10_000);
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: source(),
    }))
    .unwrap();
    let before: LedgerEntry = read(&world.entries[&key].0).unwrap();
    let (after, refund) =
        refunded_account(&before, 7, world.config.base_reserve, world.config.sequence).unwrap();
    let mut blobs = vec![vec![71]];
    let record = PayerRefund {
        transition: Some((before.clone(), after.clone())),
        amount: refund,
    };
    let changes = record.changes(&mut blobs, &key).unwrap();
    assert_eq!(changes.as_array().unwrap().len(), 1);
    assert_eq!(blobs[0], vec![71]);
    let change = &changes[0];
    assert_eq!(&blobs[index(change, "key").unwrap()], &key);
    assert_eq!(
        read::<LedgerEntry>(&blobs[index(change, "before").unwrap()]).unwrap(),
        before
    );
    assert_eq!(
        read::<LedgerEntry>(&blobs[index(change, "after").unwrap()]).unwrap(),
        after
    );

    // Inconsistent private metadata must still respect the unchanged XDR depth
    // limit. Ordinary account records cannot contain this nested value.
    let data_key = stored(&mut world, ContractDataDurability::Persistent, 115);
    let mut malformed: LedgerEntry = read(&world.entries[&xdr(&data_key).unwrap()].0).unwrap();
    let LedgerEntryData::ContractData(data) = &mut malformed.data else {
        panic!("data fixture")
    };
    let mut nested = ScVal::Void;
    for _ in 0..DEFAULT_XDR_RW_LIMITS.depth {
        nested = ScVal::Vec(Some(ScVec(vec![nested].try_into().unwrap())));
    }
    data.val = nested;
    assert!(xdr(&malformed).is_err());
    let preserved = blobs.clone();
    for (old, new) in [(&malformed, &after), (&before, &malformed)] {
        let record = PayerRefund {
            transition: Some((old.clone(), new.clone())),
            amount: 7,
        };
        assert!(record.changes(&mut blobs, &key).is_err());
        assert_eq!(blobs, preserved);
    }
    assert_eq!(
        PayerRefund {
            transition: Some((malformed.clone(), malformed)),
            amount: 0
        }
        .changes(&mut blobs, &key)
        .unwrap(),
        json!([])
    );
    assert_eq!(blobs, preserved);
}

#[test]
fn malformed_storage_footprints_reject_without_fees_or_sequence_changes() {
    for kind in ["restore-read-only", "extend-read-write", "extend-account"] {
        let mut world = world(10000);
        let key = stored(&mut world, ContractDataDurability::Persistent, 115);
        let mut input = envelope(restore(), vec![], 1000, 1100);
        if kind != "restore-read-only" {
            tx_mut(&mut input).operations = vec![Operation {
                source_account: None,
                body: OperationBody::ExtendFootprintTtl(ExtendFootprintTtlOp {
                    ext: ExtensionPoint::V0,
                    extend_to: 1,
                }),
            }]
            .try_into()
            .unwrap();
        }
        let footprint = &mut data_mut(&mut input).resources.footprint;
        match kind {
            "extend-read-write" => footprint.read_write = vec![key].try_into().unwrap(),
            "extend-account" => {
                footprint.read_only = vec![LedgerKey::Account(LedgerKeyAccount {
                    account_id: source(),
                })]
                .try_into()
                .unwrap()
            }
            _ => footprint.read_only = vec![key].try_into().unwrap(),
        }
        let before = snapshot(&world);
        let reply = apply_fixture(&mut world, &xdr(&input).unwrap(), true, None).unwrap();
        let expected = if kind == "restore-read-only" {
            OperationResultTr::RestoreFootprint(RestoreFootprintResult::Malformed)
        } else {
            OperationResultTr::ExtendFootprintTtl(ExtendFootprintTtlResult::Malformed)
        };
        assert_eq!(
            result(&reply).result,
            TransactionResultResult::TxFailed(
                vec![OperationResult::OpInner(expected)].try_into().unwrap()
            ),
            "{kind}"
        );
        assert_eq!(result(&reply).fee_charged, 0);
        assert_eq!(snapshot(&world), before);
    }
}

#[test]
fn absent_fee_source_and_unsigned_envelopes_are_admission_rejections() {
    for kind in ["missing", "unsigned", "multiple-signatures"] {
        let mut world = world(10000);
        let mut input = envelope(restore(), vec![], 1000, 1100);
        if kind == "missing" {
            world.entries.clear();
        } else {
            let TransactionEnvelope::Tx(envelope) = &mut input else {
                panic!("v1")
            };
            envelope.signatures = if kind == "unsigned" {
                VecM::default()
            } else {
                vec![envelope.signatures[0].clone(); 2].try_into().unwrap()
            };
        }
        let before = snapshot(&world);
        let reply = apply_fixture(&mut world, &xdr(&input).unwrap(), true, None).unwrap();
        assert_eq!(
            result(&reply).result,
            if kind == "missing" {
                TransactionResultResult::TxNoAccount
            } else if kind == "multiple-signatures" {
                TransactionResultResult::TxBadAuthExtra
            } else {
                TransactionResultResult::TxBadAuth
            }
        );
        assert_eq!(result(&reply).fee_charged, 0);
        assert_eq!(snapshot(&world), before);
    }
}

#[test]
fn corrupted_internal_fee_source_cannot_be_charged_or_admitted() {
    let mut world = world(10000);
    let key = stored(&mut world, ContractDataDurability::Persistent, 115);
    let encoded = world.entries[&xdr(&key).unwrap()].0.clone();
    let invalid: LedgerEntry = read(&encoded).unwrap();
    assert_eq!(
        charged_account(&invalid, -100, None, 101).unwrap_err(),
        "invalid fee source"
    );
    // Deliberately corrupt an internal fixture; public snapshot import validates key/data identity.
    world.entries.insert(
        xdr(&LedgerKey::Account(LedgerKeyAccount {
            account_id: source(),
        }))
        .unwrap(),
        (encoded, None),
    );
    let before = snapshot(&world);
    let input = envelope(restore(), vec![], 1000, 1100);
    assert_eq!(
        validate_fixture(&mut world, &xdr(&input).unwrap(), true, None).unwrap_err(),
        "invalid account fixture entry"
    );
    assert_eq!(snapshot(&world), before);
}

#[test]
fn insufficient_extension_rent_rolls_back_ttl_but_retains_inclusion_settlement() {
    let mut initial = world(10_000_000);
    initial.config.rent_price = 1000;
    let key = stored(&mut initial, ContractDataDurability::Persistent, 115);
    let encoded = xdr(&key).unwrap();
    let operation = Operation {
        source_account: None,
        body: OperationBody::ExtendFootprintTtl(ExtendFootprintTtlOp {
            ext: ExtensionPoint::V0,
            extend_to: 100,
        }),
    };
    for allowance in [1_000_000, 0] {
        let mut world = initial.clone();
        let mut input = envelope(operation.clone(), vec![], allowance, allowance as u32 + 100);
        data_mut(&mut input).resources.footprint.read_only = vec![key.clone()].try_into().unwrap();
        let reply = apply_fixture(&mut world, &xdr(&input).unwrap(), true, None).unwrap();
        assert_eq!(reply.0["phase"], "applied");
        assert_eq!(account(&world).seq_num.0, 1);
        if allowance == 0 {
            assert_eq!(reply.0["success"], false);
            assert!(
                matches!(result(&reply).result, TransactionResultResult::TxFailed(ops) if ops[0] == OperationResult::OpInner(OperationResultTr::ExtendFootprintTtl(ExtendFootprintTtlResult::InsufficientRefundableFee)))
            );
            assert_eq!(world.entries[&encoded], initial.entries[&encoded]);
            assert_eq!(world.ttl_entries[&encoded], initial.ttl_entries[&encoded]);
            assert_eq!(account(&world).balance, 9_999_900);
            assert_eq!(reply.0["fees"]["rent"], "0");
            assert_eq!(reply.0["events"], json!([]));
        } else {
            assert_eq!(reply.0["success"], true);
            let rent: i64 = reply.0["fees"]["rent"].as_str().unwrap().parse().unwrap();
            assert!(rent > 0);
            assert_eq!(
                world.entries[&encoded].1,
                Some(initial.config.sequence + 100)
            );
            assert_eq!(account(&world).balance, 10_000_000 - 100 - rent);
        }
    }
}

#[test]
fn resource_phase_storage_preflight_reconstructs_unused_lanes_without_granting_admission() {
    let mut world = network::default_world(Config::default()).unwrap();
    let before = snapshot(&world);
    let key = LedgerKey::ContractCode(LedgerKeyContractCode {
        hash: Hash([71; 32]),
    });
    for restore_operation in [true, false] {
        let operation = if restore_operation {
            restore()
        } else {
            Operation {
                source_account: None,
                body: OperationBody::ExtendFootprintTtl(ExtendFootprintTtlOp {
                    ext: ExtensionPoint::V0,
                    extend_to: 1,
                }),
            }
        };
        let mut input = envelope(operation, vec![], 0, 100);
        data_mut(&mut input).resources.disk_read_bytes = 0;
        data_mut(&mut input).resources.write_bytes = 0;
        let wire = xdr(&input).unwrap();
        let simulated = execution::simulate_transaction(&mut world, &wire, &json!({})).unwrap();
        assert_eq!(simulated.0["success"], true, "{}", simulated.0);
        assert_eq!(
            simulated.0["operation"],
            if restore_operation {
                "restoreFootprint"
            } else {
                "extendFootprintTtl"
            }
        );
        assert_eq!(simulated.0["quote"]["basis"], "pinned-simulation");
        assert!(simulated.0.get("settlement").is_none());
        assert!(simulated.0.get("operationResult").is_none());
        for field in ["events", "changes", "effects"] {
            assert_eq!(simulated.0[field], json!([]));
        }
        let data: SorobanTransactionData =
            read(&simulated.1[index(&simulated.0, "transactionData").unwrap()]).unwrap();
        assert!(data.resources.footprint.read_only.is_empty());
        assert!(data.resources.footprint.read_write.is_empty());
        assert_eq!(snapshot(&world), before);
        let footprint = &mut data_mut(&mut input).resources.footprint;
        if restore_operation {
            footprint.read_only = vec![key.clone()].try_into().unwrap();
        } else {
            footprint.read_write = vec![key.clone()].try_into().unwrap();
        }
        let reestimated =
            execution::simulate_transaction(&mut world, &xdr(&input).unwrap(), &json!({})).unwrap();
        assert_eq!(reestimated, simulated);
        let TransactionEnvelope::Tx(inner) = &input else {
            panic!("v1")
        };
        let TransactionExt::V1(data) = &inner.tx.ext else {
            panic!("soroban")
        };
        let rejected = crate::transactions::malformed_operation(
            &inner.tx.operations[0],
            data,
            network_config(&world).unwrap().max_entry_ttl,
        );
        assert_eq!(
            rejected,
            Some(OperationResult::OpInner(if restore_operation {
                OperationResultTr::RestoreFootprint(RestoreFootprintResult::Malformed)
            } else {
                OperationResultTr::ExtendFootprintTtl(ExtendFootprintTtlResult::Malformed)
            })),
        );
        assert_eq!(snapshot(&world), before);
    }
}

#[test]
fn resource_phase_collection_is_pure_and_rejection_quotes_never_debit_accounts() {
    // The retained bounded validator remains an internal compatibility path.
    // This checks its phase contract, not a new current-Mainnet/Core comparison.
    let mut world = world(10000);
    assert!(world.captured.is_none());
    let input = envelope(restore(), vec![], 1000, 3000);
    let signed = signed_by(&world, &input, &[fixture_signing::unit_key()]);
    let before = snapshot(&world);
    for phase in ["direct", "admission", "collection"] {
        let reply = validate_context(&mut world, &signed, None, phase).unwrap();
        assert_eq!(reply.0["accepted"], true);
        assert_eq!(
            reply.0.get("collectable"),
            if phase == "collection" {
                Some(&Value::Bool(true))
            } else {
                None
            }
        );
        assert_eq!(snapshot(&world), before);
    }
    for resource_fee in [-1, 1i64 << 50, (1i64 << 50) + 1] {
        let mut invalid = input.clone();
        data_mut(&mut invalid).resource_fee = resource_fee;
        let original = signed_by(&world, &invalid, &[fixture_signing::unit_key()]);
        let reply = validate_context(&mut world, &original, None, "collection").unwrap();
        assert_eq!(reply.0["accepted"], false);
        assert_eq!(
            result(&reply).result,
            TransactionResultResult::TxSorobanInvalid
        );
        assert_eq!(result(&reply).fee_charged, 0);
        assert_eq!(
            reply.0["admissionFeeQuote"],
            if resource_fee == 1i64 << 50 {
                ((1i64 << 50) + 100).to_string()
            } else {
                "0".to_owned()
            }
        );
        assert_eq!(snapshot(&world), before);
    }
}

#[test]
fn resource_phase_local_clock_requires_canonical_input_only_when_explicitly_enforced() {
    let mut world = network::default_world(Config::default()).unwrap();
    assert!(!world.config.enforce_timeout);
    let before = snapshot(&world);
    for request in [
        json!({}),
        json!({"localTime":-1}),
        json!({"localTime":"not-a-clock"}),
    ] {
        assert_eq!(local_time(&world, &request).unwrap(), None);
        assert_eq!(snapshot(&world), before);
    }
    world.config.enforce_timeout = true;
    let strict_before = snapshot(&world);
    assert_eq!(
        local_time(&world, &json!({"localTime":"0"})).unwrap(),
        Some(0)
    );
    assert_eq!(
        local_time(&world, &json!({"localTime":u64::MAX.to_string()})).unwrap(),
        Some(u64::MAX)
    );
    for request in [
        json!({}),
        json!({"localTime":0}),
        json!({"localTime":"00"}),
        json!({"localTime":"18446744073709551616"}),
    ] {
        assert!(local_time(&world, &request).is_err());
        assert_eq!(snapshot(&world), strict_before);
    }
    assert!(world.config.envelope_auth == EnvelopeAuthPolicy::Enforce);
    assert!(world.config.contract_auth == ContractAuthPolicy::Enforce);
}

#[test]
fn resource_phase_narrow_parsers_never_grant_application_to_noncanonical_containers() {
    let world = world(10000);
    let before = snapshot(&world);
    for unsupported in [
        TransactionEnvelope::TxV0(TransactionV0Envelope::default()),
        TransactionEnvelope::TxFeeBump(FeeBumpTransactionEnvelope::default()),
    ] {
        let bytes = xdr(&unsupported).unwrap();
        assert_eq!(
            parse_envelope(&bytes).unwrap_err(),
            "UNSUPPORTED_TRANSACTION: only v1 envelopes are modeled"
        );
        assert!(shape::rejection(&world, &bytes, None, "direct", false)
            .unwrap()
            .is_none());
        assert_eq!(snapshot(&world), before);
    }
    let input = envelope(restore(), vec![], 1000, 3000);
    for operations in [vec![], vec![restore(), restore()]] {
        let mut invalid = input.clone();
        tx_mut(&mut invalid).operations = operations.try_into().unwrap();
        assert_eq!(
            parse_envelope(&xdr(&invalid).unwrap()).unwrap_err(),
            "UNSUPPORTED_TRANSACTION: exactly one operation is required"
        );
        if tx_mut(&mut invalid).operations.is_empty() {
            assert!(
                shape::rejection(&world, &xdr(&invalid).unwrap(), None, "direct", false)
                    .unwrap()
                    .is_none()
            );
        }
        assert_eq!(snapshot(&world), before);
    }
    let mut ordinary = input.clone();
    tx_mut(&mut ordinary).operations = vec![Operation {
        source_account: None,
        body: OperationBody::CreateAccount(CreateAccountOp {
            destination: source(),
            starting_balance: 1,
        }),
    }]
    .try_into()
    .unwrap();
    assert!(
        shape::rejection(&world, &xdr(&ordinary).unwrap(), None, "direct", false)
            .unwrap()
            .is_none()
    );
    let muxed = MuxedAccount::MuxedEd25519(MuxedAccountMed25519 {
        id: 7,
        ed25519: Uint256(fixture_signing::unit_key().verifying_key().to_bytes()),
    });
    for operation_source in [false, true] {
        let mut invalid = envelope(invoke(), vec![], 1000, 3000);
        if operation_source {
            let mut operation = tx_mut(&mut invalid).operations[0].clone();
            operation.source_account = Some(muxed.clone());
            tx_mut(&mut invalid).operations = vec![operation].try_into().unwrap();
        } else {
            tx_mut(&mut invalid).source_account = muxed.clone();
        }
        assert_eq!(
            parse_envelope(&xdr(&invalid).unwrap()).unwrap_err(),
            "UNSUPPORTED_TRANSACTION: unmuxed transaction and operation sources are required"
        );
        assert_eq!(snapshot(&world), before);
    }
    // A wrapper without inner Soroban resources must not enter resource planning.
    assert!(!valid_fee_bump_resources(
        &world,
        &FeeBumpTransactionEnvelope::default(),
        &network_config(&world).unwrap(),
        0,
    )
    .unwrap());
    assert_eq!(snapshot(&world), before);
}

#[test]
fn resource_phase_legacy_admission_preserves_precondition_failure_precedence_and_purity() {
    // This compatibility authority remains reachable only in explicit synthetic
    // fixtures. Its rejection result must not become a fee or sequence mutation.
    let world = world(10000);
    assert!(world.captured.is_none());
    let input = envelope(restore(), vec![], 1000, 3000);
    let signed = signed_by(&world, &input, &[fixture_signing::unit_key()]);
    let TransactionEnvelope::Tx(valid) = read::<TransactionEnvelope>(&signed).unwrap() else {
        panic!("signed v1 fixture")
    };
    let before = snapshot(&world);
    assert!(matches!(
        check(&world, valid.clone(), signed.len() as u32, None, 100).unwrap(),
        Checked::Accepted(_)
    ));
    let signer = SignerKey::Ed25519(Uint256([31; 32]));
    for (conditions, expected) in [
        (
            PreconditionsV2 {
                extra_signers: vec![signer.clone(), signer].try_into().unwrap(),
                ..Default::default()
            },
            TransactionResultResult::TxMalformed,
        ),
        (
            PreconditionsV2 {
                ledger_bounds: Some(LedgerBounds {
                    min_ledger: 101,
                    max_ledger: 0,
                }),
                ..Default::default()
            },
            TransactionResultResult::TxTooEarly,
        ),
        (
            PreconditionsV2 {
                min_seq_ledger_gap: 101,
                ..Default::default()
            },
            TransactionResultResult::TxBadMinSeqAgeOrGap,
        ),
    ] {
        let mut invalid = valid.clone();
        invalid.tx.cond = Preconditions::V2(conditions);
        let outcome = check(&world, invalid, signed.len() as u32, None, 100).unwrap();
        assert!(matches!(outcome, Checked::Rejected(code) if code == expected));
        assert_eq!(snapshot(&world), before);
    }
    let mut invalid = envelope(invoke(), vec![], 1000, 3000);
    tx_mut(&mut invalid).memo = Memo::Text(vec![b'x'].try_into().unwrap());
    let TransactionEnvelope::Tx(inner) = invalid else {
        panic!("v1")
    };
    let TransactionExt::V1(data) = &inner.tx.ext else {
        panic!("Soroban")
    };
    assert!(
        !valid_resources(&world, &inner.tx, data, &network_config(&world).unwrap(), 0).unwrap()
    );
    assert_eq!(snapshot(&world), before);
}

fn resource_phase_full_fixture() -> World {
    let mut world = world(10_000_000);
    let settings = crate::tests::captured_settings(&world);
    world.captured = Some(
        network::capture(
            json!({"label":"explicit internal phase fixture"}),
            settings.iter().map(|value| xdr(value).unwrap()).collect(),
            None,
            world.config.sequence,
        )
        .unwrap(),
    );
    world
}

#[test]
fn resource_private_common_clock_failure_preserves_signed_authority_and_state() {
    let mut world = resource_phase_full_fixture();
    world.config.enforce_timeout = true;
    let mut input = envelope(restore(), vec![], 1_000_000, 1_000_100);
    data_mut(&mut input).resources.disk_read_bytes = 0;
    data_mut(&mut input).resources.write_bytes = 0;
    let signed = signed_by(&world, &input, &[fixture_signing::unit_key()]);
    let TransactionEnvelope::Tx(inner) = read::<TransactionEnvelope>(&signed).unwrap() else {
        panic!("signed v1 fixture")
    };
    let before = snapshot(&world);
    let valid = classic::validate_soroban_shape(&world, &inner, Some(1234), "direct").unwrap();
    assert!(matches!(
        valid.result,
        TransactionResultResult::TxSuccess(_)
    ));
    // The normal adapter supplies the clock. An internal caller omitting it
    // must propagate the authority error, not turn it into an accepted result.
    assert_eq!(
        classic::validate_soroban_shape(&world, &inner, None, "direct").unwrap_err(),
        "missing local transaction clock"
    );
    assert_eq!(snapshot(&world), before);
    assert_eq!(xdr(&TransactionEnvelope::Tx(inner)).unwrap(), signed);
}

#[test]
fn resource_private_operation_error_discards_prepared_fee_and_sequence_changes() {
    let mut world = resource_phase_full_fixture();
    let key = stored(&mut world, ContractDataDurability::Persistent, 99);
    let mut input = envelope(restore(), vec![key.clone()], 1_000_000, 1_000_100);
    data_mut(&mut input).resources.disk_read_bytes = 100_000;
    data_mut(&mut input).resources.write_bytes = 100_000;
    let signed = signed_by(&world, &input, &[fixture_signing::unit_key()]);
    let TransactionEnvelope::Tx(inner) = read::<TransactionEnvelope>(&signed).unwrap() else {
        panic!("signed v1 fixture")
    };
    let admission = match check(&world, inner, signed.len() as u32, None, 100).unwrap() {
        Checked::Accepted(admission) => admission,
        Checked::Rejected(code) => panic!("valid restoration rejected: {code:?}"),
    };
    let mut valid_world = world.clone();
    let valid = apply_fixture(&mut valid_world, &signed, true, None).unwrap();
    assert!(matches!(
        result(&valid).result,
        TransactionResultResult::TxSuccess(_)
    ));
    assert_eq!(account(&valid_world).seq_num.0, 1);
    assert!(account(&valid_world).balance < account(&world).balance);

    // Public import rejects this malformed record. Exercise the internal
    // application boundary independently: a storage decoding error after fee
    // reservation must never publish the candidate's fee or sequence writes.
    let encoded = xdr(&key).unwrap();
    let malformed = vec![0];
    let expected = read::<LedgerEntry>(&malformed).unwrap_err();
    world.entries.get_mut(&encoded).unwrap().0 = malformed;
    let before = snapshot(&world);
    assert_eq!(
        apply_admitted(&mut world, admission, signed.len() as u32).unwrap_err(),
        expected
    );
    assert_eq!(snapshot(&world), before);
    assert_eq!(account(&world).seq_num.0, 0);
    assert_eq!(account(&world).balance, 10_000_000);
}

#[test]
fn resource_preflight_expired_extension_estimates_restore_without_applying_it() {
    for state in ["live", "expired", "archived", "missing"] {
        let mut world = resource_phase_full_fixture();
        let key = stored(
            &mut world,
            ContractDataDurability::Persistent,
            if state == "live" { 115 } else { 99 },
        );
        let encoded = xdr(&key).unwrap();
        if state == "archived" {
            let (entry, ttl) = world.entries.remove(&encoded).unwrap();
            world.ttl_entries.remove(&encoded);
            world.archive.insert(
                encoded.clone(),
                ArchivedEntry {
                    entry,
                    live_until: ttl.unwrap(),
                    archived_at: world.config.sequence,
                },
            );
        } else if state == "missing" {
            world.entries.remove(&encoded);
            world.ttl_entries.remove(&encoded);
        }
        let before = snapshot(&world);
        let extend = network_config(&world).unwrap().max_entry_ttl - 1;
        let reply = lifecycle::simulate_preflight(&world, false, &[key.clone()], extend).unwrap();
        assert_eq!(reply.0["success"], true, "{state}");
        assert_eq!(reply.0["effects"], json!([]));
        assert_eq!(reply.0["changes"], json!([]));
        assert_eq!(snapshot(&world), before);
        let preamble = &reply.0["restorePreamble"];
        if matches!(state, "expired" | "archived") {
            let data: SorobanTransactionData =
                read(&reply.1[preamble["transactionData"].as_u64().unwrap() as usize]).unwrap();
            assert!(data.resources.footprint.read_only.is_empty());
            assert_eq!(
                data.resources.footprint.read_write.as_slice(),
                &[key.clone()]
            );
            assert_eq!(
                data.resource_fee.to_string(),
                preamble["minimumResourceFee"].as_str().unwrap()
            );
            let direct = lifecycle::simulate(&world, false, &[key], extend).unwrap();
            assert_eq!(direct.0["success"], false);
            assert!(direct.0["restorePreamble"].is_null());
            assert_eq!(snapshot(&world), before);
        } else {
            assert!(preamble.is_null(), "{state}");
        }
    }
}

#[test]
fn resource_preflight_restore_minimum_overflow_is_pure_failure() {
    let mut world = resource_phase_full_fixture();
    let key = stored(&mut world, ContractDataDurability::Persistent, 99);
    world.config.sequence = u32::MAX;
    let before = snapshot(&world);
    let reply = lifecycle::simulate_preflight(&world, false, &[key], 0).unwrap();
    assert_eq!(reply.0["success"], false);
    assert!(reply.0["error"]
        .as_str()
        .unwrap()
        .contains("minimum persistent live until ledger overflows"));
    assert!(reply.0["restorePreamble"].is_null());
    assert_eq!(snapshot(&world), before);
}

#[test]
fn resource_phase_remaining_expired_metadata_does_not_grant_a_live_lifetime() {
    let mut world = world(10000);
    let key = stored(&mut world, ContractDataDurability::Persistent, 99);
    let encoded = xdr(&key).unwrap();
    let body = world.entries[&encoded].0.clone();
    let before: LedgerEntry = read(&world.ttl_entries[&encoded]).unwrap();
    assert_eq!(before.last_modified_ledger_seq, 100);
    world.config.sequence = 101;
    lifecycle::store(&mut world, encoded.clone(), body.clone(), Some(99)).unwrap();
    let current: LedgerEntry = read(&world.ttl_entries[&encoded]).unwrap();
    assert_eq!(current.last_modified_ledger_seq, 101);
    assert!(matches!(current.data, LedgerEntryData::Ttl(ttl) if ttl.live_until_ledger_seq == 99));
    assert_eq!(world.entries[&encoded], (body, Some(99)));
    assert!(world.archive.is_empty());
    // Internal fixture storage can retain an expired row; it has not restored it
    // or authorized a transaction to access it as live storage.
    assert!(world.entries[&encoded].1.unwrap() < world.config.sequence);
}

#[test]
fn resource_phase_remaining_oversized_delivery_guard_never_grants_execution() {
    let world = resource_phase_full_fixture();
    let limit = configuration_settings(&world)
        .unwrap()
        .into_iter()
        .find_map(|entry| {
            if let ConfigSettingEntry::ContractMaxSizeBytes(limit) = entry {
                Some(limit)
            } else {
                None
            }
        })
        .unwrap();
    let before = snapshot(&world);
    for length in [limit, limit + 1] {
        let operation = Operation {
            source_account: None,
            body: OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
                host_function: HostFunction::UploadContractWasm(
                    vec![0; length as usize].try_into().unwrap(),
                ),
                auth: VecM::default(),
            }),
        };
        if length == limit {
            assert!(supported_admission(&world, &operation).is_ok());
        } else {
            assert_eq!(
                supported_admission(&world, &operation).unwrap_err(),
                "UNSUPPORTED_TRANSACTION: oversized upload escaped native admission"
            );
        }
        assert_eq!(snapshot(&world), before);
    }
    // Passing a length-only guard does not certify the Wasm body or grant host
    // execution. The actual Core/current public upload suite supplies that proof.
}

#[test]
fn resource_phase_remaining_legacy_frozen_account_revalidates_without_charging() {
    let mut world = resource_phase_full_fixture();
    let mut input = envelope(restore(), vec![], 1_000_000, 1_000_100);
    data_mut(&mut input).resources.disk_read_bytes = 0;
    data_mut(&mut input).resources.write_bytes = 0;
    let signed = signed_by(&world, &input, &[fixture_signing::unit_key()]);
    let TransactionEnvelope::Tx(inner) = read::<TransactionEnvelope>(&signed).unwrap() else {
        panic!("v1 fixture")
    };
    assert!(matches!(
        check(&world, inner.clone(), signed.len() as u32, None, 100).unwrap(),
        Checked::Accepted(_)
    ));
    let mut settings = configuration_settings(&world).unwrap();
    settings.push(ConfigSettingEntry::FrozenLedgerKeys(FrozenLedgerKeys {
        keys: vec![EncodedLedgerKey(
            xdr(&LedgerKey::Account(LedgerKeyAccount {
                account_id: source(),
            }))
            .unwrap()
            .try_into()
            .unwrap(),
        )]
        .try_into()
        .unwrap(),
    }));
    world.captured = Some(
        network::capture(
            json!({"label":"explicit frozen internal authority"}),
            settings.iter().map(|entry| xdr(entry).unwrap()).collect(),
            None,
            world.config.sequence,
        )
        .unwrap(),
    );
    let before = snapshot(&world);
    assert!(matches!(
        check(&world, inner, signed.len() as u32, None, 100).unwrap(),
        Checked::Rejected(TransactionResultResult::TxFrozenKeyAccessed)
    ));
    assert_eq!(snapshot(&world), before);
}

#[test]
fn resource_phase_remaining_synthetic_multioperation_rejection_has_no_transaction_effects() {
    let world = world(10000);
    assert!(world.captured.is_none());
    let mut input = envelope(restore(), vec![], 1000, 3000);
    tx_mut(&mut input).operations = vec![restore(), restore()].try_into().unwrap();
    let signed = signed_by(&world, &input, &[fixture_signing::unit_key()]);
    let before = snapshot(&world);
    for apply in [false, true] {
        let rejected = shape::rejection(&world, &signed, None, "direct", apply)
            .unwrap()
            .expect("canonical malformed-container rejection required");
        assert_eq!(
            result(&rejected).result,
            TransactionResultResult::TxMalformed
        );
        assert_eq!(result(&rejected).fee_charged, 0);
        assert_eq!(snapshot(&world), before);
    }
}

#[test]
fn resource_refund_receive_capacity_preserves_liabilities_and_exact_boundaries() {
    let world = world(100);
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: source(),
    }))
    .unwrap();
    let original: LedgerEntry = read(&world.entries[&key].0).unwrap();
    for (balance, buying, requested, expected) in [
        (100, 0, 0, 0),
        (0, 0, 1, 1),
        (i64::MAX - 10, 0, 10, 10),
        (i64::MAX - 10, 0, 11, 0),
        (100, i64::MAX - 110, 10, 10),
        (100, i64::MAX - 110, 11, 0),
        (i64::MAX, 0, 1, 0),
    ] {
        let mut before = original.clone();
        before.last_modified_ledger_seq = 12;
        let LedgerEntryData::Account(account) = &mut before.data else {
            unreachable!()
        };
        account.balance = balance;
        account.seq_num = SequenceNumber(17);
        account.ext = AccountEntryExt::V1(AccountEntryExtensionV1 {
            liabilities: Liabilities { buying, selling: 0 },
            ext: AccountEntryExtensionV1Ext::V0,
        });
        let encoded = xdr(&before).unwrap();
        let (after, refund) = refunded_account(&before, requested, 5_000_000, 34).unwrap();
        assert_eq!(refund, expected);
        assert_eq!(xdr(&before).unwrap(), encoded);
        let mut expected_entry = before;
        if expected != 0 {
            expected_entry.last_modified_ledger_seq = 34;
            let LedgerEntryData::Account(account) = &mut expected_entry.data else {
                unreachable!()
            };
            account.balance += expected;
        }
        assert_eq!(after, expected_entry);
    }
}

#[test]
fn resource_refund_malformed_internal_state_fails_without_mutating_input() {
    let world = world(100);
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: source(),
    }))
    .unwrap();
    let account: LedgerEntry = read(&world.entries[&key].0).unwrap();
    for (variant, expected) in [
        (0, "negative fee refund"),
        (1, "invalid fee source"),
        (2, "invalid native balance or capacity"),
    ] {
        let mut entry = account.clone();
        let requested = if variant == 0 { -1 } else { 1 };
        if variant == 1 {
            entry.data = LedgerEntryData::Ttl(TtlEntry {
                key_hash: Hash([0; 32]),
                live_until_ledger_seq: 200,
            });
        }
        if variant == 2 {
            let LedgerEntryData::Account(a) = &mut entry.data else {
                unreachable!()
            };
            a.balance = -1;
        }
        let encoded = xdr(&entry).unwrap();
        assert_eq!(
            refunded_account(&entry, requested, 1, 100).unwrap_err(),
            expected
        );
        assert_eq!(xdr(&entry).unwrap(), encoded);
    }
}

#[test]
fn post_operation_refund_loader_fails_closed_without_mutating_candidate() {
    let mut w = world(10000);
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: source(),
    }))
    .unwrap();
    let original = w.entries.clone();
    let PayerRefund {
        transition: Some((before, after)),
        amount: refunded,
    } = refund_payer(&w, &key, 100).unwrap()
    else {
        panic!("applied refund transition")
    };
    assert_eq!(refunded, 100);
    let LedgerEntryData::Account(before_account) = before.data else {
        panic!("account");
    };
    let LedgerEntryData::Account(after_account) = after.data else {
        panic!("account");
    };
    assert_eq!(after_account.balance, before_account.balance + 100);
    assert_eq!(after_account.seq_num, before_account.seq_num);
    assert_eq!(w.entries, original);
    assert_eq!(
        refund_payer(&w, &key, -1).err().unwrap(),
        "negative fee refund"
    );
    assert_eq!(w.entries, original);

    w.entries.insert(key.clone(), (vec![0], None));
    let corrupt = w.entries.clone();
    assert_eq!(
        refund_payer(&w, &key, 1).err().unwrap(),
        read::<LedgerEntry>(&[0]).unwrap_err()
    );
    assert_eq!(w.entries, corrupt);

    // Decodable ledger bytes are not enough: the post-operation payer slot
    // must still contain an account with valid native accounting state.
    let valid_entry: LedgerEntry = read(&original[&key].0).unwrap();
    for (variant, expected) in [
        (0, "invalid fee source"),
        (1, "invalid native balance or capacity"),
    ] {
        let mut entry = valid_entry.clone();
        if variant == 0 {
            entry.data = LedgerEntryData::Ttl(TtlEntry {
                key_hash: Hash([0; 32]),
                live_until_ledger_seq: 200,
            });
        } else {
            let LedgerEntryData::Account(account) = &mut entry.data else {
                panic!("fixture account");
            };
            account.balance = -1;
        }
        w.entries.insert(key.clone(), (xdr(&entry).unwrap(), None));
        let malformed = w.entries.clone();
        assert_eq!(refund_payer(&w, &key, 1).err().unwrap(), expected);
        assert_eq!(w.entries, malformed, "no partial refund is published");
    }
    w.entries = original.clone();
    assert_eq!(refund_payer(&w, &key, 100).unwrap().amount, 100);
    assert_eq!(w.entries, original);
    w.entries.remove(&key);
    // Core permits a payer removed by an earlier body. Refuse the refund
    // without inventing an account; malformed present state still errors above.
    let absent = refund_payer(&w, &key, 1).unwrap();
    assert_eq!(absent.amount, 0);
    assert!(absent.transition.is_none());
    assert_eq!(absent.changes(&mut vec![], &key).unwrap(), json!([]));
    assert!(!w.entries.contains_key(&key));
}
