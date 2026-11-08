//! Same immutable Core pending inputs, through the pure RPC native boundary.
use super::core_reference::{assert_entries, decode};
use super::*;
fn compare(name: &str) {
    let data: Value = serde_json::from_slice(include_bytes!(
        "../../../fixtures/classic-pending-queue-core-native.json"
    ))
    .unwrap();
    let row = data["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["protocol"] == PROFILE.1 && r["name"] == name)
        .unwrap();
    let header: LedgerHeader = read(&decode(&row["initialHeaderXdr"])).unwrap();
    let mut world = World::default();
    world.config.protocol = header.ledger_version;
    world.config.sequence = header.ledger_seq;
    world.config.timestamp = header.scp_value.close_time.0.to_string();
    world.config.base_fee = header.base_fee;
    world.config.base_reserve = header.base_reserve;
    world.config.network = Sha256::digest(data["network"].as_str().unwrap().as_bytes()).to_vec();
    for (key, entry) in row["ledgerKeys"]
        .as_array()
        .unwrap()
        .iter()
        .zip(row["accountsBefore"].as_array().unwrap())
    {
        if !entry.is_null() {
            world.entries.insert(decode(key), (decode(entry), None));
        }
    }
    let before = snapshot(&world);
    let mut pending: Vec<Vec<u8>> = vec![];
    for step in row["steps"].as_array().unwrap() {
        assert_eq!(step["kind"], "submit");
        let incoming = decode(&step["envelopeXdr"]);
        let inputs = std::iter::once(incoming.clone())
            .chain(pending.clone())
            .collect::<Vec<_>>();
        let mut actual = dispatch(
            &mut world,
            json!({"op":"rpc_pending_transition","context":"slot"}),
            inputs.clone(),
        )
        .unwrap();
        if actual.0["status"] == "CONTINUE" {
            let envelope = envelopes::canonical(&read(&incoming).unwrap());
            let validation = classic::validate_pending(&world, &envelope, &json!({})).unwrap();
            if success(&validation) {
                actual = dispatch(
                    &mut world,
                    json!({"op":"rpc_pending_transition","context":"fees"}),
                    inputs,
                )
                .unwrap();
                if actual.0["status"] == "CONTINUE" {
                    if actual.0["replacement"].is_null() {
                        pending.push(incoming);
                    } else {
                        pending[actual.0["replacement"].as_u64().unwrap() as usize] = incoming;
                    }
                    actual.0["status"] = json!("PENDING");
                }
            } else {
                actual = (
                    json!({"status":"ERROR","transactionResult":0}),
                    vec![xdr(&validation).unwrap()],
                );
            }
        }
        assert_eq!(
            actual.0["status"], step["submitted"]["status"],
            "{name}/{}",
            step["label"]
        );
        if actual.0["status"] == "ERROR" {
            assert_eq!(
                actual.1[index(&actual.0, "transactionResult").unwrap()],
                decode(&step["submitted"]["error"]),
                "{name}/{}",
                step["label"]
            );
        }
        assert_eq!(snapshot(&world), before, "admission is pure");
        assert_entries(&world, row, &step["accountsAfter"], name);
    }
    let original = pending.first().unwrap().clone();
    let canonical = envelopes::canonical(&read(&original).unwrap());
    let mut crossed = inner(&canonical).clone();
    crossed.tx.operations = vec![Operation {
        source_account: None,
        body: OperationBody::RestoreFootprint(RestoreFootprintOp {
            ext: ExtensionPoint::V0,
        }),
    }]
    .try_into()
    .unwrap();
    crossed.tx.ext = TransactionExt::V1(SorobanTransactionData::default());
    assert!(dispatch(
        &mut world,
        json!({"op":"rpc_pending_transition","context":"slot"}),
        vec![
            xdr(&TransactionEnvelope::Tx(crossed)).unwrap(),
            original.clone()
        ]
    )
    .unwrap_err()
    .contains("UNQUALIFIED_RPC_PENDING_CROSS_POOL"));
    assert_eq!(snapshot(&world), before);
    for (request, blobs) in [
        (
            json!({"op":"rpc_pending_transition","context":"invalid"}),
            vec![original.clone()],
        ),
        (
            json!({"op":"rpc_pending_transition","context":"slot","accepted":true}),
            vec![original.clone()],
        ),
        (
            json!({"op":"rpc_pending_transition","context":"slot"}),
            vec![],
        ),
        (
            json!({"op":"rpc_pending_transition","context":"slot"}),
            vec![original.clone(), original.clone(), original.clone()],
        ),
    ] {
        assert!(dispatch(&mut world, request, blobs).is_err());
        assert_eq!(snapshot(&world), before);
    }
}
#[test]
fn ordinary_pending_identity() {
    compare("ordinary-occupancy-and-signed-identity");
}
#[test]
fn wrapper_payer_replacement() {
    compare("ordinary-to-feebump-and-payer-replacement");
}
#[test]
fn same_payer_discount() {
    compare("same-payer-replacement");
}
#[test]
fn shared_payer_commitments() {
    compare("shared-payer-fullbid-budget");
}

#[test]
fn original_core_mixed_payer_admission_reserves_each_queue_separately() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../fixtures/mixed-payer-core-reference.json"
    ))
    .unwrap();
    let decode = |value: &Value| serde_json::from_value::<Vec<u8>>(value.clone()).unwrap();
    let mut cases = 0;
    for row in fixture["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["protocol"] == PROFILE.1)
    {
        let opening: LedgerHeader = read(&decode(&row["openingHeader"])).unwrap();
        let mut world = World::default();
        world.config.sequence = opening.ledger_seq;
        world.config.timestamp = opening.scp_value.close_time.0.to_string();
        world.config.base_fee = opening.base_fee;
        world.config.base_reserve = opening.base_reserve;
        world.config.network = Sha256::digest(row["networkPassphrase"].as_str().unwrap()).to_vec();
        for value in row["before"].as_array().unwrap() {
            let bytes = decode(value);
            let entry: LedgerEntry = read(&bytes).unwrap();
            world
                .entries
                .insert(xdr(&entry.to_key()).unwrap(), (bytes, None));
        }
        let original = snapshot(&world);
        let candidates = row["candidates"]
            .as_array()
            .unwrap()
            .iter()
            .map(decode)
            .collect::<Vec<_>>();
        assert_eq!(candidates.len(), 2);
        for reverse in [false, true] {
            let mut inputs = candidates.clone();
            if reverse {
                inputs.reverse();
            }
            let mut pending = vec![];
            for incoming in inputs {
                let blobs = std::iter::once(incoming.clone())
                    .chain(pending.clone())
                    .collect::<Vec<_>>();
                for context in ["slot", "fees"] {
                    let reply = dispatch(
                        &mut world,
                        json!({"op":"rpc_pending_transition","context":context}),
                        blobs.clone(),
                    )
                    .unwrap();
                    assert_eq!(
                        reply.0["status"], "CONTINUE",
                        "{}/{context}/{reverse}",
                        row["name"]
                    );
                    assert!(reply.0["replacement"].is_null());
                    assert!(reply.1.is_empty());
                    assert_eq!(
                        snapshot(&world),
                        original,
                        "queue affordability does not debit or mutate state"
                    );
                }
                pending.push(incoming);
            }
        }
        cases += 1;
    }
    assert_eq!(cases, 3);
}
