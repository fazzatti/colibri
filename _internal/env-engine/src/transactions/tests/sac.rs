use super::*;

fn asset4(code: [u8; 4]) -> Asset {
    Asset::CreditAlphanum4(AlphaNum4 {
        asset_code: AssetCode4(code),
        issuer: source(),
    })
}
fn asset12(code: [u8; 12]) -> Asset {
    Asset::CreditAlphanum12(AlphaNum12 {
        asset_code: AssetCode12(code),
        issuer: source(),
    })
}
fn deployment(asset: Asset, v2: bool) -> Operation {
    let preimage = ContractIdPreimage::Asset(asset);
    let host_function = if v2 {
        HostFunction::CreateContractV2(CreateContractArgsV2 {
            contract_id_preimage: preimage,
            executable: ContractExecutable::StellarAsset,
            constructor_args: VecM::default(),
        })
    } else {
        HostFunction::CreateContract(CreateContractArgs {
            contract_id_preimage: preimage,
            executable: ContractExecutable::StellarAsset,
        })
    };
    Operation {
        source_account: None,
        body: OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
            host_function,
            auth: VecM::default(),
        }),
    }
}

#[test]
fn resource_refund_capacity_keeps_successful_operation_when_payer_cannot_receive_refund() {
    // Core TransactionFrame::refundSorobanFee skips an unreceivable refund;
    // it does not erase the already-applied operation or sequence effects.
    for headroom in [1_000_000i64, 0] {
        let initial_balance = i64::MAX - headroom;
        let mut world = world(initial_balance);
        let settings = crate::tests::captured_settings(&world);
        world.captured = Some(
            network::capture(
                json!({"label":"refund-capacity signed application"}),
                settings.iter().map(|entry| xdr(entry).unwrap()).collect(),
                None,
                world.config.sequence,
            )
            .unwrap(),
        );
        let sender_key = SigningKey::from_bytes(&[89; 32]);
        let sender = fixture_signing::account_id(&sender_key);
        dispatch(
            &mut world,
            json!({"op":"account","balance":"1000000000","sequence":"0"}),
            vec![sender_key.verifying_key().to_bytes().to_vec()],
        )
        .unwrap();
        let OperationBody::InvokeHostFunction(deploy) = deployment(Asset::Native, true).body else {
            unreachable!()
        };
        let created = dispatch(
            &mut world,
            json!({"op":"invoke","authMode":"record"}),
            vec![
                xdr(&deploy.host_function).unwrap(),
                xdr(&source()).unwrap(),
                xdr(&VecM::<SorobanAuthorizationEntry>::default()).unwrap(),
            ],
        )
        .unwrap();
        assert_eq!(created.0["success"], true, "{}", created.0);
        let ScVal::Address(address) =
            read(&created.1[index(&created.0, "value").unwrap()]).unwrap()
        else {
            panic!("native SAC address")
        };
        let allowance = 1_000_000i64;
        let reserved = allowance + i64::from(world.config.base_fee);
        let arguments = InvokeContractArgs {
            contract_address: address.clone(),
            function_name: ScSymbol(b"transfer".to_vec().try_into().unwrap()),
            args: vec![
                ScVal::Address(ScAddress::Account(sender.clone())),
                ScVal::Address(ScAddress::Account(source())),
                ScVal::I128(Int128Parts {
                    hi: 0,
                    lo: reserved as u64,
                }),
            ]
            .try_into()
            .unwrap(),
        };
        let operation = Operation {
            source_account: Some(MuxedAccount::Ed25519(Uint256(
                sender_key.verifying_key().to_bytes(),
            ))),
            body: OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
                host_function: HostFunction::InvokeContract(arguments.clone()),
                auth: vec![SorobanAuthorizationEntry {
                    credentials: SorobanCredentials::SourceAccount,
                    root_invocation: SorobanAuthorizedInvocation {
                        function: SorobanAuthorizedFunction::ContractFn(arguments),
                        sub_invocations: VecM::default(),
                    },
                }]
                .try_into()
                .unwrap(),
            }),
        };
        let mut keys = vec![source(), sender.clone()]
            .into_iter()
            .map(|account_id| LedgerKey::Account(LedgerKeyAccount { account_id }))
            .collect::<Vec<_>>();
        keys.sort();
        let mut input = envelope(operation, keys, allowance, reserved as u32);
        let data = data_mut(&mut input);
        data.resources.footprint.read_only = vec![LedgerKey::ContractData(LedgerKeyContractData {
            contract: address,
            key: ScVal::LedgerKeyContractInstance,
            durability: ContractDataDurability::Persistent,
        })]
        .try_into()
        .unwrap();
        data.resources.instructions = 10_000_000;
        data.resources.disk_read_bytes = 100_000;
        data.resources.write_bytes = 100_000;
        let signed = signed_by(&world, &input, &[fixture_signing::unit_key(), sender_key]);
        let before = snapshot(&world);
        let validation = super::super::validate(&mut world, &signed, None).unwrap();
        assert_eq!(
            validation.0["accepted"],
            true,
            "{:?}: {}",
            result(&validation),
            validation.0
        );
        assert_eq!(snapshot(&world), before);
        let reply = super::super::apply(&mut world, &signed, None)
            .expect("a blocked refund preserves the included successful operation");
        assert!(
            matches!(result(&reply).result, TransactionResultResult::TxSuccess(_)),
            "{}",
            reply.0
        );
        let refunded: i64 = reply.0["fees"]["refunded"]
            .as_str()
            .unwrap()
            .parse()
            .unwrap();
        if headroom == 0 {
            assert_eq!(refunded, 0);
            assert_eq!(result(&reply).fee_charged, reserved);
            assert!(reply.0["txChangesAfter"].as_array().unwrap().is_empty());
        } else {
            assert!(refunded > 0 && refunded <= headroom);
            assert_eq!(result(&reply).fee_charged, reserved - refunded);
            assert_eq!(reply.0["txChangesAfter"].as_array().unwrap().len(), 1);
        }
        assert_eq!(account(&world).balance, initial_balance + refunded);
        assert_eq!(account(&world).seq_num.0, 1);
        let sender_entry: LedgerEntry = read(
            &world.entries
                [&xdr(&LedgerKey::Account(LedgerKeyAccount { account_id: sender })).unwrap()]
                .0,
        )
        .unwrap();
        let LedgerEntryData::Account(sender_account) = sender_entry.data else {
            unreachable!()
        };
        assert_eq!(sender_account.balance, 1_000_000_000 - reserved);
        assert_eq!(sender_account.seq_num.0, 0);
        assert!(world.config.envelope_auth == EnvelopeAuthPolicy::Enforce);
        assert!(world.config.contract_auth == ContractAuthPolicy::Enforce);
    }
}

