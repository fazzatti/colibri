use super::*;

#[cfg(feature = "protocol-29")]
fn frame<'a>(bytes: &'a [u8], cursor: &mut usize) -> &'a [u8] {
    let size = u32::from_le_bytes(bytes[*cursor..*cursor + 4].try_into().unwrap()) as usize;
    *cursor += 4;
    let value = &bytes[*cursor..*cursor + size];
    *cursor += size;
    value
}

fn by_key(changes: &[LedgerEntryChange]) -> BTreeMap<LedgerKey, Vec<LedgerEntryChange>> {
    let mut grouped = BTreeMap::<_, Vec<_>>::new();
    for change in changes {
        let key = match change {
            LedgerEntryChange::Created(e)
            | LedgerEntryChange::Updated(e)
            | LedgerEntryChange::State(e)
            | LedgerEntryChange::Restored(e) => e.to_key(),
            LedgerEntryChange::Removed(key) => key.clone(),
        };
        grouped.entry(key).or_default().push(change.clone());
    }
    grouped
}

#[test]
fn enforcing_read_only_ttl_extension_and_ordinary_deletion_preserve_metadata() {
    let (mut world, address) =
        fixture_with_code(include_bytes!("../../fixtures/lifecycle/contract.wasm"));
    result_value(&invoke(
        &mut world,
        contract_call(&address, "put", vec![ScVal::U32(7), ScVal::Bool(false)]),
        "invoke",
    ));
    let key = data_key(&address, "value", ContractDataDurability::Persistent);
    let encoded = xdr(&key).unwrap();
    let original_value = world.entries[&encoded].0.clone();
    let old_ttl = world.entries[&encoded].1.unwrap();
    let keys = world
        .entries
        .keys()
        .map(|k| read::<LedgerKey>(k).unwrap())
        .filter(lifecycle::soroban)
        .collect::<Vec<_>>();
    let mut data = SorobanTransactionData {
        ext: SorobanTransactionDataExt::V0,
        resources: SorobanResources {
            footprint: LedgerFootprint {
                read_only: keys.clone().try_into().unwrap(),
                read_write: VecM::default(),
            },
            instructions: 20_000_000,
            disk_read_bytes: 100_000,
            write_bytes: 100_000,
        },
        resource_fee: 0,
    };
    let operation = |method: &str, args| Operation {
        source_account: None,
        body: OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
            host_function: contract_call(&address, method, args),
            auth: VecM::default(),
        }),
    };
    let extended = execution::apply_operation(
        &mut world,
        &operation(
            "extend",
            vec![ScVal::Bool(false), ScVal::U32(5000), ScVal::U32(5000)],
        ),
        &source(),
        &data,
    )
    .unwrap();
    assert!(extended.success, "{}", extended.meta);
    assert_eq!(world.entries[&encoded].0, original_value);
    assert!(world.entries[&encoded].1.unwrap() > old_ttl);
    let mut expected_read = world.clone();
    expected_read.config.counter += 1;
    let unchanged = execution::apply_operation(
        &mut world,
        &operation("get", vec![ScVal::Bool(false)]),
        &source(),
        &data,
    )
    .unwrap();
    assert!(unchanged.success, "{}", unchanged.meta);
    assert_eq!(fingerprint(&world), fingerprint(&expected_read));
    assert!(unchanged.meta["operationChanges"]
        .as_array()
        .unwrap()
        .is_empty());
    data.resources.footprint.read_only = keys
        .into_iter()
        .filter(|k| *k != key)
        .collect::<Vec<_>>()
        .try_into()
        .unwrap();
    data.resources.footprint.read_write = vec![key.clone()].try_into().unwrap();
    let removed = execution::apply_operation(
        &mut world,
        &operation("remove", vec![ScVal::Bool(false)]),
        &source(),
        &data,
    )
    .unwrap();
    assert!(removed.success, "{}", removed.meta);
    assert!(!world.entries.contains_key(&encoded));
    assert!(!world.ttl_entries.contains_key(&encoded));
    let changes = removed.meta["operationChanges"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| read::<LedgerEntryChange>(&removed.blobs[i.as_u64().unwrap() as usize]).unwrap())
        .collect::<Vec<_>>();
    assert!(changes.contains(&LedgerEntryChange::Removed(key)));
    assert!(changes
        .iter()
        .any(|c| matches!(c, LedgerEntryChange::State(_))));
}

