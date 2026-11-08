use super::super::{entries, trust_flags as native, trust_flags_cleanup as cleanup};
use super::*;
fn credit(issuer: AccountId, code: &[u8; 4]) -> Asset {
    Asset::CreditAlphanum4(AlphaNum4 {
        asset_code: AssetCode4(*code),
        issuer,
    })
}
fn token() -> Asset {
    credit(id(2), b"FIFO")
}
fn setup() -> World {
    let mut world = World::default();
    for byte in 1..=5 {
        add(&mut world, id(byte), 1_000_000_000);
    }
    let mut issuer = load_account(&world, &id(2)).unwrap();
    account_mut(&mut issuer).unwrap().flags = 2;
    store(&mut world, issuer);
    world.config.sequence += 1;
    world
}
fn store(world: &mut World, entry: LedgerEntry) {
    world
        .entries
        .insert(xdr(&entry.to_key()).unwrap(), (xdr(&entry).unwrap(), None));
}
fn read_entry(world: &World, key: &[u8]) -> LedgerEntry {
    read(&world.entries[key].0).unwrap()
}
fn change(asset: &Asset) -> ChangeTrustAsset {
    match asset {
        Asset::CreditAlphanum4(a) => ChangeTrustAsset::CreditAlphanum4(a.clone()),
        Asset::CreditAlphanum12(a) => ChangeTrustAsset::CreditAlphanum12(a.clone()),
        _ => panic!("credit"),
    }
}
fn line(world: &mut World, who: &AccountId, asset: &Asset) {
    assert_eq!(
        change_trust::apply(
            world,
            who,
            &ChangeTrustOp {
                line: change(asset),
                limit: i64::MAX
            },
            None
        )
        .unwrap(),
        OperationResult::OpInner(OperationResultTr::ChangeTrust(ChangeTrustResult::Success))
    );
}
fn set_line(world: &mut World, asset: &Asset, flags: u32, balance: i64, buying: i64, selling: i64) {
    let mut entry = read_entry(world, &native::key(&id(1), asset).unwrap());
    let LedgerEntryData::Trustline(native) = &mut entry.data else {
        panic!("line")
    };
    native.flags = flags;
    native.balance = balance;
    if buying != 0 || selling != 0 {
        native.ext = TrustLineEntryExt::V1(TrustLineEntryV1 {
            liabilities: Liabilities { buying, selling },
            ext: TrustLineEntryV1Ext::V0,
        });
    }
    store(world, entry);
}
fn operation(clear_flags: u32, set_flags: u32) -> SetTrustLineFlagsOp {
    SetTrustLineFlagsOp {
        trustor: id(1),
        asset: token(),
        clear_flags,
        set_flags,
    }
}
fn apply(world: &mut World, op: &SetTrustLineFlagsOp) -> R<native::Outcome> {
    native::apply(
        world,
        &id(2),
        op,
        &native::Context {
            source: &id(4),
            sequence: SequenceNumber((100i64 << 32) + 7),
            index: 2,
            sponsors: &Default::default(),
        },
    )
}
fn result(code: SetTrustLineFlagsResult) -> OperationResult {
    OperationResult::OpInner(OperationResultTr::SetTrustLineFlags(code))
}
fn counts(world: &World, who: &AccountId) -> (u32, u32) {
    accounting::sponsorship(account(&load_account(world, who).unwrap()).unwrap())
}

#[test]
fn flag_validity_rejects_native_wrong_issuer_self_overlap_and_bad_masks_without_effects() {
    let mut world = setup();
    let before = snapshot(&world);
    let mut bad = vec![];
    for (clear, set) in [
        (1, 1),
        (2, 2),
        (0, 3),
        (0, 4),
        (0, 8),
        (8, 0),
        (u32::MAX, 0),
        (0, u32::MAX),
    ] {
        bad.push(operation(clear, set));
    }
    bad.push(SetTrustLineFlagsOp {
        asset: Asset::Native,
        ..operation(0, 1)
    });
    bad.push(SetTrustLineFlagsOp {
        asset: credit(id(3), b"FIFO"),
        ..operation(0, 1)
    });
    bad.push(SetTrustLineFlagsOp {
        trustor: id(2),
        ..operation(0, 1)
    });
    bad.push(SetTrustLineFlagsOp {
        asset: credit(id(2), b"F\0FO"),
        ..operation(0, 1)
    });
    for op in bad {
        let actual = apply(&mut world, &op).unwrap();
        assert_eq!(actual.result, result(SetTrustLineFlagsResult::Malformed));
        assert!(actual.events.is_empty());
        assert_eq!(snapshot(&world), before);
    }
}