#[test]
fn trustline_footprint_admission_matches_core_asset_and_holder_rules() {
    let holder = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([2; 32])));
    let issued4 = |code| {
        TrustLineAsset::CreditAlphanum4(AlphaNum4 {
            asset_code: AssetCode4(code),
            issuer: source(),
        })
    };
    let issued12 = |code| {
        TrustLineAsset::CreditAlphanum12(AlphaNum12 {
            asset_code: AssetCode12(code),
            issuer: source(),
        })
    };
    for (asset, owner, expected) in [
        (issued4(*b"USD\0"), holder.clone(), true),
        (issued4(*b"USD\0"), source(), false),
        (issued4(*b"\0\0\0\0"), holder.clone(), false),
        (issued4(*b"A\0B\0"), holder.clone(), false),
        (issued4(*b"U-D\0"), holder.clone(), false),
        (issued12(*b"ABCDE\0\0\0\0\0\0\0"), holder.clone(), true),
        (issued12(*b"ABCD\0\0\0\0\0\0\0\0"), holder.clone(), false),
        (issued12(*b"ABCDEFGHIJKL"), source(), false),
        (TrustLineAsset::Native, holder.clone(), false),
        (
            TrustLineAsset::PoolShare(PoolId(Hash([3; 32]))),
            holder,
            true,
        ),
    ] {
        let mut world = world(1_000_000_000);
        let key = LedgerKey::Trustline(LedgerKeyTrustLine {
            account_id: owner,
            asset,
        });
        let input = envelope(
            deployment(Asset::Native, true),
            vec![key],
            1_000_000,
            1_000_100,
        );
        let before = snapshot(&world);
        let reply = validate_fixture(&mut world, &xdr(&input).unwrap(), true, None).unwrap();
        assert_eq!(reply.0["accepted"], expected);
        if !expected {
            assert!(matches!(
                result(&reply).result,
                TransactionResultResult::TxSorobanInvalid
            ));
        }
        assert_eq!(snapshot(&world), before);
    }
}

