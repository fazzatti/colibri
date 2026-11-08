//! Independent pinned-Core queue observations from the task ledger adapter.
//! CoreEnv's public hash is a transport-derived body hash; Core itself exposes
//! status and ERROR result XDR at tx admission. Hidden commitment state is not
//! claimed as directly observed. Its affordability/replacement effects are tested.
use super::*;
pub(super) fn decode(value: &Value) -> Vec<u8> {
    let value = value.as_str().unwrap();
    assert_eq!(value.len() % 2, 0);
    (0..value.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&value[i..i + 2], 16).unwrap())
        .collect()
}
pub(super) fn assert_entries(world: &World, row: &Value, expected: &Value, label: &str) {
    let keys = row["ledgerKeys"].as_array().unwrap();
    let states = expected.as_array().unwrap();
    assert_eq!(keys.len(), states.len());
    for (key, entry) in keys.iter().zip(states) {
        let key = decode(key);
        if entry.is_null() {
            assert!(world.entries.get(&key).is_none(), "{label}");
        } else {
            assert_eq!(
                world.entries.get(&key),
                Some(&(decode(entry), None)),
                "{label}"
            );
        }
    }
    assert_eq!(
        world.entries.len(),
        states.iter().filter(|entry| !entry.is_null()).count(),
        "{label}"
    );
}
/// Same contract as the existing classic::metadata::grouped and shared
/// Core comparator: preserve every field and each key-local stream, ignoring
/// only independent-key iteration from Core LedgerTxn::EntryMap (unordered).
pub(super) fn normalized_metadata(mut metadata: TransactionMeta) -> TransactionMeta {
    fn changes(input: &LedgerEntryChanges) -> LedgerEntryChanges {
        let mut groups: BTreeMap<LedgerKey, Vec<LedgerEntryChange>> = BTreeMap::new();
        for change in input.iter() {
            let key = match change {
                LedgerEntryChange::Removed(key) => key.clone(),
                LedgerEntryChange::Created(entry)
                | LedgerEntryChange::Updated(entry)
                | LedgerEntryChange::State(entry)
                | LedgerEntryChange::Restored(entry) => entry.to_key(),
            };
            groups.entry(key).or_default().push(change.clone());
        }
        LedgerEntryChanges(
            groups
                .into_values()
                .flatten()
                .collect::<Vec<_>>()
                .try_into()
                .unwrap(),
        )
    }
    let TransactionMeta::V4(value) = &mut metadata else {
        panic!("native V4 metadata")
    };
    value.tx_changes_before = changes(&value.tx_changes_before);
    value.tx_changes_after = changes(&value.tx_changes_after);
    let mut operations = value.operations.to_vec();
    for operation in &mut operations {
        operation.changes = changes(&operation.changes);
    }
    value.operations = operations.try_into().unwrap();
    metadata
}

