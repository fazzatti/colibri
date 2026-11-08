use super::*;

// Canonical oracle: Core TransactionFrame::processSeqNum and
// TransactionUtils::maybeUpdateAccountOnLedgerSeqUpdate (protocol >= 19).
fn v3(ledger: u32, time: u64) -> AccountEntryExt {
    AccountEntryExt::V1(AccountEntryExtensionV1 {
        liabilities: Liabilities {
            buying: 0,
            selling: 0,
        },
        ext: AccountEntryExtensionV1Ext::V2(AccountEntryExtensionV2 {
            num_sponsored: 0,
            num_sponsoring: 0,
            signer_sponsoring_i_ds: VecM::default(),
            ext: AccountEntryExtensionV2Ext::V3(AccountEntryExtensionV3 {
                ext: ExtensionPoint::V0,
                seq_ledger: ledger,
                seq_time: TimePoint(time),
            }),
        }),
    })
}

fn replace_account(world: &mut World, account: AccountEntry) {
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: source(),
    }))
    .unwrap();
    let mut entry: LedgerEntry = read(&world.entries[&key].0).unwrap();
    entry.data = LedgerEntryData::Account(account);
    world.entries.insert(key, (xdr(&entry).unwrap(), None));
}

fn reply_account(reply: &Reply, field: &str, side: &str) -> AccountEntry {
    let index = reply.0[field][0][side].as_u64().unwrap() as usize;
    let entry: LedgerEntry = read(&reply.1[index]).unwrap();
    let LedgerEntryData::Account(account) = entry.data else {
        panic!("account change")
    };
    account
}

fn raw(world: &mut World, op: &str, envelope: &TransactionEnvelope, valid: bool) -> R<Reply> {
    // Construct a real fixture proof. Deliberately contradictory legacy metadata
    // proves dispatch decides from native signatures rather than this boolean.
    let signed =
        fixture_signing::signed_bytes(world, envelope, &fixture_signing::unit_key(), valid);
    dispatch(
        world,
        json!({"op":op,"signatureValid":!valid}),
        vec![signed],
    )
}

#[test]
fn packet_v0_inclusion_sets_exact_v3_and_refund_preserves_consumed_metadata() {
    let mut world = world(10_000);
    world.config.sequence = 30;
    world.config.timestamp = "1791923251".into();
    let mut expected = account(&world);
    let before = snapshot(&world);
    let input = envelope(restore(), vec![], 1000, 3000);
    assert_eq!(
        raw(&mut world, "validate_transaction", &input, true)
            .unwrap()
            .0["accepted"],
        true
    );
    assert_eq!(snapshot(&world), before);
    let reply = raw(&mut world, "apply_transaction", &input, true).unwrap();
    assert_eq!(reply.0["phase"], "applied");
    assert_eq!(reply.0["success"], true);
    expected.balance = 9900;
    expected.seq_num = SequenceNumber(1);
    expected.ext = v3(30, 1_791_923_251);
    assert_eq!(account(&world), expected);
    let reserved = reply_account(&reply, "txChangesBefore", "after");
    let refunded_before = reply_account(&reply, "txChangesAfter", "before");
    let refunded_after = reply_account(&reply, "txChangesAfter", "after");
    assert_eq!(reserved, refunded_before);
    assert_eq!(reserved.ext, expected.ext);
    assert_eq!(refunded_after, expected);
    assert_eq!(reserved.balance, 8900);
    assert_eq!(reply.0["fees"]["refunded"], "1000");
}

