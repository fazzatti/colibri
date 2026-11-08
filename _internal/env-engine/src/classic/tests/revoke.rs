use super::super::{entries, revoke as native, set_options};
use super::*;

fn result(code: RevokeSponsorshipResult) -> OperationResult {
    OperationResult::OpInner(OperationResultTr::RevokeSponsorship(code))
}
fn success() -> OperationResult {
    result(RevokeSponsorshipResult::Success)
}
fn store(world: &mut World, entry: LedgerEntry) {
    world
        .entries
        .insert(xdr(&entry.to_key()).unwrap(), (xdr(&entry).unwrap(), None));
}
fn setup() -> World {
    let mut world = World::default();
    for byte in 1..=4 {
        add(&mut world, id(byte), 1_000_000_000);
    }
    world.config.sequence += 1;
    world
}
fn balance(world: &mut World, who: &AccountId, amount: i64) {
    let mut entry = load_account(world, who).unwrap();
    account_mut(&mut entry).unwrap().balance = amount;
    store(world, entry);
}
fn counts(world: &World, who: &AccountId) -> (u32, u32) {
    accounting::sponsorship(account(&load_account(world, who).unwrap()).unwrap())
}
fn signer_keys() -> [SignerKey; 4] {
    [
        SignerKey::Ed25519(Uint256([10; 32])),
        SignerKey::PreAuthTx(Uint256([11; 32])),
        SignerKey::HashX(Uint256([12; 32])),
        SignerKey::Ed25519SignedPayload(SignerKeyEd25519SignedPayload {
            ed25519: Uint256([13; 32]),
            payload: vec![1, 2, 3].try_into().unwrap(),
        }),
    ]
}
// State-level fixtures deliberately exercise all eligible existing entry types.
// They do not expose their excluded creation operations or claim Core parity.
fn target(world: &mut World, kind: usize) -> (RevokeSponsorshipOp, u32) {
    if kind == 0 {
        return (
            RevokeSponsorshipOp::LedgerEntry(read(&account_key(&id(1)).unwrap()).unwrap()),
            2,
        );
    }
    if kind >= 6 {
        let key = signer_keys()[kind - 6].clone();
        assert_eq!(
            set_options::apply(
                world,
                &id(1),
                &SetOptionsOp {
                    signer: Some(Signer {
                        key: key.clone(),
                        weight: 1
                    }),
                    ..Default::default()
                },
                None,
            )
            .unwrap(),
            OperationResult::OpInner(OperationResultTr::SetOptions(SetOptionsResult::Success))
        );
        return (
            RevokeSponsorshipOp::Signer(RevokeSponsorshipOpSigner {
                account_id: id(1),
                signer_key: key,
            }),
            1,
        );
    }
    let data = match kind {
        1..=3 => LedgerEntryData::Trustline(TrustLineEntry {
            account_id: id(1),
            asset: match kind {
                1 => TrustLineAsset::CreditAlphanum4(AlphaNum4 {
                    asset_code: AssetCode4(*b"FIFO"),
                    issuer: id(4),
                }),
                2 => TrustLineAsset::CreditAlphanum12(AlphaNum12 {
                    asset_code: AssetCode12(*b"FIFOTWELVE12"),
                    issuer: id(4),
                }),
                _ => TrustLineAsset::PoolShare(PoolId(Hash([9; 32]))),
            },
            limit: i64::MAX,
            flags: 1,
            ..Default::default()
        }),
        4 => LedgerEntryData::Offer(OfferEntry {
            seller_id: id(1),
            offer_id: 1,
            buying: Asset::CreditAlphanum4(AlphaNum4 {
                asset_code: AssetCode4(*b"FIFO"),
                issuer: id(4),
            }),
            selling: Asset::Native,
            amount: 1,
            price: Price { n: 1, d: 1 },
            ..Default::default()
        }),
        5 => LedgerEntryData::Data(DataEntry {
            account_id: id(1),
            data_name: String64(vec![b'x'].try_into().unwrap()),
            data_value: DataValue(vec![7].try_into().unwrap()),
            ..Default::default()
        }),
        _ => unreachable!(),
    };
    let units = accounting::entry_units(&data).unwrap().0;
    let entry = LedgerEntry {
        data,
        ..Default::default()
    };
    assert_eq!(
        entries::create(world, &entry, &id(1), None).unwrap(),
        entries::Created::Success
    );
    (RevokeSponsorshipOp::LedgerEntry(entry.to_key()), units)
}
fn claimable(world: &mut World, units: u32) -> RevokeSponsorshipOp {
    let entry = LedgerEntry {
        data: LedgerEntryData::ClaimableBalance(ClaimableBalanceEntry {
            balance_id: ClaimableBalanceId::ClaimableBalanceIdTypeV0(Hash([8; 32])),
            claimants: (0..units)
                .map(|i| {
                    Claimant::ClaimantTypeV0(ClaimantV0 {
                        destination: id(10 + i as u8),
                        predicate: ClaimPredicate::Unconditional,
                    })
                })
                .collect::<Vec<_>>()
                .try_into()
                .unwrap(),
            asset: Asset::Native,
            amount: 1,
            ..Default::default()
        }),
        ext: LedgerEntryExt::V1(LedgerEntryExtensionV1 {
            sponsoring_id: SponsorshipDescriptor(Some(id(2))),
            ext: LedgerEntryExtensionV1Ext::V0,
        }),
        ..Default::default()
    };
    let op = RevokeSponsorshipOp::LedgerEntry(entry.to_key());
    store(world, entry);
    let mut sponsor = load_account(world, &id(2)).unwrap();
    accounts::prepare_v2(account_mut(&mut sponsor).unwrap())
        .unwrap()
        .num_sponsoring += units;
    store(world, sponsor);
    op
}

