use super::super::change_trust as native;
use super::*;
fn credit(code: &[u8; 4], issuer: AccountId) -> ChangeTrustAsset {
    ChangeTrustAsset::CreditAlphanum4(AlphaNum4 {
        asset_code: AssetCode4(*code),
        issuer,
    })
}
fn op(line: ChangeTrustAsset, limit: i64) -> ChangeTrustOp {
    ChangeTrustOp { line, limit }
}
fn result(code: ChangeTrustResult) -> OperationResult {
    OperationResult::OpInner(OperationResultTr::ChangeTrust(code))
}
fn success() -> OperationResult {
    result(ChangeTrustResult::Success)
}
fn line(world: &World, owner: &AccountId, asset: &ChangeTrustAsset) -> LedgerEntry {
    let key = native::key(owner, asset).unwrap();
    read(&world.entries[&key].0).unwrap()
}
fn data(entry: &LedgerEntry) -> &TrustLineEntry {
    let LedgerEntryData::Trustline(v) = &entry.data else {
        panic!("line")
    };
    v
}
fn store(world: &mut World, entry: LedgerEntry) {
    world
        .entries
        .insert(xdr(&entry.to_key()).unwrap(), (xdr(&entry).unwrap(), None));
}
fn setup() -> World {
    let mut world = World::default();
    for byte in 1..5 {
        add(&mut world, id(byte), 100_000_000);
    }
    world
}
fn pool_line() -> ChangeTrustAsset {
    ChangeTrustAsset::PoolShare(LiquidityPoolParameters::LiquidityPoolConstantProduct(
        LiquidityPoolConstantProductParameters {
            asset_a: Asset::Native,
            asset_b: Asset::CreditAlphanum4(AlphaNum4 {
                asset_code: AssetCode4(*b"FIFO"),
                issuer: id(2),
            }),
            fee: 30,
        },
    ))
}
fn use_count(entry: &LedgerEntry) -> i32 {
    let TrustLineEntryExt::V1(v1) = &data(entry).ext else {
        panic!("v1")
    };
    let TrustLineEntryV1Ext::V2(v2) = &v1.ext else {
        panic!("v2")
    };
    v2.liquidity_pool_use_count
}

#[test]
fn trust_validity_native_self_codes_and_pool_parameters_are_pure() {
    let mut world = setup();
    let before = snapshot(&world);
    for operation in [
        op(ChangeTrustAsset::Native, 1),
        op(credit(b"FIFO", id(1)), 1),
        op(credit(b"FIFO", id(2)), -1),
        op(credit(&[0; 4], id(2)), 1),
        op(credit(b"F\0FO", id(2)), 1),
        op(credit(b"F!FO", id(2)), 1),
    ] {
        assert_eq!(
            native::apply(&mut world, &id(1), &operation, None).unwrap(),
            result(ChangeTrustResult::Malformed)
        );
        assert_eq!(snapshot(&world), before);
    }
    for (a, b, fee) in [
        (Asset::Native, Asset::Native, 30),
        (Asset::Native, Asset::Native, 0),
        (
            Asset::CreditAlphanum4(AlphaNum4 {
                asset_code: AssetCode4(*b"FIFO"),
                issuer: id(2),
            }),
            Asset::Native,
            30,
        ),
    ] {
        let p = ChangeTrustAsset::PoolShare(LiquidityPoolParameters::LiquidityPoolConstantProduct(
            LiquidityPoolConstantProductParameters {
                asset_a: a,
                asset_b: b,
                fee,
            },
        ));
        assert_eq!(
            native::apply(&mut world, &id(1), &op(p, 1), None).unwrap(),
            result(ChangeTrustResult::Malformed)
        );
        assert_eq!(snapshot(&world), before);
    }
}

