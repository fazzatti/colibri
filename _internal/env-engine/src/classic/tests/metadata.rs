use super::super::metadata as native;
use super::*;

#[test]
fn mutable_load_metadata_retains_unchanged_values_and_each_keys_original_stream() {
    let mut before = World::default();
    add(&mut before, id(1), 100_000_000);
    let key = account_key(&id(1)).unwrap();
    let entry: LedgerEntry = read(&before.entries[&key].0).unwrap();
    assert!(native::changed_keys(&before, &before).is_empty());
    let changes = native::changes(
        &before,
        &before,
        std::collections::BTreeSet::from([key.clone()]),
    )
    .unwrap();
    assert_eq!(
        changes.0.as_slice(),
        &[
            LedgerEntryChange::State(entry.clone()),
            LedgerEntryChange::Updated(entry.clone())
        ]
    );
    let reordered = LedgerEntryChanges(
        vec![
            LedgerEntryChange::Updated(entry.clone()),
            LedgerEntryChange::State(entry.clone()),
        ]
        .try_into()
        .unwrap(),
    );
    assert_ne!(
        native::grouped(&changes),
        native::grouped(&reordered),
        "comparison must detect reversed per-key phases"
    );
    let empty = World::default();
    let created = native::changes(&empty, &before, native::changed_keys(&empty, &before)).unwrap();
    assert_eq!(
        created.0.as_slice(),
        &[LedgerEntryChange::Created(entry.clone())]
    );
    let removed = native::changes(&before, &empty, native::changed_keys(&before, &empty)).unwrap();
    assert_eq!(
        removed.0.as_slice(),
        &[
            LedgerEntryChange::State(entry),
            LedgerEntryChange::Removed(read(&key).unwrap())
        ]
    );
    assert!(
        native::changes(&empty, &empty, std::collections::BTreeSet::from([key]))
            .unwrap()
            .0
            .is_empty()
    );
}

#[test]
fn transfer_preserves_zero_amount_and_uses_account_address_for_muxed_source() {
    let key = Uint256([1; 32]);
    let plain = MuxedAccount::Ed25519(key.clone());
    let muxed = MuxedAccount::MuxedEd25519(MuxedAccountMed25519 {
        id: u64::MAX,
        ed25519: key,
    });
    let expected = native::transfer([3; 32], &plain, &id(2), 0, &Memo::None).unwrap();
    assert_eq!(
        native::transfer([3; 32], &muxed, &id(2), 0, &Memo::None).unwrap(),
        expected
    );
    let ContractEventBody::V0(body) = expected.body;
    assert_eq!(body.data, ScVal::I128(Int128Parts { hi: 0, lo: 0 }));
    assert_eq!(body.topics.len(), 4);
    assert_ne!(
        native::transfer([4; 32], &plain, &id(2), 0, &Memo::None)
            .unwrap()
            .contract_id,
        expected.contract_id,
        "native SAC domain is network-specific"
    );
    assert!(native::fee([3; 32], &id(1), 0).unwrap().is_none());
    let fee = native::fee([3; 32], &id(1), i64::MAX).unwrap().unwrap();
    assert_eq!(fee.stage, TransactionEventStage::BeforeAllTxs);
    let ContractEventBody::V0(body) = fee.event.body;
    assert_eq!(
        body.data,
        ScVal::I128(Int128Parts {
            hi: 0,
            lo: i64::MAX as u64
        })
    );
}

#[test]
fn twelve_character_asset_event_preserves_code_and_issuer() {
    let issuer = id(21);
    let asset = Asset::CreditAlphanum12(AlphaNum12 {
        asset_code: AssetCode12(*b"ABCDEFGHIJKL"),
        issuer: issuer.clone(),
    });
    let event = native::set_authorized([3; 32], &asset, &id(22), true).unwrap();
    let ContractEventBody::V0(body) = event.body;
    assert_eq!(body.data, ScVal::Bool(true));
    let ScVal::String(value) = &body.topics[2] else {
        panic!("asset string")
    };
    assert_eq!(
        value.0.as_slice(),
        format!("ABCDEFGHIJKL:{issuer}").as_bytes()
    );
}