#[test]
fn packet_supported_zero_extension_versions_upgrade_and_v3_clock_is_u64_exact() {
    let extensions = [
        AccountEntryExt::V1(AccountEntryExtensionV1 {
            liabilities: Liabilities {
                buying: 0,
                selling: 0,
            },
            ext: AccountEntryExtensionV1Ext::V0,
        }),
        AccountEntryExt::V1(AccountEntryExtensionV1 {
            liabilities: Liabilities {
                buying: 0,
                selling: 0,
            },
            ext: AccountEntryExtensionV1Ext::V2(AccountEntryExtensionV2 {
                num_sponsored: 0,
                num_sponsoring: 0,
                signer_sponsoring_i_ds: VecM::default(),
                ext: AccountEntryExtensionV2Ext::V0,
            }),
        }),
        v3(77, 123),
    ];
    for ext in extensions {
        let mut world = world(10_000);
        world.config.sequence = 120;
        world.config.timestamp = ((1_u64 << 53) + 9).to_string();
        let mut expected = account(&world);
        expected.ext = ext;
        replace_account(&mut world, expected.clone());
        let input = envelope(restore(), vec![], 1000, 1100);
        let before = snapshot(&world);
        assert_eq!(
            raw(&mut world, "validate_transaction", &input, true)
                .unwrap()
                .0["accepted"],
            true
        );
        assert_eq!(snapshot(&world), before);
        let reply = raw(&mut world, "apply_transaction", &input, true).unwrap();
        assert_eq!(reply.0["success"], true);
        expected.balance = 9900;
        expected.seq_num = SequenceNumber(1);
        expected.ext = v3(120, (1_u64 << 53) + 9);
        assert_eq!(account(&world), expected);
        assert_eq!(reply_account(&reply, "txChangesAfter", "after"), expected);
    }
}

#[test]
fn packet_rejection_preserves_v0_and_existing_v3_sequence_metadata() {
    for ext in [AccountEntryExt::V0, v3(77, 123)] {
        for bad_sequence in [false, true] {
            let mut world = world(10_000);
            let mut original = account(&world);
            original.ext = ext.clone();
            replace_account(&mut world, original.clone());
            let mut input = envelope(restore(), vec![], 1000, 1100);
            if bad_sequence {
                tx_mut(&mut input).seq_num = SequenceNumber(2);
            }
            let before = snapshot(&world);
            for op in ["validate_transaction", "apply_transaction"] {
                let reply = raw(&mut world, op, &input, false).unwrap();
                let expected = if bad_sequence {
                    TransactionResultResult::TxBadSeq
                } else {
                    TransactionResultResult::TxBadAuth
                };
                assert_eq!(result(&reply).result, expected);
                assert_eq!(result(&reply).fee_charged, 0);
                assert_eq!(snapshot(&world), before);
                assert_eq!(account(&world), original);
            }
        }
    }
}

#[test]
fn packet_included_failure_keeps_exact_v3_fee_sequence_and_rolls_back_storage() {
    let mut world = world(10_000_000);
    world.config.sequence = 116;
    world.config.timestamp = "1791923254".into();
    world.config.min_ttl = 16;
    world.config.rent_price = 1000;
    let key = stored(&mut world, ContractDataDurability::Persistent, 115);
    let original = world.clone();
    let input = envelope(restore(), vec![key], 0, 100);
    let reply = raw(&mut world, "apply_transaction", &input, true).unwrap();
    assert_eq!(reply.0["phase"], "applied");
    assert_eq!(reply.0["success"], false);
    assert!(
        matches!(result(&reply).result, TransactionResultResult::TxFailed(ops)
        if ops[0] == OperationResult::OpInner(OperationResultTr::RestoreFootprint(RestoreFootprintResult::InsufficientRefundableFee)))
    );
    let mut expected = original.clone();
    let mut expected_account = account(&original);
    expected_account.balance -= 100;
    expected_account.seq_num = SequenceNumber(1);
    expected_account.ext = v3(116, 1_791_923_254);
    replace_account(&mut expected, expected_account.clone());
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: source(),
    }))
    .unwrap();
    let mut entry: LedgerEntry = read(&expected.entries[&key].0).unwrap();
    entry.last_modified_ledger_seq = 116;
    expected.entries.insert(key, (xdr(&entry).unwrap(), None));
    assert_eq!(account(&world), expected_account);
    assert_eq!(snapshot(&world), snapshot(&expected));
    assert_eq!(reply.0["events"], json!([]));
    assert_eq!(reply.0["changes"], json!([]));
    assert_eq!(reply.0["fees"]["charged"], "100");
    assert_eq!(reply.0["fees"]["rent"], "0");
}

