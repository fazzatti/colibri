use super::*;

#[test]
fn snapshot_source_rejects_corrupted_entries_and_excessive_xdr_depth() {
    let (mut world, address) = fixture();
    let mut key = data_key(&address, "n", ContractDataDurability::Persistent);
    world
        .entries
        .insert(xdr(&key).unwrap(), (vec![0], Some(100)));
    assert!(Source(world.clone()).get(&Rc::new(key.clone())).is_err());
    let mut value = ScVal::U32(1);
    for _ in 0..1000 {
        value = ScVal::Vec(Some(ScVec(vec![value].try_into().unwrap())));
    }
    let LedgerKey::ContractData(data) = &mut key else {
        panic!("contract data")
    };
    data.key = value;
    assert!(xdr(&key).is_err());
    assert!(Source(world).get(&Rc::new(key)).is_err());
}

#[test]
fn operation_adapter_defends_storage_footprints_before_touching_state() {
    let (mut world, _, blobs) = super::cache::quoted_world();
    let envelope: TransactionEnvelope = read(&blobs[0]).unwrap();
    let TransactionEnvelope::Tx(tx) = envelope else {
        panic!("v1")
    };
    let TransactionExt::V1(mut data) = tx.tx.ext else {
        panic!("soroban")
    };
    let key = data.resources.footprint.read_only[0].clone();
    let before = fingerprint(&world);
    for restore in [true, false] {
        let body = if restore {
            data.resources.footprint.read_only = vec![key.clone()].try_into().unwrap();
            data.resources.footprint.read_write = VecM::default();
            OperationBody::RestoreFootprint(RestoreFootprintOp {
                ext: ExtensionPoint::V0,
            })
        } else {
            data.resources.footprint.read_only = VecM::default();
            data.resources.footprint.read_write = vec![key.clone()].try_into().unwrap();
            OperationBody::ExtendFootprintTtl(ExtendFootprintTtlOp {
                ext: ExtensionPoint::V0,
                extend_to: 100,
            })
        };
        let error = execution::apply_operation(
            &mut world,
            &Operation {
                source_account: None,
                body,
            },
            &source(),
            &data,
        )
        .err()
        .unwrap();
        assert_eq!(
            error,
            if restore {
                "restore read-only footprint must be empty"
            } else {
                "extension read-write footprint must be empty"
            }
        );
        assert_eq!(fingerprint(&world), before);
    }
}

#[test]
fn empty_restore_simulation_has_no_artificial_fee_correction_or_effects() {
    let world = World::default();
    let before = fingerprint(&world);
    let reply = lifecycle::simulate(&world, true, &[], 0).unwrap();
    assert_eq!(reply.0["success"], true);
    assert_eq!(reply.0["quote"]["adjustments"], json!([]));
    assert_eq!(
        reply.0["quote"]["minimumResourceFee"],
        reply.0["quote"]["rawMinimumResourceFee"]
    );
    assert_eq!(reply.0["effects"], json!([]));
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn expired_temporary_recreation_is_an_update_with_a_fresh_ttl_record() {
    let (mut world, address) = fixture();
    let key = data_key(&address, "temp", ContractDataDurability::Temporary);
    let mut entry = LedgerEntry {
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
    let bytes = xdr(&key).unwrap();
    lifecycle::store(&mut world, bytes.clone(), xdr(&entry).unwrap(), Some(100)).unwrap();
    world.config.sequence = 101;
    let before = world.clone();
    entry.last_modified_ledger_seq = 101;
    lifecycle::store(&mut world, bytes.clone(), xdr(&entry).unwrap(), Some(120)).unwrap();
    let effects = lifecycle::effects(&before, &world, &mut vec![]).unwrap();
    assert_eq!(effects.len(), 1);
    assert_eq!(effects[0]["kind"], "updated");
    let ttl: LedgerEntry = read(&world.ttl_entries[&bytes]).unwrap();
    assert_eq!(ttl.last_modified_ledger_seq, 101);
    let LedgerEntryData::Ttl(ttl) = ttl.data else {
        panic!("ttl")
    };
    assert_eq!(ttl.live_until_ledger_seq, 120);
}

#[test]
fn captured_configuration_rejects_wrong_entry_kind_without_mutating_the_world() {
    let (world, _) = fixture();
    let settings = captured_settings(&world)
        .iter()
        .map(|s| xdr(s).unwrap())
        .collect();
    let account_key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: source(),
    }))
    .unwrap();
    let account = world.entries[&account_key].0.clone();
    let before = fingerprint(&world);
    let error = network::capture(
        json!({"label":"invalid native setting fixture"}),
        settings,
        Some(vec![account]),
        world.config.sequence,
    )
    .err()
    .unwrap();
    assert_eq!(error, "configuration ledger entry has wrong kind");
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn corrupted_internal_captured_settings_fail_closed_and_preserve_state() {
    for corrupted_bytes in [true, false] {
        let mut world = World::default();
        let settings = captured_settings(&world)
            .iter()
            .map(|s| xdr(s).unwrap())
            .collect();
        let mut captured = network::capture(
            json!({"label":"captured settings corruption regression"}),
            settings,
            None,
            world.config.sequence,
        )
        .unwrap();
        let key = ConfigSettingId::ContractComputeV0;
        if corrupted_bytes {
            captured.ledger_entries.insert(key, vec![0]);
        } else {
            captured.ledger_entries.remove(&key);
        }
        // This models damaged internal state, not an import that public validation accepts.
        world.captured = Some(captured);
        let before = fingerprint(&world);
        let error = network_config(&world).err().unwrap();
        assert!(
            error.starts_with("INVALID_NETWORK_CONFIGURATION:"),
            "{error}"
        );
        assert_eq!(fingerprint(&world), before);
    }
}