#[test]
fn revoke_all_native_entry_and_signer_ownership_transitions_preserve_value_and_subentries() {
    for kind in 0..10 {
        let mut world = setup();
        let (op, units) = target(&mut world, kind);
        let original = load_account(&world, &id(1)).unwrap();
        let subentries = account(&original).unwrap().num_sub_entries;
        let owner_balance = account(&original).unwrap().balance;
        assert_eq!(
            native::apply(&mut world, &id(1), &op, Some(&id(2))).unwrap(),
            success()
        );
        assert_eq!(counts(&world, &id(1)), (0, units));
        assert_eq!(counts(&world, &id(2)), (units, 0));
        let owner_before_transfer = load_account(&world, &id(1)).unwrap();
        world.config.sequence += 1;
        assert_eq!(
            native::apply(&mut world, &id(2), &op, Some(&id(3))).unwrap(),
            success()
        );
        assert_eq!(counts(&world, &id(1)), (0, units));
        assert_eq!(counts(&world, &id(2)), (0, 0));
        assert_eq!(counts(&world, &id(3)), (units, 0));
        if (1..6).contains(&kind) {
            assert_eq!(
                load_account(&world, &id(1)).unwrap(),
                owner_before_transfer,
                "entry transfer never mutably loads its beneficiary account"
            );
        }
        // Sponsoring the old sponsor by the beneficiary returns reserve to it.
        assert_eq!(
            native::apply(&mut world, &id(3), &op, Some(&id(1))).unwrap(),
            success()
        );
        assert_eq!(counts(&world, &id(1)), (0, 0));
        assert_eq!(counts(&world, &id(3)), (0, 0));
        let owner = load_account(&world, &id(1)).unwrap();
        assert_eq!(account(&owner).unwrap().num_sub_entries, subentries);
        assert_eq!(account(&owner).unwrap().balance, owner_balance);
        assert_eq!(
            account(&owner).unwrap().signers,
            account(&original).unwrap().signers
        );
        let prior = snapshot(&world);
        assert_eq!(
            native::apply(&mut world, &id(1), &op, None).unwrap(),
            success()
        );
        assert_eq!(
            snapshot(&world),
            prior,
            "same-ledger mutable no-op retains XDR"
        );
    }
}

