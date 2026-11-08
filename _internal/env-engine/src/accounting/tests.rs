use super::*;

fn id(byte: u8) -> AccountId {
    AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([byte; 32])))
}

fn account(balance: i64, subentries: u32, sponsoring: u32, sponsored: u32) -> LedgerEntry {
    let mut entry = accounts::initialize(id(71), balance, 100, None).unwrap();
    let LedgerEntryData::Account(account) = &mut entry.data else {
        unreachable!()
    };
    account.num_sub_entries = subentries;
    account.ext = AccountEntryExt::V1(AccountEntryExtensionV1 {
        liabilities: Liabilities {
            buying: 0,
            selling: 0,
        },
        ext: AccountEntryExtensionV1Ext::V2(AccountEntryExtensionV2 {
            num_sponsoring: sponsoring,
            num_sponsored: sponsored,
            signer_sponsoring_i_ds: vec![].try_into().unwrap(),
            ext: AccountEntryExtensionV2Ext::V0,
        }),
    });
    entry
}

fn ae(entry: &LedgerEntry) -> &AccountEntry {
    let LedgerEntryData::Account(account) = &entry.data else {
        panic!("account")
    };
    account
}

fn liabilities_set(entry: &mut LedgerEntry, buying: i64, selling: i64) {
    let value = Liabilities { buying, selling };
    match &mut entry.data {
        LedgerEntryData::Account(account) => {
            let AccountEntryExt::V1(v1) = &mut account.ext else {
                panic!("v1")
            };
            v1.liabilities = value;
        }
        LedgerEntryData::Trustline(line) => {
            line.ext = TrustLineEntryExt::V1(TrustLineEntryV1 {
                liabilities: value,
                ext: TrustLineEntryV1Ext::V2(TrustLineEntryExtensionV2 {
                    liquidity_pool_use_count: 3,
                    ext: TrustLineEntryExtensionV2Ext::V0,
                }),
            })
        }
        _ => panic!("balance entry"),
    }
}

fn trustline(pool: bool, flags: u32, balance: i64, limit: i64) -> LedgerEntry {
    LedgerEntry {
        last_modified_ledger_seq: 100,
        data: LedgerEntryData::Trustline(TrustLineEntry {
            account_id: id(71),
            asset: if pool {
                TrustLineAsset::PoolShare(PoolId(Hash([81; 32])))
            } else {
                TrustLineAsset::CreditAlphanum4(AlphaNum4 {
                    asset_code: AssetCode4(*b"FIFO"),
                    issuer: id(72),
                })
            },
            balance,
            limit,
            flags,
            ext: TrustLineEntryExt::V0,
        }),
        ext: LedgerEntryExt::V0,
    }
}

fn fingerprint(world: &World) -> Vec<u8> {
    let (meta, blobs) = export(world).unwrap();
    super::super::packet(meta, blobs)
}

#[test]
fn minimum_balance_uses_native_extensions_sponsorship_and_exact_integer_boundaries() {
    let plain = accounts::initialize(id(71), 100, 100, None).unwrap();
    assert_eq!(minimum_balance(ae(&plain), 5_000_000).unwrap(), 10_000_000);
    let mut v1 = plain.clone();
    let LedgerEntryData::Account(v1_account) = &mut v1.data else {
        unreachable!()
    };
    v1_account.ext = AccountEntryExt::V1(AccountEntryExtensionV1 {
        liabilities: Liabilities {
            buying: 77,
            selling: 99,
        },
        ext: AccountEntryExtensionV1Ext::V0,
    });
    assert_eq!(sponsorship(v1_account), (0, 0));
    assert_eq!(minimum_balance(v1_account, 5_000_000).unwrap(), 10_000_000);

    // Each is partial native state, not a complete-ledger validity claim.
    for (subentries, sponsoring, sponsored, units) in [
        (0, 0, 0, 2i64),
        (5, 2, 3, 6),
        (0, 0, 2, 0),
        (i32::MAX as u32, 0, 0, 2_147_483_649),
        (0, u32::MAX, u32::MAX, 2),
    ] {
        let e = account(0, subentries, sponsoring, sponsored);
        for reserve in [0, 1, 5_000_000, u32::MAX] {
            let expected = i64::try_from(i128::from(units) * i128::from(reserve));
            match expected {
                Ok(expected) => assert_eq!(minimum_balance(ae(&e), reserve).unwrap(), expected),
                Err(_) => assert_eq!(
                    minimum_balance(ae(&e), reserve).unwrap_err(),
                    "ACCOUNTING_OVERFLOW: minimum balance"
                ),
            }
        }
    }
    assert_eq!(
        minimum_balance(ae(&account(0, 0, 0, 3)), 0).unwrap_err(),
        "unexpected account state"
    );
    assert_eq!(
        minimum_balance(ae(&account(0, u32::MAX, u32::MAX, 0)), u32::MAX).unwrap_err(),
        "ACCOUNTING_OVERFLOW: minimum balance"
    );
}

