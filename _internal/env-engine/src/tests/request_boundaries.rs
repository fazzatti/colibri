use super::*;

#[test]
fn scoped_authorization_expectations_and_preview_preserve_atomicity() {
    let (mut world, address) =
        fixture_with_code(include_bytes!("../../fixtures/lifecycle/contract.wasm"));
    let hf = contract_call(
        &address,
        "auth_put",
        vec![ScVal::Address(ScAddress::Account(source())), ScVal::U32(17)],
    );
    let args = vec![
        xdr(&hf).unwrap(),
        xdr(&source()).unwrap(),
        xdr(&VecM::<SorobanAuthorizationEntry>::default()).unwrap(),
    ];
    let before = fingerprint(&world);
    let recorded = call(
        &mut world,
        json!({"op":"invoke","authMode":"record","commit":false}),
        args.clone(),
    );
    assert_eq!(recorded.0["success"], true);
    assert_eq!(fingerprint(&world), before);
    let auth = recorded.0["auth"].as_array().unwrap();
    assert_eq!(auth.len(), 1);
    let auth: SorobanAuthorizationEntry =
        read(&recorded.1[auth[0].as_u64().unwrap() as usize]).unwrap();
    let mut expected_args = args.clone();
    let expected = json!([{
        "address":push(&mut expected_args, xdr(&ScAddress::Account(source())).unwrap()),
        "invocation":push(&mut expected_args, xdr(&auth.root_invocation).unwrap())
    }]);
    let rejected = call(
        &mut world,
        json!({"op":"invoke","authMode":"record","expectedAuth":[]}),
        args,
    );
    assert_eq!(rejected.0["success"], false);
    assert_eq!(
        rejected.0["error"],
        "AUTH_MOCK_MISMATCH: required authorization tree differed"
    );
    assert_eq!(fingerprint(&world), before);
    let accepted = call(
        &mut world,
        json!({"op":"invoke","authMode":"record","expectedAuth":expected}),
        expected_args,
    );
    assert_eq!(accepted.0["success"], true);
    assert_eq!(
        result_value(&invoke(
            &mut world,
            contract_call(&address, "get", vec![ScVal::Bool(false)]),
            "invoke"
        )),
        ScVal::U32(17)
    );
}

#[test]
fn expired_entry_reads_and_invalid_archive_times_keep_import_atomic() {
    let (mut world, address) = fixture();
    result_value(&invoke(
        &mut world,
        contract_call(&address, "put", vec![ScVal::U32(7)]),
        "invoke",
    ));
    let key = xdr(&data_key(&address, "n", ContractDataDurability::Persistent)).unwrap();
    let ttl = world.entries[&key].1.unwrap();
    call(
        &mut world,
        json!({"op":"configure","patch":{"sequence":ttl+1}}),
        vec![],
    );
    let reply = call(&mut world, json!({"op":"entries"}), vec![key]);
    assert!(reply.0["entries"].as_array().unwrap().is_empty());
    call(&mut world, json!({"op":"sweep"}), vec![]);
    let before = fingerprint(&world);
    let (meta, blobs) = export(&world).unwrap();
    assert!(!meta["archive"].as_array().unwrap().is_empty());
    for future in [false, true] {
        let mut invalid = meta.clone();
        if future {
            invalid["config"]["sequence"] = json!(1);
        } else {
            let row = &mut invalid["archive"][0];
            row["archivedAtLedger"] = row["ttl"].clone();
        }
        assert_eq!(
            snapshot_import(&mut world, invalid, blobs.clone()).unwrap_err(),
            "INVALID_ARCHIVE_ENTRY"
        );
        assert_eq!(fingerprint(&world), before);
    }
}

#[test]
fn oversized_raw_request_is_rejected_without_changing_the_world() {
    request(&packet(json!({"op":"init"}), vec![]));
    let before = request(&packet(json!({"op":"export"}), vec![]));
    let reply = request(&vec![0; MAX_FRAME_BYTES + 1]);
    let (meta, blobs) = parse_packet(&reply).unwrap();
    assert_eq!(meta["ok"], false);
    assert_eq!(meta["error"], "invalid frame length");
    assert!(blobs.is_empty());
    assert_eq!(request(&packet(json!({"op":"export"}), vec![])), before);
}