#[test]
fn revoke_removal_and_establishment_reserve_boundaries_use_actual_units_and_are_atomic() {
    for kind in 0..10 {
        for delta in [-1, 0, 1] {
            let mut world = setup();
            let (op, units) = target(&mut world, kind);
            let reserve = i64::from(info(&world.config).unwrap().base_reserve);
            balance(
                &mut world,
                &id(2),
                2 * reserve + i64::from(units) * reserve + delta,
            );
            let before = snapshot(&world);
            let expected = if delta < 0 {
                result(RevokeSponsorshipResult::LowReserve)
            } else {
                success()
            };
            assert_eq!(
                native::apply(&mut world, &id(1), &op, Some(&id(2))).unwrap(),
                expected
            );
            if delta < 0 {
                assert_eq!(snapshot(&world), before);
                continue;
            }
            let minimum = accounting::minimum_balance(
                account(&load_account(&world, &id(1)).unwrap()).unwrap(),
                reserve as u32,
            )
            .unwrap();
            balance(
                &mut world,
                &id(1),
                minimum + i64::from(units) * reserve + delta,
            );
            assert_eq!(
                native::apply(&mut world, &id(2), &op, None).unwrap(),
                success()
            );
        }
        let mut world = setup();
        let (op, units) = target(&mut world, kind);
        assert_eq!(
            native::apply(&mut world, &id(1), &op, Some(&id(2))).unwrap(),
            success()
        );
        let reserve = info(&world.config).unwrap().base_reserve;
        let minimum = accounting::minimum_balance(
            account(&load_account(&world, &id(1)).unwrap()).unwrap(),
            reserve,
        )
        .unwrap();
        balance(
            &mut world,
            &id(1),
            minimum + i64::from(units) * i64::from(reserve) - 1,
        );
        let before = snapshot(&world);
        assert_eq!(
            native::apply(&mut world, &id(2), &op, None).unwrap(),
            result(RevokeSponsorshipResult::LowReserve)
        );
        assert_eq!(snapshot(&world), before);
    }
}

#[test]
fn revoke_transfer_and_noop_do_not_require_beneficiary_reserve_or_promote_legacy_fields() {
    for kind in 0..10 {
        let mut world = setup();
        let (op, units) = target(&mut world, kind);
        balance(&mut world, &id(1), 0);
        let owner = load_account(&world, &id(1)).unwrap();
        assert_eq!(
            native::apply(&mut world, &id(1), &op, None).unwrap(),
            success()
        );
        assert_eq!(load_account(&world, &id(1)).unwrap().data, owner.data);
        assert_eq!(
            native::apply(&mut world, &id(1), &op, Some(&id(2))).unwrap(),
            success()
        );
        assert_eq!(
            native::apply(&mut world, &id(2), &op, Some(&id(3))).unwrap(),
            success()
        );
        assert_eq!(counts(&world, &id(1)), (0, units));
        let before = snapshot(&world);
        assert_eq!(
            native::apply(&mut world, &id(3), &op, None).unwrap(),
            result(RevokeSponsorshipResult::LowReserve)
        );
        assert_eq!(snapshot(&world), before);
    }
}

#[test]
fn revoke_claimable_balances_only_transfer_claimant_dependent_units_without_beneficiary() {
    for units in [1, 2, 10] {
        let mut world = setup();
        let op = claimable(&mut world, units);
        let before = snapshot(&world);
        for future in [None, Some(id(2))] {
            assert_eq!(
                native::apply(&mut world, &id(2), &op, future.as_ref()).unwrap(),
                result(RevokeSponsorshipResult::OnlyTransferable)
            );
            assert_eq!(snapshot(&world), before);
        }
        assert_eq!(
            native::apply(&mut world, &id(1), &op, Some(&id(3))).unwrap(),
            result(RevokeSponsorshipResult::NotSponsor)
        );
        assert_eq!(snapshot(&world), before);
        balance(&mut world, &id(2), 0);
        let old_subentries = account(&load_account(&world, &id(2)).unwrap())
            .unwrap()
            .num_sub_entries;
        assert_eq!(
            native::apply(&mut world, &id(2), &op, Some(&id(3))).unwrap(),
            success()
        );
        assert_eq!(counts(&world, &id(2)), (0, 0));
        assert_eq!(counts(&world, &id(3)), (units, 0));
        assert_eq!(
            account(&load_account(&world, &id(2)).unwrap())
                .unwrap()
                .num_sub_entries,
            old_subentries
        );
        assert!((10..20).all(|b| !world.entries.contains_key(&account_key(&id(b)).unwrap())));
    }
}

