//! Original Core resource boundaries through pure public native ingress.
use super::*;
use sha2::{Digest, Sha256};

fn bytes(value: &Value) -> Vec<u8> {
    let text = value.as_str().unwrap();
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap())
        .collect()
}

#[test]
fn original_core_resource_boundaries_preserve_admission_results_and_rejected_state() {
    let raw = std::fs::read(format!(
        "{}/../fixtures/soroban-admission-core.json",
        env!("CARGO_MANIFEST_DIR")
    ))
    .unwrap();
    assert_eq!(
        format!("{:x}", Sha256::digest(&raw)),
        "275a448f5321a03a5f72413755a97b6028aaadb426b46cab39063150bd85470a"
    );
    let corpus: Value = serde_json::from_slice(&raw).unwrap();
    assert_eq!(corpus["testingHighLimits"], false);
    let mut names: Vec<String> = [
        "instructions",
        "read-bytes",
        "write-bytes",
        "footprint-count",
        "disk-read-count",
        "write-count",
        "wasm-size",
        "key-size",
        "envelope-size",
    ]
    .iter()
    .flat_map(|dimension| (-1..=1).map(move |delta| format!("invoke-{dimension}-{delta}")))
    .collect();
    names.extend(
        [
            "invoke-negative-resource-fee",
            "invoke-excessive-resource-fee",
            "invoke-resource-above-full-fee",
            "invoke-insufficient-inclusion",
            "invoke-insufficient-resource-fee",
            "invoke-duplicate-ro",
            "invoke-overlap",
            "invoke-index-oob",
            "invoke-index-duplicate",
            "invoke-index-unsorted",
            "invoke-index-temporary",
            "invoke-index-valid",
            "invoke-missing-data",
            "invoke-unsupported-key-offer",
            "invoke-unsupported-key-data",
            "invoke-unsupported-key-claim",
            "invoke-unsupported-key-pool",
            "invoke-unsupported-key-config",
            "invoke-unsupported-key-ttl",
            "extend-rw",
            "extend-classic-ro",
            "extend-ttl-above",
            "restore-ro",
            "restore-temporary-rw",
        ]
        .into_iter()
        .map(str::to_owned),
    );
    assert_eq!(names.len(), 51);
    let mut seen = Vec::new();
    for row in corpus["cases"].as_array().unwrap().iter().filter(|row| {
        row["protocol"] == PROFILE.1 && names.iter().any(|name| row["name"] == name.as_str())
    }) {
        let header: LedgerHeader = read(&bytes(&row["admission"]["headerHex"])).unwrap();
        assert_eq!(header.ledger_version, PROFILE.1);
        assert_eq!(row["admission"]["validationLedger"], header.ledger_seq + 1);
        let mut world = World::default();
        world.config.sequence = header.ledger_seq;
        world.config.timestamp = header.scp_value.close_time.0.to_string();
        world.config.base_fee = header.base_fee;
        world.config.base_reserve = header.base_reserve;
        world.config.network = bytes(&row["networkIdHex"]);
        world.config.enforce_timeout = false;
        for record in row["beforeTransaction"].as_array().unwrap() {
            world
                .entries
                .insert(bytes(&record["keyHex"]), (bytes(&record["entryHex"]), None));
        }
        let entries: Vec<Vec<u8>> = row["configuration"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| bytes(&entry["entryHex"]))
            .collect();
        assert_eq!(entries.len(), 13);
        let settings = entries
            .iter()
            .map(|entry| {
                let entry: LedgerEntry = read(entry).unwrap();
                let LedgerEntryData::ConfigSetting(setting) = entry.data else {
                    panic!("setting")
                };
                xdr(&setting).unwrap()
            })
            .collect();
        world.captured = Some(
            network::capture(
                json!({"label":"original Core resource boundaries"}),
                settings,
                Some(entries),
                header.ledger_seq,
            )
            .unwrap(),
        );
        let original = bytes(&row["envelopeHex"]);
        let before = snapshot(&world);
        let reply = validate_context(&mut world, &original, None, "admission").unwrap();
        assert_eq!(snapshot(&world), before);
        match row["status"].as_str().unwrap() {
            "PENDING" => {
                assert_eq!(row["resultHex"], Value::Null);
                assert_eq!(reply.0["accepted"], true, "{}", row["name"]);
                // The saved reference contains admission, not applied results.
            }
            "ERROR" => {
                let mut expected: TransactionResult = read(&bytes(&row["resultHex"])).unwrap();
                let quote = expected.fee_charged;
                expected.fee_charged = 0;
                assert_eq!(reply.0["accepted"], false);
                assert_eq!(reply.0["admissionFeeQuote"], quote.to_string());
                assert_eq!(result(&reply), expected, "{}", row["name"]);
                let rejected = apply(&mut world, &original, None).unwrap();
                assert_eq!(rejected.0["phase"], "rejected");
                // Core TransactionQueue rejects negative inclusion fee as
                // txMALFORMED before TransactionFrame. Direct validation uses
                // TransactionFrame's resource-fee/full-fee txSOROBAN_INVALID.
                // This direct control is source-backed, not an applied-Core
                // result from this admission-only reference corpus.
                if row["name"] == "invoke-resource-above-full-fee" {
                    expected.result = TransactionResultResult::TxSorobanInvalid;
                }
                assert_eq!(result(&rejected), expected, "direct {}", row["name"]);
                assert_eq!(snapshot(&world), before);
            }
            status => panic!("unqualified Core status {status}"),
        }
        let decoded: TransactionEnvelope = read(&original).unwrap();
        assert_eq!(xdr(&decoded).unwrap(), original);
        seen.push(row["name"].as_str().unwrap().to_owned());
    }
    assert_eq!(
        seen, names,
        "do not silently omit either profile's boundaries"
    );
}
