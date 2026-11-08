use super::*;

#[test]
fn private_simulation_event_check_preserves_guest_errors_and_configuration_failures() {
    let (mut world, _) = fixture();
    let mut settings = captured_settings(&world);
    for setting in &mut settings {
        if let ConfigSettingEntry::ContractEventsV0(limits) = setting {
            limits.tx_max_contract_events_size_bytes = 64;
        }
    }
    load(&mut world, &settings);
    let before = fingerprint(&world);
    let mut result = soroban_env_host::e2e_invoke::InvokeHostFunctionRecordingModeResult {
        invoke_result: Ok(ScVal::Void),
        resources: SorobanResources {
            footprint: LedgerFootprint {
                read_only: VecM::default(),
                read_write: VecM::default(),
            },
            instructions: 0,
            disk_read_bytes: 0,
            write_bytes: 0,
        },
        restored_rw_entry_indices: vec![],
        auth: vec![],
        ledger_changes: vec![],
        contract_events: vec![],
        contract_events_and_return_value_size: 0,
    };
    for size in [0, 63, 64] {
        result.contract_events_and_return_value_size = size;
        assert_eq!(recording_result_error(&world, &result).unwrap(), None);
    }
    result.contract_events_and_return_value_size = 65;
    assert_eq!(
        recording_result_error(&world, &result).unwrap().as_deref(),
        Some("RESOURCE_LIMIT_EXCEEDED: configured event and return-value byte limit")
    );
    assert_eq!(fingerprint(&world), before);
    world
        .captured
        .as_mut()
        .unwrap()
        .settings
        .insert(ConfigSettingId::ContractEventsV0, vec![0xff]);
    assert!(recording_result_error(&world, &result).is_err());
    // An already reported guest failure remains authoritative, as in dispatch.
    let error: HostError = (ScErrorType::WasmVm, ScErrorCode::InvalidAction).into();
    let expected = format!("{error:?}");
    result.invoke_result = Err(error);
    assert_eq!(
        recording_result_error(&world, &result).unwrap(),
        Some(expected)
    );
    load(&mut world, &settings);
    result.invoke_result = Ok(ScVal::Void);
    result.contract_events_and_return_value_size = 0;
    result
        .ledger_changes
        .push(soroban_env_host::e2e_invoke::LedgerEntryChange {
            encoded_key: vec![0xff],
            encoded_new_value: Some(vec![0xff]),
            ..Default::default()
        });
    assert!(recording_result_error(&world, &result).is_err());
    assert_eq!(fingerprint(&world), before);
    result.ledger_changes[0].encoded_key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: source(),
    }))
    .unwrap();
    assert!(recording_result_error(&world, &result).is_err());
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn resource_private_mock_address_preserves_roles_and_rejects_delegated_credentials() {
    let source = source();
    assert_eq!(
        mock_authorization_address(&SorobanCredentials::SourceAccount, &source).unwrap(),
        ScAddress::Account(source.clone())
    );
    for address in [
        ScAddress::Account(AccountId(PublicKey::PublicKeyTypeEd25519(Uint256(
            [73; 32],
        )))),
        ScAddress::Contract(ContractId(Hash([74; 32]))),
    ] {
        let credentials = SorobanAddressCredentials {
            address: address.clone(),
            nonce: 19,
            signature_expiration_ledger: 100,
            signature: ScVal::Void,
        };
        for input in [
            SorobanCredentials::Address(credentials.clone()),
            SorobanCredentials::AddressV2(credentials.clone()),
        ] {
            assert_eq!(
                mock_authorization_address(&input, &source).unwrap(),
                address
            );
        }
        let delegated =
            SorobanCredentials::AddressWithDelegates(SorobanAddressCredentialsWithDelegates {
                address_credentials: credentials,
                delegates: vec![].try_into().unwrap(),
            });
        // Even an empty delegate list must preserve its distinct credential
        // kind; this guard is independent of upstream recording conventions.
        assert_eq!(
            mock_authorization_address(&delegated, &source).unwrap_err(),
            "UNSUPPORTED_AUTH: delegated authorization mock"
        );
    }
}

#[test]
fn resource_private_simulation_dispatch_rejects_unsupported_operations_atomically() {
    let (mut world, _) = fixture();
    let before = fingerprint(&world);
    let op = Operation {
        source_account: None,
        body: OperationBody::CreateAccount(CreateAccountOp {
            destination: source(),
            starting_balance: 10_000_000,
        }),
    };
    assert_eq!(
        execution::simulate_operation(&mut world, &op, &source(), &TransactionExt::V0, &json!({}))
            .unwrap_err(),
        "unsupported operation"
    );
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn resource_private_storage_simulation_requires_data_and_preserves_empty_success() {
    let (mut world, address) = fixture();
    let settings = captured_settings(&world);
    load(&mut world, &settings);
    let (_, mut data) = invocation(&world, &address);
    data.resources.footprint.read_only = vec![].try_into().unwrap();
    data.resources.footprint.read_write = vec![].try_into().unwrap();
    let before = fingerprint(&world);
    for body in [
        OperationBody::RestoreFootprint(RestoreFootprintOp {
            ext: ExtensionPoint::V0,
        }),
        OperationBody::ExtendFootprintTtl(ExtendFootprintTtlOp {
            ext: ExtensionPoint::V0,
            extend_to: 10,
        }),
    ] {
        let op = Operation {
            source_account: None,
            body,
        };
        assert_eq!(
            execution::simulate_operation(
                &mut world,
                &op,
                &source(),
                &TransactionExt::V0,
                &json!({})
            )
            .unwrap_err(),
            "storage operation requires Soroban transaction data"
        );
        assert_eq!(fingerprint(&world), before);
        let (meta, _) = execution::simulate_operation(
            &mut world,
            &op,
            &source(),
            &TransactionExt::V1(data.clone()),
            &json!({}),
        )
        .unwrap();
        assert_eq!(meta["success"], true, "{meta}");
        assert_eq!(fingerprint(&world), before);
    }
}

#[test]
fn resource_line_decimal_configuration_preserves_numeric_compatibility_and_rejects_bad_types() {
    let original = serde_json::to_value(Config::default()).unwrap();
    for field in ["base_fee", "base_reserve"] {
        for amount in [0_u32, 1, u32::MAX] {
            for encoded in [json!(amount), json!(amount.to_string())] {
                let mut input = original.clone();
                input[field] = encoded;
                let decoded: Config = serde_json::from_value(input).unwrap();
                let output = serde_json::to_value(decoded).unwrap();
                assert_eq!(output[field], json!(amount.to_string()));
                let mut expected = original.clone();
                expected[field] = json!(amount.to_string());
                assert_eq!(output, expected);
            }
        }
        for invalid in [
            json!(-1),
            json!(1.5),
            json!(u64::from(u32::MAX) + 1),
            json!(null),
            json!(true),
            json!([]),
            json!({}),
            json!("-1"),
            json!("1.0"),
        ] {
            let mut input = original.clone();
            input[field] = invalid;
            assert!(serde_json::from_value::<Config>(input).is_err());
        }
    }
}

#[test]
fn resource_line_validation_contexts_are_named_pure_phases_not_authority_overrides() {
    let (mut world, address) = fixture();
    let settings = captured_settings(&world);
    load(&mut world, &settings);
    let envelope = TransactionEnvelope::Tx(resource_authority_envelope(&world, &address));
    let bytes = xdr(&envelope).unwrap();
    let before = fingerprint(&world);
    for context in [
        json!(null),
        json!(true),
        json!(1),
        json!([]),
        json!({}),
        json!("unknown"),
    ] {
        let error = dispatch(
            &mut world,
            json!({"op":"validate_transaction","context":context}),
            vec![bytes.clone()],
        )
        .unwrap_err();
        assert_eq!(error, "invalid Soroban validation context");
        assert_eq!(fingerprint(&world), before);
    }
    for context in ["direct", "admission", "collection"] {
        let (meta, blobs) = dispatch(
            &mut world,
            json!({"op":"validate_transaction","context":context}),
            vec![bytes.clone()],
        )
        .unwrap();
        assert_eq!(
            meta["accepted"], false,
            "unsigned input must not gain authority: {meta}"
        );
        let result: TransactionResult =
            read(&blobs[index(&meta, "transactionResult").unwrap()]).unwrap();
        // Validation can quote a nominal fee in XDR; it must not debit it or
        // grant authority. The complete world fingerprint includes balances.
        assert!(!matches!(
            result.result,
            TransactionResultResult::TxSuccess(_)
        ));
        assert_eq!(fingerprint(&world), before);
    }
    assert_eq!(
        transactions::validate_context(&mut world, &[], None, "bypass").unwrap_err(),
        "invalid Soroban validation context"
    );
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn resource_line_soroban_adapters_reject_classic_operations_and_noncanonical_queue_inputs() {
    let (mut world, address) = fixture();
    let settings = captured_settings(&world);
    load(&mut world, &settings);
    let mut envelope = resource_authority_envelope(&world, &address);
    let (mut operation, data) = invocation(&world, &address);
    operation.body = OperationBody::CreateAccount(CreateAccountOp {
        destination: AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([51; 32]))),
        starting_balance: 10_000_000,
    });
    let before = fingerprint(&world);
    assert_eq!(
        execution::apply_operation(&mut world, &operation, &source(), &data)
            .err()
            .unwrap(),
        "unsupported operation"
    );
    envelope.tx.operations = vec![operation].try_into().unwrap();
    assert_eq!(
        classic::validate_soroban_shape(&world, &envelope, None, "direct").unwrap_err(),
        "private Soroban admission requires a Soroban first operation"
    );
    let canonical = TransactionEnvelope::Tx(envelope.clone());
    assert_eq!(
        execution::simulate_transaction(&mut world, &xdr(&canonical).unwrap(), &json!({}))
            .unwrap_err(),
        "UNSUPPORTED_TRANSACTION: exactly one Soroban operation is required"
    );
    let legacy = TransactionEnvelope::TxV0(TransactionV0Envelope {
        tx: TransactionV0 {
            source_account_ed25519: Uint256([1; 32]),
            fee: envelope.tx.fee,
            seq_num: envelope.tx.seq_num,
            time_bounds: None,
            memo: Memo::None,
            operations: envelope.tx.operations,
            ext: TransactionV0Ext::V0,
        },
        signatures: VecM::default(),
    });
    assert_eq!(
        classic::check_soroban_queue_resources(&world, &legacy).unwrap_err(),
        "Soroban resource check requires canonical input"
    );
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn resource_line_recorded_auth_matching_preserves_original_address_tree_and_rollback() {
    for upgraded in [false, true] {
        let (mut world, address) = fixture();
        let owner = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([37; 32])));
        let owner_key = xdr(&LedgerKey::Account(LedgerKeyAccount {
            account_id: owner.clone(),
        }))
        .unwrap();
        let entry =
            accounts::initialize(owner.clone(), 100_000_000, world.config.sequence, None).unwrap();
        world
            .entries
            .insert(owner_key.clone(), (xdr(&entry).unwrap(), None));
        let function = contract_call(
            &address,
            "auth_put",
            vec![
                ScVal::Address(ScAddress::Account(owner.clone())),
                ScVal::U32(123),
            ],
        );
        let HostFunction::InvokeContract(arguments) = &function else {
            unreachable!()
        };
        let expected = SorobanAuthorizedInvocation {
            function: SorobanAuthorizedFunction::ContractFn(arguments.clone()),
            sub_invocations: VecM::default(),
        };
        let input = vec![
            xdr(&function).unwrap(),
            xdr(&source()).unwrap(),
            xdr(&VecM::<SorobanAuthorizationEntry>::default()).unwrap(),
            xdr(&ScAddress::Account(owner.clone())).unwrap(),
            xdr(&expected).unwrap(),
        ];
        let request = json!({"op":"invoke","authMode":"record","useUpgradedAuth":upgraded,"expectedAuth":[{"address":3,"invocation":4}]});
        let before = fingerprint(&world);
        let owner_before = world.entries[&owner_key].clone();
        let mut wrong = input.clone();
        wrong[3] = xdr(&ScAddress::Account(source())).unwrap();
        let rejected = dispatch(&mut world, request.clone(), wrong).unwrap();
        assert_eq!(rejected.0["success"], false);
        assert_eq!(
            rejected.0["error"],
            "AUTH_MOCK_MISMATCH: required authorization tree differed"
        );
        for field in ["events", "changes", "effects"] {
            assert_eq!(rejected.0[field], json!([]));
        }
        assert_eq!(fingerprint(&world), before);
        let accepted = dispatch(&mut world, request, input).unwrap();
        assert_eq!(accepted.0["success"], true, "{}", accepted.0);
        let auth = accepted.0["auth"].as_array().unwrap();
        assert_eq!(auth.len(), 1);
        let actual: SorobanAuthorizationEntry =
            read(&accepted.1[auth[0].as_u64().unwrap() as usize]).unwrap();
        assert_eq!(actual.root_invocation, expected);
        let credentials = match actual.credentials {
            SorobanCredentials::Address(c) if !upgraded => c,
            SorobanCredentials::AddressV2(c) if upgraded => c,
            _ => panic!("recorded credential must retain the requested version"),
        };
        assert_eq!(credentials.address, ScAddress::Account(owner));
        assert_eq!(credentials.signature, ScVal::Void);
        assert_eq!(world.entries[&owner_key], owner_before);
        assert!(world.config.envelope_auth == EnvelopeAuthPolicy::Enforce);
        assert!(world.config.contract_auth == ContractAuthPolicy::Enforce);
    }
}