#[test]
fn revoke_validity_missing_targets_permission_and_empty_payload_lookup_have_native_precedence() {
    let mut world = setup();
    let (line_op, _) = target(&mut world, 1);
    let mut malformed = vec![
        LedgerKey::Trustline(LedgerKeyTrustLine {
            account_id: id(1),
            asset: TrustLineAsset::Native,
        }),
        LedgerKey::Offer(LedgerKeyOffer {
            seller_id: id(1),
            offer_id: 0,
        }),
        LedgerKey::Offer(LedgerKeyOffer {
            seller_id: id(1),
            offer_id: -1,
        }),
        LedgerKey::LiquidityPool(LedgerKeyLiquidityPool {
            liquidity_pool_id: PoolId(Hash([0; 32])),
        }),
        LedgerKey::Ttl(LedgerKeyTtl {
            key_hash: Hash([0; 32]),
        }),
        LedgerKey::ContractCode(LedgerKeyContractCode {
            hash: Hash([0; 32]),
        }),
        LedgerKey::ConfigSetting(LedgerKeyConfigSetting {
            config_setting_id: ConfigSettingId::ContractMaxSizeBytes,
        }),
        LedgerKey::ContractData(LedgerKeyContractData {
            contract: ScAddress::Account(id(1)),
            key: ScVal::U32(0),
            durability: ContractDataDurability::Persistent,
        }),
    ];
    for code in [*b"F\0FO", *b"F!FO", [0; 4]] {
        malformed.push(LedgerKey::Trustline(LedgerKeyTrustLine {
            account_id: id(1),
            asset: TrustLineAsset::CreditAlphanum4(AlphaNum4 {
                asset_code: AssetCode4(code),
                issuer: id(4),
            }),
        }));
    }
    malformed.push(LedgerKey::Trustline(LedgerKeyTrustLine {
        account_id: id(4),
        asset: TrustLineAsset::CreditAlphanum4(AlphaNum4 {
            asset_code: AssetCode4(*b"FIFO"),
            issuer: id(4),
        }),
    }));
    for name in [vec![], vec![0], vec![31], vec![127], vec![255]] {
        malformed.push(LedgerKey::Data(LedgerKeyData {
            account_id: id(1),
            data_name: String64(name.try_into().unwrap()),
        }));
    }
    let before = snapshot(&world);
    for key in malformed {
        assert_eq!(
            native::apply(
                &mut world,
                &id(9),
                &RevokeSponsorshipOp::LedgerEntry(key),
                None
            )
            .unwrap(),
            result(RevokeSponsorshipResult::Malformed)
        );
        assert_eq!(snapshot(&world), before);
    }
    assert_eq!(
        native::apply(&mut world, &id(2), &line_op, None).unwrap(),
        result(RevokeSponsorshipResult::NotSponsor)
    );
    for op in [
        RevokeSponsorshipOp::LedgerEntry(read(&account_key(&id(9)).unwrap()).unwrap()),
        RevokeSponsorshipOp::Signer(RevokeSponsorshipOpSigner {
            account_id: id(9),
            signer_key: signer_keys()[0].clone(),
        }),
        RevokeSponsorshipOp::Signer(RevokeSponsorshipOpSigner {
            account_id: id(1),
            signer_key: SignerKey::Ed25519SignedPayload(SignerKeyEd25519SignedPayload {
                ed25519: Uint256([1; 32]),
                payload: Default::default(),
            }),
        }),
    ] {
        assert_eq!(
            native::apply(&mut world, &id(2), &op, None).unwrap(),
            result(RevokeSponsorshipResult::DoesNotExist)
        );
        assert_eq!(snapshot(&world), before);
    }
}

