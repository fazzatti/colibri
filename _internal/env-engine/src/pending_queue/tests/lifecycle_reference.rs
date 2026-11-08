//! Original normal-Core capacity-deferred lifecycle references.
use super::core_reference::{assert_entries, decode, normalized_metadata};
use super::*;
fn compare(name: &str) {
    let bytes = include_bytes!("../../../fixtures/classic-pending-queue-lifecycle-core.json");
    assert_eq!(
        format!("{:x}", Sha256::digest(bytes)),
        "c1caa800dcd7732217fbc1c08b567e42c427f8c2862013cbb9664271144d2990"
    );
    let data: Value = serde_json::from_slice(bytes).unwrap();
    assert_eq!(data["coreRevision"], REVISION);
    let row = data["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["protocol"] == PROFILE.1 && r["name"] == name)
        .unwrap();
    compare_row(name, row, data["network"].as_str().unwrap());
}
pub(super) fn initial_world(row: &Value, network: &str) -> World {
    let header: LedgerHeader = read(&decode(&row["initialHeaderXdr"])).unwrap();
    let mut world = World::default();
    world.config.protocol = PROFILE.1;
    world.config.sequence = header.ledger_seq;
    world.config.timestamp = header.scp_value.close_time.0.to_string();
    world.config.base_fee = header.base_fee;
    world.config.base_reserve = header.base_reserve;
    world.config.network = Sha256::digest(network.as_bytes()).to_vec();
    for (key, value) in row["ledgerKeys"]
        .as_array()
        .unwrap()
        .iter()
        .zip(row["accountsBefore"].as_array().unwrap())
    {
        if !value.is_null() {
            let k = decode(key);
            let e = decode(value);
            validate_entry(&read(&k).unwrap(), &read(&e).unwrap(), None).unwrap();
            assert!(world.entries.insert(k, (e, None)).is_none());
        }
    }
    dispatch(
        &mut world,
        json!({"op":"pending_queue_configure","profile":row["profile"]}),
        vec![],
    )
    .unwrap();
    world
}
pub(super) fn compare_row(name: &str, row: &Value, network: &str) -> World {
    let mut header: LedgerHeader = read(&decode(&row["initialHeaderXdr"])).unwrap();
    let mut world = initial_world(row, network);
    let mut admissions = 0;
    let mut closes = 0;
    for step in row["steps"].as_array().unwrap() {
        let label = step["label"].as_str().unwrap();
        if step["kind"] == "submit" {
            let actual = dispatch(
                &mut world,
                json!({"op":"pending_queue_submit"}),
                vec![decode(&step["envelopeXdr"])],
            )
            .unwrap();
            println!(
                "LIFECYCLE profile={} case={name} step={label} actual={} expected={}",
                PROFILE.1, actual.0["status"], step["submitted"]["status"]
            );
            assert_eq!(
                actual.0["status"], step["submitted"]["status"],
                "{name}/{label}"
            );
            if step["submitted"]["status"] == "ERROR" {
                assert_eq!(
                    actual.1[index(&actual.0, "transactionResult").unwrap()],
                    decode(&step["submitted"]["error"])
                );
            }
            let expected = step["submitted"]["hash"].as_str().unwrap();
            let expected: Vec<u8> = (0..expected.len())
                .step_by(2)
                .map(|i| u8::from_str_radix(&expected[i..i + 2], 16).unwrap())
                .collect();
            assert_eq!(actual.1[index(&actual.0, "hash").unwrap()], expected);
            admissions += 1;
        } else {
            assert_eq!(step["kind"], "close");
            // Match the externally provided actual ledger context, without claiming a
            // regenerated physical Core ledger header/hash from a partial account view.
            world.config.classic_planning_context =
                Some(transaction_set::classic_selection::Context {
                    ledger_sequence: header.ledger_seq,
                    previous_hash: Sha256::digest(xdr(&header).unwrap()).into(),
                    maximum_operations: header.max_tx_set_size,
                    maximum_bytes: 2 * 1024 * 1024,
                    comparison_seed: [0; 8],
                });
            let closing: LedgerHeader = read(&decode(&step["ledger"]["headerXdr"])).unwrap();
            let originals = world.pending_queue.as_ref().unwrap().originals();
            let(plan,out)=dispatch(&mut world,json!({"op":"plan_creation_batch","closingTime":closing.scp_value.close_time.0.to_string()}),originals).unwrap();
            let (reply, out) = dispatch(
                &mut world,
                json!({"op":"apply_creation_batch"}),
                vec![out[index(&plan, "token").unwrap()].clone()],
            )
            .unwrap();
            assert_eq!(world.config.sequence, closing.ledger_seq);
            assert_eq!(
                world.config.timestamp,
                closing.scp_value.close_time.0.to_string()
            );
            let meta: LedgerCloseMeta = read(&decode(&step["ledger"]["metadataXdr"])).unwrap();
            let LedgerCloseMeta::V2(meta) = meta else {
                unreachable!()
            };
            assert_eq!(
                out[index(&reply, "transactionSet").unwrap()],
                xdr(&meta.tx_set).unwrap()
            );
            let rows = reply["rows"].as_array().unwrap();
            assert_eq!(rows.len(), meta.tx_processing.len());
            for (actual, expected) in rows.iter().zip(meta.tx_processing.iter()) {
                assert_eq!(actual["phase"], "applied");
                assert_eq!(
                    out[index(actual, "transactionResult").unwrap()],
                    xdr(&expected.result.result).unwrap()
                );
                assert_eq!(
                    out[index(actual, "feeChanges").unwrap()],
                    xdr(&expected.fee_processing).unwrap()
                );
                assert_eq!(
                    normalized_metadata(
                        read(&out[index(actual, "transactionMeta").unwrap()]).unwrap()
                    ),
                    normalized_metadata(expected.tx_apply_processing.clone())
                );
            }
            let receipt = bounded_packet(reply, out).unwrap();
            let state = snapshot(&world);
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
            assert_eq!(snapshot(&world), state);
            header = closing;
            closes += 1;
        }
        assert_entries(
            &world,
            row,
            &step["accountsAfter"],
            &format!("{name}/{label}"),
        );
        let (meta, blobs) = export(&world).unwrap();
        let mut restored = World::default();
        let mut request = meta;
        request["op"] = json!("import");
        dispatch(&mut restored, request, blobs).unwrap();
        assert_eq!(snapshot(&world), snapshot(&restored));
    }
    println!(
        "LIFECYCLE_VERIFIED profile={} case={name} admissions={admissions} closes={closes}",
        PROFILE.1
    );
    world
}
#[test]
fn core_ledger_expiry_revalidation() {
    compare("ledger-expiry-revalidation");
}
#[test]
fn core_pending_depth_and_ban_release() {
    compare("pending-depth-and-ban-release");
}