fn resource_authority_envelope(world: &World, address: &ScAddress) -> TransactionV1Envelope {
    let (operation, mut data) = invocation(world, address);
    data.resources.instructions = network_config(world).unwrap().tx_max_instructions as u32;
    TransactionV1Envelope {
        tx: Transaction {
            source_account: MuxedAccount::Ed25519(Uint256([1; 32])),
            fee: 100,
            seq_num: SequenceNumber(1),
            cond: Preconditions::None,
            memo: Memo::None,
            operations: vec![operation].try_into().unwrap(),
            ext: TransactionExt::V1(data),
        },
        signatures: VecM::default(),
    }
}

#[test]
fn resource_authority_missing_internal_setting_fails_closed_without_mutation() {
    let (mut world, address) = fixture();
    let settings = captured_settings(&world);
    load(&mut world, &settings);
    let envelope = TransactionEnvelope::Tx(resource_authority_envelope(&world, &address));
    let baseline = fingerprint(&world);
    assert!(classic::check_soroban_queue_resources(&world, &envelope).unwrap());
    for id in [
        ConfigSettingId::ContractMaxSizeBytes,
        ConfigSettingId::ContractComputeV0,
        ConfigSettingId::ContractLedgerCostV0,
        ConfigSettingId::ContractLedgerCostExtV0,
        ConfigSettingId::ContractHistoricalDataV0,
        ConfigSettingId::ContractEventsV0,
        ConfigSettingId::ContractBandwidthV0,
        ConfigSettingId::StateArchival,
        ConfigSettingId::ContractCostParamsCpuInstructions,
        ConfigSettingId::ContractCostParamsMemoryBytes,
        ConfigSettingId::LiveSorobanStateSizeWindow,
        ConfigSettingId::ContractDataKeySizeBytes,
        ConfigSettingId::ContractDataEntrySizeBytes,
    ] {
        // Public installation already rejects this corruption. Independently
        // exercise the queue authority's fail-closed invariant if internal state
        // ever loses a required setting; this is not a valid-network fixture.
        let mut corrupt = world.clone();
        assert!(corrupt
            .captured
            .as_mut()
            .unwrap()
            .settings
            .remove(&id)
            .is_some());
        let before = fingerprint(&corrupt);
        assert!(classic::check_soroban_queue_resources(&corrupt, &envelope)
            .unwrap_err()
            .contains("MISSING_NATIVE_RESOURCE_CONFIGURATION"));
        assert_eq!(fingerprint(&corrupt), before);
    }
    assert_eq!(fingerprint(&world), baseline);
    assert!(classic::check_soroban_queue_resources(&world, &envelope).unwrap());
}

#[test]
fn resource_authority_missing_declaration_and_operation_are_pure_protocol_rejections() {
    let (mut world, address) = fixture();
    let settings = captured_settings(&world);
    load(&mut world, &settings);
    let original = resource_authority_envelope(&world, &address);
    let before = fingerprint(&world);
    let mut missing_data = original.clone();
    missing_data.tx.ext = TransactionExt::V0;
    assert!(!classic::check_soroban_queue_resources(
        &world,
        &TransactionEnvelope::Tx(missing_data.clone()),
    )
    .unwrap());
    let malformed = classic::validate_soroban_shape(&world, &missing_data, None, "direct").unwrap();
    assert_eq!(malformed.result, TransactionResultResult::TxMalformed);
    assert_eq!(malformed.fee_charged, 0);
    let mut missing_operation = original;
    missing_operation.tx.operations = VecM::default();
    let absent =
        classic::validate_soroban_shape(&world, &missing_operation, None, "direct").unwrap();
    assert_eq!(absent.result, TransactionResultResult::TxMissingOperation);
    assert_eq!(absent.fee_charged, i64::from(world.config.base_fee));
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn resource_preflight_estimation_does_not_grant_application_for_duplicate_or_above_maximum_ttl() {
    let (mut world, address) = fixture();
    let settings = captured_settings(&world);
    load(&mut world, &settings);
    let key = world
        .entries
        .keys()
        .map(|k| read::<LedgerKey>(k).unwrap())
        .find(|k| matches!(k, LedgerKey::ContractCode(_)))
        .unwrap();
    let maximum = network_config(&world).unwrap().max_entry_ttl;
    let before = fingerprint(&world);
    let (meta, blobs) =
        lifecycle::simulate_preflight(&world, false, &[key.clone(), key.clone()], maximum).unwrap();
    assert_eq!(meta["success"], true, "{meta}");
    assert_eq!(meta["effects"], json!([]));
    assert_eq!(meta["changes"], json!([]));
    assert!(meta.get("operationResult").is_none());
    assert!(meta.get("settlement").is_none());
    let estimate: SorobanTransactionData =
        read(&blobs[index(&meta, "transactionData").unwrap()]).unwrap();
    assert_eq!(
        estimate.resources.footprint.read_only.to_vec(),
        vec![key.clone(), key.clone()]
    );
    assert!(estimate.resources.footprint.read_write.is_empty());
    assert_eq!(meta["quote"]["adjustments"], json!([]));
    assert_eq!(
        meta["quote"]["minimumResourceFee"],
        meta["quote"]["rawMinimumResourceFee"]
    );
    assert_eq!(fingerprint(&world), before);
    assert_eq!(
        lifecycle::simulate(&world, false, &[key.clone()], maximum).unwrap_err(),
        "EXTEND_TTL_EXCEEDS_MAXIMUM"
    );
    let (_, mut data) = invocation(&world, &address);
    data.resources.footprint.read_only = vec![key].try_into().unwrap();
    data.resources.footprint.read_write = VecM::default();
    let error = execution::apply_operation(
        &mut world,
        &Operation {
            source_account: None,
            body: OperationBody::ExtendFootprintTtl(ExtendFootprintTtlOp {
                ext: ExtensionPoint::V0,
                extend_to: maximum,
            }),
        },
        &source(),
        &data,
    )
    .err()
    .unwrap();
    assert_eq!(error, "EXTEND_TTL_EXCEEDS_MAXIMUM");
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn resource_preflight_key_failures_are_simulation_results_and_target_overflow_remains_guarded() {
    let world = World::default();
    let key = LedgerKey::Account(LedgerKeyAccount {
        account_id: source(),
    });
    let before = fingerprint(&world);
    for restore in [false, true] {
        let (meta, _) =
            lifecycle::simulate_preflight(&world, restore, &[key.clone()], 100).unwrap();
        assert_eq!(meta["success"], false);
        assert!(meta["error"].as_str().unwrap().contains(if restore {
            "Only persistent ledger entries with TTL"
        } else {
            "Only entries with TTL"
        }));
        assert!(meta.get("quote").is_none());
        assert!(meta.get("transactionData").is_none());
        assert_eq!(
            lifecycle::simulate(&world, restore, &[key.clone()], 100).unwrap_err(),
            "INVALID_STORAGE_KEY"
        );
        assert_eq!(fingerprint(&world), before);
    }
    let mut end = world;
    end.config.sequence = u32::MAX;
    let before = fingerprint(&end);
    assert_eq!(
        lifecycle::simulate_preflight(&end, false, &[], 1).unwrap_err(),
        "TTL_OVERFLOW"
    );
    assert_eq!(fingerprint(&end), before);
}

fn invocation(world: &World, address: &ScAddress) -> (Operation, SorobanTransactionData) {
    let mut keys = world
        .entries
        .keys()
        .map(|k| read::<LedgerKey>(k).unwrap())
        .filter(lifecycle::soroban)
        .collect::<Vec<_>>();
    keys.push(data_key(address, "n", ContractDataDurability::Persistent));
    keys.sort();
    keys.dedup();
    (
        Operation {
            source_account: None,
            body: OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
                host_function: contract_call(address, "put", vec![ScVal::U32(99)]),
                auth: VecM::default(),
            }),
        },
        SorobanTransactionData {
            ext: SorobanTransactionDataExt::V0,
            resources: SorobanResources {
                footprint: LedgerFootprint {
                    read_only: VecM::default(),
                    read_write: keys.try_into().unwrap(),
                },
                instructions: 20_000_000,
                disk_read_bytes: 100_000,
                write_bytes: 100_000,
            },
            resource_fee: 0,
        },
    )
}

