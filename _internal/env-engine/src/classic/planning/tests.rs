use super::*;
use ed25519_dalek::{Signer as _, SigningKey};

fn signature(key: &SigningKey, hash: &[u8]) -> DecoratedSignature {
    DecoratedSignature {
        hint: SignatureHint(key.verifying_key().to_bytes()[28..].try_into().unwrap()),
        signature: key.sign(hash).to_bytes().to_vec().try_into().unwrap(),
    }
}
fn snapshot(world: &World) -> Vec<u8> {
    let (meta, blobs) = export(world).unwrap();
    packet(meta, blobs)
}
pub(in crate::classic) fn setup() -> (World, SigningKey, SigningKey) {
    let mut world = World::default();
    let a = SigningKey::from_bytes(&[231; 32]);
    let b = SigningKey::from_bytes(&[233; 32]);
    for key in [&a, &b] {
        let entry = accounts::initialize(
            fixture_signing::account_id(key),
            1_000_000_000,
            world.config.sequence,
            None,
        )
        .unwrap();
        world
            .entries
            .insert(xdr(&entry.to_key()).unwrap(), (xdr(&entry).unwrap(), None));
    }
    world.config.sequence += 1;
    world.config.classic_planning_context = Some(classic_selection::Context {
        ledger_sequence: world.config.sequence,
        previous_hash: [9; 32],
        maximum_operations: 2,
        maximum_bytes: 2 * 1024 * 1024,
        comparison_seed: [7; 8],
    });
    (world, a, b)
}
pub(in crate::classic) fn create(
    world: &World,
    key: &SigningKey,
    destinations: &[u8],
    bid: u32,
) -> TransactionEnvelope {
    let mut envelope = TransactionV1Envelope {
        tx: Transaction {
            source_account: MuxedAccount::Ed25519(Uint256(key.verifying_key().to_bytes())),
            fee: bid,
            seq_num: SequenceNumber((100i64 << 32) + 1),
            operations: destinations
                .iter()
                .map(|&byte| Operation {
                    source_account: None,
                    body: OperationBody::CreateAccount(CreateAccountOp {
                        destination: fixture_signing::account_id(&SigningKey::from_bytes(
                            &[byte; 32],
                        )),
                        starting_balance: 10_000_000,
                    }),
                })
                .collect::<Vec<_>>()
                .try_into()
                .unwrap(),
            ..Default::default()
        },
        signatures: VecM::default(),
    };
    let hash = envelope_auth::envelope_hash(
        world.config.network.as_slice().try_into().unwrap(),
        &TransactionEnvelope::Tx(envelope.clone()),
    )
    .unwrap();
    envelope.signatures = vec![signature(key, &hash)].try_into().unwrap();
    TransactionEnvelope::Tx(envelope)
}
pub(in crate::classic) fn wrap(
    world: &World,
    envelope: TransactionEnvelope,
    key: &SigningKey,
    bid: i64,
) -> TransactionEnvelope {
    let TransactionEnvelope::Tx(inner) = envelope else {
        unreachable!()
    };
    let mut wrapper = FeeBumpTransactionEnvelope {
        tx: FeeBumpTransaction {
            fee_source: MuxedAccount::Ed25519(Uint256(key.verifying_key().to_bytes())),
            fee: bid,
            inner_tx: FeeBumpTransactionInnerTx::Tx(inner),
            ext: FeeBumpTransactionExt::V0,
        },
        signatures: VecM::default(),
    };
    let hash = envelope_auth::envelope_hash(
        world.config.network.as_slice().try_into().unwrap(),
        &TransactionEnvelope::TxFeeBump(wrapper.clone()),
    )
    .unwrap();
    wrapper.signatures = vec![signature(key, &hash)].try_into().unwrap();
    TransactionEnvelope::TxFeeBump(wrapper)
}