#[test]
fn packet_unsupported_liabilities_and_malformed_signer_metadata_are_atomic() {
    // Valid persistent sponsorship counters now have actual Core application
    // positives. Retain malformed negative liabilities/vector/subentry controls.
    for variant in [0, 1, 4, 5] {
        let mut world = world(10_000);
        let mut fixture = account(&world);
        let mut ext = v3(77, 123);
        let AccountEntryExt::V1(v1) = &mut ext else {
            unreachable!()
        };
        match variant {
            0 => v1.liabilities.buying = -1,
            1 => v1.liabilities.selling = -1,
            2..=4 => {
                let AccountEntryExtensionV1Ext::V2(v2) = &mut v1.ext else {
                    unreachable!()
                };
                match variant {
                    2 => v2.num_sponsored = 1,
                    3 => v2.num_sponsoring = 1,
                    _ => {
                        v2.signer_sponsoring_i_ds =
                            vec![SponsorshipDescriptor(None)].try_into().unwrap()
                    }
                }
            }
            _ => {
                fixture.signers = vec![Signer {
                    key: SignerKey::Ed25519(Uint256([2; 32])),
                    weight: 1,
                }]
                .try_into()
                .unwrap()
            }
        }
        fixture.ext = ext;
        replace_account(&mut world, fixture);
        let before = snapshot(&world);
        let input = envelope(restore(), vec![], 1000, 1100);
        for op in ["validate_transaction", "apply_transaction"] {
            assert!(raw(&mut world, op, &input, true)
                .unwrap_err()
                .contains("UNSUPPORTED_TRANSACTION"));
            assert_eq!(snapshot(&world), before);
        }
    }
}

// These helper tests deliberately exercise richer native state before the
// admission guard is removed by the complete authorization/reserve work. They
// do not claim that such accounts can already submit transactions through Env.
fn fixture_sponsorship() -> SponsorshipDescriptor {
    SponsorshipDescriptor(Some(AccountId(PublicKey::PublicKeyTypeEd25519(Uint256(
        [9; 32],
    )))))
}

fn rich_fee_entry(extension_version: u32) -> LedgerEntry {
    let world = world(10_000);
    let mut account = account(&world);
    account.num_sub_entries = 11;
    account.inflation_dest = Some(AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([6; 32]))));
    account.flags = 15;
    account.home_domain = b"fixture.example".to_vec().try_into().unwrap();
    account.thresholds = Thresholds([2, 3, 4, 5]);
    account.signers = vec![
        Signer {
            key: SignerKey::Ed25519(Uint256([2; 32])),
            weight: 3,
        },
        Signer {
            key: SignerKey::PreAuthTx(Uint256([3; 32])),
            weight: 4,
        },
        Signer {
            key: SignerKey::HashX(Uint256([4; 32])),
            weight: 5,
        },
        Signer {
            key: SignerKey::Ed25519SignedPayload(SignerKeyEd25519SignedPayload {
                ed25519: Uint256([5; 32]),
                payload: vec![1, 2, 3].try_into().unwrap(),
            }),
            weight: 6,
        },
    ]
    .try_into()
    .unwrap();
    account.ext = if extension_version == 0 {
        AccountEntryExt::V0
    } else {
        AccountEntryExt::V1(AccountEntryExtensionV1 {
            liabilities: Liabilities {
                buying: 47,
                selling: 61,
            },
            ext: if extension_version == 1 {
                AccountEntryExtensionV1Ext::V0
            } else {
                AccountEntryExtensionV1Ext::V2(AccountEntryExtensionV2 {
                    num_sponsored: 3,
                    num_sponsoring: 7,
                    signer_sponsoring_i_ds: vec![
                        SponsorshipDescriptor(None),
                        fixture_sponsorship(),
                        SponsorshipDescriptor(None),
                        fixture_sponsorship(),
                    ]
                    .try_into()
                    .unwrap(),
                    ext: if extension_version == 2 {
                        AccountEntryExtensionV2Ext::V0
                    } else {
                        AccountEntryExtensionV2Ext::V3(AccountEntryExtensionV3 {
                            ext: ExtensionPoint::V0,
                            seq_ledger: 77,
                            seq_time: TimePoint(123),
                        })
                    },
                })
            },
        })
    };
    LedgerEntry {
        last_modified_ledger_seq: 88,
        data: LedgerEntryData::Account(account),
        ext: LedgerEntryExt::V1(LedgerEntryExtensionV1 {
            sponsoring_id: fixture_sponsorship(),
            ext: LedgerEntryExtensionV1Ext::V0,
        }),
    }
}