#[test]
fn account_balances_preserve_negative_available_capacity_liabilities_and_all_entry_bytes() {
    for (balance, selling, expected) in [
        (0, 0, -10_000_000),
        (10_000_000, 0, 0),
        (10_000_020, 20, 0),
        (9_007_199_254_740_993, 1, 9_007_199_244_740_992),
    ] {
        let mut e = account(balance, 0, 0, 0);
        liabilities_set(&mut e, 17, selling);
        let before = xdr(&e).unwrap();
        assert_eq!(available_balance(&e, 5_000_000).unwrap(), expected);
        assert_eq!(maximum_receive(&e).unwrap(), i64::MAX - balance - 17);
        assert_eq!(liabilities(&e.data).unwrap(), (17, selling));
        assert_eq!(xdr(&e).unwrap(), before);
    }
    let plain = accounts::initialize(id(71), i64::MAX, 100, None).unwrap();
    assert_eq!(liabilities(&plain.data).unwrap(), (0, 0));
    assert_eq!(maximum_receive(&plain).unwrap(), 0);
    let mut e = account(i64::MAX - 123, 1, 2, 3);
    liabilities_set(&mut e, 123, 456);
    assert_eq!(maximum_receive(&e).unwrap(), 0);
    assert_eq!(
        available_balance(&e, 5_000_000).unwrap(),
        i64::MAX - 10_000_579
    );
}

#[test]
fn trustline_native_authorization_bits_pool_shares_extensions_and_capacity_are_distinct() {
    for pool in [false, true] {
        for flags in [0, 1, 2, 3, 4, 7, u32::MAX] {
            let mut e = trustline(pool, flags, 9_007_199_254_740_993, i64::MAX);
            let allowed = pool || flags & 3 != 0;
            if !allowed {
                assert_eq!(
                    available_balance(&e, 5_000_000).unwrap_err(),
                    "Invalid authorization"
                );
                assert_eq!(maximum_receive(&e).unwrap_err(), "Invalid authorization");
                continue;
            }
            assert_eq!(liabilities(&e.data).unwrap(), (0, 0));
            assert_eq!(
                available_balance(&e, 5_000_000).unwrap(),
                9_007_199_254_740_993
            );
            liabilities_set(&mut e, 23, 19);
            let before = xdr(&e).unwrap();
            assert_eq!(
                available_balance(&e, u32::MAX).unwrap(),
                9_007_199_254_740_974
            );
            assert_eq!(
                maximum_receive(&e).unwrap(),
                i64::MAX - 9_007_199_254_741_016
            );
            assert_eq!(
                xdr(&e).unwrap(),
                before,
                "liquidity-pool-use extension must survive a query"
            );
        }
    }
}