fn assert_invoke_rollback(world: &World, before: &[u8], failed: &execution::AppliedOperation) {
    assert!(!failed.success, "{}", failed.meta);
    assert_eq!(
        failed.result,
        OperationResult::OpInner(OperationResultTr::InvokeHostFunction(
            InvokeHostFunctionResult::ResourceLimitExceeded
        )),
        "{}",
        failed.meta
    );
    assert_eq!(fingerprint(world), before);
    assert_eq!(failed.rent_fee, 0);
    for field in ["events", "changes", "operationChanges", "effects"] {
        assert!(failed.meta[field].as_array().unwrap().is_empty());
    }
}

fn load(world: &mut World, settings: &[ConfigSettingEntry]) {
    call(
        world,
        json!({"op":"network_config_load","provenance":{"label":"explicit resource-limit test configuration"}}),
        settings.iter().map(|s| xdr(s).unwrap()).collect(),
    );
}

#[test]
fn storage_size_limits_reject_restore_and_extend_atomically_then_allow_recovery() {
    for restore in [false, true] {
        for kind in ["code", "data", "key"] {
            let (mut world, address) = fixture();
            result_value(&invoke(
                &mut world,
                contract_call(&address, "put", vec![ScVal::U32(7)]),
                "invoke",
            ));
            let key = if kind == "code" {
                world
                    .entries
                    .keys()
                    .map(|k| read::<LedgerKey>(k).unwrap())
                    .find(|k| matches!(k, LedgerKey::ContractCode(_)))
                    .unwrap()
            } else {
                data_key(&address, "n", ContractDataDurability::Persistent)
            };
            let encoded = xdr(&key).unwrap();
            let entry_bytes = world.entries[&encoded].0.len() as u32;
            let live_until = world.entries[&encoded].1.unwrap();
            if restore {
                call(
                    &mut world,
                    json!({"op":"configure","patch":{"sequence":live_until+1}}),
                    vec![],
                );
                call(&mut world, json!({"op":"sweep"}), vec![]);
            }
            let settings = captured_settings(&world);
            let limited = settings
                .iter()
                .map(|s| match (kind, s) {
                    ("code", ConfigSettingEntry::ContractMaxSizeBytes(_)) => {
                        ConfigSettingEntry::ContractMaxSizeBytes(entry_bytes - 1)
                    }
                    ("data", ConfigSettingEntry::ContractDataEntrySizeBytes(_)) => {
                        ConfigSettingEntry::ContractDataEntrySizeBytes(entry_bytes - 1)
                    }
                    ("key", ConfigSettingEntry::ContractDataKeySizeBytes(_)) => {
                        ConfigSettingEntry::ContractDataKeySizeBytes(encoded.len() as u32 - 1)
                    }
                    _ => s.clone(),
                })
                .collect::<Vec<_>>();
            load(&mut world, &limited);
            let before = fingerprint(&world);
            let target = if restore {
                0
            } else {
                live_until - world.config.sequence + 1
            };
            let failed =
                lifecycle::apply(&mut world, restore, &[key.clone()], target, None).unwrap();
            assert!(!failed.success, "{restore}/{kind}");
            assert_eq!(
                failed.result,
                OperationResult::OpInner(if restore {
                    OperationResultTr::RestoreFootprint(
                        RestoreFootprintResult::ResourceLimitExceeded,
                    )
                } else {
                    OperationResultTr::ExtendFootprintTtl(
                        ExtendFootprintTtlResult::ResourceLimitExceeded,
                    )
                })
            );
            assert_eq!(failed.rent_fee, 0);
            assert_eq!(failed.meta["settlement"], json!({"kind":"none"}));
            for field in ["events", "changes", "operationChanges", "effects"] {
                assert!(failed.meta[field].as_array().unwrap().is_empty());
            }
            assert_eq!(fingerprint(&world), before);
            load(&mut world, &settings);
            let recovered = lifecycle::apply(&mut world, restore, &[key], target, None).unwrap();
            assert!(recovered.success, "{}", recovered.meta);
            assert!(!world.archive.contains_key(&encoded));
            assert!(world.entries[&encoded].1.unwrap() >= world.config.sequence);
        }
    }
}

#[test]
fn event_and_return_size_limit_reverts_real_guest_write_and_keeps_world_reusable() {
    let (mut world, address) = fixture();
    result_value(&invoke(
        &mut world,
        contract_call(&address, "put", vec![ScVal::U32(7)]),
        "invoke",
    ));
    let keys = world
        .entries
        .keys()
        .map(|k| read::<LedgerKey>(k).unwrap())
        .filter(lifecycle::soroban)
        .collect::<Vec<_>>();
    let settings = captured_settings(&world);
    let limited = settings
        .iter()
        .map(|s| match s {
            ConfigSettingEntry::ContractEventsV0(v) => {
                let mut v = v.clone();
                v.tx_max_contract_events_size_bytes = 4;
                ConfigSettingEntry::ContractEventsV0(v)
            }
            _ => s.clone(),
        })
        .collect::<Vec<_>>();
    load(&mut world, &limited);
    let data = SorobanTransactionData {
        ext: SorobanTransactionDataExt::V0,
        resources: SorobanResources {
            footprint: LedgerFootprint {
                read_only: VecM::default(),
                read_write: keys.try_into().unwrap(),
            },
            instructions: 20_000_000,
            disk_read_bytes: 100_000,
            write_bytes: 100_000,
        },
        resource_fee: 0,
    };
    let operation = Operation {
        source_account: None,
        body: OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
            host_function: contract_call(&address, "put", vec![ScVal::U32(99)]),
            auth: VecM::default(),
        }),
    };
    let before = fingerprint(&world);
    let failed = execution::apply_operation(&mut world, &operation, &source(), &data).unwrap();
    assert!(!failed.success);
    assert_eq!(
        failed.result,
        OperationResult::OpInner(OperationResultTr::InvokeHostFunction(
            InvokeHostFunctionResult::ResourceLimitExceeded
        ))
    );
    assert_eq!(
        failed.meta["error"],
        "configured event and return-value byte limit exceeded"
    );
    assert!(failed.meta["instructions"].as_u64().unwrap() > 0);
    assert_eq!(fingerprint(&world), before);
    for field in ["events", "changes", "operationChanges", "effects"] {
        assert!(failed.meta[field].as_array().unwrap().is_empty());
    }
    load(&mut world, &settings);
    let recovered = execution::apply_operation(&mut world, &operation, &source(), &data).unwrap();
    assert!(recovered.success, "{}", recovered.meta);
    assert_eq!(
        read::<ScVal>(&recovered.blobs[index(&recovered.meta, "value").unwrap()]).unwrap(),
        ScVal::U32(99)
    );
    assert!(recovered.event_bytes > 4);
    assert!(!recovered.meta["events"].as_array().unwrap().is_empty());
}