#[test]
fn fee_sequence_update_preserves_rich_native_account_state_at_every_extension_layer() {
    for version in 0..=3 {
        let original = rich_fee_entry(version);
        let original_bytes = xdr(&original).unwrap();
        let charged = charged_account(&original, -1100, Some((9, u64::MAX)), u32::MAX).unwrap();
        let mut expected = original.clone();
        let LedgerEntryData::Account(account) = &mut expected.data else {
            panic!("account")
        };
        account.balance -= 1100;
        account.seq_num = SequenceNumber(9);
        let mut ext = v3(u32::MAX, u64::MAX);
        let AccountEntryExt::V1(v1) = &mut ext else {
            panic!("v1")
        };
        if version >= 1 {
            v1.liabilities = Liabilities {
                buying: 47,
                selling: 61,
            };
        }
        let AccountEntryExtensionV1Ext::V2(v2) = &mut v1.ext else {
            panic!("v2")
        };
        v2.signer_sponsoring_i_ds = if version >= 2 {
            vec![
                SponsorshipDescriptor(None),
                fixture_sponsorship(),
                SponsorshipDescriptor(None),
                fixture_sponsorship(),
            ]
        } else {
            vec![SponsorshipDescriptor(None); 4]
        }
        .try_into()
        .unwrap();
        if version >= 2 {
            v2.num_sponsored = 3;
            v2.num_sponsoring = 7;
        }
        account.ext = ext;
        expected.last_modified_ledger_seq = u32::MAX;
        assert_eq!(charged, expected, "extension layer {version}");
        assert_eq!(xdr(&original).unwrap(), original_bytes, "input was mutated");

        let refunded = charged_account(&charged, 1000, None, u32::MAX).unwrap();
        let LedgerEntryData::Account(account) = &mut expected.data else {
            panic!("account")
        };
        account.balance += 1000;
        assert_eq!(xdr(&refunded).unwrap(), xdr(&expected).unwrap());
    }
}

#[test]
fn sequence_promotion_initializes_only_missing_signer_sponsorship_at_native_count_bounds() {
    for count in [0, 1, 20] {
        for version in [0, 1] {
            let mut original = rich_fee_entry(version);
            let LedgerEntryData::Account(account) = &mut original.data else {
                panic!("account")
            };
            account.signers = (0..count)
                .map(|n| Signer {
                    key: SignerKey::Ed25519(Uint256([n as u8; 32])),
                    weight: 1,
                })
                .collect::<Vec<_>>()
                .try_into()
                .unwrap();
            let expected_signers = account.signers.clone();
            let charged = charged_account(&original, 0, Some((i64::MAX, 0)), 0).unwrap();
            let LedgerEntryData::Account(after) = charged.data else {
                panic!("account")
            };
            assert_eq!(after.signers, expected_signers);
            assert_eq!(after.seq_num, SequenceNumber(i64::MAX));
            let AccountEntryExt::V1(v1) = after.ext else {
                panic!("v1")
            };
            let AccountEntryExtensionV1Ext::V2(v2) = v1.ext else {
                panic!("v2")
            };
            assert_eq!(v2.signer_sponsoring_i_ds.len(), count);
            assert!(v2.signer_sponsoring_i_ds.iter().all(|id| id.0.is_none()));
            assert_eq!(v2.num_sponsored, 0);
            assert_eq!(v2.num_sponsoring, 0);
            let AccountEntryExtensionV2Ext::V3(v3) = v2.ext else {
                panic!("v3")
            };
            assert_eq!(v3.seq_ledger, 0);
            assert_eq!(v3.seq_time, TimePoint(0));
        }
    }
}

#[test]
fn fee_only_debits_and_refunds_preserve_native_extensions_without_promotion() {
    for version in 0..=3 {
        let original = rich_fee_entry(version);
        for delta in [-10_000, -100, 0, 100, i64::MAX - 10_000] {
            let actual = charged_account(&original, delta, None, 101).unwrap();
            let mut expected = original.clone();
            let LedgerEntryData::Account(account) = &mut expected.data else {
                panic!("account")
            };
            account.balance += delta;
            expected.last_modified_ledger_seq = 101;
            assert_eq!(xdr(&actual).unwrap(), xdr(&expected).unwrap());
        }
    }
}

#[test]
fn unrepresentable_fee_balance_fails_without_changing_rich_account_state() {
    for version in 0..=3 {
        let original = rich_fee_entry(version);
        let before = xdr(&original).unwrap();
        for delta in [-10_001, i64::MIN, i64::MAX] {
            for sequence in [None, Some((9, 124))] {
                assert_eq!(
                    charged_account(&original, delta, sequence, 101).unwrap_err(),
                    "fee source balance overflow"
                );
                assert_eq!(xdr(&original).unwrap(), before);
            }
        }
    }
}
