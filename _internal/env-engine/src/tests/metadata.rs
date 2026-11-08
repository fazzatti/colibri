use super::*;

fn code_key(world: &World) -> Vec<u8> {
    world
        .entries
        .keys()
        .find(|key| matches!(read::<LedgerKey>(key).unwrap(), LedgerKey::ContractCode(_)))
        .unwrap()
        .clone()
}

fn unsponsored_v1() -> LedgerEntryExt {
    LedgerEntryExt::V1(LedgerEntryExtensionV1 {
        sponsoring_id: SponsorshipDescriptor(None),
        ext: LedgerEntryExtensionV1Ext::V0,
    })
}

fn import_ttl_extension(world: &mut World, key: &[u8]) {
    let (meta, mut blobs) = export(world).unwrap();
    let row = meta["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| blobs[index(row, "key").unwrap()] == key)
        .unwrap();
    let i = index(row, "ttlEntry").unwrap();
    let mut ttl: LedgerEntry = read(&blobs[i]).unwrap();
    ttl.ext = unsponsored_v1();
    blobs[i] = xdr(&ttl).unwrap();
    snapshot_import(world, meta, blobs).unwrap();
}

#[test]
fn body_write_preserves_independent_ttl_bytes_and_failed_write_rolls_every_record_back() {
    let (mut world, address) = fixture();
    result_value(&invoke(
        &mut world,
        contract_call(&address, "put", vec![ScVal::U32(1)]),
        "invoke",
    ));
    let key = world
        .entries
        .keys()
        .find(|bytes| {
            matches!(
                read::<LedgerKey>(bytes).unwrap(),
                LedgerKey::ContractData(LedgerKeyContractData {
                    key: ScVal::Symbol(_),
                    ..
                })
            )
        })
        .unwrap()
        .clone();
    import_ttl_extension(&mut world, &key);
    let before_ttl = world.ttl_entries.clone();
    let before_body = world.entries[&key].0.clone();
    call(
        &mut world,
        json!({"op":"configure","patch":{"sequence":101}}),
        vec![],
    );
    result_value(&invoke(
        &mut world,
        contract_call(&address, "put", vec![ScVal::U32(2)]),
        "invoke",
    ));
    assert_ne!(world.entries[&key].0, before_body);
    assert_eq!(
        read::<LedgerEntry>(&world.entries[&key].0)
            .unwrap()
            .last_modified_ledger_seq,
        101
    );
    assert_eq!(world.ttl_entries, before_ttl);
    let before = fingerprint(&world);
    let failed = invoke(
        &mut world,
        contract_call(&address, "write_fail", vec![ScVal::U32(3)]),
        "invoke",
    );
    assert_eq!(failed.0["success"], false);
    assert_eq!(fingerprint(&world), before);
    assert_eq!(world.ttl_entries, before_ttl);
}

#[test]
fn expired_temporary_recreation_discards_old_ttl_extension_with_or_without_sweep() {
    for swept in [false, true] {
        let (mut world, address) =
            fixture_with_code(include_bytes!("../../fixtures/lifecycle/contract.wasm"));
        call(
            &mut world,
            json!({"op":"configure","patch":{"min_temp_ttl":2}}),
            vec![],
        );
        let first = invoke(
            &mut world,
            contract_call(&address, "put", vec![ScVal::U32(1), ScVal::Bool(true)]),
            "invoke",
        );
        assert_eq!(first.0["success"], true);
        let key = world
            .entries
            .keys()
            .find(|bytes| {
                matches!(
                    read::<LedgerKey>(bytes).unwrap(),
                    LedgerKey::ContractData(LedgerKeyContractData {
                        durability: ContractDataDurability::Temporary,
                        ..
                    })
                )
            })
            .unwrap()
            .clone();
        import_ttl_extension(&mut world, &key);
        let sequence = world.entries[&key].1.unwrap() + 1;
        call(
            &mut world,
            json!({"op":"configure","patch":{"sequence":sequence}}),
            vec![],
        );
        if swept {
            call(
                &mut world,
                json!({"op":"sweep","keysOnly":true}),
                vec![key.clone()],
            );
            assert!(!world.ttl_entries.contains_key(&key));
            assert!(!world.entries.contains_key(&key));
            assert!(!world.archive.contains_key(&key));
        }
        let second = invoke(
            &mut world,
            contract_call(&address, "put", vec![ScVal::U32(2), ScVal::Bool(true)]),
            "invoke",
        );
        assert_eq!(second.0["success"], true, "{}", second.0);
        let ttl: LedgerEntry = read(&world.ttl_entries[&key]).unwrap();
        assert_eq!(ttl.ext, LedgerEntryExt::V0);
        assert_eq!(ttl.last_modified_ledger_seq, sequence);
        assert_eq!(world.entries[&key].1, Some(sequence + 1));
        let snapshot = export(&world).unwrap();
        let before = fingerprint(&world);
        snapshot_import(&mut world, snapshot.0, snapshot.1).unwrap();
        assert_eq!(fingerprint(&world), before);
    }
}

fn expired_temporary_fixture(swept: bool) -> (World, ScAddress) {
    let (mut world, address) =
        fixture_with_code(include_bytes!("../../fixtures/lifecycle/contract.wasm"));
    call(
        &mut world,
        json!({"op":"configure","patch":{"min_temp_ttl":2}}),
        vec![],
    );
    assert_eq!(
        invoke(
            &mut world,
            contract_call(&address, "put", vec![ScVal::U32(9), ScVal::Bool(true)]),
            "invoke",
        )
        .0["success"],
        true
    );
    let key = xdr(&data_key(
        &address,
        "value",
        ContractDataDurability::Temporary,
    ))
    .unwrap();
    import_ttl_extension(&mut world, &key);
    let sequence = world.entries[&key].1.unwrap() + 1;
    call(
        &mut world,
        json!({"op":"configure","patch":{"sequence":sequence}}),
        vec![],
    );
    if swept {
        call(&mut world, json!({"op":"sweep","keysOnly":true}), vec![key]);
    }
    (world, address)
}

#[test]
fn expired_temporary_reads_have_no_storage_effect_in_recording_or_simulation() {
    for swept in [false, true] {
        for mode in ["invoke", "simulate"] {
            let (mut world, address) = expired_temporary_fixture(swept);
            let before = world.clone();
            let reply = invoke(
                &mut world,
                contract_call(&address, "get", vec![ScVal::Bool(true)]),
                mode,
            );
            assert_eq!(result_value(&reply), ScVal::U32(0));
            assert!(
                reply.0["effects"].as_array().unwrap().is_empty(),
                "{}",
                reply.0
            );
            assert_eq!(world.entries, before.entries);
            assert_eq!(world.ttl_entries, before.ttl_entries);
            let mut expected_world = before;
            expected_world.config.counter += u64::from(mode == "invoke");
            assert_eq!(fingerprint(&world), fingerprint(&expected_world));
            let snapshot = export(&world).unwrap();
            let expected = fingerprint(&world);
            snapshot_import(&mut world, snapshot.0, snapshot.1).unwrap();
            assert_eq!(fingerprint(&world), expected);
        }
    }
}

#[test]
fn expired_temporary_reads_have_no_storage_effect_in_enforcing_execution() {
    for swept in [false, true] {
        let (mut world, address) = expired_temporary_fixture(swept);
        let before = world.clone();
        let temporary = data_key(&address, "value", ContractDataDurability::Temporary);
        let mut keys: Vec<LedgerKey> = world
            .entries
            .keys()
            .map(|k| read(k).unwrap())
            .filter(lifecycle::soroban)
            .collect();
        if swept {
            keys.push(temporary);
        }
        keys.sort();
        let data = SorobanTransactionData {
            ext: SorobanTransactionDataExt::V0,
            resources: SorobanResources {
                footprint: LedgerFootprint {
                    read_only: keys.try_into().unwrap(),
                    read_write: VecM::default(),
                },
                instructions: 10_000_000,
                disk_read_bytes: 0,
                write_bytes: 0,
            },
            resource_fee: 0,
        };
        let operation = Operation {
            source_account: None,
            body: OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
                host_function: contract_call(&address, "get", vec![ScVal::Bool(true)]),
                auth: VecM::default(),
            }),
        };
        let applied = execution::apply_operation(&mut world, &operation, &source(), &data).unwrap();
        let reply = (applied.meta, applied.blobs);
        assert_eq!(result_value(&reply), ScVal::U32(0));
        for field in ["effects", "changes", "operationChanges", "events"] {
            assert!(reply.0[field].as_array().unwrap().is_empty(), "{}", reply.0);
        }
        assert_eq!(world.entries, before.entries);
        assert_eq!(world.ttl_entries, before.ttl_entries);
        let mut expected_world = before;
        expected_world.config.counter += 1;
        assert_eq!(fingerprint(&world), fingerprint(&expected_world));
        let snapshot = export(&world).unwrap();
        let expected = fingerprint(&world);
        snapshot_import(&mut world, snapshot.0, snapshot.1).unwrap();
        assert_eq!(fingerprint(&world), expected);
    }
}