#[test]
fn recording_limits_discard_events_and_new_entries_then_recover() {
    for kind in ["events", "key"] {
        let (mut world, address) = fixture();
        let settings = captured_settings(&world);
        let limit = xdr(&data_key(&address, "n", ContractDataDurability::Persistent))
            .unwrap()
            .len() as u32
            - 1;
        let limited = settings
            .iter()
            .map(|s| match (kind, s) {
                ("events", ConfigSettingEntry::ContractEventsV0(v)) => {
                    let mut v = v.clone();
                    v.tx_max_contract_events_size_bytes = 4;
                    ConfigSettingEntry::ContractEventsV0(v)
                }
                ("key", ConfigSettingEntry::ContractDataKeySizeBytes(_)) => {
                    ConfigSettingEntry::ContractDataKeySizeBytes(limit)
                }
                _ => s.clone(),
            })
            .collect::<Vec<_>>();
        load(&mut world, &limited);
        let before = fingerprint(&world);
        let failed = invoke(
            &mut world,
            contract_call(&address, "put", vec![ScVal::U32(99)]),
            "invoke",
        );
        assert_eq!(failed.0["success"], false, "{kind}: {}", failed.0);
        assert!(failed.0["error"]
            .as_str()
            .unwrap()
            .starts_with("RESOURCE_LIMIT_EXCEEDED:"));
        assert_eq!(fingerprint(&world), before);
        for field in ["events", "changes", "effects"] {
            assert!(failed.0[field].as_array().unwrap().is_empty());
        }
        load(&mut world, &settings);
        assert_eq!(
            result_value(&invoke(
                &mut world,
                contract_call(&address, "put", vec![ScVal::U32(99)]),
                "invoke"
            )),
            ScVal::U32(99)
        );
    }
}

#[test]
fn enforcing_limits_on_existing_code_new_keys_and_classic_reads_are_atomic() {
    for kind in ["code", "key", "disk-read"] {
        let (mut world, address) = fixture();
        let settings = captured_settings(&world);
        let (operation, mut data) = invocation(&world, &address);
        let key_limit = xdr(&data_key(&address, "n", ContractDataDurability::Persistent))
            .unwrap()
            .len() as u32
            - 1;
        let code_size = world
            .entries
            .iter()
            .find(|(k, _)| matches!(read::<LedgerKey>(k).unwrap(), LedgerKey::ContractCode(_)))
            .unwrap()
            .1
             .0
            .len() as u32;
        let limited = settings
            .iter()
            .map(|s| match (kind, s) {
                ("code", ConfigSettingEntry::ContractMaxSizeBytes(_)) => {
                    ConfigSettingEntry::ContractMaxSizeBytes(code_size - 1)
                }
                ("key", ConfigSettingEntry::ContractDataKeySizeBytes(_)) => {
                    ConfigSettingEntry::ContractDataKeySizeBytes(key_limit)
                }
                _ => s.clone(),
            })
            .collect::<Vec<_>>();
        load(&mut world, &limited);
        if kind == "disk-read" {
            data.resources.footprint.read_only = vec![LedgerKey::Account(LedgerKeyAccount {
                account_id: source(),
            })]
            .try_into()
            .unwrap();
            data.resources.disk_read_bytes = 0;
        }
        let before = fingerprint(&world);
        let failed = execution::apply_operation(&mut world, &operation, &source(), &data).unwrap();
        assert_invoke_rollback(&world, &before, &failed);
        assert_eq!(
            failed.meta["error"],
            match kind {
                "code" => "entry exceeds configured size limit",
                "key" => "modified entry exceeds configured size limit",
                _ => "declared disk-read bytes exceeded",
            }
        );
        load(&mut world, &settings);
        data.resources.disk_read_bytes = 100_000;
        let recovered =
            execution::apply_operation(&mut world, &operation, &source(), &data).unwrap();
        assert!(recovered.success, "{}", recovered.meta);
    }
}

#[test]
fn guest_cpu_and_memory_exhaustion_reverts_writes_and_allows_recovery() {
    for kind in ["cpu-invoke", "cpu-output", "memory"] {
        let (mut world, address) = fixture();
        let (configured, _, _) = super::cache::quoted_world();
        let config = network_config(&configured).unwrap();
        let settings = captured_settings(&world)
            .into_iter()
            .map(|setting| match setting {
                ConfigSettingEntry::ContractCostParamsCpuInstructions(_) => {
                    ConfigSettingEntry::ContractCostParamsCpuInstructions(
                        config.cpu_cost_params.clone(),
                    )
                }
                ConfigSettingEntry::ContractCostParamsMemoryBytes(_) => {
                    ConfigSettingEntry::ContractCostParamsMemoryBytes(
                        config.memory_cost_params.clone(),
                    )
                }
                other => other,
            })
            .collect::<Vec<_>>();
        load(&mut world, &settings);
        let (operation, mut data) = invocation(&world, &address);
        let mut measured_world = world.clone();
        let measured =
            execution::apply_operation(&mut measured_world, &operation, &source(), &data).unwrap();
        assert!(measured.success, "{}", measured.meta);
        if kind.starts_with("cpu") {
            let consumed = measured.meta["instructions"].as_u64().unwrap() as u32;
            data.resources.instructions = if kind == "cpu-invoke" {
                consumed / 2
            } else {
                consumed - 1
            };
        } else {
            let limit = measured.meta["memory"].as_u64().unwrap() as u32 - 1;
            let limited = settings
                .iter()
                .map(|s| match s {
                    ConfigSettingEntry::ContractComputeV0(v) => {
                        let mut v = v.clone();
                        v.tx_memory_limit = limit;
                        ConfigSettingEntry::ContractComputeV0(v)
                    }
                    _ => s.clone(),
                })
                .collect::<Vec<_>>();
            load(&mut world, &limited);
        }
        let before = fingerprint(&world);
        let failed = execution::apply_operation(&mut world, &operation, &source(), &data).unwrap();
        assert_invoke_rollback(&world, &before, &failed);
        assert!(
            failed.meta[if kind.starts_with("cpu") {
                "instructions"
            } else {
                "memory"
            }]
            .as_u64()
            .unwrap()
                > 0
        );
        load(&mut world, &settings);
        data.resources.instructions = 20_000_000;
        let recovered =
            execution::apply_operation(&mut world, &operation, &source(), &data).unwrap();
        assert!(recovered.success, "{}", recovered.meta);
    }
}

#[test]
fn restoration_read_and_write_byte_budgets_preserve_the_archive_on_failure() {
    for kind in ["read", "write"] {
        let (mut world, address) = fixture();
        result_value(&invoke(
            &mut world,
            contract_call(&address, "put", vec![ScVal::U32(7)]),
            "invoke",
        ));
        let key = data_key(&address, "n", ContractDataDurability::Persistent);
        let encoded = xdr(&key).unwrap();
        let entry = world.entries[&encoded].clone();
        call(
            &mut world,
            json!({"op":"configure","patch":{"sequence":entry.1.unwrap()+1}}),
            vec![],
        );
        call(&mut world, json!({"op":"sweep"}), vec![]);
        assert!(world.archive.contains_key(&encoded));
        let mut resources = SorobanResources {
            footprint: LedgerFootprint {
                read_only: VecM::default(),
                read_write: vec![key.clone()].try_into().unwrap(),
            },
            instructions: 0,
            disk_read_bytes: 100_000,
            write_bytes: 100_000,
        };
        if kind == "read" {
            resources.disk_read_bytes = entry.0.len() as u32 - 1;
        } else {
            resources.write_bytes = entry.0.len() as u32 - 1;
        }
        let before = fingerprint(&world);
        let failed =
            lifecycle::apply(&mut world, true, &[key.clone()], 0, Some(&resources)).unwrap();
        assert!(!failed.success);
        assert_eq!(
            failed.result,
            OperationResult::OpInner(OperationResultTr::RestoreFootprint(
                RestoreFootprintResult::ResourceLimitExceeded
            ))
        );
        assert_eq!(fingerprint(&world), before);
        resources.disk_read_bytes = 100_000;
        resources.write_bytes = 100_000;
        assert!(
            lifecycle::apply(&mut world, true, &[key], 0, Some(&resources))
                .unwrap()
                .success
        );
        assert!(!world.archive.contains_key(&encoded));
    }
}

#[test]
fn explicit_auth_policy_never_disables_effective_cpu_or_memory_budget() {
    for bypass in [false, true] {
        let (mut world, address) = fixture();
        world.config.contract_auth = if bypass {
            ContractAuthPolicy::Bypass
        } else {
            ContractAuthPolicy::Enforce
        };
        let (operation, data) = invocation(&world, &address);
        let canonical = network_config(&world).unwrap();
        let identity = configuration_fingerprint(&world).unwrap();
        for limits in [
            json!({"cpuInstructions":0,"memoryBytes":canonical.tx_memory_limit}),
            json!({"cpuInstructions":canonical.tx_max_instructions,"memoryBytes":0}),
        ] {
            dispatch(
                &mut world,
                json!({"op":"execution_budget_set","override":limits.clone()}),
                vec![],
            )
            .unwrap();
            let before = fingerprint(&world);
            let failed =
                execution::apply_operation(&mut world, &operation, &source(), &data).unwrap();
            // Explicit overrides are not canonical resource declarations. Core
            // InvokeHostFunctionOpFrame.cpp737-761 classifies CPU against the
            // submitted allowance and memory against the effective limit.
            // Preserve that authority; inspect actual budget diagnostics too.
            let code = if limits["cpuInstructions"] == 0 {
                InvokeHostFunctionResult::Trapped
            } else {
                InvokeHostFunctionResult::ResourceLimitExceeded
            };
            assert!(!failed.success);
            assert_eq!(
                failed.result,
                OperationResult::OpInner(OperationResultTr::InvokeHostFunction(code)),
                "{}",
                failed.meta
            );
            let error = failed.meta["error"].as_str().unwrap();
            assert!(
                error.contains("Budget") && error.contains("ExceededLimit"),
                "{error}"
            );
            assert_eq!(fingerprint(&world), before);
            assert_eq!(failed.rent_fee, 0);
            for field in ["events", "changes", "operationChanges", "effects"] {
                assert!(failed.meta[field].as_array().unwrap().is_empty());
            }
            assert_eq!(
                network_config(&world).unwrap().tx_max_instructions,
                canonical.tx_max_instructions
            );
            assert_eq!(
                network_config(&world).unwrap().tx_memory_limit,
                canonical.tx_memory_limit
            );
            dispatch(
                &mut world,
                json!({"op":"execution_budget_set","override":null}),
                vec![],
            )
            .unwrap();
            assert_eq!(configuration_fingerprint(&world).unwrap(), identity);
        }
        let applied = execution::apply_operation(&mut world, &operation, &source(), &data).unwrap();
        assert!(applied.success, "{}", applied.meta);
        assert_eq!(
            read::<ScVal>(&applied.blobs[index(&applied.meta, "value").unwrap()]).unwrap(),
            ScVal::U32(99)
        );
        assert!(world.execution_budget_override.is_none());
    }
}

