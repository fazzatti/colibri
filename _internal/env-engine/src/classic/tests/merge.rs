use super::super::{merge as native, set_options};
use super::*;
fn mux(id: &AccountId) -> MuxedAccount {
    let PublicKey::PublicKeyTypeEd25519(key) = &id.0;
    MuxedAccount::Ed25519(key.clone())
}
fn context() -> native::Context {
    native::Context {
        future_sponsoring: false,
        max_sequence_to_apply: None,
    }
}
fn result(code: AccountMergeResult) -> OperationResult {
    OperationResult::OpInner(OperationResultTr::AccountMerge(code))
}
fn setup() -> World {
    let mut world = World::default();
    for byte in 1..5 {
        add(&mut world, id(byte), 100_000_000);
    }
    world.config.sequence += 1;
    world
}
fn store(world: &mut World, entry: LedgerEntry) {
    world
        .entries
        .insert(xdr(&entry.to_key()).unwrap(), (xdr(&entry).unwrap(), None));
}
#[test]
fn merge_validity_and_native_refusal_precedence_are_atomic() {
    let mut world = setup();
    let before = snapshot(&world);
    assert_eq!(
        native::apply(&mut world, &id(1), &mux(&id(1)), context()).unwrap(),
        result(AccountMergeResult::Malformed)
    );
    assert_eq!(snapshot(&world), before);
    let mut entry = load_account(&world, &id(1)).unwrap();
    account_mut(&mut entry).unwrap().flags = 4;
    account_mut(&mut entry).unwrap().num_sub_entries = 1;
    store(&mut world, entry);
    let before = snapshot(&world);
    assert_eq!(
        native::apply(&mut world, &id(1), &mux(&id(9)), context()).unwrap(),
        result(AccountMergeResult::NoAccount)
    );
    assert_eq!(snapshot(&world), before);
    assert_eq!(
        native::apply(&mut world, &id(1), &mux(&id(2)), context()).unwrap(),
        result(AccountMergeResult::ImmutableSet)
    );
    assert_eq!(snapshot(&world), before);
    let mut entry = load_account(&world, &id(1)).unwrap();
    account_mut(&mut entry).unwrap().flags = 0;
    store(&mut world, entry);
    let before = snapshot(&world);
    assert_eq!(
        native::apply(&mut world, &id(1), &mux(&id(2)), context()).unwrap(),
        result(AccountMergeResult::HasSubEntries)
    );
    assert_eq!(snapshot(&world), before);
}
#[test]
fn merge_sequence_and_explicit_future_set_and_sponsorship_contexts_are_enforced() {
    let mut world = setup();
    let start = accounts::starting_sequence(world.config.sequence).unwrap();
    for sequence in [start, start + 1, i64::MAX] {
        let mut entry = load_account(&world, &id(1)).unwrap();
        account_mut(&mut entry).unwrap().seq_num = SequenceNumber(sequence);
        store(&mut world, entry);
        let before = snapshot(&world);
        assert_eq!(
            native::apply(&mut world, &id(1), &mux(&id(2)), context()).unwrap(),
            result(AccountMergeResult::SeqnumTooFar)
        );
        assert_eq!(snapshot(&world), before);
    }
    let mut entry = load_account(&world, &id(1)).unwrap();
    account_mut(&mut entry).unwrap().seq_num = SequenceNumber(start - 1);
    store(&mut world, entry);
    let before = snapshot(&world);
    for max in [start, start + 1, i64::MAX] {
        assert_eq!(
            native::apply(
                &mut world,
                &id(1),
                &mux(&id(2)),
                native::Context {
                    future_sponsoring: false,
                    max_sequence_to_apply: Some(max)
                }
            )
            .unwrap(),
            result(AccountMergeResult::SeqnumTooFar)
        );
        assert_eq!(snapshot(&world), before);
    }
    assert_eq!(
        native::apply(
            &mut world,
            &id(1),
            &mux(&id(2)),
            native::Context {
                future_sponsoring: true,
                max_sequence_to_apply: Some(start - 1)
            }
        )
        .unwrap(),
        result(AccountMergeResult::IsSponsor)
    );
    assert_eq!(snapshot(&world), before);
    let mut entry = load_account(&world, &id(1)).unwrap();
    accounts::prepare_v2(account_mut(&mut entry).unwrap())
        .unwrap()
        .num_sponsoring = 1;
    store(&mut world, entry);
    let before = snapshot(&world);
    assert_eq!(
        native::apply(&mut world, &id(1), &mux(&id(2)), context()).unwrap(),
        result(AccountMergeResult::IsSponsor)
    );
    assert_eq!(snapshot(&world), before);
}
#[test]
fn merge_releases_all_signers_and_destination_sponsorship_before_publishing_credit() {
    let mut world = setup();
    let keys = [
        SignerKey::Ed25519(Uint256([5; 32])),
        SignerKey::PreAuthTx(Uint256([6; 32])),
        SignerKey::HashX(Uint256([7; 32])),
        SignerKey::Ed25519SignedPayload(SignerKeyEd25519SignedPayload {
            ed25519: Uint256([8; 32]),
            payload: vec![9].try_into().unwrap(),
        }),
    ];
    for key in keys {
        assert_eq!(
            set_options::apply(
                &mut world,
                &id(1),
                &SetOptionsOp {
                    signer: Some(Signer { key, weight: 1 }),
                    ..Default::default()
                },
                Some(&id(2))
            )
            .unwrap(),
            OperationResult::OpInner(OperationResultTr::SetOptions(SetOptionsResult::Success))
        );
    }
    assert_eq!(
        accounting::sponsorship(account(&load_account(&world, &id(2)).unwrap()).unwrap()),
        (4, 0)
    );
    assert_eq!(
        native::apply(&mut world, &id(1), &mux(&id(2)), context()).unwrap(),
        result(AccountMergeResult::Success(100_000_000))
    );
    assert!(!world.entries.contains_key(&account_key(&id(1)).unwrap()));
    let dest = load_account(&world, &id(2)).unwrap();
    assert_eq!(account(&dest).unwrap().balance, 200_000_000);
    assert_eq!(accounting::sponsorship(account(&dest).unwrap()), (0, 0));
}
#[test]
fn merge_destination_refusal_and_broken_sponsor_rollback_signer_cleanup_and_every_account() {
    let mut world = setup();
    assert_eq!(
        set_options::apply(
            &mut world,
            &id(1),
            &SetOptionsOp {
                signer: Some(Signer {
                    key: SignerKey::Ed25519(Uint256([5; 32])),
                    weight: 1
                }),
                ..Default::default()
            },
            Some(&id(2))
        )
        .unwrap(),
        OperationResult::OpInner(OperationResultTr::SetOptions(SetOptionsResult::Success))
    );
    let mut dest = load_account(&world, &id(2)).unwrap();
    account_mut(&mut dest).unwrap().balance = i64::MAX;
    store(&mut world, dest);
    let before = snapshot(&world);
    assert_eq!(
        native::apply(&mut world, &id(1), &mux(&id(2)), context()).unwrap(),
        result(AccountMergeResult::DestFull)
    );
    assert_eq!(
        snapshot(&world),
        before,
        "destination overflow rolls back all removed signers and sponsor counters"
    );
    let mut dest = load_account(&world, &id(2)).unwrap();
    account_mut(&mut dest).unwrap().balance = 100_000_000;
    accounts::prepare_v2(account_mut(&mut dest).unwrap())
        .unwrap()
        .num_sponsoring = 0;
    store(&mut world, dest);
    let before = snapshot(&world);
    assert!(native::apply(&mut world, &id(1), &mux(&id(2)), context())
        .unwrap_err()
        .contains("invalid sponsoring account"));
    assert_eq!(snapshot(&world), before);
}
#[test]
fn merge_removes_sponsored_account_and_preserves_shared_destination_value_and_fields() {
    let mut world = setup();
    let mut source = load_account(&world, &id(1)).unwrap();
    accounts::prepare_v2(account_mut(&mut source).unwrap())
        .unwrap()
        .num_sponsored = 2;
    source.ext = LedgerEntryExt::V1(LedgerEntryExtensionV1 {
        ext: LedgerEntryExtensionV1Ext::V0,
        sponsoring_id: SponsorshipDescriptor(Some(id(2))),
    });
    store(&mut world, source);
    let mut dest = load_account(&world, &id(2)).unwrap();
    accounts::prepare_v2(account_mut(&mut dest).unwrap())
        .unwrap()
        .num_sponsoring = 2;
    account_mut(&mut dest).unwrap().home_domain = String32("same-destination".try_into().unwrap());
    store(&mut world, dest);
    assert_eq!(
        native::apply(&mut world, &id(1), &mux(&id(2)), context()).unwrap(),
        result(AccountMergeResult::Success(100_000_000))
    );
    let dest = load_account(&world, &id(2)).unwrap();
    assert_eq!(account(&dest).unwrap().balance, 200_000_000);
    assert_eq!(accounting::sponsorship(account(&dest).unwrap()), (0, 0));
    assert_eq!(
        account(&dest).unwrap().home_domain,
        String32("same-destination".try_into().unwrap())
    );
}
