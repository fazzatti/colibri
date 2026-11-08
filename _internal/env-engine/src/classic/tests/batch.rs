use super::*;
use ed25519_dalek::{Signer as _, SigningKey};

fn key(byte: u8) -> SigningKey {
    SigningKey::from_bytes(&[byte; 32])
}
fn setup() -> (World, SigningKey, SigningKey) {
    let (a, b) = (key(91), key(92));
    let mut world = World::default();
    for k in [&a, &b] {
        add(&mut world, fixture_signing::account_id(k), 100_000_000);
    }
    world.config.sequence += 1;
    world.config.timestamp = "1000".into();
    (world, a, b)
}
fn signed(
    world: &World,
    key: &SigningKey,
    operation: Operation,
    keys: &[&SigningKey],
) -> TransactionV1Envelope {
    let source = fixture_signing::account_id(key);
    let mut envelope = TransactionV1Envelope {
        tx: Transaction {
            source_account: MuxedAccount::Ed25519(Uint256(key.verifying_key().to_bytes())),
            fee: 500,
            seq_num: SequenceNumber(
                account(&load_account(world, &source).unwrap())
                    .unwrap()
                    .seq_num
                    .0
                    + 1,
            ),
            operations: vec![operation].try_into().unwrap(),
            ..Default::default()
        },
        signatures: VecM::default(),
    };
    let hash = envelope_auth::envelope_hash(
        world.config.network.as_slice().try_into().unwrap(),
        &TransactionEnvelope::Tx(envelope.clone()),
    )
    .unwrap();
    envelope.signatures = keys
        .iter()
        .map(|k| DecoratedSignature {
            hint: SignatureHint(k.verifying_key().to_bytes()[28..].try_into().unwrap()),
            signature: k.sign(&hash).to_bytes().to_vec().try_into().unwrap(),
        })
        .collect::<Vec<_>>()
        .try_into()
        .unwrap();
    envelope
}
fn sign_existing(world: &World, envelope: &mut TransactionV1Envelope, key: &SigningKey) {
    let hash = envelope_auth::envelope_hash(
        world.config.network.as_slice().try_into().unwrap(),
        &TransactionEnvelope::Tx(envelope.clone()),
    )
    .unwrap();
    envelope.signatures = vec![DecoratedSignature {
        hint: SignatureHint(key.verifying_key().to_bytes()[28..].try_into().unwrap()),
        signature: key.sign(&hash).to_bytes().to_vec().try_into().unwrap(),
    }]
    .try_into()
    .unwrap();
}
fn wrap(
    world: &World,
    inner: TransactionV1Envelope,
    payer: &SigningKey,
    fee: i64,
) -> TransactionEnvelope {
    let mut outer = FeeBumpTransactionEnvelope {
        tx: FeeBumpTransaction {
            fee_source: MuxedAccount::Ed25519(Uint256(payer.verifying_key().to_bytes())),
            fee,
            inner_tx: FeeBumpTransactionInnerTx::Tx(inner),
            ext: FeeBumpTransactionExt::V0,
        },
        signatures: VecM::default(),
    };
    let hash = envelope_auth::envelope_hash(
        world.config.network.as_slice().try_into().unwrap(),
        &TransactionEnvelope::TxFeeBump(outer.clone()),
    )
    .unwrap();
    outer.signatures = vec![DecoratedSignature {
        hint: SignatureHint(payer.verifying_key().to_bytes()[28..].try_into().unwrap()),
        signature: payer.sign(&hash).to_bytes().to_vec().try_into().unwrap(),
    }]
    .try_into()
    .unwrap();
    TransactionEnvelope::TxFeeBump(outer)
}
#[test]
fn malformed_merge_destination_and_wrapper_payer_do_not_publish_transaction_effects() {
    for wrapped in [false, true] {
        for batched in [false, true] {
            for corrupt_payer in [false, true] {
                let (mut world, source, payer) = setup();
                let destination = id(55);
                add(&mut world, destination.clone(), 25_000_000);
                let inner = signed(
                    &world,
                    &source,
                    Operation {
                        source_account: None,
                        body: OperationBody::AccountMerge(MuxedAccount::Ed25519(Uint256([55; 32]))),
                    },
                    &[&source],
                );
                let envelope = if wrapped {
                    wrap(&world, inner, &payer, 1000)
                } else {
                    TransactionEnvelope::Tx(inner)
                };
                let wire = xdr(&envelope).unwrap();
                let damaged_identity = if corrupt_payer {
                    fixture_signing::account_id(if wrapped { &payer } else { &source })
                } else {
                    destination.clone()
                };
                let damaged_key = account_key(&damaged_identity).unwrap();
                let saved_entry = world.entries[&damaged_key].clone();
                world.entries.insert(damaged_key.clone(), (vec![0], None));
                let before = snapshot(&world);
                let apply = |world: &mut World| -> R<crate::classic::transaction::Outcome> {
                    if batched {
                        let mut applied = super::super::batch::apply_priced(
                            world,
                            &[envelope.clone()],
                            [29; 32],
                            1001,
                            None,
                            true,
                            100,
                        )?;
                        assert_eq!(applied.outcomes.len(), 1);
                        Ok(applied.outcomes.remove(0))
                    } else {
                        match &envelope {
                            TransactionEnvelope::Tx(inner) => {
                                crate::classic::transaction::apply_v1_with_events(
                                    world,
                                    inner.clone(),
                                    None,
                                    true,
                                )
                            }
                            TransactionEnvelope::TxFeeBump(outer) => {
                                super::super::fee_bump::apply_with_events(
                                    world,
                                    outer.clone(),
                                    None,
                                    true,
                                )
                            }
                            _ => panic!("ordinary or wrapped fixture"),
                        }
                    }
                };
                assert_eq!(
                    apply(&mut world).err().unwrap(),
                    read::<LedgerEntry>(&[0]).unwrap_err()
                );
                assert_eq!(snapshot(&world), before, "no fee, sequence or body effects");
                assert_eq!(xdr(&envelope).unwrap(), wire);

                world.entries.insert(damaged_key, saved_entry);
                let outcome = apply(&mut world).unwrap();
                assert!(outcome.included);
                assert!(matches!(
                    outcome.result.result,
                    TransactionResultResult::TxSuccess(_)
                        | TransactionResultResult::TxFeeBumpInnerSuccess(_)
                ));
                assert_eq!(outcome.result.fee_charged, if wrapped { 200 } else { 100 });
                assert!(!world
                    .entries
                    .contains_key(&account_key(&fixture_signing::account_id(&source)).unwrap()));
                assert_eq!(
                    account(&load_account(&world, &destination).unwrap())
                        .unwrap()
                        .balance,
                    125_000_000 - if wrapped { 0 } else { 100 }
                );
            }
        }
    }
}