#[test]
fn unknown_configuration_and_incomplete_capture_reject_without_replacing_state() {
    let (mut world, _) = fixture();
    let before = fingerprint(&world);
    let error = dispatch(
        &mut world,
        json!({"op":"configure","patch":{"unknown_option":7}}),
        vec![],
    )
    .unwrap_err();
    assert_eq!(error, "unknown config unknown_option");
    assert_eq!(fingerprint(&world), before);
    let settings = captured_settings(&world);
    let missing_compute = settings
        .iter()
        .filter(|s| !matches!(s, ConfigSettingEntry::ContractComputeV0(_)))
        .map(|s| xdr(s).unwrap())
        .collect();
    let error = dispatch(
        &mut world,
        json!({"op":"network_config_load","provenance":{"label":"missing required compute configuration"}}),
        missing_compute,
    )
    .unwrap_err();
    assert!(
        error.starts_with("INVALID_NETWORK_CONFIGURATION:"),
        "{error}"
    );
    assert_eq!(fingerprint(&world), before);
    call(
        &mut world,
        json!({"op":"network_config_load","provenance":{"label":"complete recovery configuration"}}),
        settings.iter().map(|s| xdr(s).unwrap()).collect(),
    );
    assert!(world.captured.is_some());
}

#[test]
fn temporary_entries_cannot_be_imported_into_the_persistent_archive() {
    let (mut world, address) = fixture();
    let key = data_key(&address, "temp", ContractDataDurability::Temporary);
    let entry = LedgerEntry {
        last_modified_ledger_seq: 1,
        data: LedgerEntryData::ContractData(ContractDataEntry {
            ext: ExtensionPoint::V0,
            contract: address,
            key: ScVal::Symbol(ScSymbol(b"temp".to_vec().try_into().unwrap())),
            durability: ContractDataDurability::Temporary,
            val: ScVal::U32(7),
        }),
        ext: LedgerEntryExt::V0,
    };
    let encoded = xdr(&key).unwrap();
    let ttl = LedgerEntry {
        last_modified_ledger_seq: 1,
        data: LedgerEntryData::Ttl(TtlEntry {
            key_hash: Hash(Sha256::digest(&encoded).into()),
            live_until_ledger_seq: 2,
        }),
        ext: LedgerEntryExt::V0,
    };
    let before = fingerprint(&world);
    let (mut meta, mut blobs) = export(&world).unwrap();
    let row = json!({"key":push(&mut blobs,encoded),"value":push(&mut blobs,xdr(&entry).unwrap()),"ttl":2,"archivedAtLedger":3,"ttlEntry":push(&mut blobs,xdr(&ttl).unwrap())});
    meta["archive"].as_array_mut().unwrap().push(row);
    assert_eq!(
        snapshot_import(&mut world, meta, blobs).unwrap_err(),
        "INVALID_ARCHIVE_ENTRY"
    );
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn storage_transaction_preflight_reconstructs_lanes_but_requires_transaction_data() {
    for kind in ["missing-data", "restore-read-only", "extend-read-write"] {
        let (mut world, _, blobs) = super::cache::quoted_world();
        let before = fingerprint(&world);
        let mut envelope: TransactionEnvelope = read(&blobs[0]).unwrap();
        let TransactionEnvelope::Tx(tx) = &mut envelope else {
            panic!("v1")
        };
        let TransactionExt::V1(data) = &mut tx.tx.ext else {
            panic!("soroban")
        };
        let key = data.resources.footprint.read_only[0].clone();
        let body = if kind == "extend-read-write" {
            data.resources.footprint.read_only = VecM::default();
            data.resources.footprint.read_write = vec![key].try_into().unwrap();
            OperationBody::ExtendFootprintTtl(ExtendFootprintTtlOp {
                ext: ExtensionPoint::V0,
                extend_to: 100,
            })
        } else {
            data.resources.footprint.read_only = vec![key].try_into().unwrap();
            data.resources.footprint.read_write = VecM::default();
            OperationBody::RestoreFootprint(RestoreFootprintOp {
                ext: ExtensionPoint::V0,
            })
        };
        tx.tx.operations = vec![Operation {
            source_account: None,
            body,
        }]
        .try_into()
        .unwrap();
        if kind == "missing-data" {
            tx.tx.ext = TransactionExt::V0;
        }
        let reply = dispatch(
            &mut world,
            json!({"op":"simulate_transaction"}),
            vec![xdr(&envelope).unwrap()],
        );
        if kind == "missing-data" {
            assert_eq!(
                reply.unwrap_err(),
                "storage operation requires Soroban transaction data"
            );
        } else {
            let (meta, output) = reply.unwrap();
            assert_eq!(meta["success"], true, "{meta}");
            assert!(meta.get("settlement").is_none());
            assert!(meta.get("operationResult").is_none());
            assert_eq!(meta["effects"], json!([]));
            assert_eq!(meta["changes"], json!([]));
            assert_eq!(meta["quote"]["adjustments"], json!([]));
            let data: SorobanTransactionData =
                read(&output[index(&meta, "transactionData").unwrap()]).unwrap();
            assert!(data.resources.footprint.read_only.is_empty());
            assert!(data.resources.footprint.read_write.is_empty());
        }
        assert_eq!(fingerprint(&world), before);
    }
}

#[test]
fn explicit_simulation_auth_and_guest_failure_leave_no_quote_or_effects() {
    let (mut world, _, blobs) = super::cache::quoted_world();
    let mut envelope: TransactionEnvelope = read(&blobs[0]).unwrap();
    let TransactionEnvelope::Tx(tx) = &mut envelope else {
        panic!("v1")
    };
    let mut operations = tx.tx.operations.to_vec();
    let OperationBody::InvokeHostFunction(op) = &mut operations[0].body else {
        panic!("invoke")
    };
    let HostFunction::InvokeContract(args) = &mut op.host_function else {
        panic!("contract")
    };
    args.function_name = ScSymbol(b"write_fail".to_vec().try_into().unwrap());
    tx.tx.operations = operations.try_into().unwrap();
    let before = fingerprint(&world);
    let failed = call(
        &mut world,
        json!({"op":"simulate_transaction","authMode":"record"}),
        vec![xdr(&envelope).unwrap()],
    );
    assert_eq!(failed.0["success"], false);
    assert!(failed.0["quote"].is_null());
    assert!(failed.0["effects"].as_array().unwrap().is_empty());
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn account_threshold_failures_reject_and_unsponsored_promoted_extensions_apply() {
    for kind in ["master-weight", "threshold", "ledger-extension"] {
        let (mut world, meta, blobs) = super::cache::quoted_world();
        let mut control = world.clone();
        let envelope: TransactionEnvelope = read(&blobs[0]).unwrap();
        let TransactionEnvelope::Tx(tx) = &envelope else {
            panic!("v1")
        };
        let MuxedAccount::Ed25519(public) = &tx.tx.source_account else {
            panic!("unmuxed")
        };
        let payer = AccountId(PublicKey::PublicKeyTypeEd25519(public.clone()));
        let payer_key = xdr(&LedgerKey::Account(LedgerKeyAccount {
            account_id: payer.clone(),
        }))
        .unwrap();
        let (snapshot, mut storage) = export(&world).unwrap();
        let mut changed = false;
        for row in snapshot["entries"].as_array().unwrap() {
            let index = index(row, "value").unwrap();
            let mut entry: LedgerEntry = read(&storage[index]).unwrap();
            if let LedgerEntryData::Account(account) = &mut entry.data {
                if account.account_id != payer {
                    continue;
                }
                match kind {
                    "master-weight" => account.thresholds.0[0] = 0,
                    "ledger-extension" => {
                        entry.ext = LedgerEntryExt::V1(LedgerEntryExtensionV1 {
                            sponsoring_id: SponsorshipDescriptor(None),
                            ext: LedgerEntryExtensionV1Ext::V0,
                        })
                    }
                    _ => account.thresholds.0[2] = 2,
                }
                storage[index] = xdr(&entry).unwrap();
                changed = true;
            }
        }
        assert!(changed);
        snapshot_import(&mut world, snapshot, storage).unwrap();
        let before = fingerprint(&world);
        if kind == "ledger-extension" {
            // A revoked sponsorship retains V1(None). Core-backed entry tests
            // cover that transition; its native promotion must not ban a payer.
            let retained: LedgerEntry = read(&world.entries[&payer_key].0).unwrap();
            let LedgerEntryData::Account(original) = &retained.data else {
                panic!("payer")
            };
            let mut validation = meta.clone();
            validation["op"] = json!("validate_transaction");
            let accepted = dispatch(&mut world, validation, blobs.clone()).unwrap();
            assert_eq!(accepted.0["accepted"], true);
            assert_eq!(fingerprint(&world), before);
            let mut expected = dispatch(&mut control, meta.clone(), blobs.clone()).unwrap();
            let applied = dispatch(&mut world, meta, blobs).unwrap();
            for phase in ["txChangesBefore", "txChangesAfter"] {
                for row in expected.0[phase].as_array().unwrap() {
                    if expected.1[index(row, "key").unwrap()] == payer_key {
                        for field in ["before", "after"] {
                            let position = index(row, field).unwrap();
                            let mut entry: LedgerEntry = read(&expected.1[position]).unwrap();
                            entry.ext = retained.ext.clone();
                            expected.1[position] = xdr(&entry).unwrap();
                        }
                    }
                }
            }
            assert_eq!(applied, expected);
            assert_eq!(applied.0["phase"], "applied");
            assert_eq!(applied.0["success"], true);
            assert_eq!(result_value(&applied), ScVal::U32(7));
            let after: LedgerEntry = read(&world.entries[&payer_key].0).unwrap();
            let LedgerEntryData::Account(account) = &after.data else {
                panic!("payer")
            };
            let charged: i64 = applied.0["fees"]["charged"]
                .as_str()
                .unwrap()
                .parse()
                .unwrap();
            assert!(charged > 0);
            assert_eq!(account.balance, original.balance - charged);
            assert_eq!(account.seq_num, tx.tx.seq_num);
            assert_eq!(after.ext, retained.ext);
            // Exact whole-world comparison retains all normal contract, TTL,
            // fee and account effects, differing only in the captured extension.
            let mut expected_entry: LedgerEntry = read(&control.entries[&payer_key].0).unwrap();
            expected_entry.ext = retained.ext;
            control.entries.get_mut(&payer_key).unwrap().0 = xdr(&expected_entry).unwrap();
            assert_eq!(fingerprint(&world), fingerprint(&control));
        } else {
            let reply = dispatch(&mut world, meta, blobs).unwrap();
            assert_eq!(reply.0["phase"], "rejected");
            let result: TransactionResult =
                read(&reply.1[index(&reply.0, "transactionResult").unwrap()]).unwrap();
            if kind == "master-weight" {
                assert_eq!(result.result, TransactionResultResult::TxBadAuth);
            } else {
                assert!(
                    matches!(result.result, TransactionResultResult::TxFailed(ops) if ops.len() == 1 && ops[0] == OperationResult::OpBadAuth)
                );
            }
            assert_eq!(fingerprint(&world), before);
        }
    }
}

#[test]
fn existing_payer_subentries_survive_validation_application_and_fee_settlement() {
    // A payer may already have a trustline, including one established by a
    // previous self-paid SAC call. A subentry count is not an admission ban.
    // This fixture isolates counter retention; the signed SDK payer regression
    // creates the real trustline and then exercises subsequent transactions.
    let (mut world, meta, blobs) = super::cache::quoted_world();
    let envelope: TransactionEnvelope = read(&blobs[0]).unwrap();
    let TransactionEnvelope::Tx(tx) = &envelope else {
        panic!("v1")
    };
    let MuxedAccount::Ed25519(public) = &tx.tx.source_account else {
        panic!("unmuxed")
    };
    let payer = AccountId(PublicKey::PublicKeyTypeEd25519(public.clone()));
    let payer_key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: payer.clone(),
    }))
    .unwrap();
    let (snapshot, mut storage) = export(&world).unwrap();
    let mut original = None;
    for row in snapshot["entries"].as_array().unwrap() {
        let index = index(row, "value").unwrap();
        let mut entry: LedgerEntry = read(&storage[index]).unwrap();
        if let LedgerEntryData::Account(account) = &mut entry.data {
            if account.account_id != payer {
                continue;
            }
            account.num_sub_entries = 1;
            original = Some(account.clone());
            storage[index] = xdr(&entry).unwrap();
        }
    }
    let original = original.expect("retained payer fixture");
    snapshot_import(&mut world, snapshot, storage).unwrap();
    let before = fingerprint(&world);
    let mut validation = meta.clone();
    validation["op"] = json!("validate_transaction");
    let accepted = dispatch(&mut world, validation, blobs.clone()).unwrap();
    assert_eq!(accepted.0["accepted"], true);
    assert_eq!(fingerprint(&world), before);
    let applied = dispatch(&mut world, meta, blobs).unwrap();
    assert_eq!(applied.0["phase"], "applied");
    assert_eq!(applied.0["success"], true);
    assert_eq!(result_value(&applied), ScVal::U32(7));
    let entry: LedgerEntry = read(&world.entries[&payer_key].0).unwrap();
    let LedgerEntryData::Account(account) = entry.data else {
        panic!("account")
    };
    let charged: i64 = applied.0["fees"]["charged"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!(charged > 0);
    assert_eq!(account.account_id, original.account_id);
    assert_eq!(account.num_sub_entries, 1);
    assert_eq!(account.seq_num, tx.tx.seq_num);
    assert_eq!(account.balance, original.balance - charged);
    assert_eq!(account.thresholds, original.thresholds);
    assert_eq!(account.signers, original.signers);
}

