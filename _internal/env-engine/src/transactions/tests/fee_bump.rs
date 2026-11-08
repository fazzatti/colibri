//! Original wrapper witnesses through the public native validation dispatch.
use super::*;

fn bytes(value: &Value) -> Vec<u8> {
    let text = value.as_str().unwrap();
    assert_eq!(text.len() % 2, 0);
    (0..text.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&text[index..index + 2], 16).unwrap())
        .collect()
}

#[test]
fn original_wrapper_proofs_fees_and_nested_errors_reach_public_validation_without_mutation() {
    let path = format!(
        "{}/../fixtures/soroban-fee-bump-core.json",
        env!("CARGO_MANIFEST_DIR")
    );
    let corpus: Value = serde_json::from_str(
        &std::fs::read_to_string(path).expect("original complete wrapper corpus required"),
    )
    .unwrap();
    assert_eq!(
        corpus["coreRevision"],
        "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7"
    );
    assert_eq!(
        corpus["coreSha256"],
        "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14"
    );
    assert_eq!(corpus["testingHighLimits"], false);
    assert_eq!(corpus["cases"].as_array().unwrap().len(), 296);
    let mut seen = BTreeSet::new();
    let mut node_retries = BTreeSet::new();
    let mut accepted = 0;
    let mut rejected = 0;
    for row in corpus["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["protocol"] == PROFILE.1)
    {
        let name = row["name"].as_str().unwrap();
        if row["status"] == "TRY_AGAIN_LATER" {
            // These original Core observations belong to empty-pool node
            // admission, not this protocol-result API. The independent full
            // foundation matrix still verifies their exact retry outcomes;
            // public queue support remains open in task1116.
            assert!([
                "fee-bump-invoke-two-soroban-ops",
                "fee-bump-invoke-mixed-ops",
            ]
            .contains(&name));
            assert!(row["resultHex"].is_null());
            assert!(node_retries.insert(name));
            continue;
        }
        assert!(seen.insert(name));
        let header: LedgerHeader = read(&bytes(&row["admission"]["headerHex"])).unwrap();
        assert_eq!(header.ledger_version, PROFILE.1);
        let mut world = World::default();
        world.config.sequence = header.ledger_seq;
        world.config.timestamp = header.scp_value.close_time.0.to_string();
        world.config.base_fee = header.base_fee;
        world.config.base_reserve = header.base_reserve;
        world.config.network = bytes(&row["networkIdHex"]);
        world.config.enforce_timeout = false;
        for record in row["beforeTransaction"].as_array().unwrap() {
            let key = bytes(&record["keyHex"]);
            let entry = bytes(&record["entryHex"]);
            let decoded: LedgerEntry = read(&entry).unwrap();
            assert_eq!(xdr(&decoded.to_key()).unwrap(), key);
            world.entries.insert(key, (entry, None));
        }
        let records = row["configuration"].as_array().unwrap();
        assert_eq!(records.len(), 15);
        world.captured = Some(
            network::capture(
                json!({"label":"original full-wrapper Core admission"}),
                records.iter().map(|r| bytes(&r["settingHex"])).collect(),
                Some(records.iter().map(|r| bytes(&r["entryHex"])).collect()),
                header.ledger_seq,
            )
            .unwrap(),
        );
        let original = bytes(&row["envelopeHex"]);
        let before = snapshot(&world);
        let reply =
            super::super::validate_context(&mut world, &original, None, "admission").unwrap();
        assert_eq!(snapshot(&world), before, "pure wrapper decision: {name}");
        match row["status"].as_str().unwrap() {
            "PENDING" => {
                accepted += 1;
                assert_eq!(reply.0["accepted"], true, "{name}");
                assert!(reply.1.is_empty());
            }
            "ERROR" => {
                rejected += 1;
                assert_eq!(reply.0["accepted"], false, "{name}");
                let mut expected: TransactionResult = read(&bytes(&row["resultHex"])).unwrap();
                assert_eq!(
                    reply.0["admissionFeeQuote"],
                    expected.fee_charged.to_string(),
                    "{name}"
                );
                expected.fee_charged = 0;
                assert_eq!(
                    xdr(&result(&reply)).unwrap(),
                    xdr(&expected).unwrap(),
                    "original nested result: {name}"
                );
                if [
                    "fee-bump-invoke-memo",
                    "fee-bump-invoke-source-muxed",
                    "fee-bump-invoke-operation-muxed",
                ]
                .contains(&name)
                {
                    let applied = super::super::apply(&mut world, &original, None).unwrap();
                    assert_eq!(applied.0["phase"], "rejected", "{name}");
                    assert_eq!(xdr(&result(&applied)).unwrap(), xdr(&expected).unwrap());
                    assert_eq!(snapshot(&world), before, "rejected apply is pure: {name}");
                }
            }
            other => panic!(
                "capacity retry must not be reclassified as a protocol result: {name} {other}"
            ),
        }
        let decoded: TransactionEnvelope = read(&original).unwrap();
        assert_eq!(
            xdr(&decoded).unwrap(),
            original,
            "all original inner/outer bytes retained"
        );
    }
    assert_eq!(seen.len(), 146);
    assert_eq!(node_retries.len(), 2);
    assert_eq!(seen.len() + node_retries.len(), 148);
    assert!(accepted > 0 && rejected > 0);
}