#[test]
fn revoke_transfer_failures_and_corrupt_counts_leave_all_native_entries_atomic() {
    let mut world = setup();
    let (op, units) = target(&mut world, 0);
    assert_eq!(
        native::apply(&mut world, &id(1), &op, Some(&id(2))).unwrap(),
        success()
    );
    let before = snapshot(&world);
    assert!(native::apply(&mut world, &id(2), &op, Some(&id(9)))
        .unwrap_err()
        .contains("missing validated"));
    assert_eq!(snapshot(&world), before);
    balance(
        &mut world,
        &id(3),
        10_000_000 + i64::from(units) * 5_000_000 - 1,
    );
    let before = snapshot(&world);
    assert_eq!(
        native::apply(&mut world, &id(2), &op, Some(&id(3))).unwrap(),
        result(RevokeSponsorshipResult::LowReserve)
    );
    assert_eq!(snapshot(&world), before);
    balance(&mut world, &id(3), i64::MAX);
    let mut sponsor = load_account(&world, &id(3)).unwrap();
    accounts::prepare_v2(account_mut(&mut sponsor).unwrap())
        .unwrap()
        .num_sponsoring = u32::MAX;
    store(&mut world, sponsor);
    let before = snapshot(&world);
    assert_eq!(
        native::apply(&mut world, &id(2), &op, Some(&id(3))).unwrap(),
        OperationResult::OpTooManySponsoring
    );
    assert_eq!(snapshot(&world), before);
    let mut old = load_account(&world, &id(2)).unwrap();
    accounts::prepare_v2(account_mut(&mut old).unwrap())
        .unwrap()
        .num_sponsoring = units - 1;
    store(&mut world, old);
    let before = snapshot(&world);
    assert!(native::apply(&mut world, &id(2), &op, None)
        .unwrap_err()
        .contains("insufficient numSponsoring"));
    assert_eq!(snapshot(&world), before);
}

#[test]
fn revoke_signer_vectors_retain_other_sponsors_weights_and_failed_transitions() {
    let mut world = setup();
    let (first, _) = target(&mut world, 6);
    let (second, _) = target(&mut world, 7);
    assert_eq!(
        native::apply(&mut world, &id(1), &first, Some(&id(2))).unwrap(),
        success()
    );
    assert_eq!(
        native::apply(&mut world, &id(1), &second, Some(&id(3))).unwrap(),
        success()
    );
    assert_eq!(
        native::apply(&mut world, &id(2), &first, Some(&id(4))).unwrap(),
        success()
    );
    assert_eq!(counts(&world, &id(1)), (0, 2));
    assert_eq!(counts(&world, &id(2)), (0, 0));
    assert_eq!(counts(&world, &id(3)), (1, 0));
    assert_eq!(counts(&world, &id(4)), (1, 0));
    let owner = load_account(&world, &id(1)).unwrap();
    let AccountEntryExt::V1(v1) = &account(&owner).unwrap().ext else {
        panic!("v1")
    };
    let AccountEntryExtensionV1Ext::V2(v2) = &v1.ext else {
        panic!("v2")
    };
    assert_eq!(
        v2.signer_sponsoring_i_ds.to_vec(),
        vec![
            SponsorshipDescriptor(Some(id(4))),
            SponsorshipDescriptor(Some(id(3)))
        ]
    );
    assert_eq!(account(&owner).unwrap().signers.len(), 2);
    let mut broken = owner;
    accounts::prepare_v2(account_mut(&mut broken).unwrap())
        .unwrap()
        .num_sponsored = 0;
    store(&mut world, broken);
    let before = snapshot(&world);
    assert!(native::apply(&mut world, &id(4), &first, None)
        .unwrap_err()
        .contains("insufficient numSponsored"));
    assert_eq!(snapshot(&world), before);
    // Transfer, unlike removal, does not recheck the beneficiary counter.
    assert_eq!(
        native::apply(&mut world, &id(4), &first, Some(&id(2))).unwrap(),
        success()
    );
    let mut broken = load_account(&world, &id(1)).unwrap();
    accounts::prepare_v2(account_mut(&mut broken).unwrap())
        .unwrap()
        .signer_sponsoring_i_ds = Default::default();
    store(&mut world, broken);
    let before = snapshot(&world);
    assert!(native::apply(&mut world, &id(2), &first, None)
        .unwrap_err()
        .contains("bad signer sponsorships"));
    assert_eq!(snapshot(&world), before);
}