#[test]
fn corrupt_trustline_application_rolls_back_direct_and_selected_fees() {
    for wrapped in [false, true] {
        for batched in [false, true] {
            let (mut world, source, payer) = setup();
            let trustor = id(55);
            add(&mut world, trustor.clone(), 25_000_000);
            let credit = AlphaNum4 {
                asset_code: AssetCode4(*b"FIFO"),
                issuer: fixture_signing::account_id(&source),
            };
            let asset = Asset::CreditAlphanum4(credit.clone());
            assert_eq!(
                super::super::change_trust::apply(
                    &mut world,
                    &trustor,
                    &ChangeTrustOp {
                        line: ChangeTrustAsset::CreditAlphanum4(credit),
                        limit: 1000,
                    },
                    None,
                )
                .unwrap(),
                OperationResult::OpInner(OperationResultTr::ChangeTrust(
                    ChangeTrustResult::Success
                ))
            );
            let line_key = super::super::trust_flags::key(&trustor, &asset).unwrap();
            let mut line: LedgerEntry = read(&world.entries[&line_key].0).unwrap();
            let LedgerEntryData::Trustline(native) = &mut line.data else {
                panic!("trustline fixture");
            };
            native.flags = 0;
            let valid_line = (xdr(&line).unwrap(), None);
            world.entries.insert(line_key.clone(), valid_line.clone());
            let inner = signed(
                &world,
                &source,
                Operation {
                    source_account: None,
                    body: OperationBody::SetTrustLineFlags(SetTrustLineFlagsOp {
                        trustor,
                        asset,
                        clear_flags: 0,
                        set_flags: 1,
                    }),
                },
                &[&source],
            );
            let envelope = if wrapped {
                wrap(&world, inner, &payer, 1000)
            } else {
                TransactionEnvelope::Tx(inner)
            };
            let wire = xdr(&envelope).unwrap();
            world.entries.insert(line_key.clone(), (vec![0], None));
            let before = snapshot(&world);
            let apply = |world: &mut World| -> R<crate::classic::transaction::Outcome> {
                if batched {
                    let mut result = super::super::batch::apply_priced(
                        world,
                        &[envelope.clone()],
                        [31; 32],
                        1001,
                        None,
                        true,
                        100,
                    )?;
                    assert_eq!(result.outcomes.len(), 1);
                    Ok(result.outcomes.remove(0))
                } else {
                    match &envelope {
                        TransactionEnvelope::Tx(inner) => {
                            crate::classic::transaction::apply_v1_with_events(
                                world,
                                inner.clone(),
                                None,
                                true,
                            )
                        }
                        TransactionEnvelope::TxFeeBump(outer) => {
                            super::super::fee_bump::apply_with_events(
                                world,
                                outer.clone(),
                                None,
                                true,
                            )
                        }
                        _ => panic!("ordinary or wrapped fixture"),
                    }
                }
            };
            assert_eq!(
                apply(&mut world).err().unwrap(),
                read::<LedgerEntry>(&[0]).unwrap_err()
            );
            assert_eq!(
                snapshot(&world),
                before,
                "no partial fee, sequence, flag or event effects"
            );
            assert_eq!(xdr(&envelope).unwrap(), wire);
            world.entries.insert(line_key.clone(), valid_line);
            let outcome = apply(&mut world).unwrap();
            assert!(outcome.included);
            assert!(matches!(
                outcome.result.result,
                TransactionResultResult::TxSuccess(_)
                    | TransactionResultResult::TxFeeBumpInnerSuccess(_)
            ));
            assert_eq!(outcome.result.fee_charged, if wrapped { 200 } else { 100 });
            let restored: LedgerEntry = read(&world.entries[&line_key].0).unwrap();
            let LedgerEntryData::Trustline(restored) = restored.data else {
                panic!("restored trustline");
            };
            assert_eq!(restored.flags, 1);
            assert_eq!(restored.balance, 0);
        }
    }
}

#[test]
fn current_source_corruption_after_fee_collection_does_not_publish_application_effects() {
    for corrupt in [true, false] {
        let (mut world, source, _) = setup();
        let envelope = signed(
            &world,
            &source,
            Operation {
                source_account: None,
                body: OperationBody::SetOptions(Default::default()),
            },
            &[&source],
        );
        let sequence = envelope.tx.seq_num.0;
        let source_id = fixture_signing::account_id(&source);
        let fee = crate::classic::transaction::prepare_fee_v1(&mut world, &envelope, 100).unwrap();
        assert_eq!(
            account(&load_account(&world, &source_id).unwrap())
                .unwrap()
                .balance,
            99_999_900
        );
        if corrupt {
            world
                .entries
                .insert(account_key(&source_id).unwrap(), (vec![0], None));
        }
        let before = snapshot(&world);
        let result =
            crate::classic::transaction::apply_charged_v1(&mut world, envelope, fee, None, true);
        if corrupt {
            assert_eq!(
                result.err().unwrap(),
                read::<LedgerEntry>(&[0]).unwrap_err()
            );
            assert_eq!(
                snapshot(&world),
                before,
                "the owned fee phase publishes no partial body or sequence effects"
            );
        } else {
            let outcome = result.unwrap();
            assert!(outcome.included);
            assert!(matches!(
                outcome.result.result,
                TransactionResultResult::TxSuccess(_)
            ));
            assert_eq!(outcome.result.fee_charged, 100);
            let entry = load_account(&world, &source_id).unwrap();
            assert_eq!(
                account(&entry).unwrap().balance,
                99_999_900,
                "no second fee debit"
            );
            assert_eq!(account(&entry).unwrap().seq_num.0, sequence);
        }
    }
}

