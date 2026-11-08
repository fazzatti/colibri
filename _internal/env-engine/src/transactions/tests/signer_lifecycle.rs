//! Original actual Core signer effects through public Soroban application.
use super::*;
pub(super) fn bytes(value: &Value) -> Vec<u8> {
    let text = value.as_str().unwrap();
    (0..text.len())
        .step_by(2)
        .map(|n| u8::from_str_radix(&text[n..n + 2], 16).unwrap())
        .collect()
}
fn corpus() -> Value {
    let path = format!(
        "{}/../fixtures/soroban-signer-lifecycle-core-native.json",
        env!("CARGO_MANIFEST_DIR")
    );
    let data: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    assert_eq!(
        data["coreBinarySha256"],
        "1555378719cc9688a781fd40a749b027a6d3a0316a7bbd2cbe9aa74a80c91ab0"
    );
    assert_eq!(
        data["originalSha256"],
        "ba0ab49d7eec2bdaba7114f75b09b51a6c25dbd6a5a92d605fc9bf28ec5036d3"
    );
    assert_eq!(data["cases"].as_array().unwrap().len(), 24);
    data
}
pub(super) fn original_world(data: &Value, row: &Value) -> World {
    let header: LedgerHeader = read(&bytes(&row["closedHeaderXdr"])).unwrap();
    assert_eq!(header.ledger_version, PROFILE.1);
    let mut world = World::default();
    world.config.sequence = header.ledger_seq;
    world.config.timestamp = header.scp_value.close_time.0.to_string();
    world.config.base_fee = header.base_fee;
    world.config.base_reserve = header.base_reserve;
    world.config.network = hex_bytes(data["networkIdHex"].as_str().unwrap());
    world.config.enforce_timeout = false;
    for value in row["accountsBefore"].as_array().unwrap() {
        let encoded = bytes(value);
        let entry: LedgerEntry = read(&encoded).unwrap();
        world
            .entries
            .insert(xdr(&entry.to_key()).unwrap(), (encoded, None));
    }
    let entries: Vec<Vec<u8>> = row["configurationLedgerEntries"]
        .as_array()
        .unwrap()
        .iter()
        .map(bytes)
        .collect();
    assert_eq!(entries.len(), 15);
    let settings = entries
        .iter()
        .map(|encoded| {
            let entry: LedgerEntry = read(encoded).unwrap();
            let LedgerEntryData::ConfigSetting(setting) = entry.data else {
                panic!("Core configuration")
            };
            xdr(&setting).unwrap()
        })
        .collect();
    world.captured = Some(
        network::capture(
            json!({"label":"actual Core signer lifecycle"}),
            settings,
            Some(entries),
            header.ledger_seq,
        )
        .unwrap(),
    );
    world
}
fn hex_bytes(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|n| u8::from_str_radix(&text[n..n + 2], 16).unwrap())
        .collect()
}
#[test]
fn persistent_signer_application_matches_core_success_failure_and_exact_account_state() {
    let data = corpus();
    let mut seen = BTreeSet::new();
    for row in
        data["cases"].as_array().unwrap().iter().filter(|row| {
            row["protocol"] == PROFILE.1 && row["definition"]["mechanism"] != "preauth"
        })
    {
        let name = row["name"].as_str().unwrap();
        assert!(seen.insert(name));
        let mut world = original_world(&data, row);
        let original = bytes(&row["envelopeXdr"]);
        let before = snapshot(&world);
        let validation = super::super::validate(&mut world, &original, None).unwrap();
        assert_eq!(validation.0["accepted"], true, "{name}");
        assert_eq!(snapshot(&world), before, "pure validation: {name}");
        let reply = super::super::apply(&mut world, &original, None).unwrap();
        let expected: TransactionResult = read(&bytes(&row["resultXdr"])).unwrap();
        assert_eq!(
            xdr(&result(&reply)).unwrap(),
            xdr(&expected).unwrap(),
            "complete nested result/fee: {name}"
        );
        assert_eq!(reply.0["phase"], "applied");
        assert_eq!(
            reply.0["success"],
            !row["definition"]["failure"].as_bool().unwrap()
        );
        for value in row["accountsAfter"].as_array().unwrap() {
            let encoded = bytes(value);
            let entry: LedgerEntry = read(&encoded).unwrap();
            assert_eq!(
                world.entries.get(&xdr(&entry.to_key()).unwrap()).unwrap().0,
                encoded,
                "every resulting account field: {name}"
            );
        }
        for value in row["storageKeys"].as_array().unwrap() {
            assert!(
                !world.entries.contains_key(&bytes(value)),
                "failed upload rollback: {name}"
            );
        }
        if row["definition"]["failure"] == true {
            assert_eq!(reply.0["events"], json!([]));
            assert_eq!(reply.0["changes"], json!([]));
        }
    }
    assert_eq!(seen.len(), 4);
}
#[test]
fn preauth_cleanup_application_matches_core_success_failures_and_every_account_field() {
    assert_preauth_application(&corpus(), 8);
}
pub(super) fn assert_preauth_application(data: &Value, expected_cases: usize) {
    let mut seen = BTreeSet::new();
    for row in
        data["cases"].as_array().unwrap().iter().filter(|row| {
            row["protocol"] == PROFILE.1 && row["definition"]["mechanism"] == "preauth"
        })
    {
        let name = row["name"].as_str().unwrap();
        assert!(seen.insert(name));
        let mut world = original_world(&data, row);
        let input = bytes(&row["envelopeXdr"]);
        let before = snapshot(&world);
        let validation = super::super::validate(&mut world, &input, None).unwrap();
        assert_eq!(validation.0["accepted"], true, "{name}");
        assert_eq!(
            snapshot(&world),
            before,
            "validation cannot consume preauth: {name}"
        );
        let reply = super::super::apply(&mut world, &input, None).unwrap();
        let expected: TransactionResult = read(&bytes(&row["resultXdr"])).unwrap();
        assert_eq!(
            xdr(&result(&reply)).unwrap(),
            xdr(&expected).unwrap(),
            "exact Core nested result/fee: {name}"
        );
        assert_eq!(reply.0["phase"], "applied");
        assert_eq!(
            reply.0["success"],
            !row["definition"]["failure"].as_bool().unwrap()
        );
        // The model retains its separate reservation first. Every following
        // pre-apply phase is exact Core wire account metadata, including the
        // outer mutable load and collapsed inner sequence/signer phase.
        let mut native_changes = vec![];
        for change in reply.0["txChangesBefore"]
            .as_array()
            .unwrap()
            .iter()
            .skip(1)
        {
            native_changes.push(LedgerEntryChange::State(
                read::<LedgerEntry>(&reply.1[index(change, "before").unwrap()]).unwrap(),
            ));
            native_changes.push(LedgerEntryChange::Updated(
                read::<LedgerEntry>(&reply.1[index(change, "after").unwrap()]).unwrap(),
            ));
        }
        let expected_meta: TransactionMeta = read(&bytes(&row["resultMetaXdr"])).unwrap();
        let TransactionMeta::V4(expected_meta) = expected_meta else {
            panic!("actual Core V4 metadata")
        };
        fn per_key(changes: &[LedgerEntryChange]) -> BTreeMap<Vec<u8>, Vec<Vec<u8>>> {
            let mut groups: BTreeMap<Vec<u8>, Vec<Vec<u8>>> = BTreeMap::new();
            for change in changes {
                let key = match change {
                    LedgerEntryChange::State(e) | LedgerEntryChange::Updated(e) => e.to_key(),
                    _ => panic!("account pre-apply changes"),
                };
                groups
                    .entry(xdr(&key).unwrap())
                    .or_default()
                    .push(xdr(change).unwrap());
            }
            groups
        }
        assert_eq!(
            per_key(&native_changes),
            per_key(&expected_meta.tx_changes_before.0),
            "every exact outer/inner pre-apply account phase: {name}"
        );
        for value in row["accountsAfter"].as_array().unwrap() {
            let encoded = bytes(value);
            let entry: LedgerEntry = read(&encoded).unwrap();
            assert_eq!(
                world.entries.get(&xdr(&entry.to_key()).unwrap()).unwrap().0,
                encoded,
                "all signer/reserve/sequence/balance/extension fields: {name}"
            );
        }
        for value in row["storageKeys"].as_array().unwrap() {
            assert!(
                !world.entries.contains_key(&bytes(value)),
                "failed upload never restores consumed signers or code: {name}"
            );
        }
        let after = snapshot(&world);
        let replay = super::super::apply(&mut world, &input, None).unwrap();
        assert_eq!(
            replay.0["phase"], "rejected",
            "consumed sequence/preauth cannot replay: {name}"
        );
        assert_eq!(
            snapshot(&world),
            after,
            "rejected replay has no charge: {name}"
        );
    }
    assert_eq!(seen.len(), expected_cases);
}

