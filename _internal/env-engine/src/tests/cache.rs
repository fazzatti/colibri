use super::*;

// Retained exact public packet input, including the unmodified simulation quote.
pub(super) fn quoted_world() -> (World, Value, Vec<Vec<u8>>) {
    let bytes: &[u8] = if PROFILE.1 == 28 {
        include_bytes!("../../fixtures/cache-quote-p28.bin")
    } else {
        include_bytes!("../../fixtures/cache-quote-p29.bin")
    };
    let mut world = World::default();
    let mut cursor = 0;
    while cursor < bytes.len() {
        let n = u32::from_le_bytes(bytes[cursor..cursor + 4].try_into().unwrap()) as usize;
        cursor += 4;
        let (meta, blobs) = parse_packet(&bytes[cursor..cursor + n]).unwrap();
        cursor += n;
        if meta["op"] == "apply_transaction" {
            assert_eq!(cursor, bytes.len());
            return (world, meta, blobs);
        }
        let simulation = meta["op"] == "simulate_transaction";
        let reply = dispatch(&mut world, meta, blobs).unwrap();
        if simulation {
            assert_eq!(reply.0["success"], true);
            assert_eq!(
                reply.0["quote"]["minimumResourceFee"],
                if PROFILE.1 == 28 { "12809" } else { "12818" }
            );
        }
    }
    panic!("missing retained apply packet")
}

#[test]
fn live_code_cache_preserves_exact_upstream_quote_and_applies_without_padding() {
    let (mut world, meta, blobs) = quoted_world();
    let envelope: TransactionEnvelope = read(&blobs[0]).unwrap();
    let TransactionEnvelope::Tx(tx) = envelope else {
        panic!("v1")
    };
    let TransactionExt::V1(data) = tx.tx.ext else {
        panic!("soroban")
    };
    assert_eq!(
        data.resources.instructions,
        if PROFILE.1 == 28 { 744334 } else { 745277 }
    );
    let reply = dispatch(&mut world, meta, blobs).unwrap();
    assert_eq!(reply.0["phase"], "applied");
    assert_eq!(result_value(&reply), ScVal::U32(7));
    assert!(reply.0["instructions"].as_u64().unwrap() <= data.resources.instructions as u64);
}

#[test]
fn imported_malformed_code_keeps_unused_success_and_used_host_failure_atomicity() {
    for used in [false, true] {
        let (mut world, meta, mut blobs) = quoted_world();
        let invalid = vec![0, 97, 115, 109, 1, 0, 0, 0, 255];
        let hash = Hash(Sha256::digest(&invalid).into());
        let entry = LedgerEntry {
            last_modified_ledger_seq: world.config.sequence,
            data: LedgerEntryData::ContractCode(ContractCodeEntry {
                ext: ContractCodeEntryExt::V0,
                hash: hash.clone(),
                code: invalid.try_into().unwrap(),
            }),
            ext: LedgerEntryExt::V0,
        };
        let key = entry.to_key();
        let (mut snapshot, mut storage) = export(&world).unwrap();
        // Use the explicit synthetic profile for this malformed-module boundary;
        // the captured stock profile permits only the original two footprint entries.
        snapshot["networkConfiguration"] = Value::Null;
        if used {
            for record in snapshot["entries"].as_array().unwrap() {
                let i = index(record, "value").unwrap();
                let mut instance: LedgerEntry = read(&storage[i]).unwrap();
                if let LedgerEntryData::ContractData(data) = &mut instance.data {
                    if let ScVal::ContractInstance(value) = &mut data.val {
                        value.executable = ContractExecutable::Wasm(hash.clone());
                        storage[i] = xdr(&instance).unwrap();
                    }
                }
            }
        }
        let key_index = push(&mut storage, xdr(&key).unwrap());
        let entry_index = push(&mut storage, xdr(&entry).unwrap());
        let ttl_index = push(
            &mut storage,
            xdr(&LedgerEntry {
                last_modified_ledger_seq: world.config.sequence,
                data: LedgerEntryData::Ttl(TtlEntry {
                    key_hash: Hash(Sha256::digest(xdr(&key).unwrap()).into()),
                    live_until_ledger_seq: world.config.sequence + 100,
                }),
                ext: LedgerEntryExt::V0,
            })
            .unwrap(),
        );
        snapshot["entries"]
            .as_array_mut()
            .unwrap()
            .push(json!({"key":key_index,"value":entry_index,"ttl":world.config.sequence + 100,"ttlEntry":ttl_index}));
        // Exercise the public validator: no private-state corruption bypass.
        snapshot_import(&mut world, snapshot, storage).unwrap();
        let mut envelope: TransactionEnvelope = read(&blobs[0]).unwrap();
        let TransactionEnvelope::Tx(tx) = &mut envelope else {
            panic!("v1")
        };
        let TransactionExt::V1(data) = &mut tx.tx.ext else {
            panic!("soroban")
        };
        let mut keys = data.resources.footprint.read_only.to_vec();
        keys.push(key);
        keys.sort();
        data.resources.footprint.read_only = keys.try_into().unwrap();
        blobs[0] = fixture_signing::signed_capture_variant(&world, &envelope);
        let before = world.clone();
        let reply = dispatch(&mut world, meta, blobs)
            .expect("optional cache failure is not a bridge error");
        assert_eq!(
            reply.0["phase"],
            "applied",
            "{} {:?}",
            reply.0,
            read::<TransactionResult>(&reply.1[index(&reply.0, "transactionResult").unwrap()])
        );
        assert_eq!(reply.0["success"], !used, "{}", reply.0);
        if used {
            assert!(reply.0["error"].as_str().unwrap().contains("HostError"));
            assert!(reply.0["changes"].as_array().unwrap().is_empty());
            assert!(reply.0["events"].as_array().unwrap().is_empty());
            assert_eq!(world.config.counter, before.config.counter);
            assert!(
                reply.0["fees"]["charged"]
                    .as_str()
                    .unwrap()
                    .parse::<i64>()
                    .unwrap()
                    > 0
            );
            let mut expected = before.clone();
            let charged = reply.0["fees"]["charged"]
                .as_str()
                .unwrap()
                .parse::<i64>()
                .unwrap();
            let mut payers = 0;
            for (key, value) in &before.entries {
                let parsed: LedgerKey = read(key).unwrap();
                if matches!(parsed, LedgerKey::Account(_)) && world.entries.get(key) != Some(value)
                {
                    let old: LedgerEntry = read(&value.0).unwrap();
                    let new = world.entries.get(key).unwrap();
                    let current: LedgerEntry = read(&new.0).unwrap();
                    let LedgerEntryData::Account(mut old) = old.data else {
                        panic!("account")
                    };
                    let LedgerEntryData::Account(current) = current.data else {
                        panic!("account")
                    };
                    old.balance -= charged;
                    old.seq_num.0 += 1;
                    old.ext = AccountEntryExt::V1(AccountEntryExtensionV1 {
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
                                seq_ledger: before.config.sequence,
                                seq_time: TimePoint(before.config.timestamp.parse().unwrap()),
                            }),
                        }),
                    });
                    assert_eq!(old, current);
                    expected.entries.insert(key.clone(), new.clone());
                    payers += 1;
                }
            }
            assert_eq!(payers, 1);
            assert_eq!(fingerprint(&world), fingerprint(&expected));
        } else {
            assert_eq!(result_value(&reply), ScVal::U32(7));
        }
    }
}