fn other_entries() -> Vec<LedgerEntryData> {
    vec![
        LedgerEntryData::ContractCode(ContractCodeEntry {
            ext: ContractCodeEntryExt::V0,
            hash: Hash([0; 32]),
            code: vec![].try_into().unwrap(),
        }),
        LedgerEntryData::ContractData(ContractDataEntry {
            ext: ExtensionPoint::V0,
            contract: ScAddress::Contract(ContractId(Hash([9; 32]))),
            key: ScVal::U32(1),
            durability: ContractDataDurability::Persistent,
            val: ScVal::U32(2),
        }),
        LedgerEntryData::ConfigSetting(ConfigSettingEntry::ContractMaxSizeBytes(100)),
        LedgerEntryData::Ttl(TtlEntry {
            key_hash: Hash([9; 32]),
            live_until_ledger_seq: 1000,
        }),
        LedgerEntryData::LiquidityPool(LiquidityPoolEntry {
            liquidity_pool_id: PoolId(Hash([9; 32])),
            body: LiquidityPoolEntryBody::LiquidityPoolConstantProduct(
                LiquidityPoolEntryConstantProduct {
                    params: LiquidityPoolConstantProductParameters {
                        asset_a: Asset::Native,
                        asset_b: Asset::CreditAlphanum4(AlphaNum4 {
                            asset_code: AssetCode4(*b"FIFO"),
                            issuer: id(72),
                        }),
                        fee: 30,
                    },
                    reserve_a: 1,
                    reserve_b: 2,
                    total_pool_shares: 3,
                    pool_shares_trust_line_count: 4,
                },
            ),
        }),
    ]
}

#[test]
fn entry_units_distinguish_all_classic_types_from_contract_and_pool_records() {
    assert_eq!(entry_units(&account(1, 0, 0, 0).data).unwrap(), (2, false));
    assert_eq!(
        entry_units(&trustline(false, 1, 0, 1).data).unwrap(),
        (1, true)
    );
    assert_eq!(
        entry_units(&trustline(true, 0, 0, 1).data).unwrap(),
        (2, true)
    );
    let offer = LedgerEntryData::Offer(OfferEntry {
        seller_id: id(71),
        offer_id: 1,
        selling: Asset::Native,
        buying: Asset::CreditAlphanum4(AlphaNum4 {
            asset_code: AssetCode4(*b"FIFO"),
            issuer: id(72),
        }),
        amount: 1,
        price: Price { n: 1, d: 2 },
        flags: 0,
        ext: OfferEntryExt::V0,
    });
    let data = LedgerEntryData::Data(DataEntry {
        account_id: id(71),
        data_name: b"name".to_vec().try_into().unwrap(),
        data_value: vec![17].try_into().unwrap(),
        ext: DataEntryExt::V0,
    });
    for e in [offer, data] {
        assert_eq!(entry_units(&e).unwrap(), (1, true));
    }
    for count in [0usize, 1, 2, 10] {
        let claimants = (0..count)
            .map(|n| {
                Claimant::ClaimantTypeV0(ClaimantV0 {
                    destination: id(n as u8),
                    predicate: ClaimPredicate::Unconditional,
                })
            })
            .collect::<Vec<_>>();
        let e = LedgerEntryData::ClaimableBalance(ClaimableBalanceEntry {
            balance_id: ClaimableBalanceId::ClaimableBalanceIdTypeV0(Hash([1; 32])),
            claimants: claimants.try_into().unwrap(),
            asset: Asset::Native,
            amount: 1,
            ext: ClaimableBalanceEntryExt::V0,
        });
        assert_eq!(entry_units(&e).unwrap(), (count as u32, false));
    }
    for data in other_entries() {
        assert_eq!(
            entry_units(&data).unwrap_err(),
            "Invalid LedgerEntry type in SponsorshipUtils"
        );
        assert_eq!(liabilities(&data).unwrap_err(), "Unknown LedgerEntry type");
        let entry = LedgerEntry {
            last_modified_ledger_seq: 100,
            data,
            ext: LedgerEntryExt::V0,
        };
        assert_eq!(
            available_balance(&entry, 1).unwrap_err(),
            "Unknown LedgerEntry type"
        );
        assert_eq!(
            maximum_receive(&entry).unwrap_err(),
            "Unknown LedgerEntry type"
        );
    }
}