#[test]
fn expired_entry_extension_simulation_fails_without_committing_or_quoting() {
    let (mut world, address) = fixture();
    result_value(&invoke(
        &mut world,
        contract_call(&address, "put", vec![ScVal::U32(7)]),
        "invoke",
    ));
    let key = data_key(&address, "n", ContractDataDurability::Persistent);
    let ttl = world.entries[&xdr(&key).unwrap()].1.unwrap();
    call(
        &mut world,
        json!({"op":"configure","patch":{"sequence":ttl+1}}),
        vec![],
    );
    let before = fingerprint(&world);
    let failed = lifecycle::simulate(&world, false, &[key.clone()], 100).unwrap();
    assert_eq!(failed.0["success"], false);
    assert_eq!(failed.0["operation"], "extendFootprintTtl");
    assert!(failed.0["error"]
        .as_str()
        .unwrap()
        .contains("expired entry"));
    assert!(failed.1.is_empty());
    assert!(failed.0["quote"].is_null());
    assert_eq!(fingerprint(&world), before);
    assert!(
        lifecycle::apply(&mut world, true, &[key.clone()], 0, None)
            .unwrap()
            .success
    );
    let recovered = lifecycle::simulate(&world, false, &[key], 100).unwrap();
    assert_eq!(recovered.0["success"], true, "{}", recovered.0);
    assert!(recovered.0["quote"].is_object());
}