#[test]
fn issuer_permission_precedes_existence_and_resulting_auth_state_and_does_not_require_auth_required(
) {
    let mut world = setup();
    let mut issuer = load_account(&world, &id(2)).unwrap();
    account_mut(&mut issuer).unwrap().flags = 0;
    store(&mut world, issuer);
    let before = snapshot(&world);
    assert_eq!(
        apply(&mut world, &operation(1, 2)).unwrap().result,
        result(SetTrustLineFlagsResult::CantRevoke)
    );
    assert_eq!(snapshot(&world), before);
    assert_eq!(
        apply(&mut world, &operation(2, 1)).unwrap().result,
        result(SetTrustLineFlagsResult::NoTrustLine)
    );
    line(&mut world, &id(1), &token());
    // Clearing an absent auth bit is still an explicit native revocation request.
    assert_eq!(
        apply(&mut world, &operation(2, 0)).unwrap().result,
        result(SetTrustLineFlagsResult::CantRevoke)
    );
    assert_eq!(
        apply(&mut world, &operation(0, 2)).unwrap().result,
        result(SetTrustLineFlagsResult::InvalidState)
    );
    assert_eq!(
        apply(&mut world, &operation(4, 0)).unwrap().result,
        result(SetTrustLineFlagsResult::Success)
    );
    set_line(&mut world, &token(), 2, 0, 0, 0);
    assert_eq!(
        apply(&mut world, &operation(2, 1)).unwrap().result,
        result(SetTrustLineFlagsResult::Success)
    );
}

#[test]
fn all_legal_auth_transitions_preserve_balance_extensions_and_emit_set_authorized_even_on_noop() {
    for old in [0, 1, 2] {
        for new in [0, 1, 2] {
            let mut world = setup();
            line(&mut world, &id(1), &token());
            set_line(&mut world, &token(), old | 4, 99, 0, 0);
            let actual = apply(&mut world, &operation(old & !new, new & !old)).unwrap();
            assert_eq!(actual.result, result(SetTrustLineFlagsResult::Success));
            assert_eq!(actual.events.len(), 1);
            let entry = read_entry(&world, &native::key(&id(1), &token()).unwrap());
            let LedgerEntryData::Trustline(line) = entry.data else {
                panic!("line")
            };
            assert_eq!(line.flags, new | 4);
            assert_eq!(line.balance, 99);
            assert_eq!(line.limit, i64::MAX);
            let ContractEventBody::V0(body) = &actual.events[0].body;
            assert_eq!(body.data, ScVal::Bool(new == 1));
            assert_eq!(body.topics.len(), 3);
            let ScVal::String(ScString(name)) = &body.topics[2] else {
                panic!("SEP11 string")
            };
            assert_eq!(name.as_slice(), format!("FIFO:{}", id(2)).as_bytes());
        }
    }
}
fn offer_world() -> (World, Vec<u8>, Vec<u8>, Vec<u8>) {
    let mut world = setup();
    let sponsor = id(3);
    line(&mut world, &id(1), &token());
    let other = credit(id(4), b"OTHR");
    line(&mut world, &id(1), &other);
    set_line(&mut world, &token(), 1, 100, 15, 9);
    set_line(&mut world, &other, 1, 100, 0, 7);
    let mut account_entry = load_account(&world, &id(1)).unwrap();
    accounts::prepare_v1(account_mut(&mut account_entry).unwrap()).liabilities = Liabilities {
        buying: 13,
        selling: 10,
    };
    store(&mut world, account_entry);
    let mut keys = vec![];
    for (id_number, selling, buying, amount, price) in [
        (1, Asset::Native, token(), 10, Price { n: 3, d: 2 }),
        (2, token(), Asset::Native, 9, Price { n: 2, d: 3 }),
        (3, other, Asset::Native, 7, Price { n: 1, d: 1 }),
    ] {
        let entry = LedgerEntry {
            data: LedgerEntryData::Offer(OfferEntry {
                seller_id: id(1),
                offer_id: id_number,
                selling,
                buying,
                amount,
                price,
                ..Default::default()
            }),
            ..Default::default()
        };
        assert_eq!(
            entries::create(
                &mut world,
                &entry,
                &id(1),
                if id_number < 3 { Some(&sponsor) } else { None }
            )
            .unwrap(),
            entries::Created::Success
        );
        keys.push(xdr(&entry.to_key()).unwrap());
    }
    (world, keys.remove(0), keys.remove(0), keys.remove(0))
}