#[test]
fn metadata_projection_keeps_all_fields_and_key_local_order() {
    let data: Value = serde_json::from_slice(include_bytes!(
        "../../../fixtures/classic-pending-queue-core-native.json"
    ))
    .unwrap();
    let row = data["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["protocol"] == PROFILE.1 && r["name"] == "included-ban-and-valid-next-sequence")
        .unwrap();
    let step = row["steps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["kind"] == "close")
        .unwrap();
    let original: TransactionMeta = read(&decode(&step["included"]["resultMetaXdr"])).unwrap();
    let normalized = normalized_metadata(original.clone());
    let TransactionMeta::V4(meta) = &original else {
        unreachable!()
    };
    let changes = &meta.operations[0].changes;
    let created = changes
        .iter()
        .position(|c| matches!(c, LedgerEntryChange::Created(_)))
        .unwrap();
    let state = changes
        .iter()
        .position(|c| matches!(c, LedgerEntryChange::State(_)))
        .unwrap();
    let updated = changes
        .iter()
        .position(|c| matches!(c, LedgerEntryChange::Updated(_)))
        .unwrap();
    let LedgerEntryChange::State(before) = &changes[state] else {
        unreachable!()
    };
    let LedgerEntryChange::Updated(after) = &changes[updated] else {
        unreachable!()
    };
    assert_eq!(before.to_key(), after.to_key());
    assert!(state < updated);
    let replace = |changes: Vec<LedgerEntryChange>| {
        let mut metadata = original.clone();
        let TransactionMeta::V4(meta) = &mut metadata else {
            unreachable!()
        };
        let mut operations = meta.operations.to_vec();
        operations[0].changes = LedgerEntryChanges(changes.try_into().unwrap());
        meta.operations = operations.try_into().unwrap();
        metadata
    };
    let mut permuted = changes.0.to_vec();
    let independent = permuted.remove(created);
    if created == 0 {
        permuted.push(independent);
    } else {
        permuted.insert(0, independent);
    }
    let permuted = replace(permuted);
    assert_ne!(
        permuted, original,
        "independent-key wire order actually changed"
    );
    assert_eq!(normalized_metadata(permuted), normalized);
    let mut reordered = changes.0.to_vec();
    reordered.swap(state, updated);
    assert_ne!(
        normalized_metadata(replace(reordered)),
        normalized,
        "key-local phase order retained"
    );
    let mut forged = changes.0.to_vec();
    let LedgerEntryChange::Updated(entry) = &mut forged[updated] else {
        unreachable!()
    };
    let LedgerEntryData::Account(account) = &mut entry.data else {
        unreachable!()
    };
    account.balance += 1;
    assert_ne!(
        normalized_metadata(replace(forged)),
        normalized,
        "all account bytes retained"
    );
    let mut omitted = changes.0.to_vec();
    omitted.remove(state);
    assert_ne!(
        normalized_metadata(replace(omitted)),
        normalized,
        "no state evidence omitted"
    );
}

fn compare_case(name: &str) {
    compare_case_profile(name, false);
}
pub(super) fn compare_logical_case(name: &str) {
    compare_case_profile(name, true);
}
fn compare_case_profile(name: &str, logical: bool) {
    let bytes = include_bytes!("../../../fixtures/classic-pending-queue-core-native.json");
    let hash = Sha256::digest(bytes);
    assert_eq!(
        format!("{hash:x}"),
        "a531fa06d93b1d7d5376f8c0fe8dcbf74f416ab5cada18b5f4f5e5f2c5b73602"
    );
    let data: Value = serde_json::from_slice(bytes).unwrap();
    assert_eq!(data["coreRevision"], REVISION);
    let row = data["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["protocol"] == PROFILE.1 && row["name"] == name)
        .unwrap();
    let initial = decode(&row["initialHeaderXdr"]);
    let header: LedgerHeader = read(&initial).unwrap();
    assert_eq!(header.ledger_version, PROFILE.1);
    let mut world = World::default();
    world.config.protocol = header.ledger_version;
    world.config.sequence = header.ledger_seq;
    world.config.timestamp = header.scp_value.close_time.0.to_string();
    world.config.base_fee = header.base_fee;
    world.config.base_reserve = header.base_reserve;
    world.config.network = Sha256::digest(data["network"].as_str().unwrap().as_bytes()).to_vec();
    world.config.classic_planning_context = Some(transaction_set::classic_selection::Context {
        ledger_sequence: header.ledger_seq,
        previous_hash: Sha256::digest(&initial).into(),
        maximum_operations: header.max_tx_set_size,
        maximum_bytes: 2 * 1024 * 1024,
        comparison_seed: [0; 8],
    });
    for (key, value) in row["ledgerKeys"]
        .as_array()
        .unwrap()
        .iter()
        .zip(row["accountsBefore"].as_array().unwrap())
    {
        if value.is_null() {
            continue;
        }
        let key = decode(key);
        let entry = decode(value);
        validate_entry(&read(&key).unwrap(), &read(&entry).unwrap(), None).unwrap();
        assert!(world.entries.insert(key, (entry, None)).is_none());
    }
    let mut profile = row["profile"].clone();
    if logical {
        profile["kind"] = json!("classic-generic-logical-v3");
        profile["tie_context"] = json!({"pointer_bits":64,"seed":"0","allocations":[]});
    }
    dispatch(
        &mut world,
        json!({"op":"pending_queue_configure","profile":profile}),
        vec![],
    )
    .unwrap();
    assert_entries(&world, row, &row["accountsBefore"], name);
    let mut admissions = 0;
    let mut closes = 0;
    for step in row["steps"].as_array().unwrap() {
        let label = step["label"].as_str().unwrap();
        if step["kind"] == "submit" {
            let input = decode(&step["envelopeXdr"]);
            let actual = dispatch(
                &mut world,
                json!({"op":"pending_queue_submit"}),
                vec![input.clone()],
            )
            .unwrap();
            println!(
                "CORE_QUEUE profile={} case={name} step={label} actual={} expected={}",
                PROFILE.1, actual.0["status"], step["submitted"]["status"]
            );
            assert_eq!(
                actual.0["status"], step["submitted"]["status"],
                "{name}/{label}"
            );
            if step["submitted"]["status"] == "ERROR" {
                assert_eq!(
                    actual.1[index(&actual.0, "transactionResult").unwrap()],
                    decode(&step["submitted"]["error"]),
                    "{name}/{label} exact ERROR result"
                );
            }
            // CoreEnv computes this public transport identity from the original
            // transaction. It is not a claim that Core returned its hidden full hash.
            assert_eq!(
                actual.1[index(&actual.0, "hash").unwrap()],
                decode(&step["submitted"]["hash"]),
                "{name}/{label} public transport hash"
            );
            let native = envelopes::canonical(&read(&input).unwrap());
            assert_eq!(
                actual.1[index(&actual.0, "fullHash").unwrap()],
                envelopes::full_hash(&native).unwrap().to_vec()
            );
            admissions += 1;
        } else {
            assert_eq!(step["kind"], "close");
            let closing: LedgerHeader = read(&decode(&step["ledger"]["headerXdr"])).unwrap();
            let inputs = world.pending_queue.as_ref().unwrap().originals();
            let(plan,out)=dispatch(&mut world,json!({"op":"plan_creation_batch","closingTime":closing.scp_value.close_time.0.to_string()}),inputs).unwrap();
            let (reply, out) = dispatch(
                &mut world,
                json!({"op":"apply_creation_batch"}),
                vec![out[index(&plan, "token").unwrap()].clone()],
            )
            .unwrap();
            assert_eq!(world.config.sequence, closing.ledger_seq);
            let rows = reply["rows"].as_array().unwrap();
            assert_eq!(rows.len(), 1);
            let outcome = &rows[0];
            assert_eq!(outcome["phase"], "applied");
            assert_eq!(outcome["success"], true);
            assert_eq!(
                out[index(outcome, "transactionResult").unwrap()],
                decode(&step["included"]["resultXdr"])
            );
            assert_eq!(
                normalized_metadata(
                    read(&out[index(outcome, "transactionMeta").unwrap()]).unwrap()
                ),
                normalized_metadata(read(&decode(&step["included"]["resultMetaXdr"])).unwrap()),
                "all metadata fields, phase boundaries, events and per-key byte/order equality"
            );
            let meta: LedgerCloseMeta = read(&decode(&step["ledger"]["metadataXdr"])).unwrap();
            let LedgerCloseMeta::V2(meta) = meta else {
                panic!("captured Core close metadata v2")
            };
            assert_eq!(meta.tx_processing.len(), 1);
            assert_eq!(
                out[index(outcome, "feeChanges").unwrap()],
                xdr(&meta.tx_processing[0].fee_processing).unwrap()
            );
            assert_eq!(
                out[index(&reply, "transactionSet").unwrap()],
                xdr(&meta.tx_set).unwrap()
            );
            let receipt = bounded_packet(reply, out).unwrap();
            let before = snapshot(&world);
            assert_eq!(
                dispatch(
                    &mut world,
                    json!({"op":"verify_creation_batch"}),
                    vec![receipt]
                )
                .unwrap()
                .0["verified"],
                true
            );
            assert_eq!(snapshot(&world), before);
            closes += 1;
        }
        assert_entries(
            &world,
            row,
            &step["accountsAfter"],
            &format!("{name}/{label}"),
        );
        let (meta, blobs) = export(&world).unwrap();
        let mut fork = World::default();
        let mut restore = meta;
        restore["op"] = json!("import");
        dispatch(&mut fork, restore, blobs).unwrap();
        assert_eq!(
            snapshot(&fork),
            snapshot(&world),
            "{name}/{label} snapshot/fork"
        );
    }
    println!(
        "CORE_QUEUE_VERIFIED profile={} case={name} admissions={admissions} closes={closes}",
        PROFILE.1
    );
}
macro_rules! scenario {
    ($function:ident,$name:literal) => {
        #[test]
        fn $function() {
            compare_case($name);
        }
    };
}
scenario!(
    core_ordinary_occupancy_and_signed_identity,
    "ordinary-occupancy-and-signed-identity"
);
scenario!(
    core_ordinary_to_feebump_and_payer_replacement,
    "ordinary-to-feebump-and-payer-replacement"
);
scenario!(core_same_payer_replacement, "same-payer-replacement");
scenario!(
    core_shared_payer_fullbid_budget,
    "shared-payer-fullbid-budget"
);
scenario!(
    core_included_ban_and_valid_next_sequence,
    "included-ban-and-valid-next-sequence"
);