#[test]
fn simulation_measurement_overflow_rejects_extreme_valid_costs_atomically() {
    let (mut world, address) = fixture();
    let original = captured_settings(&world);
    let extreme = original
        .iter()
        .map(|setting| match setting {
            ConfigSettingEntry::ContractComputeV0(v) => {
                let mut v = v.clone();
                v.tx_max_instructions = 5_000_000_000;
                v.ledger_max_instructions = 5_000_000_000;
                ConfigSettingEntry::ContractComputeV0(v)
            }
            ConfigSettingEntry::ContractCostParamsCpuInstructions(costs) => {
                ConfigSettingEntry::ContractCostParamsCpuInstructions(ContractCostParams(
                    costs
                        .0
                        .iter()
                        .map(|entry| ContractCostParamEntry {
                            const_term: i64::from(u32::MAX) + 1,
                            linear_term: 0,
                            ..entry.clone()
                        })
                        .collect::<Vec<_>>()
                        .try_into()
                        .unwrap(),
                ))
            }
            other => other.clone(),
        })
        .collect::<Vec<_>>();
    call(
        &mut world,
        json!({"op":"network_config_load","provenance":{"label":"explicit extreme valid-cost test override"}}),
        extreme.iter().map(|s| xdr(s).unwrap()).collect(),
    );
    let before = fingerprint(&world);
    let error = dispatch(
        &mut world,
        json!({"op":"simulate","authMode":"record"}),
        vec![
            xdr(&contract_call(&address, "put", vec![ScVal::U32(7)])).unwrap(),
            xdr(&source()).unwrap(),
            xdr(&VecM::<SorobanAuthorizationEntry>::default()).unwrap(),
        ],
    )
    .unwrap_err();
    assert!(error.starts_with("simulation:"), "{error}");
    assert!(
        error.contains("out of range") || error.contains("number too large to fit"),
        "{error}"
    );
    assert_eq!(fingerprint(&world), before);
    call(
        &mut world,
        json!({"op":"network_config_load","provenance":{"label":"restored cost configuration"}}),
        original.iter().map(|s| xdr(s).unwrap()).collect(),
    );
    assert_eq!(
        result_value(&invoke(
            &mut world,
            contract_call(&address, "put", vec![ScVal::U32(7)]),
            "simulate"
        )),
        ScVal::U32(7)
    );
}