fn signed(
    world: &World,
    payer: &ed25519_dalek::SigningKey,
    keys: &[&ed25519_dalek::SigningKey],
    operations: Vec<Operation>,
) -> TransactionV1Envelope {
    use ed25519_dalek::Signer as _;
    let identity = fixture_signing::account_id(payer);
    let mut envelope = TransactionV1Envelope {
        tx: Transaction {
            source_account: MuxedAccount::Ed25519(Uint256(payer.verifying_key().to_bytes())),
            fee: 100 * operations.len() as u32,
            seq_num: SequenceNumber(
                account(&load_account(world, &identity).unwrap())
                    .unwrap()
                    .seq_num
                    .0
                    + 1,
            ),
            operations: operations.try_into().unwrap(),
            ..Default::default()
        },
        signatures: Default::default(),
    };
    let hash = envelope_auth::envelope_hash(
        world.config.network.as_slice().try_into().unwrap(),
        &TransactionEnvelope::Tx(envelope.clone()),
    )
    .unwrap();
    envelope.signatures = keys
        .iter()
        .map(|key| {
            let public = key.verifying_key().to_bytes();
            DecoratedSignature {
                hint: SignatureHint(public[28..].try_into().unwrap()),
                signature: key.sign(&hash).to_bytes().to_vec().try_into().unwrap(),
            }
        })
        .collect::<Vec<_>>()
        .try_into()
        .unwrap();
    envelope
}
fn operation(source: &AccountId, body: OperationBody) -> Operation {
    let PublicKey::PublicKeyTypeEd25519(key) = &source.0;
    Operation {
        source_account: Some(MuxedAccount::Ed25519(key.clone())),
        body,
    }
}
fn sponsorship_batch(new: &AccountId, old: &AccountId, op: &RevokeSponsorshipOp) -> Vec<Operation> {
    vec![
        operation(
            new,
            OperationBody::BeginSponsoringFutureReserves(BeginSponsoringFutureReservesOp {
                sponsored_id: old.clone(),
            }),
        ),
        operation(old, OperationBody::RevokeSponsorship(op.clone())),
        operation(old, OperationBody::EndSponsoringFutureReserves),
    ]
}