#[test]
fn revocation_removes_both_offer_sides_releases_liabilities_and_sponsors_but_maintain_preserves_them(
) {
    let (mut world, first, second, unrelated) = offer_world();
    let untouched = world.entries[&unrelated].clone();
    assert_eq!(
        apply(&mut world, &operation(1, 2)).unwrap().result,
        result(SetTrustLineFlagsResult::Success)
    );
    assert!(world.entries.contains_key(&first) && world.entries.contains_key(&second));
    assert_eq!(counts(&world, &id(3)), (2, 0));
    let actual = apply(&mut world, &operation(2, 0)).unwrap();
    assert_eq!(actual.result, result(SetTrustLineFlagsResult::Success));
    assert_eq!(actual.events.len(), 1);
    assert!(!world.entries.contains_key(&first) && !world.entries.contains_key(&second));
    assert_eq!(world.entries[&unrelated], untouched);
    assert_eq!(counts(&world, &id(3)), (0, 0));
    let owner = load_account(&world, &id(1)).unwrap();
    assert_eq!(account(&owner).unwrap().num_sub_entries, 3);
    assert_eq!(accounting::liabilities(&owner.data).unwrap(), (7, 0));
    assert_eq!(account(&owner).unwrap().balance, 1_000_000_000);
    let line = read_entry(&world, &native::key(&id(1), &token()).unwrap());
    assert_eq!(accounting::liabilities(&line.data).unwrap(), (0, 0));
    let (mut broken, _, _, _) = offer_world();
    set_line(&mut broken, &token(), 1, 100, 14, 9);
    let before = snapshot(&broken);
    assert!(apply(&mut broken, &operation(1, 0)).is_err());
    assert_eq!(
        snapshot(&broken),
        before,
        "failed liability release restores all offers and sponsorship state"
    );
}

#[test]
fn offer_liability_math_retains_native_rounding_caps_and_zero_and_rejects_invalid_shapes() {
    for (n, d, amount, buying, selling) in [
        (3, 2, 10, 15, 10),
        (2, 3, 10, 6, 9),
        (1, 3, 1, 0, 0),
        (1, 1, i64::MAX, i64::MAX, i64::MAX),
        (i32::MAX, 1, i64::MAX, 9223372036854775806, 4294967298),
    ] {
        let offer = OfferEntry {
            price: Price { n, d },
            amount,
            ..Default::default()
        };
        assert_eq!(
            cleanup::offer_liabilities(&offer).unwrap(),
            (buying, selling)
        );
    }
    for (n, d, amount) in [(0, 1, 1), (1, 0, 1), (-1, 1, 1), (1, 1, -1)] {
        assert!(cleanup::offer_liabilities(&OfferEntry {
            price: Price { n, d },
            amount,
            ..Default::default()
        })
        .is_err());
    }
}