#[test]
fn native_init_invalid_numeric_resources_never_replace_the_existing_world() {
    let mut world = network::default_world(Config::default()).unwrap();
    let before = fingerprint(&world);
    let baseline = serde_json::to_value(Config::default()).unwrap();
    for (field, values) in [
        ("cpu_limit", vec![json!(0), json!(MAX_SAFE_INTEGER + 1)]),
        ("memory_limit", vec![json!(0)]),
        (
            "persistent_rent_denominator",
            vec![json!(-1), json!(0), json!(MAX_SAFE_INTEGER + 1)],
        ),
        (
            "temporary_rent_denominator",
            vec![json!(-1), json!(0), json!(MAX_SAFE_INTEGER + 1)],
        ),
        (
            "instruction_price",
            vec![json!(-1), json!(MAX_SAFE_INTEGER + 1)],
        ),
        ("event_price", vec![json!(-1), json!(MAX_SAFE_INTEGER + 1)]),
        ("write_price", vec![json!(-1), json!(MAX_SAFE_INTEGER + 1)]),
        ("rent_price", vec![json!(-1), json!(MAX_SAFE_INTEGER + 1)]),
    ] {
        for value in values {
            let mut config = baseline.clone();
            config[field] = value;
            assert_eq!(
                dispatch(&mut world, json!({"op":"init","config":config}), vec![]).unwrap_err(),
                "invalid cost/limit configuration",
                "{field}"
            );
            assert_eq!(fingerprint(&world), before);
        }
    }
    dispatch(&mut world, json!({"op":"init","config":baseline}), vec![]).unwrap();
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn malformed_counters_and_queue_snapshot_schema_fail_without_partial_import() {
    let mut world = network::default_world(Config::default()).unwrap();
    let before = fingerprint(&world);
    let baseline = serde_json::to_value(Config::default()).unwrap();
    for text in [
        "",
        "00",
        "-1",
        "+1",
        "1e3",
        " 1",
        "1 ",
        "18446744073709551616",
    ] {
        let mut config = baseline.clone();
        config["counter"] = json!(text);
        assert!(
            dispatch(&mut world, json!({"op":"init","config":config}), vec![]).is_err(),
            "{text}"
        );
        assert_eq!(fingerprint(&world), before);
    }
    let (mut snapshot, blobs) = export(&world).unwrap();
    snapshot["schema"] = json!(4);
    snapshot["pendingQueue"] = Value::Null;
    for operation in ["import", "validate"] {
        snapshot["op"] = json!(operation);
        assert_eq!(
            dispatch(&mut world, snapshot.clone(), blobs.clone()).unwrap_err(),
            "INCOMPATIBLE_SNAPSHOT"
        );
        assert_eq!(fingerprint(&world), before);
    }
}

#[test]
fn lifecycle_inspection_distinguishes_account_expired_archive_and_missing_without_mutation() {
    let (mut world, address) = fixture();
    result_value(&invoke(
        &mut world,
        contract_call(&address, "put", vec![ScVal::U32(19)]),
        "invoke",
    ));
    let key = xdr(&data_key(&address, "n", ContractDataDurability::Persistent)).unwrap();
    let absent = xdr(&data_key(
        &address,
        "absent",
        ContractDataDurability::Persistent,
    ))
    .unwrap();
    let account = world
        .entries
        .keys()
        .find(|key| matches!(read::<LedgerKey>(key).unwrap(), LedgerKey::Account(_)))
        .unwrap()
        .clone();
    let body = world.entries[&key].0.clone();
    let ttl = world.entries[&key].1.unwrap();
    world.config.sequence = ttl + 1;
    let before = fingerprint(&world);
    let expired = dispatch(&mut world, json!({"op":"inspect"}), vec![key.clone()]).unwrap();
    assert_eq!(expired.0["entries"][0]["state"], "expired");
    assert_eq!(expired.0["entries"][0]["liveUntilLedger"], ttl);
    assert_eq!(fingerprint(&world), before);
    for bound in [json!(0), json!(MAX_BLOBS as u64 + 1)] {
        assert_eq!(
            dispatch(&mut world, json!({"op":"sweep","maxEntries":bound}), vec![]).unwrap_err(),
            "invalid sweep bound"
        );
        assert_eq!(fingerprint(&world), before);
    }
    assert_eq!(
        dispatch(&mut world, json!({"op":"sweep"}), vec![key.clone()]).unwrap_err(),
        "sweep keys require keysOnly"
    );
    assert_eq!(fingerprint(&world), before);
    dispatch(
        &mut world,
        json!({"op":"sweep","keysOnly":true,"maxEntries":MAX_BLOBS}),
        vec![key.clone()],
    )
    .unwrap();
    let before = fingerprint(&world);
    let (meta, blobs) = dispatch(
        &mut world,
        json!({"op":"inspect"}),
        vec![account.clone(), key.clone(), absent.clone()],
    )
    .unwrap();
    let rows = meta["entries"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0]["state"], "live");
    assert!(rows[0].get("liveUntilLedger").is_none());
    assert_eq!(
        blobs[index(&rows[0], "entry").unwrap()],
        world.entries[&account].0
    );
    assert_eq!(rows[1]["state"], "archived");
    assert_eq!(rows[1]["liveUntilLedger"], ttl);
    assert_eq!(rows[1]["archivedAtLedger"], world.config.sequence);
    assert_eq!(blobs[index(&rows[1], "entry").unwrap()], body);
    assert_eq!(rows[2]["state"], "missing");
    assert!(rows[2].get("entry").is_none());
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn unchanged_ttl_body_updates_preserve_the_independent_ttl_record_and_roundtrip() {
    let (mut world, address) = fixture();
    result_value(&invoke(
        &mut world,
        contract_call(&address, "put", vec![ScVal::U32(19)]),
        "invoke",
    ));
    let key = xdr(&data_key(&address, "n", ContractDataDurability::Persistent)).unwrap();
    let ttl = world.entries[&key].1.unwrap();
    let original_ttl = world.ttl_entries[&key].clone();
    world.config.sequence += 1;
    assert!(world.config.sequence < ttl);
    let mut entry: LedgerEntry = read(&world.entries[&key].0).unwrap();
    entry.last_modified_ledger_seq = world.config.sequence;
    let LedgerEntryData::ContractData(data) = &mut entry.data else {
        panic!("persistent fixture");
    };
    data.val = ScVal::U32(29);
    let body = xdr(&entry).unwrap();
    lifecycle::store(&mut world, key.clone(), body.clone(), Some(ttl)).unwrap();
    assert_eq!(world.entries[&key], (body, Some(ttl)));
    assert_eq!(world.ttl_entries[&key], original_ttl);
    let before = fingerprint(&world);
    let (meta, blobs) = export(&world).unwrap();
    let mut restored = World::default();
    snapshot_import(&mut restored, meta, blobs).unwrap();
    assert_eq!(fingerprint(&restored), before);
    assert_eq!(restored.ttl_entries[&key], original_ttl);
}

#[test]
fn bounded_native_xdr_depth_errors_are_explicit_and_distinct_from_host_or_protocol_budget() {
    // Host budget/limits.rs: decoder depth500 is an embedding safeguard; host
    // frame depth100 is separate. No Mainnet/Core envelope parity claim here.
    assert_eq!(DEFAULT_XDR_RW_LIMITS.depth, 500);
    let mut value = ScVal::U32(7);
    let mut previous = xdr(&value).unwrap();
    let mut generous = DEFAULT_XDR_RW_LIMITS.clone();
    generous.depth *= 8;
    let mut boundary = None;
    for nesting in 1..=DEFAULT_XDR_RW_LIMITS.depth {
        value = ScVal::Vec(Some(vec![value].try_into().unwrap()));
        match xdr(&value) {
            Ok(bytes) => {
                assert_eq!(read::<ScVal>(&bytes).unwrap(), value);
                previous = bytes;
            }
            Err(error) => {
                assert!(error.to_lowercase().contains("depth"), "{error}");
                assert!(read::<ScVal>(&previous).is_ok());
                let original = value.to_xdr(generous.clone()).unwrap();
                assert!(original.len() < MAX_FRAME_BYTES);
                assert!(read::<ScVal>(&original)
                    .unwrap_err()
                    .to_lowercase()
                    .contains("depth"));
                let above = ScVal::Vec(Some(vec![value].try_into().unwrap()));
                assert!(xdr(&above).unwrap_err().to_lowercase().contains("depth"));
                assert!(read::<ScVal>(&above.to_xdr(generous.clone()).unwrap()).is_err());
                boundary = Some(nesting);
                break;
            }
        }
    }
    let first_rejected = boundary.expect("native depth limit was not enforced");
    eprintln!("NATIVE_XDR_DEPTH_BOUNDARY protocol={} first_rejected_vector_nesting={} configured_depth={}", PROFILE.1, first_rejected, DEFAULT_XDR_RW_LIMITS.depth);
}

#[test]
fn diagnostic_packets_keep_exact_details_at_metadata_boundary_and_preserve_request_state() {
    let overhead = packet(json!({"ok":false,"error":""}), vec![]).len() - 4;
    assert!(MAX_METADATA_BYTES > overhead + 1);
    for count in [
        MAX_METADATA_BYTES - overhead - 1,
        MAX_METADATA_BYTES - overhead,
        MAX_METADATA_BYTES - overhead + 1,
    ] {
        let diagnostic = "x".repeat(count);
        let encoded = error_packet(diagnostic.clone());
        assert!(encoded.len() <= MAX_FRAME_BYTES);
        let header = u32::from_le_bytes(encoded[..4].try_into().unwrap()) as usize;
        assert!(header <= MAX_METADATA_BYTES);
        let (meta, blobs) = parse_packet(&encoded).unwrap();
        assert_eq!(meta["ok"], false);
        if count + overhead <= MAX_METADATA_BYTES {
            assert_eq!(meta["error"], diagnostic);
            assert!(blobs.is_empty());
            assert_eq!(header, count + overhead);
        } else {
            assert_eq!(meta["error"]["encoding"], "utf-8");
            assert_eq!(
                blobs[index(&meta["error"], "blob").unwrap()],
                diagnostic.as_bytes()
            );
        }
    }
    let escaped = "\"\\\n".repeat(MAX_METADATA_BYTES / 3);
    let (meta, blobs) = parse_packet(&error_packet(escaped.clone())).unwrap();
    assert_eq!(meta["error"]["encoding"], "utf-8");
    assert_eq!(
        blobs[index(&meta["error"], "blob").unwrap()],
        escaped.as_bytes()
    );
    assert_eq!(
        parse_packet(&crate::request(&packet(json!({"op":"init"}), vec![])))
            .unwrap()
            .0["ok"],
        true
    );
    let before = crate::request(&packet(json!({"op":"export"}), vec![]));
    let input_overhead = packet(json!({"op":""}), vec![]).len() - 4;
    let operation = "x".repeat(MAX_METADATA_BYTES - input_overhead);
    let input = packet(json!({"op":operation.clone()}), vec![]);
    assert_eq!(input.len() - 4, MAX_METADATA_BYTES);
    let (meta, blobs) = parse_packet(&crate::request(&input)).unwrap();
    assert_eq!(meta["ok"], false);
    assert_eq!(meta["error"]["encoding"], "utf-8");
    assert_eq!(
        blobs[index(&meta["error"], "blob").unwrap()],
        format!("UNSUPPORTED_OPERATION: {operation}").as_bytes()
    );
    assert_eq!(
        crate::request(&packet(json!({"op":"export"}), vec![])),
        before
    );
}

#[test]
fn snapshot_archive_collisions_reject_atomically_for_import_and_validation() {
    let (mut world, address) = fixture();
    result_value(&invoke(
        &mut world,
        contract_call(&address, "put", vec![ScVal::U32(17)]),
        "invoke",
    ));
    let key = xdr(&data_key(&address, "n", ContractDataDurability::Persistent)).unwrap();
    world.config.sequence = world.entries[&key].1.unwrap() + 1;
    dispatch(&mut world, json!({"op":"sweep","keysOnly":true}), vec![key]).unwrap();
    let (meta, blobs) = export(&world).unwrap();
    assert_eq!(meta["archive"].as_array().unwrap().len(), 1);
    let mut target = World::default();
    snapshot_import(&mut target, meta.clone(), blobs.clone()).unwrap();
    let before = fingerprint(&target);
    assert_eq!(before, fingerprint(&world));
    for resident_collision in [false, true] {
        for operation in ["import", "validate"] {
            let mut forged = meta.clone();
            let row = forged["archive"][0].clone();
            if resident_collision {
                let mut resident = row.clone();
                resident.as_object_mut().unwrap().remove("archivedAtLedger");
                forged["entries"].as_array_mut().unwrap().push(resident);
            } else {
                forged["archive"].as_array_mut().unwrap().push(row);
            }
            forged["op"] = json!(operation);
            // Mandatory TTL ownership validation precedes the later archive-key defense.
            assert_eq!(
                dispatch(&mut target, forged, blobs.clone()).unwrap_err(),
                "duplicate snapshot TTL owner"
            );
            assert_eq!(fingerprint(&target), before);
        }
    }
}

#[test]
fn explicit_contract_auth_control_reports_real_requirements_without_nonce_or_account_writes() {
    for distinct in [false, true] {
        let (mut world, address) = fixture();
        let owner = if distinct {
            AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([37; 32])))
        } else {
            source()
        };
        let owner_key = LedgerKey::Account(LedgerKeyAccount {
            account_id: owner.clone(),
        });
        if distinct {
            let account =
                accounts::initialize(owner.clone(), 100_000_000, world.config.sequence, None)
                    .unwrap();
            world
                .entries
                .insert(xdr(&owner_key).unwrap(), (xdr(&account).unwrap(), None));
        }
        let (mut operation, mut data) = invocation(&world, &address);
        data.resources.footprint.read_only = vec![owner_key.clone()].try_into().unwrap();
        let OperationBody::InvokeHostFunction(inner) = &mut operation.body else {
            unreachable!()
        };
        inner.host_function = contract_call(
            &address,
            "auth_put",
            vec![
                ScVal::Address(ScAddress::Account(owner.clone())),
                ScVal::U32(99),
            ],
        );
        let HostFunction::InvokeContract(arguments) = &inner.host_function else {
            unreachable!()
        };
        let expected = SorobanAuthorizedInvocation {
            function: SorobanAuthorizedFunction::ContractFn(arguments.clone()),
            sub_invocations: Default::default(),
        };
        let before = fingerprint(&world);
        let denied = execution::apply_operation(&mut world, &operation, &source(), &data).unwrap();
        assert!(!denied.success);
        assert_eq!(fingerprint(&world), before);
        world.config.contract_auth = ContractAuthPolicy::Bypass;
        let original_keys = world
            .entries
            .keys()
            .cloned()
            .collect::<std::collections::BTreeSet<_>>();
        let original_owner = world.entries[&xdr(&owner_key).unwrap()].clone();
        let applied = execution::apply_operation(&mut world, &operation, &source(), &data).unwrap();
        assert!(applied.success, "{}", applied.meta);
        assert_eq!(applied.meta["contractAuth"], "bypass");
        assert!(applied.meta["auth"].as_array().unwrap().is_empty());
        let mocks = applied.meta["mockedAuth"].as_array().unwrap();
        assert_eq!(mocks.len(), 1);
        assert_eq!(mocks[0]["verified"], false);
        assert_eq!(
            read::<ScAddress>(&applied.blobs[index(&mocks[0], "address").unwrap()]).unwrap(),
            ScAddress::Account(owner)
        );
        assert_eq!(
            read::<SorobanAuthorizedInvocation>(
                &applied.blobs[index(&mocks[0], "invocation").unwrap()]
            )
            .unwrap(),
            expected
        );
        let created = world
            .entries
            .keys()
            .filter(|key| !original_keys.contains(*key))
            .cloned()
            .collect::<Vec<_>>();
        assert_eq!(
            created,
            vec![xdr(&data_key(&address, "n", ContractDataDurability::Persistent)).unwrap()]
        );
        assert_eq!(world.entries[&xdr(&owner_key).unwrap()], original_owner);
    }
}