#[test]
fn valid_asset_deployments_use_upstream_simulation_and_host_settlement() {
    for asset in [
        Asset::Native,
        asset4(*b"A\0\0\0"),
        asset4(*b"aZ09"),
        asset12(*b"ABCDE\0\0\0\0\0\0\0"),
        asset12(*b"aZ0123456789"),
    ] {
        for v2 in [false, true] {
            let mut world = world(1_000_000_000);
            let mut input = envelope(deployment(asset.clone(), v2), vec![], 1_000_000, 1_000_100);
            let before = snapshot(&world);
            let simulation = dispatch(
                &mut world,
                json!({"op":"simulate_transaction"}),
                vec![xdr(&input).unwrap()],
            )
            .unwrap();
            assert_eq!(simulation.0["success"], true);
            assert_eq!(snapshot(&world), before);
            let data: SorobanTransactionData =
                read(&simulation.1[index(&simulation.0, "transactionData").unwrap()]).unwrap();
            tx_mut(&mut input).fee = u32::try_from(data.resource_fee).unwrap() + 100;
            *data_mut(&mut input) = data;
            let bytes = xdr(&input).unwrap();
            assert_eq!(
                validate_fixture(&mut world, &bytes, true, None).unwrap().0["accepted"],
                true
            );
            assert_eq!(snapshot(&world), before);
            let reply = apply_fixture(&mut world, &bytes, true, None).unwrap();
            assert_eq!(reply.0["success"], true);
            assert!(matches!(
                result(&reply).result,
                TransactionResultResult::TxSuccess(_)
            ));
            assert_eq!(account(&world).seq_num.0, 1);
            assert_eq!(
                account(&world).balance,
                1_000_000_000 - result(&reply).fee_charged
            );
            assert!(world.entries.len() > 1);
            assert_eq!(
                result(&validate_fixture(&mut world, &bytes, true, None).unwrap()).result,
                TransactionResultResult::TxBadSeq
            );
        }
    }
}

#[test]
fn malformed_v1_assets_reject_before_sequence_or_fees_but_v2_reaches_host() {
    for asset in [
        asset4([0; 4]),
        asset4(*b"A\0B\0"),
        asset4(*b"A-BC"),
        asset4([128, 0, 0, 0]),
        asset12(*b"ABCD\0\0\0\0\0\0\0\0"),
    ] {
        for v2 in [false, true] {
            let mut world = world(1_000_000_000);
            let input = envelope(deployment(asset.clone(), v2), vec![], 1_000_000, 1_000_100);
            let before = snapshot(&world);
            let bytes = xdr(&input).unwrap();
            let checked = validate_fixture(&mut world, &bytes, true, None).unwrap();
            assert_eq!(checked.0["accepted"], v2);
            if !v2 {
                assert_eq!(
                    result(&checked).result,
                    TransactionResultResult::TxFailed(
                        vec![OperationResult::OpInner(
                            OperationResultTr::InvokeHostFunction(
                                InvokeHostFunctionResult::Success(Hash([0; 32]))
                            )
                        )]
                        .try_into()
                        .unwrap()
                    )
                );
                let rejected = apply_fixture(&mut world, &bytes, true, None).unwrap();
                assert_eq!(rejected.0["phase"], "rejected");
                assert_eq!(result(&rejected).fee_charged, 0);
            }
            assert_eq!(snapshot(&world), before);
            let simulation = dispatch(
                &mut world,
                json!({"op":"simulate_transaction"}),
                vec![bytes],
            )
            .unwrap();
            assert_eq!(simulation.0["success"], false);
            assert_eq!(snapshot(&world), before);
        }
    }
}

#[test]
fn invalid_invocation_resources_reject_without_payer_or_storage_effects() {
    for case in ["instructions", "memo", "footprint"] {
        let mut world = world(1_000_000_000);
        let mut input = envelope(
            deployment(Asset::Native, false),
            vec![],
            1_000_000,
            1_000_100,
        );
        match case {
            "instructions" => data_mut(&mut input).resources.instructions = u32::MAX,
            "memo" => {
                tx_mut(&mut input).memo = Memo::Text(b"unexpected".to_vec().try_into().unwrap())
            }
            _ => {
                data_mut(&mut input).resources.footprint.read_only =
                    vec![LedgerKey::Ttl(LedgerKeyTtl {
                        key_hash: Hash([3; 32]),
                    })]
                    .try_into()
                    .unwrap()
            }
        }
        let before = snapshot(&world);
        let bytes = xdr(&input).unwrap();
        let checked = validate_fixture(&mut world, &bytes, true, None).unwrap();
        assert_eq!(checked.0["accepted"], false);
        assert_eq!(
            result(&checked).result,
            TransactionResultResult::TxSorobanInvalid
        );
        assert_eq!(snapshot(&world), before);
        let rejected = apply_fixture(&mut world, &bytes, true, None).unwrap();
        assert_eq!(rejected.0["phase"], "rejected");
        assert_eq!(
            result(&rejected).result,
            TransactionResultResult::TxSorobanInvalid
        );
        assert_eq!(snapshot(&world), before);
    }
}