#[test]
fn fee_wrapper_hash_failures_keep_the_original_state_and_never_invent_a_result() {
    let (mut world, source, payer) = setup();
    let inner = signed(
        &world,
        &source,
        Operation {
            source_account: None,
            body: OperationBody::SetOptions(Default::default()),
        },
        &[&source],
    );
    let TransactionEnvelope::TxFeeBump(valid) = wrap(&world, inner.clone(), &payer, 1000) else {
        panic!("fee-bump fixture");
    };
    // Exercise the actual bounded XDR encoder: Option and VecM each consume
    // depth, so this small in-memory fixture exceeds the unchanged 500 limit.
    // It is an internal malformed-input control, not an admitted transaction.
    let mut nested = ScVal::Void;
    for _ in 0..256 {
        nested = ScVal::Vec(Some(ScVec(vec![nested].try_into().unwrap())));
    }
    let mut invalid_inner = inner.clone();
    invalid_inner.tx.operations = vec![Operation {
        source_account: None,
        body: OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
            host_function: HostFunction::InvokeContract(InvokeContractArgs {
                contract_address: ScAddress::Contract(ContractId(Hash([3; 32]))),
                function_name: ScSymbol(b"f".to_vec().try_into().unwrap()),
                args: vec![nested].try_into().unwrap(),
            }),
            auth: VecM::default(),
        }),
    }]
    .try_into()
    .unwrap();
    assert!(matches!(
        invalid_inner.to_xdr(DEFAULT_XDR_RW_LIMITS),
        Err(soroban_env_host::xdr::Error::DepthLimitExceeded)
    ));
    let mut invalid = valid.clone();
    invalid.tx.inner_tx = FeeBumpTransactionInnerTx::Tx(invalid_inner.clone());
    let before = snapshot(&world);
    let expected = soroban_env_host::xdr::Error::DepthLimitExceeded.to_string();
    let native_result = TransactionResult {
        fee_charged: 100,
        result: TransactionResultResult::TxSuccess(VecM::default()),
        ext: TransactionResultExt::V0,
    };
    let network = world.config.network.as_slice().try_into().unwrap();
    assert_eq!(
        super::super::fee_bump::nested(network, &invalid_inner, native_result.clone(), 200)
            .unwrap_err(),
        expected
    );
    assert_eq!(
        super::super::fee_bump::preapply_outer(&mut world, &invalid).unwrap_err(),
        expected
    );
    assert_eq!(
        crate::classic::transaction::prepare_fee_bump_inner(&mut world, &invalid, 100)
            .err()
            .unwrap(),
        expected
    );
    assert_eq!(snapshot(&world), before);

    let result = super::super::fee_bump::nested(network, &inner, native_result, 200).unwrap();
    assert!(matches!(
        result.result,
        TransactionResultResult::TxFeeBumpInnerSuccess(_)
    ));
    assert_eq!(result.fee_charged, 200);
    super::super::fee_bump::preapply_outer(&mut world, &valid).unwrap();
    let phase =
        crate::classic::transaction::prepare_fee_bump_inner(&mut world, &valid, 100).unwrap();
    assert_eq!(phase.charged_fee(), 200);
    assert_eq!(
        account(&load_account(&world, &fixture_signing::account_id(&payer)).unwrap())
            .unwrap()
            .balance,
        99_999_800
    );
    assert_eq!(
        account(&load_account(&world, &fixture_signing::account_id(&source)).unwrap())
            .unwrap()
            .balance,
        100_000_000
    );
}

#[test]
fn outer_preauth_cleanup_propagates_sponsorship_corruption_atomically() {
    let (mut world, source, payer) = setup();
    let inner = signed(
        &world,
        &source,
        Operation {
            source_account: None,
            body: OperationBody::SetOptions(Default::default()),
        },
        &[&source],
    );
    let TransactionEnvelope::TxFeeBump(outer) = wrap(&world, inner, &payer, 1000) else {
        panic!("fee-bump fixture");
    };
    let hash = envelope_auth::envelope_hash(
        world.config.network.as_slice().try_into().unwrap(),
        &TransactionEnvelope::TxFeeBump(outer.clone()),
    )
    .unwrap();
    let payer_id = fixture_signing::account_id(&payer);
    let mut entry = load_account(&world, &payer_id).unwrap();
    let native = account_mut(&mut entry).unwrap();
    accounts::prepare_v2(native).unwrap();
    native.signers = vec![Signer {
        key: SignerKey::PreAuthTx(Uint256(hash)),
        weight: 1,
    }]
    .try_into()
    .unwrap();
    native.num_sub_entries = 1;
    let key = account_key(&payer_id).unwrap();
    world
        .entries
        .insert(key.clone(), (xdr(&entry).unwrap(), None));
    let before = snapshot(&world);
    // The account loader rejects the intrinsic shape before signer removal.
    assert_eq!(
        super::super::fee_bump::preapply_outer(&mut world, &outer).unwrap_err(),
        "bad signer sponsorships"
    );
    assert_eq!(snapshot(&world), before);

    accounts::prepare_v2(account_mut(&mut entry).unwrap())
        .unwrap()
        .signer_sponsoring_i_ds = vec![SponsorshipDescriptor(None)].try_into().unwrap();
    world.entries.insert(key, (xdr(&entry).unwrap(), None));
    let changes = super::super::fee_bump::preapply_outer(&mut world, &outer).unwrap();
    assert!(!changes.0.is_empty());
    let after = load_account(&world, &payer_id).unwrap();
    let native = account(&after).unwrap();
    assert!(native.signers.is_empty());
    assert_eq!(native.num_sub_entries, 0);
    assert_eq!(
        native.balance, 100_000_000,
        "cleanup does not collect another fee"
    );
}

#[test]
fn signed_batch_propagates_body_invariant_failure_without_publishing_fee_or_clock_changes() {
    for wrapped in [false, true] {
        let (mut world, source, payer) = setup();
        let source_id = fixture_signing::account_id(&source);
        let mut entry = load_account(&world, &source_id).unwrap();
        let source_account = account_mut(&mut entry).unwrap();
        source_account.balance = i64::MAX;
        accounts::prepare_v1(source_account).liabilities.buying = 500_000_000;
        world.entries.insert(
            account_key(&source_id).unwrap(),
            (xdr(&entry).unwrap(), None),
        );
        let inner = signed(
            &world,
            &source,
            Operation {
                source_account: None,
                body: OperationBody::CreateAccount(CreateAccountOp {
                    destination: id(55),
                    starting_balance: 10_000_000,
                }),
            },
            &[&source],
        );
        let envelope = if wrapped {
            wrap(&world, inner, &payer, 1000)
        } else {
            TransactionEnvelope::Tx(inner)
        };
        let before = snapshot(&world);
        let wire = xdr(&envelope).unwrap();
        assert_eq!(
            super::super::batch::apply_priced(
                &mut world,
                &[envelope.clone()],
                [29; 32],
                1001,
                None,
                true,
                100,
            )
            .err()
            .unwrap(),
            "CreateAccount debit contradicted validated funding capacity"
        );
        assert_eq!(
            snapshot(&world),
            before,
            "an internal body failure publishes no fee debit, sequence, timestamp or destination"
        );
        assert_eq!(
            xdr(&envelope).unwrap(),
            wire,
            "original signed envelope is retained"
        );

        accounts::prepare_v1(account_mut(&mut entry).unwrap())
            .liabilities
            .buying = 0;
        world.entries.insert(
            account_key(&source_id).unwrap(),
            (xdr(&entry).unwrap(), None),
        );
        let applied = super::super::batch::apply_priced(
            &mut world,
            &[envelope],
            [29; 32],
            1001,
            None,
            true,
            100,
        )
        .unwrap();
        assert_eq!(applied.outcomes.len(), 1);
        assert!(applied.outcomes[0].included);
        assert_eq!(
            applied.outcomes[0].result.fee_charged,
            if wrapped { 200 } else { 100 }
        );
        assert_eq!(
            account(&load_account(&world, &id(55)).unwrap())
                .unwrap()
                .balance,
            10_000_000
        );
        assert_eq!(world.config.timestamp, "1001");
    }
}

