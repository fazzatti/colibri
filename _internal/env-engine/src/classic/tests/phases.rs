use super::super::{set_options, transaction as parent};
use super::*;
use ed25519_dalek::{Signer as _, SigningKey};
fn setup() -> (World, SigningKey, TransactionV1Envelope) {
    let source = SigningKey::from_bytes(&[69; 32]);
    let who = fixture_signing::account_id(&source);
    let mut world = World::default();
    add(&mut world, who, 100_000_000);
    add(&mut world, id(3), 100_000_000);
    world.config.sequence += 1;
    world.config.timestamp = "1000".into();
    let envelope = TransactionV1Envelope {
        tx: Transaction {
            source_account: MuxedAccount::Ed25519(Uint256(source.verifying_key().to_bytes())),
            fee: 100,
            seq_num: SequenceNumber((100i64 << 32) + 1),
            cond: Preconditions::V2(Default::default()),
            operations: vec![Operation {
                source_account: None,
                body: OperationBody::CreateAccount(CreateAccountOp {
                    destination: id(55),
                    starting_balance: 10_000_000,
                }),
            }]
            .try_into()
            .unwrap(),
            ..Default::default()
        },
        signatures: Default::default(),
    };
    (world, source, envelope)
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
fn v2(envelope: &mut TransactionV1Envelope) -> &mut PreconditionsV2 {
    let Preconditions::V2(v2) = &mut envelope.tx.cond else {
        panic!("V2")
    };
    v2
}
fn store(world: &mut World, entry: LedgerEntry) {
    world
        .entries
        .insert(xdr(&entry.to_key()).unwrap(), (xdr(&entry).unwrap(), None));
}
fn preauth(world: &mut World, source: &SigningKey, envelope: &TransactionV1Envelope) {
    let hash = envelope_auth::envelope_hash(
        world.config.network.as_slice().try_into().unwrap(),
        &TransactionEnvelope::Tx(envelope.clone()),
    )
    .unwrap();
    assert_eq!(
        set_options::apply(
            world,
            &fixture_signing::account_id(source),
            &SetOptionsOp {
                signer: Some(Signer {
                    key: SignerKey::PreAuthTx(Uint256(hash)),
                    weight: 1
                }),
                ..Default::default()
            },
            Some(&id(3))
        )
        .unwrap(),
        OperationResult::OpInner(OperationResultTr::SetOptions(SetOptionsResult::Success))
    );
}
fn accepted(result: &TransactionResult) -> bool {
    matches!(result.result, TransactionResultResult::TxSuccess(_))
}
fn assert_failure(outcome: &parent::Outcome, code: TransactionResultResult, fee: i64) {
    assert!(outcome.included);
    assert_eq!(outcome.result.result, code);
    assert_eq!(outcome.result.fee_charged, fee);
    let TransactionMeta::V4(meta) = outcome.metadata.as_ref().unwrap() else {
        panic!("V4")
    };
    assert!(meta.operations.is_empty());
    assert_eq!(meta.events.len(), usize::from(fee != 0));
    assert!(!outcome.fee_changes.0.is_empty());
}
#[test]
fn pure_admission_uses_exact_header_time_and_next_validation_sequence_without_any_state_effect() {
    let (world, source, mut envelope) = setup();
    v2(&mut envelope).ledger_bounds = Some(LedgerBounds {
        min_ledger: 101,
        max_ledger: 102,
    });
    v2(&mut envelope).min_seq_age = Duration(996);
    sign(&world, &source, &mut envelope);
    let before = snapshot(&world);
    let admission = parent::validate_v1(
        &world,
        &envelope,
        &parent::LedgerContext {
            header_sequence: 100,
            validation_sequence: 101,
            close_time: 995,
        },
        None,
    )
    .unwrap();
    assert_eq!(
        admission.result,
        TransactionResultResult::TxBadMinSeqAgeOrGap
    );
    assert_eq!(admission.fee_charged, 100);
    assert!(accepted(
        &parent::validate_v1(
            &world,
            &envelope,
            &parent::LedgerContext {
                header_sequence: 100,
                validation_sequence: 101,
                close_time: 996
            },
            None
        )
        .unwrap()
    ));
    assert_eq!(
        parent::validate_v1(
            &world,
            &envelope,
            &parent::LedgerContext {
                header_sequence: 100,
                validation_sequence: 100,
                close_time: 996
            },
            None
        )
        .unwrap()
        .result,
        TransactionResultResult::TxTooEarly
    );
    assert_eq!(snapshot(&world), before);
}
#[test]
fn application_starting_sequence_failure_retains_fee_and_matching_signer_cleanup_without_consuming_sequence(
) {
    let (mut world, source, mut envelope) = setup();
    v2(&mut envelope).min_seq_num = Some(SequenceNumber(0));
    envelope.tx.seq_num = SequenceNumber(101i64 << 32);
    preauth(&mut world, &source, &envelope);
    // Matching preauth supplies native proof. Adding an otherwise unused master
    // signature would correctly fail; this is not an authorization bypass.
    let before = snapshot(&world);
    assert!(accepted(
        &parent::validate_v1(
            &world,
            &envelope,
            &parent::LedgerContext {
                header_sequence: 100,
                validation_sequence: 101,
                close_time: 999
            },
            None
        )
        .unwrap()
    ));
    assert_eq!(snapshot(&world), before);
    let fee = parent::prepare_fee_v1(&mut world, &envelope, 100).unwrap();
    let outcome = parent::apply_charged_v1(&mut world, envelope, fee, None, true).unwrap();
    assert_failure(&outcome, TransactionResultResult::TxBadSeq, 100);
    let native = load_account(&world, &fixture_signing::account_id(&source)).unwrap();
    assert_eq!(account(&native).unwrap().balance, 99_999_900);
    assert_eq!(account(&native).unwrap().seq_num.0, 100i64 << 32);
    assert!(account(&native).unwrap().signers.is_empty());
    assert_eq!(account(&native).unwrap().num_sub_entries, 0);
    assert_eq!(
        accounting::sponsorship(account(&load_account(&world, &id(3)).unwrap()).unwrap()),
        (0, 0)
    );
    assert!(!world.entries.contains_key(&account_key(&id(55)).unwrap()));
}
#[test]
fn changed_source_age_and_auth_after_admission_are_rechecked_with_native_sequence_and_cleanup_phases(
) {
    for case in [0, 1] {
        let (mut world, source, mut envelope) = setup();
        if case == 0 {
            v2(&mut envelope).min_seq_age = Duration(6);
            preauth(&mut world, &source, &envelope);
        } else {
            sign(&world, &source, &mut envelope);
        }
        assert!(accepted(
            &parent::validate_v1(
                &world,
                &envelope,
                &parent::LedgerContext {
                    header_sequence: 100,
                    validation_sequence: 101,
                    close_time: 999
                },
                None
            )
            .unwrap()
        ));
        let fee = parent::prepare_fee_v1(&mut world, &envelope, 100).unwrap();
        let identity = fixture_signing::account_id(&source);
        let mut entry = load_account(&world, &identity).unwrap();
        if case == 0 {
            let v3 = accounts::prepare_v3(account_mut(&mut entry).unwrap()).unwrap();
            v3.seq_time = TimePoint(995);
            v3.seq_ledger = 100;
        } else {
            account_mut(&mut entry).unwrap().thresholds.0[0] = 0;
        }
        store(&mut world, entry);
        let outcome =
            parent::apply_charged_v1(&mut world, envelope.clone(), fee, None, true).unwrap();
        assert_failure(
            &outcome,
            if case == 0 {
                TransactionResultResult::TxBadMinSeqAgeOrGap
            } else {
                TransactionResultResult::TxBadAuth
            },
            100,
        );
        let entry = load_account(&world, &identity).unwrap();
        assert_eq!(account(&entry).unwrap().seq_num, envelope.tx.seq_num);
        assert_eq!(account(&entry).unwrap().balance, 99_999_900);
        assert!(account(&entry).unwrap().signers.is_empty());
        assert!(!world.entries.contains_key(&account_key(&id(55)).unwrap()));
    }
}
#[test]
fn native_fee_phase_caps_at_balance_and_application_checks_current_reserve_without_a_second_debit()
{
    for (balance, charged) in [(100_000_000, 100), (10_000_000, 100), (99, 99), (0, 0)] {
        let (mut world, source, mut envelope) = setup();
        sign(&world, &source, &mut envelope);
        let identity = fixture_signing::account_id(&source);
        let mut entry = load_account(&world, &identity).unwrap();
        account_mut(&mut entry).unwrap().balance = balance;
        store(&mut world, entry);
        let fee = parent::prepare_fee_v1(&mut world, &envelope, 100).unwrap();
        assert_eq!(
            account(&load_account(&world, &identity).unwrap())
                .unwrap()
                .balance,
            balance - charged
        );
        let outcome = parent::apply_charged_v1(&mut world, envelope, fee, None, true).unwrap();
        assert_eq!(outcome.result.fee_charged, charged);
        if balance < 10_000_100 {
            assert_failure(
                &outcome,
                TransactionResultResult::TxInsufficientBalance,
                charged,
            );
            assert_eq!(
                account(&load_account(&world, &identity).unwrap())
                    .unwrap()
                    .balance,
                balance - charged
            );
        } else {
            assert!(accepted(&outcome.result));
            assert_eq!(
                account(&load_account(&world, &identity).unwrap())
                    .unwrap()
                    .balance,
                balance - charged - 10_000_000
            );
        }
    }
}
#[test]
fn owned_fee_phase_binds_exact_signed_wire_and_closing_clock_and_saturates_selected_base_fee() {
    for change in 0..8 {
        let (mut world, source, mut envelope) = setup();
        sign(&world, &source, &mut envelope);
        let fee = parent::prepare_fee_v1(&mut world, &envelope, 100).unwrap();
        match change {
            0 => envelope.signatures = Default::default(),
            1 => world.config.sequence += 1,
            2 => world.config.timestamp = "1001".into(),
            3 => world.config.network[0] ^= 1,
            4 => world.config.base_fee += 1,
            5 => world.config.protocol += 1,
            6 => world.config.enforce_timeout = !world.config.enforce_timeout,
            _ => world.config.envelope_auth = EnvelopeAuthPolicy::Bypass,
        }
        let before = snapshot(&world);
        assert!(
            parent::apply_charged_v1(&mut world, envelope, fee, None, true)
                .unwrap_err()
                .contains("fee phase does not match")
        );
        assert_eq!(snapshot(&world), before);
    }
    let (mut world, source, mut envelope) = setup();
    envelope.tx.fee = 777;
    sign(&world, &source, &mut envelope);
    let fee = parent::prepare_fee_v1(&mut world, &envelope, i64::MAX).unwrap();
    let outcome = parent::apply_charged_v1(&mut world, envelope, fee, None, true).unwrap();
    assert_eq!(outcome.result.fee_charged, 777);
    assert!(accepted(&outcome.result));
}
#[test]
fn preapplication_checks_every_operation_proof_before_cleanup() {
    let (mut world, source, mut envelope) = setup();
    let missing_a = SigningKey::from_bytes(&[70; 32]);
    let missing_b = SigningKey::from_bytes(&[71; 32]);
    envelope.tx.operations = [missing_a, missing_b]
        .into_iter()
        .enumerate()
        .map(|(n, key)| Operation {
            source_account: Some(MuxedAccount::Ed25519(Uint256(
                key.verifying_key().to_bytes(),
            ))),
            body: OperationBody::CreateAccount(CreateAccountOp {
                destination: id(56 + n as u8),
                starting_balance: 10_000_000,
            }),
        })
        .collect::<Vec<_>>()
        .try_into()
        .unwrap();
    envelope.tx.fee = 200;
    sign(&world, &source, &mut envelope);
    let fee = parent::prepare_fee_v1(&mut world, &envelope, 100).unwrap();
    let outcome = parent::apply_charged_v1(&mut world, envelope, fee, None, true).unwrap();
    assert_failure(
        &outcome,
        TransactionResultResult::TxFailed(
            vec![OperationResult::OpBadAuth, OperationResult::OpBadAuth]
                .try_into()
                .unwrap(),
        ),
        200,
    );
}

#[test]
fn lowering_thresholds_after_admission_can_make_an_original_signature_unused_at_application() {
    let (mut world, source, mut envelope) = setup();
    let extra = SigningKey::from_bytes(&[72; 32]);
    let identity = fixture_signing::account_id(&source);
    assert_eq!(
        set_options::apply(
            &mut world,
            &identity,
            &SetOptionsOp {
                low_threshold: Some(2),
                med_threshold: Some(2),
                signer: Some(Signer {
                    key: SignerKey::Ed25519(Uint256(extra.verifying_key().to_bytes())),
                    weight: 1
                }),
                ..Default::default()
            },
            None
        )
        .unwrap(),
        OperationResult::OpInner(OperationResultTr::SetOptions(SetOptionsResult::Success))
    );
    sign(&world, &source, &mut envelope);
    let hash = envelope_auth::envelope_hash(
        world.config.network.as_slice().try_into().unwrap(),
        &TransactionEnvelope::Tx(envelope.clone()),
    )
    .unwrap();
    let public = extra.verifying_key().to_bytes();
    let mut signatures = envelope.signatures.to_vec();
    signatures.push(DecoratedSignature {
        hint: SignatureHint(public[28..].try_into().unwrap()),
        signature: extra.sign(&hash).to_bytes().to_vec().try_into().unwrap(),
    });
    envelope.signatures = signatures.try_into().unwrap();
    assert!(accepted(
        &parent::validate_v1(
            &world,
            &envelope,
            &parent::LedgerContext::application(&world).unwrap(),
            None
        )
        .unwrap()
    ));
    let fee = parent::prepare_fee_v1(&mut world, &envelope, 100).unwrap();
    let mut entry = load_account(&world, &identity).unwrap();
    account_mut(&mut entry).unwrap().thresholds.0[1] = 1;
    account_mut(&mut entry).unwrap().thresholds.0[2] = 1;
    store(&mut world, entry);
    let outcome = parent::apply_charged_v1(&mut world, envelope.clone(), fee, None, true).unwrap();
    assert_failure(&outcome, TransactionResultResult::TxBadAuthExtra, 100);
    let entry = load_account(&world, &identity).unwrap();
    assert_eq!(account(&entry).unwrap().seq_num, envelope.tx.seq_num);
    assert_eq!(account(&entry).unwrap().signers.len(), 1);
    assert!(!world.entries.contains_key(&account_key(&id(55)).unwrap()));
}

#[test]
fn a_fee_source_removed_between_ledger_phases_is_not_resurrected_by_its_prepared_fee_entry() {
    let (mut world, source, mut envelope) = setup();
    sign(&world, &source, &mut envelope);
    let identity = fixture_signing::account_id(&source);
    let fee = parent::prepare_fee_v1(&mut world, &envelope, 100).unwrap();
    world.entries.remove(&account_key(&identity).unwrap());
    let before = world.entries.clone();
    let outcome = parent::apply_charged_v1(&mut world, envelope, fee, None, true).unwrap();
    assert_failure(&outcome, TransactionResultResult::TxNoAccount, 100);
    assert_eq!(world.entries, before);
    assert!(!world.entries.contains_key(&account_key(&identity).unwrap()));
    let TransactionMeta::V4(meta) = outcome.metadata.unwrap() else {
        panic!("V4")
    };
    assert!(meta.tx_changes_before.0.is_empty());
}

#[test]
fn ordinary_fee_and_application_phases_do_not_depend_on_soroban_costs_or_budgets() {
    let (mut world, source, mut envelope) = setup();
    world.config.cpu_limit = 0;
    world.config.memory_limit = 0;
    world.config.instruction_price = -1;
    world.config.rent_price = -1;
    world.config.event_price = i64::MAX;
    world.config.write_price = i64::MAX;
    let counter = world.config.counter;
    sign(&world, &source, &mut envelope);
    let outcome = parent::apply_v1_with_events(&mut world, envelope, None, true).unwrap();
    assert!(accepted(&outcome.result));
    assert_eq!(outcome.result.fee_charged, 100);
    assert_eq!(world.config.counter, counter);
    assert_eq!(world.config.cpu_limit, 0);
    let TransactionMeta::V4(meta) = outcome.metadata.unwrap() else {
        panic!("V4")
    };
    assert!(meta.soroban_meta.is_none());
}
