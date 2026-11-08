use super::super::transaction as parent;
use super::*;
use ed25519_dalek::{Signer as _, SigningKey};
fn setup() -> (World, SigningKey, SigningKey, TransactionV1Envelope) {
    let source = SigningKey::from_bytes(&[66; 32]);
    let extra = SigningKey::from_bytes(&[67; 32]);
    let who = fixture_signing::account_id(&source);
    let mut world = World::default();
    add(&mut world, who, 100_000_000);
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
    (world, source, extra, envelope)
}
fn decorate(key: &SigningKey, message: &[u8], hint: [u8; 4]) -> DecoratedSignature {
    DecoratedSignature {
        hint: SignatureHint(hint),
        signature: key.sign(message).to_bytes().to_vec().try_into().unwrap(),
    }
}
fn sign(world: &World, source: &SigningKey, envelope: &mut TransactionV1Envelope) {
    let hash = envelope_auth::envelope_hash(
        world.config.network.as_slice().try_into().unwrap(),
        &TransactionEnvelope::Tx(envelope.clone()),
    )
    .unwrap();
    let public = source.verifying_key().to_bytes();
    envelope.signatures = vec![decorate(source, &hash, public[28..].try_into().unwrap())]
        .try_into()
        .unwrap();
}
fn conditions(envelope: &mut TransactionV1Envelope) -> &mut PreconditionsV2 {
    let Preconditions::V2(v2) = &mut envelope.tx.cond else {
        panic!("V2")
    };
    v2
}
fn push(envelope: &mut TransactionV1Envelope, sig: DecoratedSignature) {
    let mut sigs = envelope.signatures.to_vec();
    sigs.push(sig);
    envelope.signatures = sigs.try_into().unwrap();
}
fn rejected(
    world: &mut World,
    envelope: TransactionV1Envelope,
    local_time: Option<u64>,
    code: TransactionResultResult,
) {
    let before = snapshot(world);
    let outcome = parent::apply_v1(world, envelope, local_time).unwrap();
    assert!(!outcome.included);
    assert_eq!(outcome.result.result, code);
    assert_eq!(outcome.result.fee_charged, 100);
    assert!(outcome.metadata.is_none());
    assert!(outcome.fee_changes.0.is_empty());
    assert_eq!(snapshot(world), before);
}
#[test]
fn all_zero_v2_and_minimum_sequence_jump_use_actual_signed_envelopes_and_consumed_metadata() {
    for minimum in [None, Some(SequenceNumber(100i64 << 32))] {
        let (mut world, source, _, mut envelope) = setup();
        conditions(&mut envelope).min_seq_num = minimum.clone();
        if minimum.is_some() {
            envelope.tx.seq_num.0 += 9;
        }
        let proposed = envelope.tx.seq_num.0;
        sign(&world, &source, &mut envelope);
        let outcome = parent::apply_v1(&mut world, envelope, None).unwrap();
        assert!(outcome.included);
        assert!(matches!(
            outcome.result.result,
            TransactionResultResult::TxSuccess(_)
        ));
        assert_eq!(outcome.result.fee_charged, 100);
        let account = load_account(&world, &fixture_signing::account_id(&source)).unwrap();
        assert_eq!(super::account(&account).unwrap().seq_num.0, proposed);
        assert_eq!(super::account(&account).unwrap().balance, 89_999_900);
        let AccountEntryExt::V1(v1) = &super::account(&account).unwrap().ext else {
            panic!("v1")
        };
        let AccountEntryExtensionV1Ext::V2(v2) = &v1.ext else {
            panic!("v2")
        };
        let AccountEntryExtensionV2Ext::V3(v3) = &v2.ext else {
            panic!("v3")
        };
        assert_eq!(v3.seq_time.0, 1000);
        assert_eq!(v3.seq_ledger, world.config.sequence);
    }
}
#[test]
fn actual_extra_ed25519_hashx_and_payload_proofs_are_required_without_registering_accounts() {
    for kind in [0, 1, 2] {
        let (mut world, source, extra, mut envelope) = setup();
        let public = extra.verifying_key().to_bytes();
        let payload = [5, 6, 7];
        let preimage = vec![8, 9, 10];
        let digest: [u8; 32] = Sha256::digest(&preimage).into();
        let key = match kind {
            0 => SignerKey::Ed25519(Uint256(public)),
            1 => SignerKey::HashX(Uint256(digest)),
            _ => SignerKey::Ed25519SignedPayload(SignerKeyEd25519SignedPayload {
                ed25519: Uint256(public),
                payload: payload.to_vec().try_into().unwrap(),
            }),
        };
        conditions(&mut envelope).extra_signers = vec![key].try_into().unwrap();
        sign(&world, &source, &mut envelope);
        rejected(
            &mut world,
            envelope.clone(),
            None,
            TransactionResultResult::TxBadAuth,
        );
        let signature = match kind {
            0 => {
                let hash = envelope_auth::envelope_hash(
                    world.config.network.as_slice().try_into().unwrap(),
                    &TransactionEnvelope::Tx(envelope.clone()),
                )
                .unwrap();
                decorate(&extra, &hash, public[28..].try_into().unwrap())
            }
            1 => DecoratedSignature {
                hint: SignatureHint(digest[28..].try_into().unwrap()),
                signature: preimage.try_into().unwrap(),
            },
            _ => {
                let tail: [u8; 4] = public[28..].try_into().unwrap();
                decorate(
                    &extra,
                    &payload,
                    [tail[0] ^ 5, tail[1] ^ 6, tail[2] ^ 7, tail[3]],
                )
            }
        };
        push(&mut envelope, signature);
        let outcome = parent::apply_v1(&mut world, envelope, None).unwrap();
        assert!(outcome.included);
        assert!(matches!(
            outcome.result.result,
            TransactionResultResult::TxSuccess(_)
        ));
        assert!(
            !world
                .entries
                .contains_key(&account_key(&fixture_signing::account_id(&extra)).unwrap()),
            "extra signer proof never creates an account"
        );
    }
}
#[test]
fn two_extra_proofs_can_share_source_key_but_duplicate_keys_are_malformed_before_auth_or_fee() {
    let (mut world, source, extra, mut envelope) = setup();
    let public = source.verifying_key().to_bytes();
    let other = extra.verifying_key().to_bytes();
    conditions(&mut envelope).extra_signers = vec![
        SignerKey::Ed25519(Uint256(public)),
        SignerKey::Ed25519(Uint256(other)),
    ]
    .try_into()
    .unwrap();
    sign(&world, &source, &mut envelope);
    rejected(
        &mut world,
        envelope.clone(),
        None,
        TransactionResultResult::TxBadAuth,
    );
    let hash = envelope_auth::envelope_hash(
        world.config.network.as_slice().try_into().unwrap(),
        &TransactionEnvelope::Tx(envelope.clone()),
    )
    .unwrap();
    push(
        &mut envelope,
        decorate(&extra, &hash, other[28..].try_into().unwrap()),
    );
    assert!(matches!(
        parent::apply_v1(&mut world, envelope, None)
            .unwrap()
            .result
            .result,
        TransactionResultResult::TxSuccess(_)
    ));
    let (mut world, _, _, mut malformed) = setup();
    conditions(&mut malformed).extra_signers = vec![SignerKey::Ed25519(Uint256(public)); 2]
        .try_into()
        .unwrap();
    malformed.tx.fee = 0;
    rejected(
        &mut world,
        malformed,
        None,
        TransactionResultResult::TxMalformed,
    );
}
#[test]
fn timeout_bypass_does_not_bypass_v2_ledger_expiry_minimum_sequence_age_gap_or_extra_auth() {
    for case in 0..5 {
        let (mut world, source, extra, mut envelope) = setup();
        conditions(&mut envelope).time_bounds = Some(TimeBounds {
            min_time: TimePoint(u64::MAX),
            max_time: TimePoint(1),
        });
        let code = match case {
            0 => {
                conditions(&mut envelope).ledger_bounds = Some(LedgerBounds {
                    min_ledger: 0,
                    max_ledger: world.config.sequence,
                });
                TransactionResultResult::TxTooLate
            }
            1 => {
                conditions(&mut envelope).min_seq_num = Some(SequenceNumber((100i64 << 32) + 1));
                TransactionResultResult::TxBadSeq
            }
            2 => {
                conditions(&mut envelope).min_seq_age = Duration(1001);
                TransactionResultResult::TxBadMinSeqAgeOrGap
            }
            3 => {
                conditions(&mut envelope).min_seq_ledger_gap = world.config.sequence + 1;
                TransactionResultResult::TxBadMinSeqAgeOrGap
            }
            _ => {
                conditions(&mut envelope).extra_signers = vec![SignerKey::Ed25519(Uint256(
                    extra.verifying_key().to_bytes(),
                ))]
                .try_into()
                .unwrap();
                TransactionResultResult::TxBadAuth
            }
        };
        sign(&world, &source, &mut envelope);
        rejected(&mut world, envelope, Some(u64::MAX), code);
    }
    let (mut world, source, _, mut envelope) = setup();
    world.config.enforce_timeout = true;
    conditions(&mut envelope).time_bounds = Some(TimeBounds {
        min_time: TimePoint(10),
        max_time: TimePoint(20),
    });
    sign(&world, &source, &mut envelope);
    rejected(
        &mut world,
        envelope,
        Some(21),
        TransactionResultResult::TxTooLate,
    );
}
#[test]
fn missing_operation_and_empty_payload_are_native_rejections_and_extra_proofs_cannot_be_unused() {
    let (mut world, source, extra, mut envelope) = setup();
    envelope.tx.operations = Default::default();
    sign(&world, &source, &mut envelope);
    rejected(
        &mut world,
        envelope,
        None,
        TransactionResultResult::TxMissingOperation,
    );
    let (mut world, source, extra2, mut envelope) = setup();
    conditions(&mut envelope).extra_signers = vec![SignerKey::Ed25519SignedPayload(
        SignerKeyEd25519SignedPayload {
            ed25519: Uint256(extra2.verifying_key().to_bytes()),
            payload: Default::default(),
        },
    )]
    .try_into()
    .unwrap();
    sign(&world, &source, &mut envelope);
    rejected(
        &mut world,
        envelope,
        None,
        TransactionResultResult::TxMalformed,
    );
    let (mut world, source, _, mut envelope) = setup();
    sign(&world, &source, &mut envelope);
    let hash = envelope_auth::envelope_hash(
        world.config.network.as_slice().try_into().unwrap(),
        &TransactionEnvelope::Tx(envelope.clone()),
    )
    .unwrap();
    let public = extra.verifying_key().to_bytes();
    push(
        &mut envelope,
        decorate(&extra, &hash, public[28..].try_into().unwrap()),
    );
    rejected(
        &mut world,
        envelope,
        None,
        TransactionResultResult::TxBadAuthExtra,
    );
}