#[test]
fn signed_f06_selection_and_batch_charge_competitor_without_mutating_deferred_target() {
    for wrapped in [false, true] {
        let (mut world, a, b) = setup();
        let mut target = create(&world, &a, &[232], 1000);
        if wrapped {
            target = wrap(&world, target, &a, 2000);
        }
        let blocker = create(&world, &b, &[234, 235], 40_000);
        let pending = vec![target.clone(), blocker];
        let before = snapshot(&world);
        let selected = plan(&world, &pending, 1_700_000_005, None, true).unwrap();
        assert_eq!(
            snapshot(&world),
            before,
            "preview must not debit or advance ledger"
        );
        assert_eq!(selected.selected, vec![1]);
        assert_eq!(selected.deferred, vec![0]);
        assert!(selected.rejected.is_empty());
        assert_eq!(selected.selection.base_fee, 20_000);
        let applied = apply(&mut world, selected).unwrap();
        assert_eq!(applied.outcomes.len(), 1);
        assert_eq!(applied.outcomes[0].result.fee_charged, 40_000);
        let payer = account(&load_account(&world, &fixture_signing::account_id(&a)).unwrap())
            .unwrap()
            .clone();
        assert_eq!(payer.balance, 1_000_000_000);
        assert_eq!(payer.seq_num.0, 100i64 << 32);
        assert!(!world.entries.contains_key(
            &account_key(&fixture_signing::account_id(&SigningKey::from_bytes(
                &[232; 32]
            )))
            .unwrap()
        ));
        assert_eq!(
            account(&load_account(&world, &fixture_signing::account_id(&b)).unwrap())
                .unwrap()
                .balance,
            1_000_000_000 - 20_000_000 - 40_000
        );
        assert_eq!(
            world.config.base_fee, 100,
            "component price must not replace configured ledger fee"
        );
        world.config.base_fee = 137;
        world
            .config
            .classic_planning_context
            .as_mut()
            .unwrap()
            .ledger_sequence = world.config.sequence;
        let selected = plan(&world, &[target], 1_700_000_010, None, true).unwrap();
        assert_eq!(selected.selected, vec![0]);
        assert_eq!(selected.selection.base_fee, 137);
        let applied = apply(&mut world, selected).unwrap();
        assert_eq!(
            applied.outcomes[0].result.fee_charged,
            if wrapped { 274 } else { 137 }
        );
        assert!(applied.outcomes[0].included);
    }
}

#[test]
fn fee_bump_capacity_counts_inner_envelope_bytes_and_the_outer_operation() {
    let (mut world, a, _) = setup();
    let target = create(&world, &a, &[232], 1000);
    let native_bytes = xdr(&target).unwrap().len() as u32;
    let wrapped = wrap(&world, target, &a, 2000);
    assert!(xdr(&wrapped).unwrap().len() > native_bytes as usize);
    let context = world.config.classic_planning_context.as_mut().unwrap();
    context.maximum_bytes = native_bytes;
    context.maximum_operations = 2;
    let before = snapshot(&world);
    let selected = plan(&world, &[wrapped.clone()], 1_700_000_005, None, true).unwrap();
    assert_eq!(selected.selected, vec![0]);
    assert!(selected.deferred.is_empty());
    assert_eq!(selected.selection.used_bytes, native_bytes);
    assert_eq!(selected.selection.used_operations, 2);
    assert_eq!(selected.selection.base_fee, 100);
    assert_eq!(snapshot(&world), before);
    world
        .config
        .classic_planning_context
        .as_mut()
        .unwrap()
        .maximum_bytes -= 1;
    let selected = plan(&world, &[wrapped], 1_700_000_005, None, true).unwrap();
    assert!(selected.selected.is_empty());
    assert_eq!(selected.deferred, vec![0]);
    assert_eq!(selected.selection.base_fee, 100);
}

#[test]
fn preview_rejects_changed_state_and_context_before_debit_and_leaves_failed_commit_atomic() {
    let (mut world, a, _) = setup();
    let tx = create(&world, &a, &[232], 1000);
    let selected = plan(&world, &[tx.clone()], 1_700_000_005, None, true).unwrap();
    world.config.base_fee = 137;
    let before = snapshot(&world);
    assert!(apply(&mut world, selected).err().unwrap().contains("stale"));
    assert_eq!(snapshot(&world), before);
    world
        .config
        .classic_planning_context
        .as_mut()
        .unwrap()
        .ledger_sequence -= 1;
    assert!(plan(&world, &[tx.clone()], 1_700_000_005, None, true)
        .err()
        .unwrap()
        .contains("context is stale"));
    world.config.classic_planning_context = None;
    assert!(plan(&world, &[tx], 1_700_000_005, None, true)
        .err()
        .unwrap()
        .contains("context is absent"));
}

#[test]
fn aggregate_full_bids_remove_all_candidates_sharing_an_overcommitted_payer() {
    let (mut world, a, b) = setup();
    // Each bid separately fits; their sum does not. Clearing-price affordability
    // must not rescue either envelope before the capacity auction.
    let first = wrap(&world, create(&world, &a, &[232], 1000), &a, 600_000_000);
    let second = wrap(&world, create(&world, &b, &[234], 1000), &a, 600_000_000);
    world
        .config
        .classic_planning_context
        .as_mut()
        .unwrap()
        .maximum_operations = 4;
    let before = snapshot(&world);
    let selected = plan(&world, &[first, second], 1_700_000_005, None, true).unwrap();
    assert!(selected.selected.is_empty());
    assert_eq!(selected.rejected, vec![0, 1]);
    assert!(selected.deferred.is_empty());
    assert_eq!(selected.selection.base_fee, 100);
    assert_eq!(snapshot(&world), before);
}