#[test]
fn snapshot_rejects_managed_rows_bad_counter_types_and_unknown_configuration_origin() {
    let mut world = World::default();
    let before = fingerprint(&world);
    for data in [
        LedgerEntryData::Ttl(TtlEntry {
            key_hash: Hash([9; 32]),
            live_until_ledger_seq: 100,
        }),
        LedgerEntryData::ConfigSetting(ConfigSettingEntry::ContractMaxSizeBytes(100)),
    ] {
        let entry = LedgerEntry {
            last_modified_ledger_seq: 1,
            data,
            ext: LedgerEntryExt::V0,
        };
        let (mut meta, mut blobs) = export(&world).unwrap();
        let row = json!({"key":push(&mut blobs,xdr(&entry.to_key()).unwrap()),"value":push(&mut blobs,xdr(&entry).unwrap()),"ttl":null});
        meta["entries"].as_array_mut().unwrap().push(row);
        assert_eq!(
            snapshot_import(&mut world, meta, blobs).unwrap_err(),
            "SNAPSHOT_MANAGED_ENTRY_KIND"
        );
        assert_eq!(fingerprint(&world), before);
    }
    for counter in [json!(true), json!([]), json!({})] {
        let mut config = serde_json::to_value(&world.config).unwrap();
        config["counter"] = counter;
        assert!(serde_json::from_value::<Config>(config)
            .err()
            .unwrap()
            .to_string()
            .contains("counter must be an unsigned decimal string"));
    }
    let settings = captured_settings(&world)
        .iter()
        .map(|s| xdr(s).unwrap())
        .collect();
    world.captured = Some(
        network::capture(
            json!({"label":"origin validation"}),
            settings,
            None,
            world.config.sequence,
        )
        .unwrap(),
    );
    let before = fingerprint(&world);
    let (mut meta, blobs) = export(&world).unwrap();
    meta["networkConfiguration"]["ledgerMetadata"] = json!("guessed");
    assert_eq!(
        snapshot_import(&mut world, meta, blobs).unwrap_err(),
        "invalid configuration ledger metadata origin"
    );
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn nonroot_authorization_recording_is_explicit_and_invalid_modes_are_atomic() {
    let (mut world, address) =
        fixture_with_code(include_bytes!("../../fixtures/lifecycle/contract.wasm"));
    let args = vec![
        xdr(&contract_call(
            &address,
            "auth_put",
            vec![ScVal::Address(ScAddress::Account(source())), ScVal::U32(23)],
        ))
        .unwrap(),
        xdr(&source()).unwrap(),
        xdr(&VecM::<SorobanAuthorizationEntry>::default()).unwrap(),
    ];
    let before = fingerprint(&world);
    let reply = call(
        &mut world,
        json!({"op":"invoke","authMode":"record_allow_nonroot","useUpgradedAuth":false,"commit":false}),
        args.clone(),
    );
    assert_eq!(reply.0["success"], true, "{}", reply.0);
    assert_eq!(reply.0["auth"].as_array().unwrap().len(), 1);
    assert_eq!(fingerprint(&world), before);
    assert_eq!(
        dispatch(
            &mut world,
            json!({"op":"invoke","authMode":"unsupported"}),
            args
        )
        .unwrap_err(),
        "unsupported auth mode"
    );
    assert_eq!(fingerprint(&world), before);
}
