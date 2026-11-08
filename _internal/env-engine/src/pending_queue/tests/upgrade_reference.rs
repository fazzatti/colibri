//! Actual Core Classic queue state across header upgrades; no forced inclusion.
use super::core_reference::{assert_entries, decode, normalized_metadata};
use super::*;

fn compare(name: &str) {
    let bytes = include_bytes!("../../../fixtures/classic-queue-upgrades-core.json");
    assert_eq!(
        format!("{:x}", Sha256::digest(bytes)),
        "3d5578f0765f08f3bfb92af11b19ead186f00244375eb398873b589d40bb3869"
    );
    let data: Value = serde_json::from_slice(bytes).unwrap();
    assert_eq!(data["coreRevision"], REVISION);
    let row = data["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["protocol"] == PROFILE.1 && r["name"] == name)
        .unwrap();
    let mut header: LedgerHeader = read(&decode(&row["initialHeaderXdr"])).unwrap();
    // Reuse only ledger-entry/bootstrap decoding. No pending submission occurs
    // until the explicit ledger-scaled mode has been configured below.
    let mut world =
        super::lifecycle_reference::initial_world(row, data["network"].as_str().unwrap());
    let mut profile = world.pending_queue.take().unwrap().profile;
    profile.kind = "classic-generic-logical-ledger-v4".into();
    profile.maximum_operations = None;
    profile.pool_ledger_multiplier = Some(2);
    world.config.classic_planning_context = Some(transaction_set::classic_selection::Context {
        ledger_sequence: header.ledger_seq,
        previous_hash: Sha256::digest(xdr(&header).unwrap()).into(),
        maximum_operations: header.max_tx_set_size,
        maximum_bytes: 2 * 1024 * 1024,
        comparison_seed: [0; 8],
    });
    dispatch(
        &mut world,
        json!({"op":"pending_queue_configure","profile":profile}),
        vec![],
    )
    .unwrap();
    let (mut admissions, mut closes) = (0, 0);
    for step in row["steps"].as_array().unwrap() {
        let label = step["label"].as_str().unwrap();
        if step["kind"] == "submit" {
            let actual = dispatch(
                &mut world,
                json!({"op":"pending_queue_submit"}),
                vec![decode(&step["envelopeXdr"])],
            )
            .unwrap();
            assert_eq!(
                actual.0["status"], step["submitted"]["status"],
                "{name}/{label}"
            );
            if step["submitted"]["status"] == "ERROR" {
                assert_eq!(
                    actual.1[index(&actual.0, "transactionResult").unwrap()],
                    decode(&step["submitted"]["error"]),
                    "{name}/{label}"
                );
            }
            assert_eq!(
                actual.1[index(&actual.0, "hash").unwrap()],
                decode(&step["submitted"]["hash"])
            );
            admissions += 1;
        } else {
            assert_eq!(step["kind"], "close");
            let closing: LedgerHeader = read(&decode(&step["ledger"]["headerXdr"])).unwrap();
            let context = world.config.classic_planning_context.as_mut().unwrap();
            context.ledger_sequence = header.ledger_seq;
            context.previous_hash = Sha256::digest(xdr(&header).unwrap()).into();
            assert_eq!(context.maximum_operations, header.max_tx_set_size);
            let original = world.pending_queue.as_ref().unwrap().originals();
            let (preview, blobs) = dispatch(&mut world,json!({"op":"plan_creation_batch","closingTime":closing.scp_value.close_time.0.to_string(),"ledgerUpgrade":step["upgrade"]}),original).unwrap();
            let actual = dispatch(
                &mut world,
                json!({"op":"apply_creation_batch"}),
                vec![blobs[index(&preview, "token").unwrap()].clone()],
            )
            .unwrap();
            assert_eq!(world.config.sequence, closing.ledger_seq);
            assert_eq!(world.config.base_fee, closing.base_fee);
            assert_eq!(world.config.base_reserve, closing.base_reserve);
            assert_eq!(
                world
                    .config
                    .classic_planning_context
                    .as_ref()
                    .unwrap()
                    .maximum_operations,
                closing.max_tx_set_size
            );
            assert_eq!(actual.0["ledgerUpgrade"], step["upgrade"]);
            let meta: LedgerCloseMeta = read(&decode(&step["ledger"]["metadataXdr"])).unwrap();
            let LedgerCloseMeta::V2(meta) = meta else {
                unreachable!()
            };
            assert_eq!(
                actual.1[index(&actual.0, "transactionSet").unwrap()],
                xdr(&meta.tx_set).unwrap()
            );
            let rows = actual.0["rows"].as_array().unwrap();
            assert_eq!(rows.len(), meta.tx_processing.len());
            for (row, expected) in rows.iter().zip(meta.tx_processing.iter()) {
                assert_eq!(row["phase"], "applied");
                assert_eq!(
                    actual.1[index(row, "transactionResult").unwrap()],
                    xdr(&expected.result.result).unwrap()
                );
                assert_eq!(
                    actual.1[index(row, "feeChanges").unwrap()],
                    xdr(&expected.fee_processing).unwrap()
                );
                assert_eq!(
                    normalized_metadata(
                        read(&actual.1[index(row, "transactionMeta").unwrap()]).unwrap()
                    ),
                    normalized_metadata(expected.tx_apply_processing.clone())
                );
            }
            let before = snapshot(&world);
            assert_eq!(
                dispatch(
                    &mut world,
                    json!({"op":"verify_creation_batch"}),
                    vec![bounded_packet(actual.0, actual.1).unwrap()]
                )
                .unwrap()
                .0["verified"],
                true
            );
            assert_eq!(snapshot(&world), before);
            if label == "decrease-ledger-capacity" {
                let q = world.pending_queue.as_ref().unwrap();
                assert_eq!(q.records.len(), 3);
                assert_eq!(q.profile.operation_limit(&world).unwrap(), 2);
            }
            header = closing;
            closes += 1;
        }
        assert_entries(
            &world,
            row,
            &step["accountsAfter"],
            &format!("{name}/{label}"),
        );
        let (mut meta, blobs) = export(&world).unwrap();
        assert_eq!(meta["pendingQueue"]["version"], 4);
        let mut fork = World::default();
        meta["op"] = json!("import");
        dispatch(&mut fork, meta, blobs).unwrap();
        assert_eq!(
            snapshot(&world),
            snapshot(&fork),
            "{name}/{label} including over-capacity retained state"
        );
    }
    println!(
        "UPGRADE_QUEUE_VERIFIED profile={} case={name} admissions={admissions} closes={closes}",
        PROFILE.1
    );
}
#[test]
fn core_capacity_decrease_retains_work_then_admission_refreshes_and_evicts() {
    compare("classic-capacity-decrease-and-increase");
}
#[test]
fn core_base_fee_upgrade_revalidates_after_old_header_application() {
    compare("base-fee-revalidation");
}
#[test]
fn upgrade_controls_preserve_preview_and_bind_full_receipts() {
    let (mut world, keys) = setup(20);
    let tx = create(&world, &keys[0], &[90], 1000);
    send(&mut world, &tx);
    let originals = world.pending_queue.as_ref().unwrap().originals();
    let time = (world.config.timestamp.parse::<u64>().unwrap() + 5).to_string();
    let (preview, blobs) = dispatch(
        &mut world,
        json!({"op":"plan_creation_batch","closingTime":time,"ledgerUpgrade":{"baseFee":600}}),
        originals.clone(),
    )
    .unwrap();
    let token = blobs[index(&preview, "token").unwrap()].clone();
    let before = snapshot(&world);
    for patch in [
        json!({}),
        json!({"baseFee":0}),
        json!({"baseFee":"600"}),
        json!({"baseFee":600,"protocolVersion":29}),
    ] {
        assert!(dispatch(
            &mut world,
            json!({"op":"plan_creation_batch","closingTime":time,"ledgerUpgrade":patch}),
            originals.clone()
        )
        .is_err());
        assert_eq!(snapshot(&world), before);
        assert_eq!(world.creation_plan.as_ref().unwrap().0, token);
    }
    let (mut receipt, out) = dispatch(
        &mut world,
        json!({"op":"apply_creation_batch"}),
        vec![token],
    )
    .unwrap();
    assert_eq!(world.config.base_fee, 600);
    assert_eq!(
        read::<TransactionResult>(&out[index(&receipt["rows"][0], "transactionResult").unwrap()])
            .unwrap()
            .fee_charged,
        100
    );
    let before = snapshot(&world);
    receipt["ledgerUpgrade"]["baseFee"] = json!(999);
    assert_eq!(
        dispatch(
            &mut world,
            json!({"op":"verify_creation_batch"}),
            vec![bounded_packet(receipt, out).unwrap()]
        )
        .unwrap()
        .0["verified"],
        false
    );
    assert_eq!(snapshot(&world), before);
    let mut profile = world.pending_queue.as_ref().unwrap().profile.clone();
    profile.kind = "classic-generic-logical-ledger-v4".into();
    profile.maximum_operations = None;
    profile.pool_ledger_multiplier = Some(0);
    profile.tie_context = Some(TieContext {
        pointer_bits: 64,
        seed: "0".into(),
        allocations: vec![],
    });
    assert!(profile.validate(&world).is_err());
    profile.pool_ledger_multiplier = Some(2);
    assert!(profile.validate(&world).is_ok());
    world.config.classic_planning_context = None;
    assert!(profile.validate(&world).is_err());
}