#[test]
fn explicit_contract_auth_control_preserves_guest_business_rule_failure_atomicity() {
    let (mut world, address) = fixture();
    result_value(&invoke(
        &mut world,
        contract_call(
            &address,
            "init_admin",
            vec![ScVal::Address(ScAddress::Account(source()))],
        ),
        "invoke",
    ));
    let (mut operation, data) = invocation(&world, &address);
    let OperationBody::InvokeHostFunction(inner) = &mut operation.body else {
        unreachable!()
    };
    inner.host_function = contract_call(
        &address,
        "admin_put",
        vec![
            ScVal::Address(ScAddress::Account(AccountId(
                PublicKey::PublicKeyTypeEd25519(Uint256([37; 32])),
            ))),
            ScVal::U32(99),
        ],
    );
    world.config.contract_auth = ContractAuthPolicy::Bypass;
    let before = fingerprint(&world);
    let failed = execution::apply_operation(&mut world, &operation, &source(), &data).unwrap();
    assert!(!failed.success);
    assert_eq!(
        failed.result,
        OperationResult::OpInner(OperationResultTr::InvokeHostFunction(
            InvokeHostFunctionResult::Trapped
        ))
    );
    let error = failed.meta["error"].as_str().unwrap();
    assert!(error.contains("Contract") && error.contains('2'), "{error}");
    assert_eq!(fingerprint(&world), before);
    assert_eq!(failed.rent_fee, 0);
    for field in ["events", "changes", "operationChanges", "effects"] {
        assert!(failed.meta[field].as_array().unwrap().is_empty());
    }
}

fn native_sac_resource_fixture() -> (World, ScAddress, AccountId) {
    let mut world = network::default_world(Config::default()).unwrap();
    let destination = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([2; 32])));
    for (owner, balance) in [
        (source(), 1_000_000_000i64),
        (destination.clone(), 100_000_000),
    ] {
        let PublicKey::PublicKeyTypeEd25519(public) = owner.0;
        call(
            &mut world,
            json!({"op":"account","balance":balance.to_string(),"sequence":"0"}),
            vec![public.0.to_vec()],
        );
    }
    let created = invoke(
        &mut world,
        HostFunction::CreateContractV2(CreateContractArgsV2 {
            contract_id_preimage: ContractIdPreimage::Asset(Asset::Native),
            executable: ContractExecutable::StellarAsset,
            constructor_args: VecM::default(),
        }),
        "invoke",
    );
    let ScVal::Address(address) = result_value(&created) else {
        panic!("native SAC creation must return its real contract address")
    };
    call(
        &mut world,
        json!({"op":"configure","patch":{"sequence":17}}),
        vec![],
    );
    assert!(world.config.envelope_auth == EnvelopeAuthPolicy::Enforce);
    assert!(world.config.contract_auth == ContractAuthPolicy::Enforce);
    (world, address, destination)
}