#[test]
fn signed_revoke_batches_keep_real_authorization_payer_state_and_later_failure_rollback() {
    use super::super::transaction as parent;
    use ed25519_dalek::SigningKey;
    let keys = [1, 2, 3].map(|b| SigningKey::from_bytes(&[b; 32]));
    let ids = keys.each_ref().map(fixture_signing::account_id);
    let mut world = World::default();
    for who in &ids {
        add(&mut world, who.clone(), 1_000_000_000);
    }
    world.config.sequence += 1;
    let op = RevokeSponsorshipOp::LedgerEntry(read(&account_key(&ids[0]).unwrap()).unwrap());
    // Owner pays for its own establishment. Sponsor and owner consent using
    // real signatures; the one shared target/fee entry must retain both writes.
    let envelope = signed(
        &world,
        &keys[0],
        &[&keys[0], &keys[1]],
        sponsorship_batch(&ids[1], &ids[0], &op),
    );
    let outcome = parent::apply_v1_with_events(&mut world, envelope, None, true).unwrap();
    assert!(outcome.included);
    assert!(matches!(
        outcome.result.result,
        TransactionResultResult::TxSuccess(_)
    ));
    assert_eq!(outcome.result.fee_charged, 300);
    assert_eq!(counts(&world, &ids[0]), (0, 2));
    assert_eq!(counts(&world, &ids[1]), (2, 0));
    let owner = load_account(&world, &ids[0]).unwrap();
    assert_eq!(account(&owner).unwrap().balance, 1_000_000_000 - 300);
    let envelope = signed(
        &world,
        &keys[0],
        &[&keys[0], &keys[1], &keys[2]],
        sponsorship_batch(&ids[2], &ids[1], &op),
    );
    let outcome = parent::apply_v1_with_events(&mut world, envelope, None, true).unwrap();
    assert!(outcome.included);
    assert!(matches!(
        outcome.result.result,
        TransactionResultResult::TxSuccess(_)
    ));
    assert_eq!(counts(&world, &ids[0]), (0, 2));
    assert_eq!(counts(&world, &ids[1]), (0, 0));
    assert_eq!(counts(&world, &ids[2]), (2, 0));
    assert_eq!(
        account(&load_account(&world, &ids[0]).unwrap())
            .unwrap()
            .balance,
        1_000_000_000 - 600
    );
    let before = world.entries.clone();
    let operations = vec![
        operation(&ids[2], OperationBody::RevokeSponsorship(op.clone())),
        operation(
            &ids[2],
            OperationBody::CreateAccount(CreateAccountOp {
                destination: ids[1].clone(),
                starting_balance: 10_000_000,
            }),
        ),
    ];
    let envelope = signed(&world, &keys[2], &[&keys[2]], operations);
    let outcome = parent::apply_v1_with_events(&mut world, envelope, None, true).unwrap();
    assert!(outcome.included);
    assert_eq!(
        outcome.result.result,
        TransactionResultResult::TxFailed(
            vec![
                success(),
                OperationResult::OpInner(OperationResultTr::CreateAccount(
                    CreateAccountResult::AlreadyExist
                ))
            ]
            .try_into()
            .unwrap()
        )
    );
    assert_eq!(outcome.result.fee_charged, 200);
    assert_eq!(counts(&world, &ids[0]), (0, 2));
    assert_eq!(counts(&world, &ids[2]), (2, 0));
    for identity in [&ids[0], &ids[1]] {
        assert_eq!(
            world.entries[&account_key(identity).unwrap()],
            before[&account_key(identity).unwrap()],
            "later operation failure restores target and uninvolved sponsor exactly"
        );
    }
    let payer_before: LedgerEntry = read(&before[&account_key(&ids[2]).unwrap()].0).unwrap();
    let payer_after = load_account(&world, &ids[2]).unwrap();
    assert_eq!(
        account(&payer_after).unwrap().balance,
        account(&payer_before).unwrap().balance - 200
    );
    assert_eq!(
        account(&payer_after).unwrap().seq_num.0,
        account(&payer_before).unwrap().seq_num.0 + 1
    );
    let TransactionMeta::V4(meta) = outcome.metadata.unwrap() else {
        panic!("V4")
    };
    assert!(
        meta.operations.is_empty(),
        "failed transaction has no successful operation metadata"
    );
    assert_eq!(meta.events.len(), 1, "actual fee event survives rollback");
    // Missing sponsor consent is a native pre-inclusion failure, not an auth
    // shortcut or a charged operation failure.
    let envelope = signed(
        &world,
        &keys[0],
        &[&keys[0], &keys[2]],
        sponsorship_batch(&ids[1], &ids[2], &op),
    );
    let before = snapshot(&world);
    let outcome = parent::apply_v1(&mut world, envelope, None).unwrap();
    assert!(!outcome.included);
    assert!(outcome.metadata.is_none());
    assert!(outcome.fee_changes.0.is_empty());
    assert_eq!(snapshot(&world), before);
}
