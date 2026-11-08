use super::*;

fn account(n: u8) -> AccountId {
    AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([n; 32])))
}
fn account_key(n: u8) -> LedgerKey {
    LedgerKey::Account(LedgerKeyAccount {
        account_id: account(n),
    })
}
fn mux(n: u8) -> MuxedAccount {
    MuxedAccount::Ed25519(Uint256([n; 32]))
}
fn op(body: OperationBody) -> Operation {
    Operation {
        source_account: None,
        body,
    }
}
fn envelope(body: OperationBody) -> TransactionV1Envelope {
    TransactionV1Envelope {
        tx: Transaction {
            source_account: mux(1),
            operations: vec![op(body)].try_into().unwrap(),
            ..Default::default()
        },
        signatures: VecM::default(),
    }
}
fn world(keys: &[LedgerKey], bypass: &[Hash]) -> World {
    let mut world = World::default();
    let mut settings = crate::tests::captured_settings(&world);
    settings.extend([
        ConfigSettingEntry::FrozenLedgerKeys(FrozenLedgerKeys {
            keys: keys
                .iter()
                .map(|key| EncodedLedgerKey(xdr(key).unwrap().try_into().unwrap()))
                .collect::<Vec<_>>()
                .try_into()
                .unwrap(),
        }),
        ConfigSettingEntry::FreezeBypassTxs(FreezeBypassTxs {
            tx_hashes: bypass.to_vec().try_into().unwrap(),
        }),
    ]);
    world.captured = Some(
        capture(
            json!({"label":"explicit native CAP77 unit inputs"}),
            settings
                .iter()
                .map(|setting| xdr(setting).unwrap())
                .collect(),
            None,
            world.config.sequence,
        )
        .unwrap(),
    );
    world
}
fn hash(world: &World, envelope: &TransactionEnvelope) -> Hash {
    Hash(
        envelope_auth::envelope_hash(
            world.config.network.as_slice().try_into().unwrap(),
            envelope,
        )
        .unwrap(),
    )
}
#[test]
fn source_and_explicit_operation_source_are_distinct_from_unrelated_accounts() {
    let mut tx = envelope(OperationBody::SetOptions(Default::default()));
    assert!(transaction_blocked(&world(&[account_key(1)], &[]), &tx).unwrap());
    assert!(!transaction_blocked(&world(&[account_key(2)], &[]), &tx).unwrap());
    let mut ops = tx.tx.operations.to_vec();
    ops[0].source_account = Some(mux(2));
    tx.tx.operations = ops.try_into().unwrap();
    assert!(transaction_blocked(&world(&[account_key(2)], &[]), &tx).unwrap());
    assert!(!transaction_blocked(&World::default(), &tx).unwrap());
}
#[test]
fn native_all_three_soroban_footprints_check_read_only_and_read_write_keys() {
    let key = LedgerKey::ContractCode(LedgerKeyContractCode {
        hash: Hash([3; 32]),
    });
    for body in [
        OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
            host_function: HostFunction::UploadContractWasm(Default::default()),
            auth: Default::default(),
        }),
        OperationBody::ExtendFootprintTtl(Default::default()),
        OperationBody::RestoreFootprint(Default::default()),
    ] {
        for write in [false, true] {
            let mut tx = envelope(body.clone());
            tx.tx.ext = TransactionExt::V1(SorobanTransactionData {
                resources: SorobanResources {
                    footprint: LedgerFootprint {
                        read_only: if write {
                            VecM::default()
                        } else {
                            vec![key.clone()].try_into().unwrap()
                        },
                        read_write: if write {
                            vec![key.clone()].try_into().unwrap()
                        } else {
                            VecM::default()
                        },
                    },
                    ..Default::default()
                },
                ..Default::default()
            });
            assert!(transaction_blocked(&world(&[key.clone()], &[]), &tx).unwrap());
            assert!(!transaction_blocked(&world(&[account_key(9)], &[]), &tx).unwrap());
        }
    }
}
#[test]
fn create_merge_and_revoke_freeze_only_their_actual_native_targets() {
    let ledger_key = LedgerKey::ContractCode(Default::default());
    for (body, target) in [
        (
            OperationBody::CreateAccount(CreateAccountOp {
                destination: account(2),
                starting_balance: 10,
            }),
            account_key(2),
        ),
        (OperationBody::AccountMerge(mux(2)), account_key(2)),
        (
            OperationBody::RevokeSponsorship(RevokeSponsorshipOp::LedgerEntry(ledger_key.clone())),
            ledger_key,
        ),
        (
            OperationBody::RevokeSponsorship(RevokeSponsorshipOp::Signer(
                RevokeSponsorshipOpSigner {
                    account_id: account(2),
                    signer_key: SignerKey::Ed25519(Uint256([4; 32])),
                },
            )),
            account_key(2),
        ),
    ] {
        let tx = envelope(body);
        assert!(transaction_blocked(&world(&[target], &[]), &tx).unwrap());
        assert!(!transaction_blocked(&world(&[account_key(3)], &[]), &tx).unwrap());
    }
}
#[test]
fn trustline_targets_follow_credit_asset_and_trustor_rules_not_issuer_accounts() {
    let asset4 = AlphaNum4 {
        asset_code: AssetCode4(*b"TEST"),
        issuer: account(8),
    };
    let asset12 = AlphaNum12 {
        asset_code: AssetCode12(*b"TWELVEASSET0"),
        issuer: account(8),
    };
    for (line, asset) in [
        (
            ChangeTrustAsset::CreditAlphanum4(asset4.clone()),
            TrustLineAsset::CreditAlphanum4(asset4.clone()),
        ),
        (
            ChangeTrustAsset::CreditAlphanum12(asset12.clone()),
            TrustLineAsset::CreditAlphanum12(asset12.clone()),
        ),
    ] {
        let tx = envelope(OperationBody::ChangeTrust(ChangeTrustOp {
            line,
            limit: 100,
        }));
        assert!(transaction_blocked(&world(&[trustline(account(1), asset)], &[]), &tx).unwrap());
        assert!(!transaction_blocked(&world(&[account_key(8)], &[]), &tx).unwrap());
    }
    let tx = envelope(OperationBody::SetTrustLineFlags(SetTrustLineFlagsOp {
        trustor: account(2),
        asset: Asset::CreditAlphanum4(asset4.clone()),
        clear_flags: 0,
        set_flags: 1,
    }));
    assert!(transaction_blocked(
        &world(
            &[trustline(
                account(2),
                TrustLineAsset::CreditAlphanum4(asset4)
            )],
            &[]
        ),
        &tx
    )
    .unwrap());
    assert!(
        !transaction_blocked(&world(&[account_key(2)], &[]), &tx).unwrap(),
        "Core flags operation checks target trustline, not standalone trustor account"
    );
}
#[test]
fn native_no_extra_target_checks_for_options_sponsorship_or_poolshare_line() {
    let pool = LiquidityPoolParameters::LiquidityPoolConstantProduct(Default::default());
    for body in [
        OperationBody::SetOptions(SetOptionsOp {
            inflation_dest: Some(account(2)),
            ..Default::default()
        }),
        OperationBody::BeginSponsoringFutureReserves(BeginSponsoringFutureReservesOp {
            sponsored_id: account(2),
        }),
        OperationBody::EndSponsoringFutureReserves,
        OperationBody::ChangeTrust(ChangeTrustOp {
            line: ChangeTrustAsset::PoolShare(pool),
            limit: 100,
        }),
    ] {
        assert!(!transaction_blocked(&world(&[account_key(2)], &[]), &envelope(body)).unwrap());
    }
}
#[test]
fn bypass_uses_contents_hash_not_full_wire_wrong_network_or_parent_domain() {
    let tx = envelope(OperationBody::SetOptions(Default::default()));
    let wire = TransactionEnvelope::Tx(tx.clone());
    let initial = world(&[account_key(1)], &[]);
    let correct = hash(&initial, &wire);
    assert!(!transaction_blocked(&world(&[account_key(1)], &[correct.clone()]), &tx).unwrap());
    let full = Hash(Sha256::digest(xdr(&wire).unwrap()).into());
    let mut different = World::default();
    different.config.network[0] ^= 1;
    for wrong in [full, hash(&different, &wire), Hash([0; 32])] {
        assert!(transaction_blocked(&world(&[account_key(1)], &[wrong]), &tx).unwrap());
    }
    let mut modified = tx.clone();
    modified.tx.fee += 1;
    assert!(transaction_blocked(&world(&[account_key(1)], &[correct]), &modified).unwrap());
}
#[test]
fn standalone_inner_uses_own_hash_while_wrapped_inner_and_payer_use_outer_hash() {
    let inner = envelope(OperationBody::SetOptions(Default::default()));
    let outer = FeeBumpTransactionEnvelope {
        tx: FeeBumpTransaction {
            fee_source: mux(2),
            fee: 200,
            inner_tx: FeeBumpTransactionInnerTx::Tx(inner.clone()),
            ..Default::default()
        },
        signatures: VecM::default(),
    };
    let base = world(&[account_key(1), account_key(2)], &[]);
    let inner_hash = hash(&base, &TransactionEnvelope::Tx(inner.clone()));
    let outer_hash = hash(&base, &TransactionEnvelope::TxFeeBump(outer.clone()));
    assert_ne!(inner_hash, outer_hash);
    for (bypass, inner_blocked, outer_blocked) in [
        (vec![], true, true),
        (vec![inner_hash.clone()], false, true),
        (vec![outer_hash.clone()], true, false),
        (vec![inner_hash, outer_hash.clone()], false, false),
    ] {
        let world = world(&[account_key(1), account_key(2)], &bypass);
        assert_eq!(transaction_blocked(&world, &inner).unwrap(), inner_blocked);
        assert_eq!(fee_source_blocked(&world, &outer).unwrap(), outer_blocked);
        assert_eq!(
            transaction_blocked_by_hash(&world, &inner, outer_hash.0).unwrap(),
            outer_blocked,
            "Core forwards outer contents hash to inner freeze predicate"
        );
    }
}
#[test]
fn captured_raw_settings_are_preserved_while_native_lookup_deduplicates_keys_and_hashes() {
    let key = account_key(1);
    let tx = envelope(OperationBody::SetOptions(Default::default()));
    let value = hash(&World::default(), &TransactionEnvelope::Tx(tx));
    let world = world(&[key.clone(), key], &[value.clone(), value]);
    let captured = world.captured.unwrap();
    assert_eq!(captured.frozen.keys.len(), 1);
    assert_eq!(captured.frozen.bypass.len(), 1);
    let ConfigSettingEntry::FrozenLedgerKeys(raw) =
        read(&captured.settings[&ConfigSettingId::FrozenLedgerKeys]).unwrap()
    else {
        panic!()
    };
    assert_eq!(
        raw.keys.len(),
        2,
        "do not rewrite source records while normalizing native lookup semantics"
    );
}
#[test]
fn exact_active_freeze_settings_and_native_cache_survive_logical_snapshot_roundtrip() {
    let tx = envelope(OperationBody::SetOptions(Default::default()));
    let world = world(&[account_key(1)], &[]);
    let (mut meta, blobs) = export(&world).unwrap();
    meta["op"] = json!("import");
    let mut restored = World::default();
    dispatch(&mut restored, meta, blobs).unwrap();
    assert_eq!(export(&restored).unwrap(), export(&world).unwrap());
    assert!(transaction_blocked(&restored, &tx).unwrap());
}