#[test]
fn invocation_without_refundable_rent_allowance_settles_failure_and_reverts_storage() {
    let signing_key = fixture_signing::unit_key();
    let fixture_source = fixture_signing::account_id(&signing_key);
    let (mut before, address) = fixture_with_code_as(
        include_bytes!("../../fixtures/contract.wasm"),
        fixture_source,
    );
    call(
        &mut before,
        json!({"op":"configure","patch":{"rent_price":1000,"min_ttl":16}}),
        vec![],
    );
    // Construct this unit fixture with a real signer from the outset. The
    // unchanged captured Core transactions in the test below remain exact.
    let (_, meta, mut blobs) = super::cache::quoted_world();
    let mut envelope: TransactionEnvelope = read(&blobs[0]).unwrap();
    let TransactionEnvelope::Tx(tx) = &mut envelope else {
        panic!("v1")
    };
    tx.tx.source_account = MuxedAccount::Ed25519(Uint256(signing_key.verifying_key().to_bytes()));
    tx.tx.seq_num = SequenceNumber(1);
    tx.tx.cond = Preconditions::None;
    tx.tx.operations = vec![Operation {
        source_account: None,
        body: OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
            host_function: contract_call(&address, "put", vec![ScVal::U32(7)]),
            auth: VecM::default(),
        }),
    }]
    .try_into()
    .unwrap();
    let mut keys = before
        .entries
        .keys()
        .map(|k| read::<LedgerKey>(k).unwrap())
        .filter(lifecycle::soroban)
        .collect::<Vec<_>>();
    keys.push(data_key(&address, "n", ContractDataDurability::Persistent));
    tx.tx.ext = TransactionExt::V1(SorobanTransactionData {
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
        resource_fee: 1_000_000,
    });
    tx.tx.fee = 1_000_100;
    blobs[0] = fixture_signing::signed_bytes(&before, &envelope, &signing_key, true);
    let mut success_world = before.clone();
    let succeeded = call(&mut success_world, meta.clone(), blobs.clone());
    assert_eq!(succeeded.0["success"], true, "{}", succeeded.0);
    assert!(
        succeeded.0["fees"]["rent"]
            .as_str()
            .unwrap()
            .parse::<i64>()
            .unwrap()
            > 0
    );
    let mut envelope: TransactionEnvelope = read(&blobs[0]).unwrap();
    let TransactionEnvelope::Tx(tx) = &mut envelope else {
        panic!("v1")
    };
    let TransactionExt::V1(data) = &mut tx.tx.ext else {
        panic!("Soroban")
    };
    data.resource_fee = succeeded.0["fees"]["nonRefundable"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    tx.tx.fee = u32::try_from(data.resource_fee + i64::from(before.config.base_fee)).unwrap();
    let MuxedAccount::Ed25519(payer) = &tx.tx.source_account else {
        panic!("source")
    };
    let payer_key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: AccountId(PublicKey::PublicKeyTypeEd25519(payer.clone())),
    }))
    .unwrap();
    let mut failed_world = before.clone();
    let signed = fixture_signing::signed_bytes(&before, &envelope, &signing_key, true);
    let failed = call(&mut failed_world, meta, vec![signed]);
    assert_eq!(failed.0["phase"], "applied");
    assert_eq!(failed.0["success"], false);
    assert_eq!(failed.0["error"], "insufficient refundable resource fee");
    for field in ["operationChanges", "changes", "effects", "events"] {
        assert!(failed.0[field].as_array().unwrap().is_empty(), "{field}");
    }
    let old: LedgerEntry = read(&before.entries[&payer_key].0).unwrap();
    let current: LedgerEntry = read(&failed_world.entries[&payer_key].0).unwrap();
    let (LedgerEntryData::Account(old), LedgerEntryData::Account(current)) =
        (old.data, current.data)
    else {
        panic!("account")
    };
    let charged = failed.0["fees"]["charged"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    assert!(charged > 0);
    assert_eq!(current.balance, old.balance - charged);
    assert_eq!(current.seq_num.0, old.seq_num.0 + 1);
    failed_world
        .entries
        .insert(payer_key.clone(), before.entries[&payer_key].clone());
    assert_eq!(fingerprint(&failed_world), fingerprint(&before));
}