#[test]
fn credit_trustline_count_limits_liabilities_deletion_and_issuer_lookup_are_distinct() {
    let mut world = setup();
    let asset = credit(b"FIFO", id(2));
    assert_eq!(
        native::apply(&mut world, &id(1), &op(asset.clone(), 100), None).unwrap(),
        success()
    );
    let owner = load_account(&world, &id(1)).unwrap();
    assert_eq!(account(&owner).unwrap().num_sub_entries, 1);
    let created = line(&world, &id(1), &asset);
    assert_eq!(data(&created).flags, 1);
    assert_eq!(data(&created).balance, 0);
    assert_eq!(data(&created).limit, 100);
    assert_eq!(data(&created).ext, TrustLineEntryExt::V0);
    assert_eq!(
        native::apply(&mut world, &id(1), &op(asset.clone(), 100), Some(&id(3))).unwrap(),
        success()
    );
    assert_eq!(
        load_account(&world, &id(1)).unwrap(),
        owner,
        "limit update neither re-sponsors nor changes owner counter"
    );
    let mut entry = line(&world, &id(1), &asset);
    let LedgerEntryData::Trustline(v) = &mut entry.data else {
        unreachable!()
    };
    v.balance = 10;
    v.ext = TrustLineEntryExt::V1(TrustLineEntryV1 {
        liabilities: Liabilities {
            buying: 5,
            selling: 3,
        },
        ext: TrustLineEntryV1Ext::V0,
    });
    store(&mut world, entry);
    let before = snapshot(&world);
    assert_eq!(
        native::apply(&mut world, &id(1), &op(asset.clone(), 14), None).unwrap(),
        result(ChangeTrustResult::InvalidLimit)
    );
    assert_eq!(snapshot(&world), before);
    assert_eq!(
        native::apply(&mut world, &id(1), &op(asset.clone(), 15), None).unwrap(),
        success()
    );
    assert_eq!(data(&line(&world, &id(1), &asset)).limit, 15);
    let mut entry = line(&world, &id(1), &asset);
    let LedgerEntryData::Trustline(v) = &mut entry.data else {
        unreachable!()
    };
    v.balance = 0;
    v.ext = TrustLineEntryExt::V0;
    store(&mut world, entry);
    world.entries.remove(&account_key(&id(2)).unwrap());
    let before = snapshot(&world);
    assert_eq!(
        native::apply(&mut world, &id(1), &op(asset.clone(), 15), None).unwrap(),
        result(ChangeTrustResult::NoIssuer)
    );
    assert_eq!(snapshot(&world), before);
    assert_eq!(
        native::apply(&mut world, &id(1), &op(asset.clone(), 0), None).unwrap(),
        success()
    );
    assert!(!world
        .entries
        .contains_key(&native::key(&id(1), &asset).unwrap()));
    assert_eq!(
        account(&load_account(&world, &id(1)).unwrap())
            .unwrap()
            .num_sub_entries,
        0
    );
    let before = snapshot(&world);
    assert_eq!(
        native::apply(&mut world, &id(1), &op(asset.clone(), 0), None).unwrap(),
        result(ChangeTrustResult::InvalidLimit)
    );
    assert_eq!(
        native::apply(&mut world, &id(1), &op(asset, 1), None).unwrap(),
        result(ChangeTrustResult::NoIssuer)
    );
    assert_eq!(snapshot(&world), before);
}

#[test]
fn issuer_flags_are_prospective_and_sponsored_line_removal_releases_original_sponsor() {
    let mut world = setup();
    let asset = credit(b"FIFO", id(2));
    let mut issuer = load_account(&world, &id(2)).unwrap();
    account_mut(&mut issuer).unwrap().flags = 11;
    store(&mut world, issuer);
    assert_eq!(
        native::apply(&mut world, &id(1), &op(asset.clone(), 100), Some(&id(3))).unwrap(),
        success()
    );
    let entry = line(&world, &id(1), &asset);
    assert_eq!(data(&entry).flags, 4);
    assert_eq!(
        accounting::sponsorship(account(&load_account(&world, &id(1)).unwrap()).unwrap()),
        (0, 1)
    );
    assert_eq!(
        accounting::sponsorship(account(&load_account(&world, &id(3)).unwrap()).unwrap()),
        (1, 0)
    );
    let mut issuer = load_account(&world, &id(2)).unwrap();
    account_mut(&mut issuer).unwrap().flags = 0;
    store(&mut world, issuer);
    assert_eq!(
        native::apply(&mut world, &id(1), &op(asset.clone(), 200), Some(&id(4))).unwrap(),
        success()
    );
    assert_eq!(
        data(&line(&world, &id(1), &asset)).flags,
        4,
        "issuer flag changes do not rewrite existing line"
    );
    assert_eq!(
        native::apply(&mut world, &id(1), &op(asset, 0), Some(&id(4))).unwrap(),
        success()
    );
    assert_eq!(
        accounting::sponsorship(account(&load_account(&world, &id(3)).unwrap()).unwrap()),
        (0, 0)
    );
    assert_eq!(
        accounting::sponsorship(account(&load_account(&world, &id(4)).unwrap()).unwrap()),
        (0, 0)
    );
}

