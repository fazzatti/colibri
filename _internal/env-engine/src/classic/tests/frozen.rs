//! Permanent CAP77 phase/proof regressions. Actual Core vector qualification
//! remains separate; these unit inputs are not a public-network transaction.
use super::*;
use ed25519_dalek::{Signer as _, SigningKey};

fn setup() -> (World, SigningKey, SigningKey, TransactionV1Envelope) {
    let source = SigningKey::from_bytes(&[135; 32]);
    let payer = SigningKey::from_bytes(&[136; 32]);
    let mut world = World::default();
    for key in [&source, &payer] {
        add(&mut world, fixture_signing::account_id(key), 100_000_000);
    }
    world.config.sequence += 1;
    let mut inner = TransactionV1Envelope {
        tx: Transaction {
            source_account: MuxedAccount::Ed25519(Uint256(source.verifying_key().to_bytes())),
            seq_num: SequenceNumber((100i64 << 32) + 1),
            fee: 100,
            operations: vec![Operation {
                source_account: None,
                body: OperationBody::SetOptions(Default::default()),
            }]
            .try_into()
            .unwrap(),
            ..Default::default()
        },
        signatures: VecM::default(),
    };
    let message = contents(&world, &TransactionEnvelope::Tx(inner.clone()));
    inner.signatures = vec![signature(&source, message.0)].try_into().unwrap();
    (world, source, payer, inner)
}
fn signature(key: &SigningKey, message: [u8; 32]) -> DecoratedSignature {
    DecoratedSignature {
        hint: SignatureHint(key.verifying_key().to_bytes()[28..].try_into().unwrap()),
        signature: key.sign(&message).to_bytes().to_vec().try_into().unwrap(),
    }
}
fn contents(world: &World, envelope: &TransactionEnvelope) -> Hash {
    Hash(
        envelope_auth::envelope_hash(
            world.config.network.as_slice().try_into().unwrap(),
            envelope,
        )
        .unwrap(),
    )
}
fn configure(world: &mut World, accounts: &[AccountId], bypass: &[Hash]) {
    let mut settings = crate::tests::captured_settings(&World::default());
    settings.extend([
        ConfigSettingEntry::FrozenLedgerKeys(FrozenLedgerKeys {
            keys: accounts
                .iter()
                .map(|id| EncodedLedgerKey(account_key(id).unwrap().try_into().unwrap()))
                .collect::<Vec<_>>()
                .try_into()
                .unwrap(),
        }),
        ConfigSettingEntry::FreezeBypassTxs(FreezeBypassTxs {
            tx_hashes: bypass.to_vec().try_into().unwrap(),
        }),
    ]);
    world.captured = Some(
        network::capture(
            json!({"label":"explicit native CAP77 phase test"}),
            settings.iter().map(|s| xdr(s).unwrap()).collect(),
            None,
            world.config.sequence,
        )
        .unwrap(),
    );
}
fn clock(world: &World) -> super::super::transaction::LedgerContext {
    super::super::transaction::LedgerContext {
        header_sequence: world.config.sequence,
        validation_sequence: world.config.sequence + 1,
        close_time: decimal_u64(&world.config.timestamp).unwrap(),
    }
}
fn ordinary(world: &World, inner: &TransactionV1Envelope) -> TransactionResult {
    let before = snapshot(world);
    let result = super::super::transaction::validate_v1(world, inner, &clock(world), None).unwrap();
    assert_eq!(
        snapshot(world),
        before,
        "CAP77 admission and canonical bypass do not charge/consume/mutate"
    );
    result
}
fn wrapper(
    world: &World,
    inner: TransactionV1Envelope,
    payer: &SigningKey,
) -> FeeBumpTransactionEnvelope {
    let mut outer = FeeBumpTransactionEnvelope {
        tx: FeeBumpTransaction {
            fee_source: MuxedAccount::Ed25519(Uint256(payer.verifying_key().to_bytes())),
            fee: 200,
            inner_tx: FeeBumpTransactionInnerTx::Tx(inner),
            ..Default::default()
        },
        signatures: VecM::default(),
    };
    let hash = contents(world, &TransactionEnvelope::TxFeeBump(outer.clone()));
    outer.signatures = vec![signature(payer, hash.0)].try_into().unwrap();
    outer
}
fn check_wrapper(world: &World, outer: &FeeBumpTransactionEnvelope) -> TransactionResult {
    let before = snapshot(world);
    let result = super::super::fee_bump::validate(world, outer, &clock(world), None).unwrap();
    assert_eq!(snapshot(world), before);
    result
}
#[test]
fn source_freeze_follows_bounds_fee_and_existence_but_precedes_sequence_and_auth() {
    let (mut world, source, _, mut inner) = setup();
    let source = fixture_signing::account_id(&source);
    configure(&mut world, &[source.clone()], &[]);
    assert_eq!(
        ordinary(&world, &inner).result,
        TransactionResultResult::TxFrozenKeyAccessed
    );
    let mut early = inner.clone();
    early.tx.cond = Preconditions::V2(PreconditionsV2 {
        ledger_bounds: Some(LedgerBounds {
            min_ledger: world.config.sequence + 10,
            max_ledger: 0,
        }),
        ..Default::default()
    });
    assert_eq!(
        ordinary(&world, &early).result,
        TransactionResultResult::TxTooEarly
    );
    inner.signatures = VecM::default();
    assert_eq!(
        ordinary(&world, &inner).result,
        TransactionResultResult::TxFrozenKeyAccessed
    );
    inner.tx.seq_num.0 += 1;
    assert_eq!(
        ordinary(&world, &inner).result,
        TransactionResultResult::TxFrozenKeyAccessed
    );
    inner.tx.fee = 99;
    assert_eq!(
        ordinary(&world, &inner).result,
        TransactionResultResult::TxInsufficientFee
    );
    inner.tx.fee = 100;
    world.entries.remove(&account_key(&source).unwrap());
    assert_eq!(
        ordinary(&world, &inner).result,
        TransactionResultResult::TxNoAccount
    );
}
#[test]
fn canonical_freeze_bypass_never_waives_source_signatures_sequence_or_extra_signature_accounting() {
    let (mut world, source, _, inner) = setup();
    let id = fixture_signing::account_id(&source);
    let hash = contents(&world, &TransactionEnvelope::Tx(inner.clone()));
    configure(&mut world, &[id.clone()], &[hash.clone()]);
    assert!(matches!(
        ordinary(&world, &inner).result,
        TransactionResultResult::TxSuccess(_)
    ));
    let mut missing = inner.clone();
    missing.signatures = VecM::default();
    assert_eq!(
        ordinary(&world, &missing).result,
        TransactionResultResult::TxBadAuth
    );
    let mut extra = inner.clone();
    let mut signatures = extra.signatures.to_vec();
    signatures.push(signature(&SigningKey::from_bytes(&[137; 32]), hash.0));
    extra.signatures = signatures.try_into().unwrap();
    assert_eq!(
        ordinary(&world, &extra).result,
        TransactionResultResult::TxBadAuthExtra
    );
    let mut sequence = inner;
    sequence.tx.seq_num.0 += 1;
    let new_hash = contents(&world, &TransactionEnvelope::Tx(sequence.clone()));
    configure(&mut world, &[id], &[new_hash]);
    assert_eq!(
        ordinary(&world, &sequence).result,
        TransactionResultResult::TxBadSeq
    );
}
#[test]
fn actual_outer_hash_bypasses_payer_and_inner_frozen_keys_while_inner_own_hash_does_not() {
    let (mut world, source, payer, inner) = setup();
    let ids = [
        fixture_signing::account_id(&source),
        fixture_signing::account_id(&payer),
    ];
    let outer = wrapper(&world, inner.clone(), &payer);
    let parent_hash = contents(&world, &TransactionEnvelope::TxFeeBump(outer.clone()));
    let inner_hash = contents(&world, &TransactionEnvelope::Tx(inner));
    for frozen in [&ids[..1], &ids[1..], &ids[..]] {
        for (bypass, bypasses) in [
            (vec![], false),
            (vec![parent_hash.clone()], true),
            (vec![inner_hash.clone()], false),
            (vec![parent_hash.clone(), inner_hash.clone()], true),
        ] {
            configure(&mut world, frozen, &bypass);
            let actual = check_wrapper(&world, &outer);
            if !bypasses && frozen.contains(&ids[1]) {
                assert_eq!(actual.result, TransactionResultResult::TxFrozenKeyAccessed);
            } else if !bypasses {
                let TransactionResultResult::TxFeeBumpInnerFailed(pair) = actual.result else {
                    panic!("actual inner frozen keys require outer contents hash")
                };
                assert_eq!(
                    pair.result.result,
                    InnerTransactionResultResult::TxFrozenKeyAccessed
                );
                assert_eq!(pair.result.fee_charged, 0);
            } else {
                assert!(matches!(
                    actual.result,
                    TransactionResultResult::TxFeeBumpInnerSuccess(_)
                ));
            }
            assert_eq!(actual.fee_charged, 200);
        }
    }
}
#[test]
fn payer_freeze_follows_parent_auth_balance_and_rate_but_precedes_unused_signatures() {
    let (mut world, _, payer, inner) = setup();
    let id = fixture_signing::account_id(&payer);
    let outer = wrapper(&world, inner, &payer);
    configure(&mut world, &[id.clone()], &[]);
    assert_eq!(
        check_wrapper(&world, &outer).result,
        TransactionResultResult::TxFrozenKeyAccessed
    );
    let mut fee = outer.clone();
    fee.tx.fee = 199;
    assert_eq!(
        check_wrapper(&world, &fee).result,
        TransactionResultResult::TxInsufficientFee
    );
    let mut missing = outer.clone();
    missing.signatures = VecM::default();
    assert_eq!(
        check_wrapper(&world, &missing).result,
        TransactionResultResult::TxBadAuth
    );
    let mut extra = outer.clone();
    let mut signatures = extra.signatures.to_vec();
    signatures.push(signature(
        &SigningKey::from_bytes(&[137; 32]),
        contents(&world, &TransactionEnvelope::TxFeeBump(outer.clone())).0,
    ));
    extra.signatures = signatures.try_into().unwrap();
    assert_eq!(
        check_wrapper(&world, &extra).result,
        TransactionResultResult::TxFrozenKeyAccessed
    );
    let mut entry = load_account(&world, &id).unwrap();
    account_mut(&mut entry).unwrap().balance = 10_000_000;
    world
        .entries
        .insert(account_key(&id).unwrap(), (xdr(&entry).unwrap(), None));
    assert_eq!(
        check_wrapper(&world, &outer).result,
        TransactionResultResult::TxInsufficientBalance
    );
}