fn pool_world(sponsor: bool, own_asset: bool, zero: bool) -> (World, PoolId, Vec<u8>) {
    let mut world = setup();
    let sponsor_id = id(3);
    let first = if own_asset { token() } else { Asset::Native };
    let second = if own_asset {
        credit(id(1), b"OWNR")
    } else {
        token()
    };
    let params = LiquidityPoolParameters::LiquidityPoolConstantProduct(
        LiquidityPoolConstantProductParameters {
            asset_a: first.clone(),
            asset_b: second.clone(),
            fee: 30,
        },
    );
    for who in [id(1), id(4)] {
        for asset in [&first, &second] {
            if !matches!(asset, Asset::Native) && native::issuer(asset) != Some(&who) {
                line(&mut world, &who, asset);
            }
        }
        assert_eq!(
            change_trust::apply(
                &mut world,
                &who,
                &ChangeTrustOp {
                    line: ChangeTrustAsset::PoolShare(params.clone()),
                    limit: i64::MAX
                },
                if sponsor && who == id(1) {
                    Some(&sponsor_id)
                } else {
                    None
                }
            )
            .unwrap(),
            OperationResult::OpInner(OperationResultTr::ChangeTrust(ChangeTrustResult::Success))
        );
    }
    let TrustLineAsset::PoolShare(pool_id) =
        change_trust::asset(&ChangeTrustAsset::PoolShare(params.clone())).unwrap()
    else {
        panic!("pool")
    };
    let key = change_trust::key(&id(1), &ChangeTrustAsset::PoolShare(params.clone())).unwrap();
    for who in [id(1), id(4)] {
        let mut entry = read_entry(
            &world,
            &change_trust::key(&who, &ChangeTrustAsset::PoolShare(params.clone())).unwrap(),
        );
        let LedgerEntryData::Trustline(line) = &mut entry.data else {
            panic!("line")
        };
        line.balance = if zero { 0 } else { 5 };
        store(&mut world, entry);
    }
    let pool_key = xdr(&LedgerKey::LiquidityPool(LedgerKeyLiquidityPool {
        liquidity_pool_id: pool_id.clone(),
    }))
    .unwrap();
    let mut entry = read_entry(&world, &pool_key);
    let LedgerEntryData::LiquidityPool(pool) = &mut entry.data else {
        panic!("pool")
    };
    let LiquidityPoolEntryBody::LiquidityPoolConstantProduct(cp) = &mut pool.body;
    cp.total_pool_shares = if zero { 0 } else { 10 };
    cp.reserve_a = if zero { 0 } else { 6 };
    cp.reserve_b = if zero { 0 } else { 9 };
    store(&mut world, entry);
    // Retain the native use-count extension while enabling clawback eligibility.
    let mut entry = read_entry(&world, &native::key(&id(1), &token()).unwrap());
    let LedgerEntryData::Trustline(line) = &mut entry.data else {
        panic!("line")
    };
    line.flags |= 4;
    store(&mut world, entry);
    (world, pool_id, key)
}
fn claims(world: &World) -> Vec<LedgerEntry> {
    world
        .entries
        .values()
        .filter_map(|(b, _)| {
            let entry: LedgerEntry = read(b).unwrap();
            matches!(entry.data, LedgerEntryData::ClaimableBalance(_)).then_some(entry)
        })
        .collect()
}