#[test]
#[cfg(feature = "protocol-29")]
fn signed_invocations_preserve_exact_native_restoration_and_ttl_phases() {
    let bytes = include_bytes!("../../fixtures/invocation-metadata-p29.bin");
    let mut cursor = 0;
    let mut world = World::default();
    let mut applied = 0;
    let mut compared = 0;
    let mut fee_failures = 0;
    while cursor < bytes.len() {
        let (mut meta, blobs) = parse_packet(frame(bytes, &mut cursor)).unwrap();
        let expected = frame(bytes, &mut cursor);
        // The fixture predates the bridge revision. Only its snapshot identity
        // changes; every ledger record and signed transaction stays exact.
        if matches!(meta["op"].as_str(), Some("import" | "validate")) {
            meta["engine"] = json!(ENGINE);
        }
        let before = world.clone();
        let reply = dispatch(&mut world, meta.clone(), blobs.clone()).unwrap();
        if expected.is_empty() {
            continue;
        }
        applied += 1;
        if reply.0["operation"] != "invokeHostFunction" {
            continue;
        }
        let TransactionMeta::V4(native) = read(expected).unwrap() else {
            panic!("native v4");
        };
        let indices = reply.0["operationChanges"]
            .as_array()
            .expect("exact operation XDR is required");
        let actual = indices
            .iter()
            .map(|i| read::<LedgerEntryChange>(&reply.1[i.as_u64().unwrap() as usize]).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(
            by_key(&actual),
            by_key(
                native
                    .operations
                    .first()
                    .map(|op| op.changes.as_slice())
                    .unwrap_or(&[])
            ),
            "native transaction {applied}"
        );
        compared += 1;
        if reply.0["success"] == true
            && reply.0["fees"]["rent"]
                .as_str()
                .unwrap()
                .parse::<i64>()
                .unwrap()
                > 0
        {
            let mut envelope: TransactionEnvelope = read(&blobs[0]).unwrap();
            let TransactionEnvelope::Tx(tx) = &mut envelope else {
                panic!("v1");
            };
            let TransactionExt::V1(data) = &mut tx.tx.ext else {
                panic!("soroban");
            };
            data.resource_fee = reply.0["fees"]["nonRefundable"]
                .as_str()
                .unwrap()
                .parse()
                .unwrap();
            tx.tx.fee =
                u32::try_from(data.resource_fee + i64::from(before.config.base_fee)).unwrap();
            let MuxedAccount::Ed25519(payer) = &tx.tx.source_account else {
                panic!("source");
            };
            let payer_key = xdr(&LedgerKey::Account(LedgerKeyAccount {
                account_id: AccountId(PublicKey::PublicKeyTypeEd25519(payer.clone())),
            }))
            .unwrap();
            let mut failed_world = before.clone();
            let signed = fixture_signing::signed_capture_variant(&before, &envelope);
            let failed = dispatch(&mut failed_world, meta, vec![signed]).unwrap();
            assert_eq!(failed.0["phase"], "applied");
            assert_eq!(failed.0["success"], false);
            assert_eq!(failed.0["error"], "insufficient refundable resource fee");
            for field in ["operationChanges", "changes", "effects", "events"] {
                assert!(failed.0[field].as_array().unwrap().is_empty(), "{field}");
            }
            assert_eq!(failed_world.config.counter, before.config.counter);
            failed_world
                .entries
                .insert(payer_key.clone(), before.entries[&payer_key].clone());
            assert_eq!(fingerprint(&failed_world), fingerprint(&before));
            assert_eq!(failed_world.ttl_entries, before.ttl_entries);
            for (key, entry) in &before.entries {
                if lifecycle::soroban(&read(key).unwrap()) {
                    assert_eq!(failed_world.entries.get(key), Some(entry));
                }
            }
            fee_failures += 1;
        }
    }
    assert_eq!(applied, 32);
    assert_eq!(compared, 28);
    assert!(fee_failures >= 8);
}

#[test]
fn resident_and_archived_auto_restoration_preserves_all_three_entries_and_rolls_back() {
    for swept in [false, true] {
        for method in ["get", "put", "extend", "remove", "extend_fail"] {
            let (mut world, address) =
                fixture_with_code(include_bytes!("../../fixtures/lifecycle/contract.wasm"));
            result_value(&invoke(
                &mut world,
                contract_call(&address, "put", vec![ScVal::U32(7), ScVal::Bool(false)]),
                "invoke",
            ));
            let keys = world
                .entries
                .keys()
                .map(|key| read::<LedgerKey>(key).unwrap())
                .filter(lifecycle::soroban)
                .collect::<Vec<_>>();
            assert_eq!(keys.len(), 3);
            let value_key = keys.iter().find(|key| matches!(key, LedgerKey::ContractData(data) if matches!(data.key, ScVal::Symbol(_)))).unwrap().clone();
            let key = xdr(&value_key).unwrap();
            let original_ttl: LedgerEntry = read(&world.ttl_entries[&key]).unwrap();
            let max_ttl = keys
                .iter()
                .map(|key| {
                    lifecycle::retained(&world, &xdr(key).unwrap())
                        .unwrap()
                        .1
                        .unwrap()
                })
                .max()
                .unwrap();
            call(
                &mut world,
                json!({"op":"configure","patch":{"sequence":max_ttl + 1}}),
                vec![],
            );
            if swept {
                call(&mut world, json!({"op":"sweep"}), vec![]);
            }
            let before = fingerprint(&world);
            let restored_ttl = world.config.sequence
                + network_config(&world).unwrap().min_persistent_entry_ttl
                - 1;
            let extension = network_config(&world).unwrap().min_persistent_entry_ttl + 20;
            let args = if method == "put" {
                vec![ScVal::U32(19), ScVal::Bool(false)]
            } else if method.starts_with("extend") {
                vec![
                    ScVal::Bool(false),
                    ScVal::U32(extension),
                    ScVal::U32(extension),
                ]
            } else {
                vec![ScVal::Bool(false)]
            };
            let data = SorobanTransactionData {
                ext: SorobanTransactionDataExt::V1(SorobanResourcesExtV0 {
                    archived_soroban_entries: vec![0, 1, 2].try_into().unwrap(),
                }),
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
                    host_function: contract_call(&address, method, args),
                    auth: VecM::default(),
                }),
            };
            let applied =
                execution::apply_operation(&mut world, &operation, &source(), &data).unwrap();
            let changes = applied.meta["operationChanges"]
                .as_array()
                .unwrap()
                .iter()
                .map(|i| {
                    read::<LedgerEntryChange>(&applied.blobs[i.as_u64().unwrap() as usize]).unwrap()
                })
                .collect::<Vec<_>>();
            if method == "extend_fail" {
                assert!(!applied.success);
                assert!(changes.is_empty());
                assert_eq!(fingerprint(&world), before);
                continue;
            }
            assert!(applied.success, "{}", applied.meta);
            let groups = by_key(&changes);
            assert_eq!(
                groups.len(),
                6,
                "code, instance, value and their independent TTL records"
            );
            assert!(groups
                .values()
                .all(|v| matches!(v.first(), Some(LedgerEntryChange::Restored(_)))));
            let ttl = &groups[&original_ttl.to_key()];
            let LedgerEntryChange::Restored(restored) = &ttl[0] else {
                panic!("restore");
            };
            assert_eq!(restored.last_modified_ledger_seq, world.config.sequence);
            let LedgerEntryData::Ttl(restored) = &restored.data else {
                panic!("ttl");
            };
            let LedgerEntryData::Ttl(original) = &original_ttl.data else {
                panic!("ttl");
            };
            let expected = if method == "get" || method == "put" || swept {
                restored_ttl
            } else {
                original.live_until_ledger_seq
            };
            assert_eq!(restored.live_until_ledger_seq, expected);
            if method == "get" || method == "put" {
                assert_eq!(ttl.len(), 1);
                if method == "put" {
                    let body = &groups[&value_key];
                    assert_eq!(body.len(), 2);
                    let LedgerEntryChange::Restored(restored) = &body[0] else {
                        panic!("restored value");
                    };
                    let LedgerEntryChange::Updated(updated) = &body[1] else {
                        panic!("updated value");
                    };
                    let (LedgerEntryData::ContractData(old), LedgerEntryData::ContractData(new)) =
                        (&restored.data, &updated.data)
                    else {
                        panic!("contract data");
                    };
                    assert_eq!(old.val, ScVal::U32(7));
                    assert_eq!(new.val, ScVal::U32(19));
                    assert_eq!(updated.last_modified_ledger_seq, world.config.sequence);
                    assert!(!world.archive.contains_key(&key));
                    assert_eq!(
                        read::<LedgerEntry>(&world.entries[&key].0).unwrap(),
                        *updated
                    );
                }
            } else if method == "remove" {
                assert!(matches!(&ttl[1], LedgerEntryChange::Removed(_)));
                assert!(matches!(
                    &groups[&value_key][1],
                    LedgerEntryChange::Removed(_)
                ));
                assert!(!world.entries.contains_key(&key));
                assert!(!world.archive.contains_key(&key));
            } else {
                let LedgerEntryChange::Updated(updated) = &ttl[1] else {
                    panic!("update");
                };
                let LedgerEntryData::Ttl(updated) = &updated.data else {
                    panic!("ttl");
                };
                assert_eq!(
                    updated.live_until_ledger_seq,
                    world.config.sequence + extension
                );
            }
        }
    }
}