#[test]
fn parent_bypass_binds_signed_inner_bytes_and_neither_allowlist_waives_authentication() {
    let (mut world, source, payer, inner) = setup();
    let ids = [
        fixture_signing::account_id(&source),
        fixture_signing::account_id(&payer),
    ];
    let original = wrapper(&world, inner.clone(), &payer);
    let inner_hash = contents(&world, &TransactionEnvelope::Tx(inner));
    let parent_hash = contents(&world, &TransactionEnvelope::TxFeeBump(original.clone()));
    configure(&mut world, &ids, &[inner_hash.clone(), parent_hash.clone()]);
    let mut no_outer_proof = original.clone();
    no_outer_proof.signatures = VecM::default();
    assert_eq!(
        contents(
            &world,
            &TransactionEnvelope::TxFeeBump(no_outer_proof.clone())
        ),
        parent_hash
    );
    assert_eq!(
        check_wrapper(&world, &no_outer_proof).result,
        TransactionResultResult::TxBadAuth
    );
    let mut no_inner_proof = original;
    let FeeBumpTransactionInnerTx::Tx(inner) = &mut no_inner_proof.tx.inner_tx;
    inner.signatures = VecM::default();
    assert_eq!(
        contents(&world, &TransactionEnvelope::Tx(inner.clone())),
        inner_hash
    );
    let changed_parent = contents(
        &world,
        &TransactionEnvelope::TxFeeBump(no_inner_proof.clone()),
    );
    assert_ne!(
        changed_parent, parent_hash,
        "outer contents include actual signed inner container"
    );
    no_inner_proof.signatures = vec![signature(&payer, changed_parent.0)]
        .try_into()
        .unwrap();
    assert_eq!(
        check_wrapper(&world, &no_inner_proof).result,
        TransactionResultResult::TxFrozenKeyAccessed
    );
    configure(&mut world, &ids, &[inner_hash, changed_parent]);
    let actual = check_wrapper(&world, &no_inner_proof);
    let TransactionResultResult::TxFeeBumpInnerFailed(pair) = actual.result else {
        panic!("allowlist cannot waive inner signature proof")
    };
    assert_eq!(pair.result.result, InnerTransactionResultResult::TxBadAuth);
}