#[test]
fn unrepresentable_partial_states_report_errors_instead_of_clamping_or_wrapping() {
    let mut e = account(0, 0, 0, 0);
    // The canonical initializer correctly rejects negative balances. Construct
    // this deliberately invalid native state after initialization so the
    // arithmetic error path, rather than the initializer, is under test.
    let LedgerEntryData::Account(invalid) = &mut e.data else {
        unreachable!()
    };
    invalid.balance = i64::MIN;
    assert_eq!(
        available_balance(&e, 1).unwrap_err(),
        "ACCOUNTING_OVERFLOW: available balance"
    );
    assert_eq!(
        maximum_receive(&e).unwrap_err(),
        "ACCOUNTING_OVERFLOW: receiving capacity"
    );
    e = account(0, 0, 0, 0);
    liabilities_set(&mut e, i64::MIN, i64::MAX);
    assert_eq!(
        available_balance(&e, 1).unwrap_err(),
        "ACCOUNTING_OVERFLOW: available balance"
    );
    assert_eq!(
        maximum_receive(&e).unwrap_err(),
        "ACCOUNTING_OVERFLOW: receiving capacity"
    );
    e = trustline(false, 1, i64::MIN, 0);
    assert_eq!(
        maximum_receive(&e).unwrap_err(),
        "ACCOUNTING_OVERFLOW: receiving capacity"
    );
    e = trustline(false, 1, 0, 0);
    liabilities_set(&mut e, i64::MIN, 0);
    assert_eq!(
        maximum_receive(&e).unwrap_err(),
        "ACCOUNTING_OVERFLOW: receiving capacity"
    );
}

#[test]
fn raw_query_reads_exact_native_state_and_is_pure_for_missing_bad_or_partial_inputs() {
    let mut world = World::default();
    let mut entry = account(9_007_199_254_740_993, 2, 3, 1);
    liabilities_set(&mut entry, 11, 13);
    let key = xdr(&entry.to_key()).unwrap();
    world
        .entries
        .insert(key.clone(), (xdr(&entry).unwrap(), None));
    let before = fingerprint(&world);
    let (result, blobs) =
        dispatch(&mut world, json!({"op":"reserve_state"}), vec![key.clone()]).unwrap();
    assert_eq!(
        result,
        json!({"ok":true,"found":true,"entry":0,"baseReserve":"5000000","reserveUnits":2,"isSubentry":false,
        "balances":{"minimumBalance":"30000000","availableBalance":"9007199224740980","maximumReceive":(i64::MAX - 9_007_199_254_741_004i64).to_string(),"numSponsoring":3,"numSponsored":1}})
    );
    assert_eq!(blobs, vec![xdr(&entry).unwrap()]);
    assert_eq!(fingerprint(&world), before);
    let missing = xdr(&LedgerKey::Account(LedgerKeyAccount { account_id: id(73) })).unwrap();
    assert_eq!(
        dispatch(&mut world, json!({"op":"reserve_state"}), vec![missing]).unwrap(),
        (json!({"ok":true,"found":false}), vec![])
    );
    for blobs in [vec![], vec![key.clone(), key.clone()], vec![vec![0]]] {
        assert!(dispatch(&mut world, json!({"op":"reserve_state"}), blobs).is_err());
        assert_eq!(fingerprint(&world), before);
    }
    let wrong = xdr(&LedgerKey::Account(LedgerKeyAccount { account_id: id(99) })).unwrap();
    world
        .entries
        .insert(wrong.clone(), (xdr(&entry).unwrap(), None));
    assert_eq!(
        dispatch(&mut world, json!({"op":"reserve_state"}), vec![wrong]).unwrap_err(),
        "SNAPSHOT_KEY_MISMATCH"
    );
}

#[test]
fn query_distinguishes_trustline_balance_from_non_balance_native_reserve_entries() {
    let mut world = World::default();
    let mut line = trustline(true, 0, 17, 100);
    liabilities_set(&mut line, 3, 5);
    let data = LedgerEntry {
        last_modified_ledger_seq: 100,
        data: LedgerEntryData::Data(DataEntry {
            account_id: id(71),
            data_name: b"n".to_vec().try_into().unwrap(),
            data_value: vec![19].try_into().unwrap(),
            ext: DataEntryExt::V0,
        }),
        ext: LedgerEntryExt::V0,
    };
    for entry in [line, data] {
        let key = xdr(&entry.to_key()).unwrap();
        world
            .entries
            .insert(key.clone(), (xdr(&entry).unwrap(), None));
        let before = fingerprint(&world);
        let (reply, blobs) =
            dispatch(&mut world, json!({"op":"reserve_state"}), vec![key]).unwrap();
        if matches!(entry.data, LedgerEntryData::Trustline(_)) {
            assert_eq!(
                reply["balances"],
                json!({"availableBalance":"12","maximumReceive":"80"})
            );
            assert_eq!(reply["reserveUnits"], 2);
        } else {
            assert!(reply["balances"].is_null());
            assert_eq!(reply["reserveUnits"], 1);
        }
        assert_eq!(reply["isSubentry"], true);
        assert_eq!(blobs[0], xdr(&entry).unwrap());
        assert_eq!(fingerprint(&world), before);
    }
}