fn native_sac_account(world: &World, owner: &AccountId) -> (LedgerEntry, AccountEntry) {
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: owner.clone(),
    }))
    .unwrap();
    let stored = &world.entries[&key];
    assert_eq!(
        stored.1, None,
        "Classic accounts never acquire a Soroban TTL"
    );
    assert!(!world.ttl_entries.contains_key(&key));
    let entry: LedgerEntry = read(&stored.0).unwrap();
    let LedgerEntryData::Account(account) = &entry.data else {
        panic!("real account entry required")
    };
    (entry.clone(), account.clone())
}

fn native_sac_transfer(address: &ScAddress, destination: &AccountId) -> HostFunction {
    contract_call(
        address,
        "transfer",
        vec![
            ScVal::Address(ScAddress::Account(source())),
            ScVal::Address(ScAddress::Account(destination.clone())),
            ScVal::I128(Int128Parts { hi: 0, lo: 25 }),
        ],
    )
}

#[test]
fn native_sac_direct_transfer_writes_classic_accounts_without_ttl_or_payer_settlement() {
    let (mut world, address, destination) = native_sac_resource_fixture();
    let (_, before_source) = native_sac_account(&world, &source());
    let (_, before_destination) = native_sac_account(&world, &destination);
    let receipt = invoke(
        &mut world,
        native_sac_transfer(&address, &destination),
        "invoke",
    );
    assert_eq!(receipt.0["success"], true, "{}", receipt.0);
    assert_eq!(receipt.0["settlement"], json!({"kind":"none"}));
    let (source_entry, after_source) = native_sac_account(&world, &source());
    let (destination_entry, after_destination) = native_sac_account(&world, &destination);
    assert_eq!(after_source.balance, before_source.balance - 25);
    assert_eq!(after_destination.balance, before_destination.balance + 25);
    assert_eq!(after_source.seq_num, before_source.seq_num);
    assert_eq!(after_destination.seq_num, before_destination.seq_num);
    assert_eq!(source_entry.last_modified_ledger_seq, 17);
    assert_eq!(destination_entry.last_modified_ledger_seq, 17);
    assert!(world.config.envelope_auth == EnvelopeAuthPolicy::Enforce);
    assert!(world.config.contract_auth == ContractAuthPolicy::Enforce);
}

#[test]
fn native_sac_operation_enforces_classic_read_bytes_and_rolls_back_before_successful_recovery() {
    let (mut world, address, destination) = native_sac_resource_fixture();
    let accounts = [source(), destination.clone()]
        .map(|owner| LedgerKey::Account(LedgerKeyAccount { account_id: owner }));
    let required = accounts
        .iter()
        .map(|key| world.entries[&xdr(key).unwrap()].0.len() as u32)
        .sum::<u32>();
    let instance = LedgerKey::ContractData(LedgerKeyContractData {
        contract: address.clone(),
        key: ScVal::LedgerKeyContractInstance,
        durability: ContractDataDurability::Persistent,
    });
    let mut data = SorobanTransactionData {
        ext: SorobanTransactionDataExt::V0,
        resources: SorobanResources {
            footprint: LedgerFootprint {
                read_only: vec![instance].try_into().unwrap(),
                read_write: accounts.to_vec().try_into().unwrap(),
            },
            instructions: 400_000_000,
            disk_read_bytes: required - 1,
            write_bytes: 132_096,
        },
        resource_fee: 0,
    };
    let function = native_sac_transfer(&address, &destination);
    let HostFunction::InvokeContract(arguments) = &function else {
        unreachable!()
    };
    let authorization = SorobanAuthorizationEntry {
        credentials: SorobanCredentials::SourceAccount,
        root_invocation: SorobanAuthorizedInvocation {
            function: SorobanAuthorizedFunction::ContractFn(arguments.clone()),
            sub_invocations: VecM::default(),
        },
    };
    let operation = Operation {
        source_account: None,
        body: OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
            host_function: function,
            auth: vec![authorization].try_into().unwrap(),
        }),
    };
    let before = fingerprint(&world);
    let failed = execution::apply_operation(&mut world, &operation, &source(), &data).unwrap();
    assert_invoke_rollback(&world, &before, &failed);
    data.resources.disk_read_bytes = required;
    let applied = execution::apply_operation(&mut world, &operation, &source(), &data).unwrap();
    assert!(applied.success, "{}", applied.meta);
    let (source_entry, after_source) = native_sac_account(&world, &source());
    let (destination_entry, after_destination) = native_sac_account(&world, &destination);
    assert_eq!(after_source.balance, 1_000_000_000 - 25);
    assert_eq!(after_destination.balance, 100_000_000 + 25);
    assert_eq!(
        after_source.seq_num.0, 0,
        "operation-only helper does not consume envelope sequence"
    );
    assert_eq!(after_destination.seq_num.0, 0);
    assert_eq!(source_entry.last_modified_ledger_seq, 17);
    assert_eq!(destination_entry.last_modified_ledger_seq, 17);
    assert!(world.config.envelope_auth == EnvelopeAuthPolicy::Enforce);
    assert!(world.config.contract_auth == ContractAuthPolicy::Enforce);
}

#[test]
fn resource_transport_invalid_json_and_snapshot_config_leave_native_state_unchanged() {
    let mut world = network::default_world(Config::default()).unwrap();
    let before = fingerprint(&world);
    for malformed in [b"{".as_slice(), b"[1,".as_slice(), b"\\xff".as_slice()] {
        let mut frame = (malformed.len() as u32).to_le_bytes().to_vec();
        frame.extend_from_slice(malformed);
        let error = parse_packet(&frame).unwrap_err();
        assert!(!error.is_empty());
        assert_ne!(error, "invalid frame length");
        assert_ne!(error, "invalid metadata length");
        assert_eq!(fingerprint(&world), before);
    }
    let (meta, blobs) = export(&world).unwrap();
    for op in ["validate", "import"] {
        for (bad_config, error_prefix) in [
            (Value::Null, "invalid type:"),
            (json!([]), "invalid length "),
            (json!({"protocol":"wrong-type"}), "invalid type:"),
        ] {
            let mut request = meta.clone();
            request["op"] = json!(op);
            request["config"] = bad_config;
            let error = dispatch(&mut world, request, blobs.clone()).unwrap_err();
            assert!(error.starts_with(error_prefix), "{op}: {error}");
            assert_eq!(fingerprint(&world), before);
        }
    }
    let mut valid = meta;
    valid["op"] = json!("validate");
    dispatch(&mut world, valid, blobs).unwrap();
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn resource_transport_recorded_simulation_returns_original_auth_root_without_consuming_nonce() {
    let (mut world, address) = fixture();
    let owner = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([37; 32])));
    let owner_key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: owner.clone(),
    }))
    .unwrap();
    let account =
        accounts::initialize(owner.clone(), 100_000_000, world.config.sequence, None).unwrap();
    world
        .entries
        .insert(owner_key, (xdr(&account).unwrap(), None));
    let function = contract_call(
        &address,
        "auth_put",
        vec![
            ScVal::Address(ScAddress::Account(owner.clone())),
            ScVal::U32(123),
        ],
    );
    let HostFunction::InvokeContract(arguments) = &function else {
        unreachable!()
    };
    let expected = SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(arguments.clone()),
        sub_invocations: VecM::default(),
    };
    let before = fingerprint(&world);
    let reply = dispatch(
        &mut world,
        json!({"op":"simulate","authMode":"record"}),
        vec![
            xdr(&function).unwrap(),
            xdr(&source()).unwrap(),
            xdr(&VecM::<SorobanAuthorizationEntry>::default()).unwrap(),
        ],
    )
    .unwrap();
    assert_eq!(reply.0["success"], true, "{}", reply.0);
    let recorded = reply.0["auth"].as_array().unwrap();
    assert_eq!(recorded.len(), 1);
    let auth: SorobanAuthorizationEntry =
        read(&reply.1[recorded[0].as_u64().unwrap() as usize]).unwrap();
    assert_eq!(auth.root_invocation, expected);
    let SorobanCredentials::Address(credentials) = auth.credentials else {
        panic!("distinct account authorization")
    };
    assert_eq!(credentials.address, ScAddress::Account(owner));
    assert_eq!(credentials.signature, ScVal::Void);
    assert!(reply.0["instructions"].as_u64().unwrap() > 0);
    assert!(reply.0["transactionData"].as_u64().is_some());
    assert_eq!(fingerprint(&world), before);
    assert!(world.config.envelope_auth == EnvelopeAuthPolicy::Enforce);
    assert!(world.config.contract_auth == ContractAuthPolicy::Enforce);
}

#[test]
fn private_archive_guard_rejects_live_expired_and_repeated_keys_atomically() {
    let (mut world, address) = fixture();
    result_value(&invoke(
        &mut world,
        contract_call(&address, "put", vec![ScVal::U32(17)]),
        "invoke",
    ));
    let key = xdr(&data_key(&address, "n", ContractDataDurability::Persistent)).unwrap();
    let (bytes, ttl) = world.entries[&key].clone();
    let ttl = ttl.unwrap();
    let archived = ArchivedEntry {
        entry: bytes,
        live_until: ttl,
        archived_at: ttl + 1,
    };
    for sequence in [ttl, ttl + 1] {
        world.config.sequence = sequence;
        let before = fingerprint(&world);
        assert_eq!(
            insert_archive_entry(
                &mut world,
                key.clone(),
                archived.entry.clone(),
                archived.live_until,
                archived.archived_at
            )
            .unwrap_err(),
            "duplicate archive key"
        );
        assert_eq!(fingerprint(&world), before);
        assert!(!world.archive.contains_key(&key));
    }
    world.entries.remove(&key).unwrap();
    insert_archive_entry(
        &mut world,
        key.clone(),
        archived.entry.clone(),
        archived.live_until,
        archived.archived_at,
    )
    .unwrap();
    assert!(!world.entries.contains_key(&key));
    assert_eq!(world.archive[&key].entry, archived.entry);
    assert_eq!(world.archive[&key].live_until, ttl);
    assert_eq!(world.archive[&key].archived_at, ttl + 1);
    let before = fingerprint(&world);
    let mut replacement = archived.clone();
    replacement.archived_at += 1;
    for candidate in [archived, replacement] {
        assert_eq!(
            insert_archive_entry(
                &mut world,
                key.clone(),
                candidate.entry.clone(),
                candidate.live_until,
                candidate.archived_at
            )
            .unwrap_err(),
            "duplicate archive key"
        );
        assert_eq!(fingerprint(&world), before);
    }
}