#[test]
fn selected_component_clock_and_collection_rejections_publish_no_partial_ledger() {
    let (original, source, _) = setup();
    let envelope = signed(
        &original,
        &source,
        Operation {
            source_account: None,
            body: OperationBody::SetOptions(Default::default()),
        },
        &[&source],
    );
    for (case, expected) in [
        (
            0,
            "selected Classic component fee is below the ledger base fee",
        ),
        (1, "ledger close time must advance"),
        (
            2,
            "selected transaction excluded by native queue collection",
        ),
    ] {
        let mut world = original.clone();
        let mut input = envelope.clone();
        if case == 2 {
            input.tx.seq_num =
                SequenceNumber(accounts::starting_sequence(world.config.sequence + 1).unwrap());
            sign_existing(&world, &mut input, &source);
        }
        let before = snapshot(&world);
        let error = super::super::batch::apply_priced(
            &mut world,
            &[TransactionEnvelope::Tx(input)],
            [29; 32],
            if case == 1 { 1000 } else { 1001 },
            None,
            true,
            if case == 0 { 99 } else { 100 },
        )
        .err()
        .unwrap();
        assert_eq!(error, expected);
        assert_eq!(
            snapshot(&world),
            before,
            "no fees, sequence or clock effects"
        );
    }
    let mut invalid_world = original.clone();
    let before = snapshot(&invalid_world);
    assert_eq!(
        super::super::batch::apply_priced(
            &mut invalid_world,
            &[TransactionEnvelope::TxV0(Default::default())],
            [29; 32],
            1001,
            None,
            true,
            100
        )
        .err()
        .unwrap(),
        "invalid native generalized-set envelope"
    );
    assert_eq!(snapshot(&invalid_world), before);
    let mut world = original;
    let applied = super::super::batch::apply_priced(
        &mut world,
        &[TransactionEnvelope::Tx(envelope.clone())],
        [29; 32],
        1001,
        None,
        true,
        100,
    )
    .unwrap();
    assert!(applied.outcomes[0].included);
    assert_eq!(applied.outcomes[0].result.fee_charged, 100);
    assert!(matches!(
        applied.outcomes[0].result.result,
        TransactionResultResult::TxSuccess(_)
    ));
    assert_eq!(world.config.timestamp, "1001");
    let current = load_account(&world, &fixture_signing::account_id(&source)).unwrap();
    assert_eq!(account(&current).unwrap().balance, 99_999_900);
    assert_eq!(account(&current).unwrap().seq_num, envelope.tx.seq_num);
}

#[test]
fn fee_phase_rejects_negative_price_bid_and_corrupt_balance_without_debit() {
    let (original, source, payer) = setup();
    let envelope = signed(
        &original,
        &source,
        Operation {
            source_account: None,
            body: OperationBody::SetOptions(Default::default()),
        },
        &[&source],
    );
    for case in 0..3 {
        let mut world = original.clone();
        if case == 2 {
            let identity = fixture_signing::account_id(&source);
            let mut entry = load_account(&world, &identity).unwrap();
            account_mut(&mut entry).unwrap().balance = -1;
            world.entries.insert(
                account_key(&identity).unwrap(),
                (xdr(&entry).unwrap(), None),
            );
        }
        let before = snapshot(&world);
        let error = if case == 1 {
            let TransactionEnvelope::TxFeeBump(wrapper) =
                wrap(&world, envelope.clone(), &payer, -1)
            else {
                panic!("wrapper")
            };
            super::super::transaction::prepare_fee_bump_inner(&mut world, &wrapper, 100)
                .err()
                .unwrap()
        } else {
            super::super::transaction::prepare_fee_v1(
                &mut world,
                &envelope,
                if case == 0 { -1 } else { 100 },
            )
            .err()
            .unwrap()
        };
        assert_eq!(
            error,
            if case == 2 {
                "invalid fee source balance"
            } else {
                "negative ledger base fee or selected fee bid"
            }
        );
        assert_eq!(snapshot(&world), before);
    }
    let mut world = original;
    let fee = super::super::transaction::prepare_fee_v1(&mut world, &envelope, 100).unwrap();
    assert_eq!(fee.charged_fee(), 100);
    assert_eq!(fee.fee_changes().0.len(), 2);
    let current = load_account(&world, &fixture_signing::account_id(&source)).unwrap();
    assert_eq!(account(&current).unwrap().balance, 99_999_900);
    assert_eq!(
        account(&current).unwrap().seq_num.0 + 1,
        envelope.tx.seq_num.0
    );
}

#[test]
fn retained_ordinary_proof_requires_present_source_extra_signers_and_operation_authority() {
    let (original, source, actor) = setup();
    let base = signed(
        &original,
        &source,
        Operation {
            source_account: None,
            body: OperationBody::SetOptions(Default::default()),
        },
        &[&source],
    );
    assert!(super::super::transaction::proof(&original, &base).unwrap());
    for case in 0..3 {
        let mut world = original.clone();
        let mut input = base.clone();
        match case {
            0 => {
                world
                    .entries
                    .remove(&account_key(&fixture_signing::account_id(&source)).unwrap());
            }
            1 => {
                input.tx.cond = Preconditions::V2(PreconditionsV2 {
                    extra_signers: vec![SignerKey::Ed25519(Uint256(
                        actor.verifying_key().to_bytes(),
                    ))]
                    .try_into()
                    .unwrap(),
                    ..Default::default()
                });
                sign_existing(&world, &mut input, &source);
            }
            _ => {
                input.tx.operations = vec![Operation {
                    source_account: Some(MuxedAccount::Ed25519(Uint256(
                        actor.verifying_key().to_bytes(),
                    ))),
                    body: OperationBody::SetOptions(Default::default()),
                }]
                .try_into()
                .unwrap();
                sign_existing(&world, &mut input, &source);
            }
        }
        let before = snapshot(&world);
        assert!(!super::super::transaction::proof(&world, &input).unwrap());
        assert_eq!(
            snapshot(&world),
            before,
            "proof validation never mutates history state"
        );
        if case != 0 {
            let mut explicit = world.clone();
            explicit.config.envelope_auth = EnvelopeAuthPolicy::Bypass;
            assert!(super::super::transaction::proof(&explicit, &input).unwrap());
            assert!(!super::super::transaction::proof(&world, &input).unwrap());
        }
    }
}