#[test]
fn native_cleanup_witness_replay_rejects_forged_missing_extra_and_wrong_clock_phases_without_mutation(
) {
    assert_preauth_cleanup_proof(&corpus(), 8);
}
pub(super) fn assert_preauth_cleanup_proof(data: &Value, expected_cases: usize) {
    let mut seen = BTreeSet::new();
    for row in
        data["cases"].as_array().unwrap().iter().filter(|row| {
            row["protocol"] == PROFILE.1 && row["definition"]["mechanism"] == "preauth"
        })
    {
        let name = row["name"].as_str().unwrap();
        assert!(seen.insert(name));
        let mut world = original_world(&data, row);
        let original = bytes(&row["envelopeXdr"]);
        let TransactionEnvelope::TxFeeBump(wrapper) = read(&original).unwrap() else {
            panic!("wrapper")
        };
        let FeeBumpTransactionInnerTx::Tx(inner) = &wrapper.tx.inner_tx;
        let source = source_account(&inner.tx);
        let payer = accounts::from_muxed(&wrapper.tx.fee_source);
        let actor = effective_operation_source(&inner.tx);
        let context = |id: &AccountId| {
            world.entries[&xdr(&LedgerKey::Account(LedgerKeyAccount {
                account_id: id.clone(),
            }))
            .unwrap()]
                .0
                .clone()
        };
        let contexts = [context(&source), context(&payer), context(&actor)];
        let reply = super::super::apply(&mut world, &original, None).unwrap();
        assert_eq!(reply.0["signerCleanup"], 1);
        let changes = LedgerEntryChanges(
            reply.0["txChangesBefore"]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|item| {
                    [
                        LedgerEntryChange::State(
                            read::<LedgerEntry>(&reply.1[index(item, "before").unwrap()]).unwrap(),
                        ),
                        LedgerEntryChange::Updated(
                            read::<LedgerEntry>(&reply.1[index(item, "after").unwrap()]).unwrap(),
                        ),
                    ]
                })
                .collect::<Vec<_>>()
                .try_into()
                .unwrap(),
        );
        let request = json!({"op":"verify_signer_cleanup","version":1,"ledger":world.config.sequence,"timestamp":world.config.timestamp});
        let proof_input = vec![
            original.clone(),
            xdr(&changes).unwrap(),
            contexts[0].clone(),
            contexts[1].clone(),
            contexts[2].clone(),
        ];
        let before = snapshot(&world);
        let check = |req: &Value, blobs: &[Vec<u8>]| {
            super::super::verify_signer_cleanup(&world, req, blobs)
        };
        assert_eq!(
            check(&request, &proof_input).unwrap().0["verified"],
            true,
            "pure native cleanup: {name}"
        );
        for variant in 0..4 {
            let mut list = changes.0.to_vec();
            match variant {
                0 => {
                    list.drain(2..4);
                }
                1 => {
                    list.extend(list[list.len() - 2..].to_vec());
                }
                2 => {
                    let LedgerEntryChange::Updated(entry) = list.last_mut().unwrap() else {
                        panic!("updated")
                    };
                    entry.last_modified_ledger_seq += 1;
                }
                _ => {
                    let LedgerEntryChange::Updated(entry) = list.last_mut().unwrap() else {
                        panic!("updated")
                    };
                    let LedgerEntryData::Account(account) = &mut entry.data else {
                        panic!("account")
                    };
                    account.thresholds.0[3] ^= 1;
                }
            }
            let mut forged = proof_input.clone();
            forged[1] = xdr(&LedgerEntryChanges(list.try_into().unwrap())).unwrap();
            assert_eq!(
                check(&request, &forged).unwrap().0["verified"],
                false,
                "forged phase{variant}: {name}"
            );
        }
        let mut wrong_clock = request.clone();
        wrong_clock["timestamp"] =
            json!((decimal_u64(&world.config.timestamp).unwrap() + 1).to_string());
        assert_eq!(
            check(&wrong_clock, &proof_input).unwrap().0["verified"],
            false
        );
        let mut wrong_context = proof_input.clone();
        wrong_context[2] = vec![];
        assert!(check(&request, &wrong_context).is_err());
        let mut invalid_version = request.clone();
        invalid_version["version"] = json!(2);
        assert!(check(&invalid_version, &proof_input).is_err());
        assert!(check(&request, &proof_input[..4]).is_err());
        assert_eq!(
            snapshot(&world),
            before,
            "verification never changes world: {name}"
        );
    }
    assert_eq!(seen.len(), expected_cases);
}
