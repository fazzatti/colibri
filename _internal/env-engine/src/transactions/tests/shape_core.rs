//! Exact retained malformed ordinary Core inputs through both public native phases.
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
fn original_core_memo_muxed_multiple_and_mixed_shapes_reject_without_state_effects() {
    let raw = std::fs::read(format!(
        "{}/../fixtures/soroban-admission-core.json",
        env!("CARGO_MANIFEST_DIR")
    ))
    .unwrap();
    let digest = format!("{:x}", Sha256::digest(&raw));
    assert_eq!(
        digest,
        "275a448f5321a03a5f72413755a97b6028aaadb426b46cab39063150bd85470a"
    );
    let corpus: Value = serde_json::from_slice(&raw).unwrap();
    let mut count = 0;
    for row in corpus["cases"].as_array().unwrap().iter().filter(|row| {
        row["protocol"] == PROFILE.1
            && [
                "invoke-memo",
                "invoke-source-muxed",
                "invoke-operation-muxed",
                "invoke-two-soroban-ops",
                "invoke-mixed-ops",
            ]
            .contains(&row["name"].as_str().unwrap())
    }) {
        let header: LedgerHeader = read(&bytes(&row["admission"]["headerHex"])).unwrap();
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
                json!({"label":"original Core G10 shape"}),
                settings,
                Some(entries),
                header.ledger_seq,
            )
            .unwrap(),
        );
        let original = bytes(&row["envelopeHex"]);
        let before = snapshot(&world);
        let mut expected: TransactionResult = read(&bytes(&row["resultHex"])).unwrap();
        let quote = expected.fee_charged;
        expected.fee_charged = 0;
        for context in ["direct", "admission", "collection"] {
            let reply = validate_context(&mut world, &original, None, context).unwrap();
            assert_eq!(reply.0["accepted"], false);
            assert_eq!(reply.0["admissionFeeQuote"], quote.to_string());
            assert_eq!(result(&reply), expected);
            assert_eq!(snapshot(&world), before);
        }
        let reply = apply(&mut world, &original, None).unwrap();
        assert_eq!(reply.0["phase"], "rejected");
        assert_eq!(result(&reply), expected);
        assert_eq!(snapshot(&world), before);
        let mut excluded: TransactionEnvelope = read(&original).unwrap();
        let TransactionEnvelope::Tx(inner) = &mut excluded else {
            panic!("original v1")
        };
        let mut operations = inner.tx.operations.to_vec();
        operations.push(Operation {
            source_account: None,
            body: OperationBody::Inflation,
        });
        inner.tx.operations = operations.try_into().unwrap();
        let bytes = xdr(&excluded).unwrap();
        assert!(apply(&mut world, &bytes, None)
            .unwrap_err()
            .contains("UNSUPPORTED_OPERATION"));
        assert_eq!(
            snapshot(&world),
            before,
            "malformed shape never bypasses the agreed operation allowlist"
        );
        count += 1;
    }
    assert_eq!(
        count, 5,
        "never silently skip either profile's original cases"
    );
}