#[test]
fn selected_merge_and_post_fee_auth_failure_preserve_state_when_events_are_disabled() {
    let (original, source, destination) = setup();
    let envelope = signed(
        &original,
        &source,
        Operation {
            source_account: None,
            body: OperationBody::AccountMerge(MuxedAccount::Ed25519(Uint256(
                destination.verifying_key().to_bytes(),
            ))),
        },
        &[&source],
    );
    for invalidate_authority in [false, true] {
        let mut baseline = None;
        for events in [false, true] {
            let mut world = original.clone();
            let fee =
                super::super::transaction::prepare_fee_v1(&mut world, &envelope, 100).unwrap();
            if invalidate_authority {
                let id = fixture_signing::account_id(&source);
                let mut entry = load_account(&world, &id).unwrap();
                account_mut(&mut entry).unwrap().thresholds.0[0] = 0;
                world
                    .entries
                    .insert(account_key(&id).unwrap(), (xdr(&entry).unwrap(), None));
            }
            let outcome = super::super::transaction::apply_charged_v1(
                &mut world,
                envelope.clone(),
                fee,
                None,
                events,
            )
            .unwrap();
            assert!(outcome.included);
            assert_eq!(outcome.result.fee_charged, 100);
            if invalidate_authority {
                assert_eq!(outcome.result.result, TransactionResultResult::TxBadAuth);
                let entry = load_account(&world, &fixture_signing::account_id(&source)).unwrap();
                assert_eq!(account(&entry).unwrap().balance, 99_999_900);
                assert_eq!(account(&entry).unwrap().seq_num, envelope.tx.seq_num);
            } else {
                assert!(matches!(
                    outcome.result.result,
                    TransactionResultResult::TxSuccess(_)
                ));
                assert!(!world
                    .entries
                    .contains_key(&account_key(&fixture_signing::account_id(&source)).unwrap()));
                let entry =
                    load_account(&world, &fixture_signing::account_id(&destination)).unwrap();
                assert_eq!(account(&entry).unwrap().balance, 199_999_900);
            }
            let comparable = (
                snapshot(&world),
                outcome.result.clone(),
                outcome.fee_changes.clone(),
            );
            if let Some(expected) = &baseline {
                assert_eq!(&comparable, expected);
            } else {
                baseline = Some(comparable);
            }
            let TransactionMeta::V4(meta) = outcome.metadata.unwrap() else {
                panic!("V4")
            };
            assert_eq!(meta.events.len(), usize::from(events));
            assert_eq!(meta.operations.len(), usize::from(!invalidate_authority));
            if !invalidate_authority {
                assert_eq!(meta.operations[0].events.len(), usize::from(events));
            }
        }
    }
}

#[test]
fn mixed_selected_set_rejects_shared_payer_overcommit_and_source_aliases_before_any_effect() {
    let (mut world, a, b) = setup();
    let op = || Operation {
        source_account: None,
        body: OperationBody::SetOptions(Default::default()),
    };
    let mut ordinary = signed(&world, &a, op(), &[&a]);
    ordinary.tx.fee = 50_000_000;
    sign_existing(&world, &mut ordinary, &a);
    let inner = signed(&world, &b, op(), &[&b]);
    let wrapped = wrap(&world, inner.clone(), &a, 60_000_000);
    let before = snapshot(&world);
    let error = super::super::batch::apply_envelopes(
        &mut world,
        &[TransactionEnvelope::Tx(ordinary), wrapped],
        [11; 32],
        1001,
        None,
        true,
    )
    .err()
    .unwrap();
    assert!(
        error.contains("aggregate full fee bids"),
        "individually valid bids fail their actual shared sum"
    );
    assert_eq!(snapshot(&world), before);
    let mut alias = inner.clone();
    alias.tx.source_account = MuxedAccount::MuxedEd25519(MuxedAccountMed25519 {
        id: 9,
        ed25519: Uint256(b.verifying_key().to_bytes()),
    });
    assert!(transaction_set::assemble_envelopes(
        &[
            TransactionEnvelope::Tx(alias),
            wrap(&world, inner, &a, 1000)
        ],
        [11; 32],
        100
    )
    .is_err());
    assert_eq!(snapshot(&world), before);
}
#[test]
fn selected_fee_bid_sum_uses_native_saturation_without_inventing_an_overflow_rejection() {
    // Arithmetic-kernel boundary, not evidence that a network can fund MAX XLM.
    let (mut world, a, b) = setup();
    let aid = fixture_signing::account_id(&a);
    add(&mut world, id(3), 100_000_000);
    let mut sponsor = load_account(&world, &id(3)).unwrap();
    accounts::prepare_v2(account_mut(&mut sponsor).unwrap())
        .unwrap()
        .num_sponsoring = 2;
    world
        .entries
        .insert(account_key(&id(3)).unwrap(), (xdr(&sponsor).unwrap(), None));
    let mut owner = load_account(&world, &aid).unwrap();
    account_mut(&mut owner).unwrap().balance = i64::MAX;
    accounts::prepare_v2(account_mut(&mut owner).unwrap())
        .unwrap()
        .num_sponsored = 2;
    owner.ext = LedgerEntryExt::V1(LedgerEntryExtensionV1 {
        ext: LedgerEntryExtensionV1Ext::V0,
        sponsoring_id: SponsorshipDescriptor(Some(id(3))),
    });
    world
        .entries
        .insert(account_key(&aid).unwrap(), (xdr(&owner).unwrap(), None));
    assert_eq!(
        accounting::available_balance(&owner, 5_000_000).unwrap(),
        i64::MAX
    );
    let op = || Operation {
        source_account: None,
        body: OperationBody::SetOptions(Default::default()),
    };
    let mut ordinary = signed(&world, &a, op(), &[&a]);
    ordinary.tx.fee = u32::MAX;
    sign_existing(&world, &mut ordinary, &a);
    let wrapped = wrap(&world, signed(&world, &b, op(), &[&b]), &a, i64::MAX);
    let outcome = super::super::batch::apply_envelopes(
        &mut world,
        &[TransactionEnvelope::Tx(ordinary), wrapped],
        [11; 32],
        1001,
        None,
        true,
    )
    .unwrap();
    assert_eq!(outcome.outcomes.len(), 2);
    assert_eq!(
        account(&load_account(&world, &aid).unwrap())
            .unwrap()
            .balance,
        i64::MAX - 300
    );
}
#[test]
fn selected_wire_is_submission_order_independent_and_normalizes_source_aliases() {
    let (world, a, b) = setup();
    let op = || Operation {
        source_account: None,
        body: OperationBody::SetOptions(Default::default()),
    };
    let first = signed(&world, &a, op(), &[&a]);
    let second = signed(&world, &b, op(), &[&b]);
    let left =
        transaction_set::assemble_selected_classic(&[first.clone(), second.clone()], [19; 32], 100)
            .unwrap();
    let right = transaction_set::assemble_selected_classic(&[second, first.clone()], [19; 32], 100)
        .unwrap();
    assert_eq!(left.wire, right.wire);
    assert_eq!(left.hash, right.hash);
    assert_eq!(
        left.order.iter().map(|i| 1 - i).collect::<Vec<_>>(),
        right.order
    );
    let mut alias = first.clone();
    alias.tx.source_account = MuxedAccount::MuxedEd25519(MuxedAccountMed25519 {
        id: 7,
        ed25519: Uint256(a.verifying_key().to_bytes()),
    });
    assert!(transaction_set::assemble_selected_classic(&[first, alias], [19; 32], 100).is_err());
    assert!(transaction_set::assemble_selected_classic(&[], [19; 32], -1).is_err());
    let empty = transaction_set::assemble_selected_classic(&[], [19; 32], 100).unwrap();
    assert!(empty.order.is_empty());
    assert!(empty.maximum_sequences.is_empty());
}
#[test]
fn fixed_batch_collects_all_fees_before_merge_and_keeps_application_failures() {
    let (mut world, a, b) = setup();
    let aid = fixture_signing::account_id(&a);
    let bid = fixture_signing::account_id(&b);
    let a_tx = signed(
        &world,
        &a,
        Operation {
            source_account: Some(MuxedAccount::Ed25519(Uint256(b.verifying_key().to_bytes()))),
            body: OperationBody::AccountMerge(MuxedAccount::Ed25519(Uint256(
                a.verifying_key().to_bytes(),
            ))),
        },
        &[&a, &b],
    );
    let b_tx = signed(
        &world,
        &b,
        Operation {
            source_account: None,
            body: OperationBody::CreateAccount(CreateAccountOp {
                destination: id(99),
                starting_balance: 10_000_000,
            }),
        },
        &[&b],
    );
    let before = snapshot(&world);
    let mut invalid = b_tx.clone();
    invalid.signatures = VecM::default();
    assert!(super::super::batch::apply_selected(
        &mut world,
        &[a_tx.clone(), invalid],
        [13; 32],
        1001,
        None,
        true
    )
    .is_err());
    assert_eq!(
        snapshot(&world),
        before,
        "invalid selected set publishes no fees or ledger clock"
    );
    let actual =
        super::super::batch::apply_selected(&mut world, &[a_tx, b_tx], [13; 32], 1001, None, true)
            .unwrap();
    let a_first = actual.selected.order[0] == 0;
    assert_eq!(actual.outcomes.len(), 2);
    for result in &actual.outcomes {
        assert!(result.included);
        assert_eq!(result.result.fee_charged, 100);
    }
    assert!(!world.entries.contains_key(&account_key(&bid).unwrap()));
    assert_eq!(
        account(&load_account(&world, &aid).unwrap())
            .unwrap()
            .balance,
        200_000_000 - 200 - if a_first { 0 } else { 10_000_000 }
    );
    let b_result = &actual.outcomes[if a_first { 1 } else { 0 }].result.result;
    assert_eq!(
        matches!(b_result, TransactionResultResult::TxNoAccount),
        a_first
    );
    assert_eq!(
        world.entries.contains_key(&account_key(&id(99)).unwrap()),
        !a_first
    );
    assert_eq!(world.config.sequence, 102);
    assert_eq!(world.config.timestamp, "1001");
}