#[test]
fn operation_balance_changes_preserve_reserves_liabilities_and_credit_underfunded_accounts() {
    for (balance, delta, accepted, after) in [
        (0, 1, true, 1),
        (0, 0, true, 0),
        (0, -1, false, 0),
        (10_000_020, -1, false, 10_000_020),
        (10_000_021, -1, true, 10_000_020),
        (10_000_020, 1, true, 10_000_021),
        (i64::MAX - 17, 1, false, i64::MAX - 17),
        (i64::MAX - 18, 1, true, i64::MAX - 17),
        (i64::MAX - 17, i64::MIN, false, i64::MAX - 17),
    ] {
        let mut entry = account(balance, 0, 0, 0);
        liabilities_set(&mut entry, 17, 20);
        let mut expected = entry.clone();
        let LedgerEntryData::Account(native) = &mut expected.data else {
            unreachable!()
        };
        native.balance = after;
        assert_eq!(add_balance(&mut entry, delta, 5_000_000).unwrap(), accepted);
        assert_eq!(entry, expected, "only the actual native balance can change");
    }
    let mut entry = account(30_000_019, 2, 3, 1);
    liabilities_set(&mut entry, 0, 19);
    assert!(!add_balance(&mut entry, -1, 5_000_000).unwrap());
    assert!(add_balance(&mut entry, 1, 5_000_000).unwrap());
    assert!(add_balance(&mut entry, -1, 5_000_000).unwrap());
    let mut v0 = accounts::initialize(id(71), 10_000_001, 100, None).unwrap();
    assert!(add_balance(&mut v0, -1, 5_000_000).unwrap());
    assert_eq!(
        ae(&v0).ext,
        AccountEntryExt::V0,
        "ordinary balance changes don't promote extensions"
    );
}

#[test]
fn trustline_balance_changes_observe_both_liabilities_capacity_and_zero_delta_order() {
    for pool in [false, true] {
        for flags in [0, 1, 2, 3, 4] {
            for (delta, allowed, next) in [
                (-81, false, 100),
                (-80, true, 20),
                (-79, true, 21),
                (80, true, 180),
                (81, false, 100),
                (i64::MIN, false, 100),
                (i64::MAX, false, 100),
            ] {
                let mut entry = trustline(pool, flags, 100, 200);
                liabilities_set(&mut entry, 20, 20);
                let before = entry.clone();
                if !pool && flags & 3 == 0 {
                    assert_eq!(
                        add_balance(&mut entry, delta, 5_000_000).unwrap_err(),
                        "Invalid authorization"
                    );
                    assert_eq!(entry, before);
                } else {
                    assert_eq!(add_balance(&mut entry, delta, 5_000_000).unwrap(), allowed);
                    let mut expected = before;
                    let LedgerEntryData::Trustline(line) = &mut expected.data else {
                        unreachable!()
                    };
                    line.balance = next;
                    assert_eq!(entry, expected);
                }
                let before = entry.clone();
                assert!(add_balance(&mut entry, 0, 5_000_000).unwrap());
                assert_eq!(
                    entry, before,
                    "zero delta returns before auth/liability checks"
                );
            }
        }
    }
    for data in other_entries() {
        let mut entry = LedgerEntry {
            last_modified_ledger_seq: 100,
            data,
            ext: LedgerEntryExt::V0,
        };
        let before = entry.clone();
        assert_eq!(
            add_balance(&mut entry, 0, 1).unwrap_err(),
            "Unknown LedgerEntry type"
        );
        assert_eq!(entry, before);
    }
    assert_eq!(
        balance_after(-1, 0, 1).unwrap_err(),
        "invalid native balance or capacity"
    );
    assert_eq!(
        balance_after(0, 1, -1).unwrap_err(),
        "invalid native balance or capacity"
    );
    assert_eq!(balance_after(100, -1, 99).unwrap(), Some(99));
    assert_eq!(balance_after(100, 0, 99).unwrap(), Some(100));
}