#[test]
fn excessive_request_blob_count_rejects_without_changing_the_world() {
    request(&packet(json!({"op":"init"}), vec![]));
    let before = request(&packet(json!({"op":"export"}), vec![]));
    let oversized = packet(json!({"op":"entries"}), vec![vec![]; MAX_BLOBS + 1]);
    let (meta, blobs) = parse_packet(&request(&oversized)).unwrap();
    assert_eq!(meta["ok"], false);
    assert_eq!(meta["error"], "too many blobs");
    assert!(blobs.is_empty());
    assert_eq!(request(&packet(json!({"op":"export"}), vec![])), before);
}

#[test]
fn ledger_info_rejects_invalid_identity_lengths_and_ttl_bounds() {
    let valid = Config::default();
    for patch in [
        json!({"network": []}),
        json!({"seed": [0]}),
        json!({"min_ttl": 0}),
        json!({"min_ttl": valid.max_ttl + 1}),
        json!({"min_temp_ttl": 0}),
        json!({"min_temp_ttl": valid.max_ttl + 1}),
    ] {
        let mut value = serde_json::to_value(&valid).unwrap();
        for (key, item) in patch.as_object().unwrap() {
            value[key] = item.clone();
        }
        let invalid: Config = serde_json::from_value(value).unwrap();
        assert_eq!(
            info(&invalid).err().unwrap(),
            "invalid network/seed/TTL configuration"
        );
        assert_eq!(info(&valid).unwrap().sequence_number, valid.sequence);
    }
}

#[test]
fn duplicate_snapshot_ttl_owner_rejects_without_replacing_state() {
    let (mut world, _) = fixture();
    let before = fingerprint(&world);
    let (mut meta, blobs) = export(&world).unwrap();
    let rows = meta["entries"].as_array_mut().unwrap();
    let duplicate = rows
        .iter()
        .find(|row| row["ttl"].is_number())
        .unwrap()
        .clone();
    rows.push(duplicate);
    assert_eq!(
        snapshot_import(&mut world, meta, blobs).unwrap_err(),
        "duplicate snapshot TTL owner"
    );
    assert_eq!(fingerprint(&world), before);
}
