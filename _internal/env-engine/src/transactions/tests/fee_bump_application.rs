//! Actual Core application witnesses, including payer-owned refunds and rollback.
use super::*;

fn bytes(value: &Value) -> Vec<u8> {
    let text = value.as_str().unwrap();
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap())
        .collect()
}

fn insert_account(world: &mut World, value: &Value) {
    let encoded = bytes(value);
    let entry: LedgerEntry = read(&encoded).unwrap();
    assert!(matches!(entry.data, LedgerEntryData::Account(_)));
    world
        .entries
        .insert(xdr(&entry.to_key()).unwrap(), (encoded, None));
}

#[test]
fn original_core_wrappers_apply_full_results_payer_refunds_sequence_and_failed_write_rollback() {
    let path = format!(
        "{}/../fixtures/soroban-fee-bump-application-core-native.json",
        env!("CARGO_MANIFEST_DIR")
    );
    let data: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    assert_eq!(
        data["originalSha256"],
        "ef1df958b1f943ccde2adc363b9daec721120ac6e4bc4b88f304f8aabf2caf43"
    );
    assert_eq!(
        data["coreSha256"],
        "1555378719cc9688a781fd40a749b027a6d3a0316a7bbd2cbe9aa74a80c91ab0"
    );
    assert_eq!(data["testingHighLimits"], true);
    assert_eq!(data["cases"].as_array().unwrap().len(), 16);
    let mut seen = BTreeSet::new();
    let mut successes = 0;
    let mut failures = 0;
    let mut rejections = 0;
    for row in data["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["protocol"] == PROFILE.1)
    {
        let name = row["name"].as_str().unwrap();
        assert!(seen.insert(name));
        let included = row["phase"] == "applied";
        let header: LedgerHeader = read(&bytes(
            &row[if included {
                "closedHeaderXdr"
            } else {
                "admissionHeaderXdr"
            }],
        ))
        .unwrap();
        let mut world = World::default();
        world.config.sequence = header.ledger_seq;
        world.config.timestamp = header.scp_value.close_time.0.to_string();
        world.config.base_fee = header.base_fee;
        world.config.base_reserve = header.base_reserve;
        world.config.network = bytes(&data["networkIdHex"]);
        world.config.enforce_timeout = false;
        insert_account(&mut world, &row["sourceBefore"]);
        insert_account(&mut world, &row["payerBefore"]);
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
                    panic!("actual Core setting")
                };
                xdr(&setting).unwrap()
            })
            .collect();
        world.captured = Some(
            network::capture(
                json!({"label":"actual Core wrapper application"}),
                settings,
                Some(entries),
                header.ledger_seq,
            )
            .unwrap(),
        );
        // Each row retains its own complete touched prestate, including across
        // the interrupted capture. No invented cross-run storage history.
        let keys = row["storageKeys"].as_array().unwrap();
        let before_storage = row["storageBefore"].as_array().unwrap();
        assert_eq!(keys.len(), before_storage.len());
        assert!(
            before_storage.iter().all(Value::is_null),
            "these original first-upload/empty-storage fixtures must stay empty: {name}"
        );
        let before = snapshot(&world);
        let reply = super::super::apply(&mut world, &bytes(&row["envelopeXdr"]), None).unwrap();
        let actual = result(&reply);
        let mut expected: TransactionResult = read(&bytes(&row["resultXdr"])).unwrap();
        if !included {
            expected.fee_charged = 0;
        }
        assert_eq!(
            xdr(&actual).unwrap(),
            xdr(&expected).unwrap(),
            "full nested result, hash and charged fee: {name}"
        );
        assert_eq!(
            reply.0["phase"],
            if included { "applied" } else { "rejected" },
            "{name}"
        );
        if included {
            let success = matches!(
                expected.result,
                TransactionResultResult::TxFeeBumpInnerSuccess(_)
            );
            assert_eq!(reply.0["success"], success, "{name}");
            if success {
                successes += 1;
            } else {
                failures += 1;
                assert_eq!(reply.0["events"], json!([]));
                assert_eq!(reply.0["effects"], json!([]));
                assert_eq!(reply.0["changes"], json!([]));
            }
        } else {
            rejections += 1;
            assert_eq!(
                snapshot(&world),
                before,
                "rejection has no fee, sequence or state effects: {name}"
            );
        }
        for role in ["sourceAfter", "payerAfter"] {
            let encoded = bytes(&row[role]);
            let entry: LedgerEntry = read(&encoded).unwrap();
            assert_eq!(
                world.entries.get(&xdr(&entry.to_key()).unwrap()).unwrap().0,
                encoded,
                "all Core {role} fields: {name}"
            );
        }
        let after_storage = row["storageAfter"].as_array().unwrap();
        assert_eq!(keys.len(), after_storage.len());
        for (key, after) in keys.iter().zip(after_storage) {
            let key_bytes = bytes(key);
            let decoded: LedgerKey = read(&key_bytes).unwrap();
            if let LedgerKey::Ttl(ttl_key) = decoded {
                let code_key = keys
                    .iter()
                    .map(bytes)
                    .find(|k| {
                        let hash: [u8; 32] = Sha256::digest(k).into();
                        hash == ttl_key.key_hash.0
                    })
                    .expect("TTL must belong to the retained footprint key");
                if after.is_null() {
                    assert!(
                        !world.entries.contains_key(&code_key),
                        "failed upload TTL rollback: {name}"
                    );
                } else {
                    let entry: LedgerEntry = read(&bytes(after)).unwrap();
                    let LedgerEntryData::Ttl(ttl) = entry.data else {
                        panic!("Core TTL")
                    };
                    assert_eq!(
                        world.entries[&code_key].1,
                        Some(ttl.live_until_ledger_seq),
                        "actual Core TTL deadline: {name}"
                    );
                }
            } else if after.is_null() {
                assert!(
                    !world.entries.contains_key(&key_bytes),
                    "no failed body writes: {name}"
                );
            } else {
                assert_eq!(
                    world.entries[&key_bytes].0,
                    bytes(after),
                    "exact Core contract code: {name}"
                );
            }
        }
    }
    assert_eq!(seen.len(), 8);
    assert_eq!((successes, failures, rejections), (5, 1, 2));
}