#[test]
fn original_core_batch_wire_hash_order_all_fee_stages_and_current_state_application_match() {
    let path = std::env::var("COLIBRI_CLASSIC_BATCH_VECTORS").unwrap_or_else(|_| {
        format!(
            "{}/../fixtures/classic-batch-core.json",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    let scenarios = [
        "independent",
        "revoke-master",
        "raise-source-threshold",
        "raise-operation-threshold",
        "remove-ed25519-signer",
        "preauth-threshold",
        "sponsored-preauth-threshold",
        "remove-source",
        "replace-source",
        "merge-source-with-future-selected-sequence",
        "lower-threshold-unused-proof",
        "source-op-to-removed-account",
    ];
    compare_original_sets(&path, &scenarios, false, false);
}

fn compare_original_sets(path: &str, scenarios: &[&str], wrapped: bool, legacy: bool) {
    let data: Value = serde_json::from_str(
        &std::fs::read_to_string(path)
            .expect("original Core canonical batch oracle required; never skip"),
    )
    .unwrap();
    assert_eq!(data["schema"], 1);
    assert_eq!(
        data["coreRevision"],
        "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7"
    );
    assert_eq!(
        data["coreSha256"],
        "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14"
    );
    assert_eq!(data["testingHighLimits"], false);
    assert_eq!(data["classicEventsEnabled"], true);
    let required: std::collections::BTreeSet<_> = scenarios
        .iter()
        .flat_map(|name| (0..16).map(move |seed| format!("{name}-seed-{seed}")))
        .collect();
    assert_eq!(data["casesPerProtocol"], required.len());
    assert_eq!(data["seedsPerScenario"], 16);
    assert_eq!(
        data["caseNames"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_str().unwrap().to_owned())
            .collect::<std::collections::BTreeSet<_>>(),
        required
    );
    if legacy {
        assert_eq!(data["inputMode"], "legacy-v0");
    }
    let rows = data["cases"].as_array().unwrap();
    assert_eq!(rows.len(), required.len() * 2);
    for protocol in [28, 29] {
        assert_eq!(
            rows.iter().filter(|r| r["protocol"] == protocol).count(),
            required.len()
        );
    }
    let mut seen = std::collections::BTreeSet::new();
    let mut directions: BTreeMap<&str, std::collections::BTreeSet<bool>> = BTreeMap::new();
    for row in rows.iter().filter(|r| r["protocol"] == PROFILE.1) {
        let name = row["name"].as_str().unwrap();
        assert!(seen.insert(name.to_owned()));
        let admission: LedgerHeader =
            read(&hex(row["admission"]["headerHex"].as_str().unwrap())).unwrap();
        let closing: LedgerHeader =
            read(&hex(row["closing"]["headerHex"].as_str().unwrap())).unwrap();
        assert_eq!(admission.ledger_version, PROFILE.1);
        assert_eq!(closing.ledger_version, PROFILE.1);
        assert_eq!(closing.ledger_seq, admission.ledger_seq + 1);
        assert_eq!(
            closing.scp_value.close_time.0,
            admission.scp_value.close_time.0 + 1
        );
        let previous: [u8; 32] = hex(row["admission"]["hash"].as_str().unwrap())
            .try_into()
            .unwrap();
        assert_eq!(
            previous,
            <[u8; 32]>::from(Sha256::digest(xdr(&admission).unwrap()))
        );
        assert_eq!(closing.previous_ledger_hash.0, previous);
        let mut world = World::default();
        world.config.sequence = admission.ledger_seq;
        world.config.timestamp = admission.scp_value.close_time.0.to_string();
        world.config.network = hex(row["networkIdHex"].as_str().unwrap());
        assert_eq!(world.config.base_fee, admission.base_fee);
        assert_eq!(row["baseFee"], admission.base_fee);
        assert_eq!(
            row["baseReserve"],
            info(&world.config).unwrap().base_reserve
        );
        for value in row["beforeTransaction"].as_array().unwrap() {
            let key = hex(value["keyHex"].as_str().unwrap());
            let bytes = hex(value["entryHex"].as_str().unwrap());
            validate_entry(&read(&key).unwrap(), &read(&bytes).unwrap(), None).unwrap();
            assert!(world.entries.insert(key, (bytes, None)).is_none());
        }
        let submitted: Vec<TransactionEnvelope> = row["envelopesHex"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| read(&hex(v.as_str().unwrap())).unwrap())
            .collect();
        assert_eq!(
            submitted
                .iter()
                .filter(|e| matches!(e, TransactionEnvelope::TxV0(_)))
                .count(),
            if legacy { 1 } else { 0 },
            "original legacy wire count: {name}"
        );
        let envelopes = submitted
            .iter()
            .map(envelopes::canonical)
            .collect::<Vec<_>>();
        assert!(envelopes.iter().all(|e| matches!(
            e,
            TransactionEnvelope::Tx(_) | TransactionEnvelope::TxFeeBump(_)
        )));
        assert_eq!(
            envelopes
                .iter()
                .filter(|e| matches!(e, TransactionEnvelope::TxFeeBump(_)))
                .count(),
            if wrapped { 1 } else { 0 },
            "original envelope kinds retained: {name}"
        );
        assert_eq!(envelopes.len(), 2);
        let before = snapshot(&world);
        let preview = transaction_set::assemble_envelopes(
            &envelopes,
            previous,
            i64::from(admission.base_fee),
        )
        .unwrap();
        assert_eq!(snapshot(&world), before, "set assembly is pure: {name}");
        assert_eq!(
            xdr(&preview.wire).unwrap(),
            hex(row["transactionSetHex"].as_str().unwrap()),
            "complete original Core wire including component fees and empty parallel phase: {name}"
        );
        let config = serde_json::to_value(&world.config).unwrap();
        let actual = if legacy {
            super::super::batch::apply_submitted(
                &mut world,
                &submitted,
                previous,
                closing.scp_value.close_time.0,
                None,
                true,
            )
        } else {
            super::super::batch::apply_envelopes(
                &mut world,
                &envelopes,
                previous,
                closing.scp_value.close_time.0,
                None,
                true,
            )
        }
        .unwrap();
        let expected_order: Vec<usize> = row["order"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_u64().unwrap().try_into().unwrap())
            .collect();
        assert_eq!(
            actual.selected.order, expected_order,
            "canonical order derived from full signed wire, not forced reference order: {name}"
        );
        assert_eq!(
            actual.selected.hash.to_vec(),
            hex(row["contentsHashHex"].as_str().unwrap())
        );
        assert_eq!(actual.selected.hash, closing.scp_value.tx_set_hash.0);
        directions
            .entry(row["scenario"].as_str().unwrap())
            .or_default()
            .insert(actual.selected.order[0] == row["actorIndex"].as_u64().unwrap() as usize);
        let expected = row["results"].as_array().unwrap();
        assert_eq!(expected.len(), 2);
        assert_eq!(actual.outcomes.len(), 2);
        for (index, outcome) in actual.outcomes.iter().enumerate() {
            let result = &expected[index];
            assert!(outcome.included);
            let native_hash = envelope_auth::envelope_hash(
                world.config.network.as_slice().try_into().unwrap(),
                &envelopes[actual.selected.order[index]],
            )
            .unwrap();
            assert_eq!(
                native_hash.to_vec(),
                hex(result["hashHex"].as_str().unwrap())
            );
            assert_eq!(
                outcome.result,
                read::<TransactionResult>(&hex(result["resultHex"].as_str().unwrap())).unwrap(),
                "every result and charged fee: {name}, {index}"
            );
            super::transaction::assert_metadata(
                outcome.metadata.as_ref().unwrap(),
                &read(&hex(result["metadataHex"].as_str().unwrap())).unwrap(),
                name,
            );
            let fee = LedgerEntryChanges(
                result["feeProcessingHex"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|x| read(&hex(x.as_str().unwrap())).unwrap())
                    .collect::<Vec<_>>()
                    .try_into()
                    .unwrap(),
            );
            assert_eq!(
                super::super::metadata::grouped(&outcome.fee_changes),
                super::super::metadata::grouped(&fee),
                "all fee phases precede body changes: {name}, {index}"
            );
        }
        let after: BTreeMap<_, _> = row["after"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| {
                (
                    hex(x["keyHex"].as_str().unwrap()),
                    (hex(x["entryHex"].as_str().unwrap()), None),
                )
            })
            .collect();
        assert_eq!(after.len(), row["after"].as_array().unwrap().len());
        assert_eq!(
            world.entries, after,
            "every original account/signer/sponsor/sequence/entry field: {name}"
        );
        let mut expected_config = config;
        expected_config["sequence"] = closing.ledger_seq.into();
        expected_config["timestamp"] = closing.scp_value.close_time.0.to_string().into();
        assert_eq!(
            serde_json::to_value(&world.config).unwrap(),
            expected_config,
            "one explicit close and no host cost/counter effects: {name}"
        );
    }
    assert_eq!(seen, required);
    for scenario in scenarios {
        assert_eq!(
            directions[*scenario],
            std::collections::BTreeSet::from([false, true]),
            "both naturally derived orders required: {scenario}"
        );
    }
}

#[test]
fn original_core_fee_bump_batches_match_full_canonical_order_shared_payers_and_phase_interleavings()
{
    let path = std::env::var("COLIBRI_FEE_BUMP_BATCH_VECTORS").unwrap_or_else(|_| {
        format!(
            "{}/../fixtures/fee-bump-batch-core.json",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    let scenarios = [
        "independent-payer",
        "same-inner-payer",
        "shared-actor-payer",
        "revoke-outer-master",
        "revoke-outer-signer",
        "revoke-inner-master",
        "remove-inner-source",
        "replace-inner-source",
        "sponsored-inner-preauth",
        "sponsored-outer-preauth",
        "remove-outer-payer",
        "future-inner-merge-constraint",
    ];
    compare_original_sets(&path, &scenarios, true, false);
}

#[test]
fn original_core_legacy_input_normalization_matches_canonical_hash_proofs_set_and_application() {
    let path = std::env::var("COLIBRI_LEGACY_BATCH_VECTORS").unwrap_or_else(|_| {
        format!(
            "{}/../fixtures/legacy-batch-core.json",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    let scenarios = [
        "independent",
        "revoke-master",
        "raise-source-threshold",
        "raise-operation-threshold",
        "remove-ed25519-signer",
        "preauth-threshold",
        "sponsored-preauth-threshold",
        "remove-source",
        "replace-source",
        "merge-source-with-future-selected-sequence",
        "lower-threshold-unused-proof",
        "source-op-to-removed-account",
    ];
    compare_original_sets(&path, &scenarios, false, true);
}

fn legacy(envelope: &TransactionV1Envelope) -> TransactionEnvelope {
    let MuxedAccount::Ed25519(source) = &envelope.tx.source_account else {
        panic!("legacy source")
    };
    let time_bounds = match &envelope.tx.cond {
        Preconditions::None => None,
        Preconditions::Time(time) => Some(time.clone()),
        Preconditions::V2(_) => panic!("legacy conditions"),
    };
    TransactionEnvelope::TxV0(TransactionV0Envelope {
        tx: TransactionV0 {
            source_account_ed25519: source.clone(),
            fee: envelope.tx.fee,
            seq_num: envelope.tx.seq_num.clone(),
            time_bounds,
            memo: envelope.tx.memo.clone(),
            operations: envelope.tx.operations.clone(),
            ext: TransactionV0Ext::V0,
        },
        signatures: envelope.signatures.clone(),
    })
}
#[test]
fn incoming_legacy_real_proofs_normalize_before_identity_and_do_not_widen_native_set_validity() {
    let (world, a, _) = setup();
    let ordinary = signed(
        &world,
        &a,
        Operation {
            source_account: None,
            body: OperationBody::CreateAccount(CreateAccountOp {
                destination: id(99),
                starting_balance: 10_000_000,
            }),
        },
        &[&a],
    );
    let submitted = legacy(&ordinary);
    assert_eq!(
        envelopes::canonical(&submitted),
        TransactionEnvelope::Tx(ordinary.clone())
    );
    assert!(
        transaction_set::assemble_envelopes(&[submitted.clone()], [17; 32], 100).is_err(),
        "input normalization does not legalize raw v0 inside a native generalized set"
    );
    let before = snapshot(&world);
    let mut modern_world = world.clone();
    let mut legacy_world = world.clone();
    let expected = super::super::batch::apply_envelopes(
        &mut modern_world,
        &[TransactionEnvelope::Tx(ordinary.clone())],
        [17; 32],
        1001,
        None,
        true,
    )
    .unwrap();
    let actual = super::super::batch::apply_submitted(
        &mut legacy_world,
        &[submitted.clone()],
        [17; 32],
        1001,
        None,
        true,
    )
    .unwrap();
    assert_eq!(snapshot(&legacy_world), snapshot(&modern_world));
    assert_eq!(actual.selected.wire, expected.selected.wire);
    assert_eq!(actual.outcomes[0].result, expected.outcomes[0].result);
    assert_eq!(actual.outcomes[0].metadata, expected.outcomes[0].metadata);
    let mut invalid = submitted.clone();
    let TransactionEnvelope::TxV0(v0) = &mut invalid else {
        unreachable!()
    };
    let mut proof = v0.signatures[0].signature.to_vec();
    proof[0] ^= 1;
    let mut signatures = v0.signatures.to_vec();
    signatures[0].signature = proof.try_into().unwrap();
    v0.signatures = signatures.try_into().unwrap();
    let mut candidate = world.clone();
    assert!(super::super::batch::apply_submitted(
        &mut candidate,
        &[invalid],
        [17; 32],
        1001,
        None,
        true
    )
    .is_err());
    assert_eq!(
        snapshot(&candidate),
        before,
        "tampered original proof cannot consume fees/sequence/clock"
    );
    assert!(super::super::batch::apply_submitted(
        &mut candidate,
        &[submitted, TransactionEnvelope::Tx(ordinary)],
        [17; 32],
        1001,
        None,
        true
    )
    .is_err());
    assert_eq!(
        snapshot(&candidate),
        before,
        "normalized v0/v1 source aliases are not independent queue slots"
    );
}
#[test]
fn every_excluded_operation_is_atomic_in_every_position_and_container_before_any_admission_or_fee()
{
    let excluded = vec![
        OperationBody::Payment(Default::default()),
        OperationBody::PathPaymentStrictReceive(Default::default()),
        OperationBody::ManageSellOffer(Default::default()),
        OperationBody::CreatePassiveSellOffer(Default::default()),
        OperationBody::AllowTrust(Default::default()),
        OperationBody::Inflation,
        OperationBody::ManageData(Default::default()),
        OperationBody::BumpSequence(Default::default()),
        OperationBody::ManageBuyOffer(Default::default()),
        OperationBody::PathPaymentStrictSend(Default::default()),
        OperationBody::CreateClaimableBalance(Default::default()),
        OperationBody::ClaimClaimableBalance(Default::default()),
        OperationBody::Clawback(Default::default()),
        OperationBody::ClawbackClaimableBalance(Default::default()),
        OperationBody::LiquidityPoolDeposit(Default::default()),
        OperationBody::LiquidityPoolWithdraw(Default::default()),
    ];
    assert_eq!(excluded.len(), 16);
    for body in excluded {
        for first in [false, true] {
            let (mut world, a, b) = setup();
            let valid = signed(
                &world,
                &a,
                Operation {
                    source_account: None,
                    body: OperationBody::CreateAccount(CreateAccountOp {
                        destination: id(99),
                        starting_balance: 10_000_000,
                    }),
                },
                &[&a],
            );
            let mut bad = signed(
                &world,
                &b,
                Operation {
                    source_account: None,
                    body: body.clone(),
                },
                &[&b],
            );
            let supported = Operation {
                source_account: None,
                body: OperationBody::SetOptions(Default::default()),
            };
            bad.tx.operations = if first {
                vec![bad.tx.operations[0].clone(), supported]
            } else {
                vec![supported, bad.tx.operations[0].clone()]
            }
            .try_into()
            .unwrap();
            sign_existing(&world, &mut bad, &b);
            let containers = [
                TransactionEnvelope::Tx(bad.clone()),
                legacy(&bad),
                wrap(&world, bad.clone(), &a, 1000),
            ];
            for bad in containers {
                let before = snapshot(&world);
                let error = super::super::batch::apply_submitted(
                    &mut world,
                    &[TransactionEnvelope::Tx(valid.clone()), bad.clone()],
                    [13; 32],
                    1001,
                    None,
                    true,
                )
                .err()
                .unwrap();
                assert!(error.contains("UNSUPPORTED_OPERATION"), "{error}");
                assert_eq!(
                    snapshot(&world),
                    before,
                    "excluded body never closes/charges/consumes/applies earlier tx"
                );
                assert!(transactions::parse_envelope(&xdr(&bad).unwrap())
                    .unwrap_err()
                    .contains("UNSUPPORTED_OPERATION"));
            }
            let before = snapshot(&world);
            assert!(
                super::super::transaction::prepare_fee_v1(&mut world, &bad, 100)
                    .err()
                    .unwrap()
                    .contains("UNSUPPORTED_OPERATION")
            );
            assert_eq!(
                snapshot(&world),
                before,
                "explicit fee preparation also enforces capabilities first"
            );
        }
    }
}