#[test]
fn resident_restore_preserves_ttl_extension_and_archived_restore_creates_new_record() {
    // Core RestoreFootprintOpFrame::restoreEntry preserves an existing TTL's
    // extension for a live-bucketlist restore, but creates V0 after hot archive.
    for archived in [false, true] {
        let (mut world, _) = fixture();
        let key = code_key(&world);
        let body = world.entries[&key].0.clone();
        let (meta, mut blobs) = export(&world).unwrap();
        let row = meta["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| blobs[index(row, "key").unwrap()] == key)
            .unwrap();
        let i = index(row, "ttlEntry").unwrap();
        let mut ttl: LedgerEntry = read(&blobs[i]).unwrap();
        ttl.ext = unsponsored_v1();
        blobs[i] = xdr(&ttl).unwrap();
        snapshot_import(&mut world, meta, blobs).unwrap();
        let sequence = world.entries[&key].1.unwrap() + 1;
        call(
            &mut world,
            json!({"op":"configure","patch":{"sequence":sequence}}),
            vec![],
        );
        if archived {
            call(
                &mut world,
                json!({"op":"sweep","keysOnly":true}),
                vec![key.clone()],
            );
            let (meta, blobs) = export(&world).unwrap();
            let before = fingerprint(&world);
            for bad in [Value::Null, json!(0)] {
                let mut invalid = meta.clone();
                invalid["archive"][0]["ttlEntry"] = bad;
                assert!(snapshot_import(&mut world, invalid, blobs.clone()).is_err());
                assert_eq!(fingerprint(&world), before);
            }
        }
        let before_ttl = world.ttl_entries[&key].clone();
        let restored = call(&mut world, json!({"op":"restore"}), vec![key.clone()]);
        let after: LedgerEntry = read(&world.ttl_entries[&key]).unwrap();
        assert_eq!(after.last_modified_ledger_seq, sequence);
        assert_eq!(
            after.ext,
            if archived {
                LedgerEntryExt::V0
            } else {
                unsponsored_v1()
            }
        );
        assert_eq!(
            blob(
                &restored.1,
                index(&restored.0["effects"][0], "beforeTtlEntry").unwrap()
            )
            .unwrap(),
            before_ttl
        );
        let mut expected: LedgerEntry = read(&body).unwrap();
        if archived {
            expected.last_modified_ledger_seq = sequence;
        }
        assert_eq!(world.entries[&key].0, xdr(&expected).unwrap());
        let snapshot = export(&world).unwrap();
        let expected = fingerprint(&world);
        snapshot_import(&mut world, snapshot.0, snapshot.1).unwrap();
        assert_eq!(fingerprint(&world), expected);
    }
}

#[test]
fn independent_ttl_metadata_survives_extension_archive_restore_and_snapshot() {
    let (mut world, _) = fixture();
    let key = code_key(&world);
    let original_body = world.entries[&key].0.clone();
    let original_ttl = world.ttl_entries[&key].clone();
    call(
        &mut world,
        json!({"op":"configure","patch":{"sequence":101}}),
        vec![],
    );
    let result = call(
        &mut world,
        json!({"op":"extend_ttl","extendTo":5000}),
        vec![key.clone()],
    );
    assert_eq!(world.entries[&key].0, original_body);
    let changed_ttl: LedgerEntry = read(&world.ttl_entries[&key]).unwrap();
    assert_eq!(changed_ttl.last_modified_ledger_seq, 101);
    assert_eq!(
        changed_ttl.data,
        LedgerEntryData::Ttl(TtlEntry {
            key_hash: Hash(Sha256::digest(&key).into()),
            live_until_ledger_seq: 5101
        })
    );
    let effect = &result.0["effects"][0];
    assert_eq!(
        blob(&result.1, index(effect, "beforeTtlEntry").unwrap()).unwrap(),
        original_ttl
    );
    assert_eq!(
        blob(&result.1, index(effect, "afterTtlEntry").unwrap()).unwrap(),
        world.ttl_entries[&key]
    );
    let extended_ttl = world.ttl_entries[&key].clone();
    call(
        &mut world,
        json!({"op":"configure","patch":{"sequence":102}}),
        vec![],
    );
    call(
        &mut world,
        json!({"op":"extend_ttl","extendTo":100}),
        vec![key.clone()],
    );
    assert_eq!(
        world.ttl_entries[&key], extended_ttl,
        "skipped extension must not touch the TTL record"
    );
    call(
        &mut world,
        json!({"op":"configure","patch":{"sequence":5102}}),
        vec![],
    );
    call(
        &mut world,
        json!({"op":"sweep","keysOnly":true}),
        vec![key.clone()],
    );
    assert!(!world.entries.contains_key(&key));
    assert_eq!(world.archive[&key].entry, original_body);
    assert_eq!(world.ttl_entries[&key], extended_ttl);
    let snapshot = export(&world).unwrap();
    let expected = fingerprint(&world);
    let mut restored = World::default();
    snapshot_import(&mut restored, snapshot.0, snapshot.1).unwrap();
    assert_eq!(fingerprint(&restored), expected);
    let result = call(&mut restored, json!({"op":"restore"}), vec![key.clone()]);
    assert_eq!(result.0["effects"][0]["kind"], "restored");
    assert_eq!(
        blob(
            &result.1,
            index(&result.0["effects"][0], "beforeTtlEntry").unwrap()
        )
        .unwrap(),
        extended_ttl
    );
    let ttl: LedgerEntry = read(&restored.ttl_entries[&key]).unwrap();
    assert_eq!(ttl.last_modified_ledger_seq, 5102);
    assert_eq!(ttl.ext, LedgerEntryExt::V0);
    assert!(restored.archive.is_empty());
    let snapshot = export(&restored).unwrap();
    snapshot_import(&mut world, snapshot.0, snapshot.1).unwrap();
    assert_eq!(fingerprint(&world), fingerprint(&restored));
}

#[test]
fn schema3_rejects_missing_forged_and_misassigned_ttl_records_atomically() {
    let (mut world, _) = fixture();
    let before = fingerprint(&world);
    for mutation in 0..7 {
        let (mut meta, mut blobs) = export(&world).unwrap();
        let record = meta["entries"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|r| !r["ttl"].is_null())
            .unwrap();
        let i = index(record, "ttlEntry").unwrap();
        let mut entry: LedgerEntry = read(&blobs[i]).unwrap();
        match mutation {
            0 => {
                record.as_object_mut().unwrap().remove("ttlEntry");
            }
            1 => {
                record["ttlEntry"] = Value::Null;
            }
            2 => {
                let LedgerEntryData::Ttl(ttl) = &mut entry.data else {
                    panic!("TTL fixture")
                };
                ttl.key_hash = Hash([0; 32]);
                blobs[i] = xdr(&entry).unwrap();
            }
            3 => {
                let LedgerEntryData::Ttl(ttl) = &mut entry.data else {
                    panic!("TTL fixture")
                };
                ttl.live_until_ledger_seq += 1;
                blobs[i] = xdr(&entry).unwrap();
            }
            4 => {
                entry.last_modified_ledger_seq = u32::MAX;
                blobs[i] = xdr(&entry).unwrap();
            }
            5 => {
                blobs[i] = blobs[index(record, "value").unwrap()].clone();
            }
            _ => {
                let account = meta["entries"]
                    .as_array_mut()
                    .unwrap()
                    .iter_mut()
                    .find(|r| r["ttl"].is_null())
                    .unwrap();
                account["ttlEntry"] = json!(i);
            }
        }
        assert!(
            snapshot_import(&mut world, meta, blobs).is_err(),
            "mutation {mutation}"
        );
        assert_eq!(fingerprint(&world), before);
    }
    for old_schema in [1, 2] {
        let (mut meta, blobs) = export(&world).unwrap();
        meta["schema"] = json!(old_schema);
        assert_eq!(
            snapshot_import(&mut world, meta, blobs).unwrap_err(),
            "INCOMPATIBLE_SNAPSHOT"
        );
        assert_eq!(fingerprint(&world), before);
    }
}

fn reload(world: &mut World, entries: Vec<Vec<u8>>) -> R<(Value, Vec<Vec<u8>>)> {
    let mut blobs = world
        .captured
        .as_ref()
        .unwrap()
        .settings
        .values()
        .cloned()
        .collect::<Vec<_>>();
    let settings = (0..blobs.len()).collect::<Vec<_>>();
    let records = entries
        .into_iter()
        .map(|v| push(&mut blobs, v))
        .collect::<Vec<_>>();
    dispatch(
        world,
        json!({"op":"network_config_load","settings":settings,"ledgerEntries":records,"provenance":{"label":"exact-metadata-test"}}),
        blobs,
    )
}

#[test]
fn configuration_full_entries_preserve_exact_metadata_and_validate_against_execution_values() {
    let (mut world, _, _) = super::cache::quoted_world();
    let captured = world.captured.as_ref().unwrap();
    assert_eq!(captured.ledger_metadata, "fixture");
    let mut entries = captured
        .ledger_entries
        .values()
        .cloned()
        .collect::<Vec<_>>();
    for bytes in &mut entries {
        let mut entry: LedgerEntry = read(bytes).unwrap();
        entry.last_modified_ledger_seq -= 1;
        entry.ext = unsponsored_v1();
        *bytes = xdr(&entry).unwrap();
    }
    let prior_fingerprint = configuration_fingerprint(&world).unwrap();
    let result = reload(&mut world, entries.clone()).unwrap();
    assert_eq!(result.0["configuration"]["ledgerMetadata"], "captured");
    assert_eq!(
        configuration_fingerprint(&world).unwrap(),
        prior_fingerprint
    );
    let keys = entries
        .iter()
        .map(|b| xdr(&read::<LedgerEntry>(b).unwrap().to_key()).unwrap())
        .collect::<Vec<_>>();
    let result = call(&mut world, json!({"op":"inspect"}), keys.clone());
    for (row, expected) in result.0["entries"].as_array().unwrap().iter().zip(&entries) {
        assert_eq!(row["state"], "live");
        assert!(row.get("ttlEntry").is_none());
        assert_eq!(
            blob(&result.1, index(row, "entry").unwrap()).unwrap(),
            expected
        );
    }
    let result = call(&mut world, json!({"op":"entries"}), keys);
    for (row, expected) in result.0["entries"].as_array().unwrap().iter().zip(&entries) {
        assert_eq!(
            blob(&result.1, index(row, "value").unwrap()).unwrap(),
            expected
        );
    }
    let before = fingerprint(&world);
    let snapshot = export(&world).unwrap();
    let mut copy = World::default();
    snapshot_import(&mut copy, snapshot.0, snapshot.1).unwrap();
    assert_eq!(fingerprint(&copy), before);
    for mutation in 0..4 {
        let mut invalid = entries.clone();
        match mutation {
            0 => {
                invalid.pop();
            }
            1 => {
                invalid.push(invalid[0].clone());
            }
            2 => {
                invalid[0] = world
                    .entries
                    .values()
                    .find(|e| e.1.is_none())
                    .unwrap()
                    .0
                    .clone();
            }
            _ => {
                let mut entry: LedgerEntry = read(&invalid[0]).unwrap();
                entry.data =
                    LedgerEntryData::ConfigSetting(ConfigSettingEntry::ContractMaxSizeBytes(1));
                invalid[0] = xdr(&entry).unwrap();
            }
        }
        assert!(reload(&mut world, invalid).is_err(), "mutation {mutation}");
        assert_eq!(fingerprint(&world), before);
    }
}