#[test]
fn owned_fee_phase_retains_outer_freeze_hash_through_classic_inner_application() {
    let (mut world, source, payer, inner) = setup();
    let ids = [
        fixture_signing::account_id(&source),
        fixture_signing::account_id(&payer),
    ];
    let outer = wrapper(&world, inner.clone(), &payer);
    let outer_hash = contents(&world, &TransactionEnvelope::TxFeeBump(outer.clone()));
    configure(&mut world, &ids, &[outer_hash]);
    let source_before = account(&load_account(&world, &ids[0]).unwrap())
        .unwrap()
        .clone();
    let payer_before = account(&load_account(&world, &ids[1]).unwrap())
        .unwrap()
        .clone();
    let result = super::super::fee_bump::apply_with_events(&mut world, outer, None, true).unwrap();
    assert!(result.included);
    assert!(matches!(
        result.result.result,
        TransactionResultResult::TxFeeBumpInnerSuccess(_)
    ));
    assert_eq!(result.result.fee_charged, 200);
    let source_after = load_account(&world, &ids[0]).unwrap();
    let payer_after = load_account(&world, &ids[1]).unwrap();
    assert_eq!(
        account(&source_after).unwrap().balance,
        source_before.balance
    );
    assert_eq!(account(&source_after).unwrap().seq_num, inner.tx.seq_num);
    assert_eq!(
        account(&payer_after).unwrap().balance,
        payer_before.balance - 200
    );
    assert_eq!(account(&payer_after).unwrap().seq_num, payer_before.seq_num);
    assert!(result.metadata.is_some());
    // This native transition assertion does not replace actual Core application
    // qualification. Actual Core146 witnesses currently prove admission only.
}