#[test]
fn native_subentry_reserve_boundaries_and_sponsor_refusals_are_atomic() {
    for (balance, allowed) in [(14_999_999, false), (15_000_000, true), (15_000_001, true)] {
        let mut world = setup();
        let mut owner = load_account(&world, &id(1)).unwrap();
        account_mut(&mut owner).unwrap().balance = balance;
        store(&mut world, owner);
        let before = snapshot(&world);
        let result =
            native::apply(&mut world, &id(1), &op(credit(b"FIFO", id(2)), 100), None).unwrap();
        assert_eq!(
            result,
            if allowed {
                success()
            } else {
                self::result(ChangeTrustResult::LowReserve)
            }
        );
        if !allowed {
            assert_eq!(snapshot(&world), before);
        }
    }
    let mut world = setup();
    let mut sponsor = load_account(&world, &id(3)).unwrap();
    account_mut(&mut sponsor).unwrap().balance = 10_000_000;
    store(&mut world, sponsor);
    let before = snapshot(&world);
    assert_eq!(
        native::apply(
            &mut world,
            &id(1),
            &op(credit(b"FIFO", id(2)), 100),
            Some(&id(3))
        )
        .unwrap(),
        result(ChangeTrustResult::LowReserve)
    );
    assert_eq!(snapshot(&world), before);
    let mut owner = load_account(&world, &id(1)).unwrap();
    account_mut(&mut owner).unwrap().num_sub_entries = 1000;
    store(&mut world, owner);
    let before = snapshot(&world);
    assert_eq!(
        native::apply(
            &mut world,
            &id(1),
            &op(credit(b"FIFO", id(2)), 100),
            Some(&id(3))
        )
        .unwrap(),
        OperationResult::OpTooManySubentries
    );
    assert_eq!(
        snapshot(&world),
        before,
        "owner count refusal precedes sponsor reserve"
    );
}