#[test]
fn pool_revocation_creates_real_native_claim_shapes_and_reuses_owner_or_original_sponsor_reserves()
{
    for sponsored in [false, true] {
        let (mut world, id_pool, line_key) = pool_world(sponsored, false, false);
        let owner_before = load_account(&world, &id(1)).unwrap();
        let actual = apply(&mut world, &operation(1, 0)).unwrap();
        assert_eq!(actual.result, result(SetTrustLineFlagsResult::Success));
        assert_eq!(actual.events.len(), 3);
        assert!(!world.entries.contains_key(&line_key));
        let expected_sponsor = if sponsored { id(3) } else { id(1) };
        let entries = claims(&world);
        assert_eq!(entries.len(), 2);
        for entry in entries {
            let LedgerEntryData::ClaimableBalance(cb) = &entry.data else {
                panic!("claim")
            };
            assert_eq!(
                entry.ext,
                LedgerEntryExt::V1(LedgerEntryExtensionV1 {
                    ext: LedgerEntryExtensionV1Ext::V0,
                    sponsoring_id: SponsorshipDescriptor(Some(expected_sponsor.clone()))
                })
            );
            assert_eq!(
                cb.claimants.to_vec(),
                vec![Claimant::ClaimantTypeV0(ClaimantV0 {
                    destination: id(1),
                    predicate: ClaimPredicate::Unconditional
                })]
            );
            assert_eq!(
                cb.amount,
                if matches!(cb.asset, Asset::Native) {
                    3
                } else {
                    4
                }
            );
            assert_eq!(
                cb.ext,
                if matches!(cb.asset, Asset::Native) {
                    ClaimableBalanceEntryExt::V0
                } else {
                    ClaimableBalanceEntryExt::V1(ClaimableBalanceEntryExtensionV1 {
                        ext: ClaimableBalanceEntryExtensionV1Ext::V0,
                        flags: 1,
                    })
                }
            );
            let expected = ClaimableBalanceId::ClaimableBalanceIdTypeV0(Hash(
                Sha256::digest(
                    xdr(&HashIdPreimage::PoolRevokeOpId(HashIdPreimageRevokeId {
                        source_account: id(4),
                        seq_num: SequenceNumber((100i64 << 32) + 7),
                        op_num: 2,
                        liquidity_pool_id: id_pool.clone(),
                        asset: cb.asset.clone(),
                    }))
                    .unwrap(),
                )
                .into(),
            ));
            assert_eq!(cb.balance_id, expected);
        }
        let owner = load_account(&world, &id(1)).unwrap();
        assert_eq!(
            account(&owner).unwrap().balance,
            account(&owner_before).unwrap().balance
        );
        assert_eq!(
            account(&owner).unwrap().num_sub_entries,
            account(&owner_before).unwrap().num_sub_entries - 2
        );
        assert_eq!(counts(&world, &expected_sponsor).0, 2);
        assert_eq!(counts(&world, &id(1)).1, 0);
        let pool = read_entry(
            &world,
            &xdr(&LedgerKey::LiquidityPool(LedgerKeyLiquidityPool {
                liquidity_pool_id: id_pool,
            }))
            .unwrap(),
        );
        let LedgerEntryData::LiquidityPool(pool) = pool.data else {
            panic!("pool")
        };
        let LiquidityPoolEntryBody::LiquidityPoolConstantProduct(cp) = pool.body;
        assert_eq!(
            (
                cp.reserve_a,
                cp.reserve_b,
                cp.total_pool_shares,
                cp.pool_shares_trust_line_count
            ),
            (3, 5, 5, 1)
        );
    }
}

#[test]
fn pool_zero_and_issuer_assets_have_native_claim_exceptions_and_ordered_events() {
    let (mut zero, _, _) = pool_world(false, false, true);
    let actual = apply(&mut zero, &operation(1, 0)).unwrap();
    assert_eq!(actual.result, result(SetTrustLineFlagsResult::Success));
    assert!(claims(&zero).is_empty());
    assert_eq!(actual.events.len(), 1);
    let (mut issuer, _, _) = pool_world(false, true, false);
    let actual = apply(&mut issuer, &operation(1, 0)).unwrap();
    assert_eq!(actual.result, result(SetTrustLineFlagsResult::Success));
    assert_eq!(claims(&issuer).len(), 1);
    assert_eq!(actual.events.len(), 3);
    let names = actual
        .events
        .iter()
        .map(|e| {
            let ContractEventBody::V0(b) = &e.body;
            b.topics[0].clone()
        })
        .collect::<Vec<_>>();
    let symbol = |b: &[u8]| ScVal::Symbol(ScSymbol(b.to_vec().try_into().unwrap()));
    assert_eq!(
        names,
        vec![
            symbol(b"transfer"),
            symbol(b"burn"),
            symbol(b"set_authorized")
        ]
    );
}