#[test]
fn private_rent_guard_rejects_negative_results_at_integer_boundaries() {
    // These are deliberately inconsistent upstream results, not a claim that
    // the current canonical rent calculator can produce negative rent.
    for rent in [i64::MIN, -2, -1] {
        assert_eq!(
            lifecycle::validate_calculated_rent(rent).unwrap_err(),
            "negative rent calculation"
        );
    }
    for rent in [0, 1, i64::MAX] {
        lifecycle::validate_calculated_rent(rent).unwrap();
    }
}

#[test]
fn private_host_error_conversions_preserve_phase_and_complete_upstream_diagnostic() {
    // Exercise the production converters with a real upstream budget error.
    // This does not claim validated public inputs can reach every error origin.
    let converters: [(&str, fn(HostError) -> String); 4] = [
        ("budget", execution::budget_error),
        ("compilation budget", execution::compilation_budget_error),
        ("module cache", execution::module_cache_error),
        ("rent sizing", execution::rent_sizing_error),
    ];
    for (phase, convert) in converters {
        let invalid = ContractCostParams(
            vec![ContractCostParamEntry {
                ext: ExtensionPoint::V0,
                const_term: -1,
                linear_term: 0,
            }]
            .try_into()
            .unwrap(),
        );
        let error = match Budget::try_from_configs(100, 100, invalid.clone(), invalid) {
            Ok(_) => panic!("negative cost coefficient must fail upstream"),
            Err(error) => error,
        };
        assert_eq!(
            convert(error),
            format!("{phase}: HostError: Error(Context, InvalidInput)\nDebugInfo not available\n")
        );
        let success: Result<u64, HostError> = Ok(u64::MAX);
        assert_eq!(success.map_err(convert).unwrap(), u64::MAX);
    }
}

#[test]
fn private_json_error_conversion_preserves_real_serialization_failure() {
    let invalid_key = BTreeMap::from([(vec![1u8, 2], 3u8)]);
    let value_error = serde_json::to_value(&invalid_key).unwrap_err();
    let bytes_error = serde_json::to_vec(&invalid_key).unwrap_err();
    assert_eq!(json_error(value_error), "key must be a string");
    assert_eq!(json_error(bytes_error), "key must be a string");
    let value = json!({"resource":u64::MAX});
    assert_eq!(
        serde_json::to_value(&value).map_err(json_error).unwrap(),
        value
    );
    assert_eq!(
        serde_json::to_vec(&value).map_err(json_error).unwrap(),
        b"{\"resource\":18446744073709551615}"
    );
}

#[test]
fn private_read_only_ttl_guard_updates_resident_state_without_restoring_or_creating() {
    let (mut world, address) = fixture();
    let key = xdr(&data_key(&address, "n", ContractDataDurability::Persistent)).unwrap();
    let before = fingerprint(&world);
    assert!(!world.entries.contains_key(&key));
    for ttl in [None, Some(world.config.sequence + 100)] {
        lifecycle::refresh_resident_ttl(&mut world, &key, ttl).unwrap();
        assert_eq!(fingerprint(&world), before);
    }

    result_value(&invoke(
        &mut world,
        contract_call(&address, "put", vec![ScVal::U32(17)]),
        "invoke",
    ));
    let (bytes, ttl) = world.entries[&key].clone();
    let mut ttl = ttl.unwrap();
    for expired in [false, true] {
        if expired {
            world.config.sequence = ttl + 1;
        }
        ttl += 10;
        lifecycle::refresh_resident_ttl(&mut world, &key, Some(ttl)).unwrap();
        assert_eq!(world.entries[&key], (bytes.clone(), Some(ttl)));
        assert!(!world.archive.contains_key(&key));
        let record: LedgerEntry = read(&world.ttl_entries[&key]).unwrap();
        assert_eq!(record.last_modified_ledger_seq, world.config.sequence);
        assert_eq!(
            record.data,
            LedgerEntryData::Ttl(TtlEntry {
                key_hash: Hash(Sha256::digest(&key).into()),
                live_until_ledger_seq: ttl,
            })
        );
    }

    world.config.sequence = ttl + 1;
    dispatch(
        &mut world,
        json!({"op":"sweep","keysOnly":true}),
        vec![key.clone()],
    )
    .unwrap();
    assert!(!world.entries.contains_key(&key));
    assert_eq!(world.archive[&key].entry, bytes);
    let before = fingerprint(&world);
    for proposed_ttl in [None, Some(ttl + 100)] {
        lifecycle::refresh_resident_ttl(&mut world, &key, proposed_ttl).unwrap();
        assert_eq!(fingerprint(&world), before);
    }

    // An explicit restore makes the entry eligible again. A corrupt resident
    // TTL record must propagate the existing storage error without partial writes.
    lifecycle::store(&mut world, key.clone(), bytes.clone(), Some(ttl + 100)).unwrap();
    lifecycle::refresh_resident_ttl(&mut world, &key, Some(ttl + 101)).unwrap();
    assert_eq!(world.entries[&key], (bytes, Some(ttl + 101)));
    world.ttl_entries.insert(key.clone(), vec![0]);
    let before = fingerprint(&world);
    assert!(lifecycle::refresh_resident_ttl(&mut world, &key, Some(ttl + 102)).is_err());
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn resource_tail_legacy_snapshot_requires_complete_configuration_entry_witnesses() {
    let (mut world, _) = fixture();
    let settings = captured_settings(&world);
    load(&mut world, &settings);
    let (meta, blobs) = export(&world).unwrap();
    let mut target = World::default();
    snapshot_import(&mut target, meta.clone(), blobs.clone()).unwrap();
    assert_eq!(fingerprint(&target), fingerprint(&world));
    let before = fingerprint(&target);
    for operation in ["import", "validate"] {
        let mut forged = meta.clone();
        forged["op"] = json!(operation);
        let entries = forged["networkConfiguration"]["ledgerEntries"]
            .as_array_mut()
            .unwrap();
        assert!(entries.len() > 1);
        entries.pop();
        assert_eq!(
            dispatch(&mut target, forged, blobs.clone()).unwrap_err(),
            "configuration ledger entries must cover all settings"
        );
        assert_eq!(fingerprint(&target), before);
    }
}

#[test]
fn resource_tail_capture_rejects_partial_native_configuration_without_mutation() {
    let (mut world, _) = fixture();
    let settings = captured_settings(&world);
    load(&mut world, &settings);
    let captured = world.captured.as_ref().unwrap();
    let settings = captured.settings.values().cloned().collect::<Vec<_>>();
    let entries = captured
        .ledger_entries
        .values()
        .cloned()
        .collect::<Vec<_>>();
    let before = fingerprint(&world);
    assert!(network::capture(
        json!({"label":"complete capture control"}),
        settings.clone(),
        Some(entries.clone()),
        world.config.sequence,
    )
    .is_ok());
    for count in [0, entries.len() - 1] {
        let error = network::capture(
            json!({"label":"incomplete captured witnesses"}),
            settings.clone(),
            Some(entries[..count].to_vec()),
            world.config.sequence,
        )
        .err()
        .unwrap();
        assert_eq!(
            error,
            "configuration ledger entries must cover all settings"
        );
        assert_eq!(fingerprint(&world), before);
    }
}

#[test]
fn resource_tail_transaction_simulation_preserves_invalid_auth_mode_error_atomically() {
    let (mut world, address) = fixture();
    let envelope = TransactionEnvelope::Tx(resource_authority_envelope(&world, &address));
    let bytes = xdr(&envelope).unwrap();
    let before = fingerprint(&world);
    assert_eq!(
        execution::simulate_transaction(&mut world, &bytes, &json!({"authMode":"invalid"}))
            .unwrap_err(),
        "unsupported auth mode"
    );
    assert_eq!(fingerprint(&world), before);
    let valid =
        execution::simulate_transaction(&mut world, &bytes, &json!({"authMode":"record"})).unwrap();
    assert_eq!(valid.0["success"], true);
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn resource_tail_validation_preserves_internal_ledger_overflow_without_fee_or_sequence_writes() {
    let (mut world, address) = fixture();
    let mut envelope = resource_authority_envelope(&world, &address);
    envelope.tx.fee = 1_000_000_000;
    let TransactionExt::V1(data) = &mut envelope.tx.ext else {
        unreachable!()
    };
    data.resource_fee = 100_000_000;
    // Public ledger setters reject this state first. Exercise the native
    // validator's independent fail-closed boundary if internal state is corrupt.
    world.config.sequence = i32::MAX as u32 + 1;
    let before = fingerprint(&world);
    let error = transactions::validate(
        &mut world,
        &xdr(&TransactionEnvelope::Tx(envelope)).unwrap(),
        None,
    )
    .unwrap_err();
    assert_eq!(error, "overflowed getStartingSequenceNumber");
    assert_eq!(fingerprint(&world), before);
}