#[test]
fn pool_share_creation_counts_underlying_dependencies_and_removal_cleans_pool() {
    let mut world = setup();
    let asset = credit(b"FIFO", id(2));
    let p = pool_line();
    let before = snapshot(&world);
    assert_eq!(
        native::apply(&mut world, &id(1), &op(p.clone(), 100), None).unwrap(),
        result(ChangeTrustResult::TrustLineMissing)
    );
    assert_eq!(snapshot(&world), before);
    assert_eq!(
        native::apply(&mut world, &id(1), &op(asset.clone(), 100), None).unwrap(),
        success()
    );
    assert_eq!(
        native::apply(&mut world, &id(1), &op(p.clone(), 100), Some(&id(3))).unwrap(),
        success()
    );
    assert_eq!(use_count(&line(&world, &id(1), &asset)), 1);
    assert_eq!(
        account(&load_account(&world, &id(1)).unwrap())
            .unwrap()
            .num_sub_entries,
        3
    );
    assert_eq!(
        accounting::sponsorship(account(&load_account(&world, &id(3)).unwrap()).unwrap()),
        (2, 0)
    );
    let pool_entries = world
        .entries
        .values()
        .filter(|(v, _)| {
            matches!(
                read::<LedgerEntry>(v).unwrap().data,
                LedgerEntryData::LiquidityPool(_)
            )
        })
        .count();
    assert_eq!(pool_entries, 1);
    assert_eq!(data(&line(&world, &id(1), &p)).flags, 0);
    let before = snapshot(&world);
    assert_eq!(
        native::apply(&mut world, &id(1), &op(asset.clone(), 0), None).unwrap(),
        result(ChangeTrustResult::CannotDelete)
    );
    assert_eq!(snapshot(&world), before);
    assert_eq!(
        native::apply(&mut world, &id(1), &op(p.clone(), 200), None).unwrap(),
        success()
    );
    assert_eq!(
        use_count(&line(&world, &id(1), &asset)),
        1,
        "limit update does not add a pool reference"
    );
    assert_eq!(
        native::apply(&mut world, &id(1), &op(p, 0), None).unwrap(),
        success()
    );
    assert_eq!(use_count(&line(&world, &id(1), &asset)), 0);
    assert_eq!(
        account(&load_account(&world, &id(1)).unwrap())
            .unwrap()
            .num_sub_entries,
        1
    );
    assert_eq!(
        accounting::sponsorship(account(&load_account(&world, &id(3)).unwrap()).unwrap()),
        (0, 0)
    );
    assert!(world.entries.values().all(|(v, _)| !matches!(
        read::<LedgerEntry>(v).unwrap().data,
        LedgerEntryData::LiquidityPool(_)
    )));
    assert_eq!(
        native::apply(&mut world, &id(1), &op(asset, 0), None).unwrap(),
        success()
    );
}

#[test]
fn pool_partial_counter_errors_auth_and_late_reserve_failure_rollback_all_dependencies() {
    let mut world = setup();
    let asset = credit(b"FIFO", id(2));
    let p = pool_line();
    assert_eq!(
        native::apply(&mut world, &id(1), &op(asset.clone(), 100), None).unwrap(),
        success()
    );
    let mut entry = line(&world, &id(1), &asset);
    let LedgerEntryData::Trustline(v) = &mut entry.data else {
        unreachable!()
    };
    v.flags = 0;
    store(&mut world, entry);
    let before = snapshot(&world);
    assert_eq!(
        native::apply(&mut world, &id(1), &op(p.clone(), 100), None).unwrap(),
        result(ChangeTrustResult::NotAuthMaintainLiabilities)
    );
    assert_eq!(snapshot(&world), before);
    let mut entry = line(&world, &id(1), &asset);
    let LedgerEntryData::Trustline(v) = &mut entry.data else {
        unreachable!()
    };
    v.flags = 2;
    store(&mut world, entry);
    let mut owner = load_account(&world, &id(1)).unwrap();
    account_mut(&mut owner).unwrap().balance = 15_000_000;
    store(&mut world, owner);
    let before = snapshot(&world);
    assert_eq!(
        native::apply(&mut world, &id(1), &op(p.clone(), 100), None).unwrap(),
        result(ChangeTrustResult::LowReserve)
    );
    assert_eq!(
        snapshot(&world),
        before,
        "new pool and underlying V2 promotion must roll back when reserves fail"
    );
    assert_eq!(
        native::apply(&mut world, &id(1), &op(p.clone(), 100), Some(&id(3))).unwrap(),
        success()
    );
    let mut entry = line(&world, &id(1), &asset);
    let LedgerEntryData::Trustline(v) = &mut entry.data else {
        unreachable!()
    };
    let TrustLineEntryExt::V1(v1) = &mut v.ext else {
        unreachable!()
    };
    let TrustLineEntryV1Ext::V2(v2) = &mut v1.ext else {
        unreachable!()
    };
    v2.liquidity_pool_use_count = 0;
    store(&mut world, entry);
    let before = snapshot(&world);
    assert!(native::apply(&mut world, &id(1), &op(p, 0), None)
        .unwrap_err()
        .contains("liquidityPoolUseCount"));
    assert_eq!(
        snapshot(&world),
        before,
        "invalid partial state never publishes removed entry or sponsor changes"
    );
}