#[test]
fn pool_claim_sandwich_failure_restores_every_entry_event_counter_and_liability_and_can_retry() {
    let (mut world, _, _) = pool_world(true, false, false);
    let mut sponsor = load_account(&world, &id(5)).unwrap();
    account_mut(&mut sponsor).unwrap().balance = 15_000_000;
    store(&mut world, sponsor);
    let sponsors = BTreeMap::from([(id(3), id(5))]);
    let context = native::Context {
        source: &id(4),
        sequence: SequenceNumber(7),
        index: 1,
        sponsors: &sponsors,
    };
    let before = snapshot(&world);
    let actual = native::apply(&mut world, &id(2), &operation(1, 0), &context).unwrap();
    assert_eq!(actual.result, result(SetTrustLineFlagsResult::LowReserve));
    assert!(actual.events.is_empty());
    assert_eq!(
        snapshot(&world),
        before,
        "second claim lacks reserve; first claim and pool deletion roll back"
    );
    let mut sponsor = load_account(&world, &id(5)).unwrap();
    account_mut(&mut sponsor).unwrap().balance = 20_000_000;
    store(&mut world, sponsor);
    assert_eq!(
        native::apply(&mut world, &id(2), &operation(1, 0), &context)
            .unwrap()
            .result,
        result(SetTrustLineFlagsResult::Success)
    );
    assert_eq!(counts(&world, &id(3)), (0, 0));
    assert_eq!(counts(&world, &id(5)), (2, 0));
    for entry in claims(&world) {
        let LedgerEntryExt::V1(v1) = entry.ext else {
            panic!("sponsor")
        };
        assert_eq!(v1.sponsoring_id.0, Some(id(5)));
    }
}

#[test]
fn pool_cleanup_sorts_native_keys_and_preserves_shared_pool_while_erasing_last_reference() {
    let (mut world, first_id, _) = pool_world(false, false, false);
    let other = credit(id(5), b"OTHR");
    line(&mut world, &id(1), &other);
    let params = LiquidityPoolParameters::LiquidityPoolConstantProduct(
        LiquidityPoolConstantProductParameters {
            asset_a: token(),
            asset_b: other,
            fee: 30,
        },
    );
    assert_eq!(
        change_trust::apply(
            &mut world,
            &id(1),
            &ChangeTrustOp {
                line: ChangeTrustAsset::PoolShare(params.clone()),
                limit: i64::MAX
            },
            None
        )
        .unwrap(),
        OperationResult::OpInner(OperationResultTr::ChangeTrust(ChangeTrustResult::Success))
    );
    let TrustLineAsset::PoolShare(second_id) =
        change_trust::asset(&ChangeTrustAsset::PoolShare(params.clone())).unwrap()
    else {
        panic!("pool")
    };
    let line_key = change_trust::key(&id(1), &ChangeTrustAsset::PoolShare(params)).unwrap();
    let mut entry = read_entry(&world, &line_key);
    let LedgerEntryData::Trustline(line) = &mut entry.data else {
        panic!("line")
    };
    line.balance = 5;
    store(&mut world, entry);
    let pool_key = xdr(&LedgerKey::LiquidityPool(LedgerKeyLiquidityPool {
        liquidity_pool_id: second_id.clone(),
    }))
    .unwrap();
    let mut entry = read_entry(&world, &pool_key);
    let LedgerEntryData::LiquidityPool(pool) = &mut entry.data else {
        panic!("pool")
    };
    let LiquidityPoolEntryBody::LiquidityPoolConstantProduct(cp) = &mut pool.body;
    cp.total_pool_shares = 5;
    cp.reserve_a = 3;
    cp.reserve_b = 7;
    store(&mut world, entry);
    let actual = apply(&mut world, &operation(1, 0)).unwrap();
    assert_eq!(actual.result, result(SetTrustLineFlagsResult::Success));
    assert!(!world.entries.contains_key(&pool_key));
    assert_eq!(claims(&world).len(), 4);
    assert_eq!(actual.events.len(), 5);
    let observed = actual.events[..4]
        .iter()
        .map(|event| {
            let ContractEventBody::V0(body) = &event.body;
            let ScVal::Address(ScAddress::LiquidityPool(pool)) = &body.topics[1] else {
                panic!("native pool source")
            };
            pool.clone()
        })
        .collect::<Vec<_>>();
    let mut order = vec![first_id, second_id];
    order.sort();
    let expected = order
        .into_iter()
        .flat_map(|p| [p.clone(), p])
        .collect::<Vec<_>>();
    assert_eq!(observed, expected);
}

#[test]
fn pool_old_backer_can_reuse_released_reserve_while_new_sandwich_counter_limits_are_atomic() {
    let (mut world, _, _) = pool_world(true, false, false);
    let mut backer = load_account(&world, &id(3)).unwrap();
    account_mut(&mut backer).unwrap().balance = 4;
    store(&mut world, backer);
    assert_eq!(
        apply(&mut world, &operation(1, 0)).unwrap().result,
        result(SetTrustLineFlagsResult::Success)
    );
    assert_eq!(counts(&world, &id(3)), (2, 0));
    let (mut world, _, _) = pool_world(true, false, false);
    let mut sponsor = load_account(&world, &id(5)).unwrap();
    account_mut(&mut sponsor).unwrap().balance = i64::MAX;
    accounts::prepare_v2(account_mut(&mut sponsor).unwrap())
        .unwrap()
        .num_sponsoring = u32::MAX;
    store(&mut world, sponsor);
    let sponsors = BTreeMap::from([(id(3), id(5))]);
    let context = native::Context {
        source: &id(4),
        sequence: SequenceNumber(7),
        index: 1,
        sponsors: &sponsors,
    };
    let before = snapshot(&world);
    let actual = native::apply(&mut world, &id(2), &operation(1, 0), &context).unwrap();
    assert_eq!(actual.result, OperationResult::OpTooManySponsoring);
    assert!(actual.events.is_empty());
    assert_eq!(snapshot(&world), before);
}

#[test]
fn ordinary_signed_flag_update_uses_native_low_threshold_and_preserves_fee_sequence_and_events() {
    use ed25519_dalek::{Signer as _, SigningKey};
    let key = SigningKey::from_bytes(&[44; 32]);
    let issuing_id = fixture_signing::account_id(&key);
    let mut world = World::default();
    add(&mut world, issuing_id.clone(), 1_000_000_000);
    add(&mut world, id(1), 1_000_000_000);
    let asset = credit(issuing_id.clone(), b"FIFO");
    line(&mut world, &id(1), &asset);
    let mut issuer = load_account(&world, &issuing_id).unwrap();
    account_mut(&mut issuer).unwrap().flags = 2;
    account_mut(&mut issuer).unwrap().thresholds = Thresholds([1, 1, 2, 3]);
    store(&mut world, issuer);
    world.config.sequence += 1;
    let mut envelope = TransactionV1Envelope {
        tx: Transaction {
            source_account: MuxedAccount::Ed25519(Uint256(key.verifying_key().to_bytes())),
            fee: 100,
            seq_num: SequenceNumber((100i64 << 32) + 1),
            operations: vec![Operation {
                source_account: None,
                body: OperationBody::SetTrustLineFlags(SetTrustLineFlagsOp {
                    trustor: id(1),
                    asset,
                    clear_flags: 1,
                    set_flags: 0,
                }),
            }]
            .try_into()
            .unwrap(),
            ..Default::default()
        },
        signatures: Default::default(),
    };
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
    let actual =
        super::super::transaction::apply_v1_with_events(&mut world, envelope, None, true).unwrap();
    assert!(actual.included);
    assert!(matches!(
        actual.result.result,
        TransactionResultResult::TxSuccess(_)
    ));
    assert_eq!(actual.result.fee_charged, 100);
    let issuer = load_account(&world, &issuing_id).unwrap();
    assert_eq!(account(&issuer).unwrap().balance, 999_999_900);
    assert_eq!(account(&issuer).unwrap().seq_num.0, (100i64 << 32) + 1);
    let TransactionMeta::V4(meta) = actual.metadata.unwrap() else {
        panic!("V4")
    };
    assert_eq!(meta.operations.len(), 1);
    assert_eq!(meta.operations[0].events.len(), 1);
    assert_eq!(meta.events.len(), 1);
}
