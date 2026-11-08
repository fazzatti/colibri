//! Original Core phase witnesses. Never substitute current world clocks for
//! the actual admission header and next-ledger validation sequence.
use super::super::transaction as parent;
use super::*;
fn header(row: &Value) -> LedgerHeader {
    read(&hex(row["headerHex"].as_str().unwrap())).unwrap()
}
#[test]
fn original_core_v2_admission_and_application_match_full_results_fees_state_and_metadata() {
    let path = std::env::var("COLIBRI_PRECONDITIONS_VECTORS").unwrap_or_else(|_| {
        format!(
            "{}/../fixtures/preconditions-core.json",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    let data: Value = serde_json::from_str(
        &std::fs::read_to_string(path)
            .expect("original Core phase witnesses required; no missing-oracle skip"),
    )
    .unwrap();
    assert_eq!(data["schema"], 1);
    assert_eq!(
        data["coreRevision"],
        "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7"
    );
    assert_eq!(
        data["coreSha256"],
        "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14"
    );
    assert_eq!(data["testingHighLimits"], false);
    assert_eq!(data["classicEventsEnabled"], true);
    let required = [
        "none",
        "time-zero",
        "v2-all-zero",
        "v2-time-zero",
        "strict-sequence-jump",
        "minimum-zero-jump",
        "minimum-current-jump",
        "minimum-negative-native-range",
        "minimum-above-current",
        "minimum-i64-max",
        "proposed-same",
        "proposed-lower",
        "proposed-i64-max-with-minimum",
        "source-i64-max-minus-one",
        "source-i64-max",
        "application-starting-sequence",
        "application-starting-preauth-cleanup",
        "application-starting-sponsored-preauth-cleanup",
        "missing-operation",
        "ledger-min-below",
        "ledger-min-at",
        "ledger-min-above",
        "ledger-max-before",
        "ledger-max-at",
        "ledger-max-after",
        "ledger-zero",
        "ledger-reversed",
        "ledger-u32max",
        "age-below-v3-false",
        "age-at-v3-false",
        "age-above-v3-false",
        "age-max-v3-false",
        "gap-below-v3-false",
        "gap-at-v3-false",
        "gap-above-v3-false",
        "gap-max-v3-false",
        "age-below-v3-true",
        "age-at-v3-true",
        "age-above-v3-true",
        "age-max-v3-true",
        "gap-below-v3-true",
        "gap-at-v3-true",
        "gap-above-v3-true",
        "gap-max-v3-true",
        "local-policy-matched-core-min-time-at",
        "local-policy-matched-core-min-time-above",
        "local-policy-matched-core-min-time-max",
        "extra-ed",
        "extra-source",
        "extra-hashx",
        "extra-hashx-empty",
        "extra-payload",
        "extra-payload64",
        "two-extras-ed-hashx",
        "two-extras-source-ed",
        "two-extras-payload-payload-other",
        "duplicate-ed",
        "duplicate-hashx",
        "duplicate-payload",
        "duplicate-preauth",
        "empty-payload-shape",
        "extra-preauth-does-not-match",
        "shape-before-missing-operation-and-fee",
        "extra-ed-missing",
        "extra-ed-wrong",
        "extra-ed-hint",
        "extra-hashx-missing",
        "extra-hashx-wrong",
        "extra-hashx-hint",
        "extra-payload-missing",
        "extra-payload-wrong",
        "extra-payload-hint",
        "unused-proof",
        "unsigned",
    ];
    assert_eq!(data["casesPerProtocol"], required.len());
    let expected: std::collections::BTreeSet<_> = data["caseNames"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x.as_str().unwrap())
        .collect();
    assert_eq!(expected, required.into_iter().collect());
    let rows = data["cases"].as_array().unwrap();
    assert_eq!(rows.len(), required.len() * 2);
    for protocol in [28, 29] {
        assert_eq!(
            rows.iter().filter(|r| r["protocol"] == protocol).count(),
            required.len()
        );
    }
    let mut seen = std::collections::BTreeSet::new();
    for row in rows.iter().filter(|r| r["protocol"] == PROFILE.1) {
        let name = row["name"].as_str().unwrap();
        assert!(seen.insert(name));
        let admission_header = header(&row["admission"]);
        assert_eq!(admission_header.ledger_version, PROFILE.1);
        assert_eq!(
            admission_header.ledger_seq,
            row["admission"]["headerSequence"].as_u64().unwrap() as u32
        );
        assert_eq!(
            admission_header.scp_value.close_time.0.to_string(),
            row["admission"]["timestamp"].as_str().unwrap()
        );
        assert_eq!(
            admission_header.base_fee,
            row["baseFee"].as_u64().unwrap() as u32
        );
        assert_eq!(
            admission_header.base_reserve,
            row["baseReserve"].as_u64().unwrap() as u32
        );
        let mut world = World::default();
        world.config.sequence = admission_header.ledger_seq;
        world.config.timestamp = admission_header.scp_value.close_time.0.to_string();
        world.config.network = hex(row["networkIdHex"].as_str().unwrap());
        world.config.enforce_timeout = row["enforceTimeout"].as_bool().unwrap();
        assert_eq!(world.config.base_fee, admission_header.base_fee);
        assert_eq!(
            info(&world.config).unwrap().base_reserve,
            admission_header.base_reserve
        );
        for entry in row["beforeTransaction"].as_array().unwrap() {
            let key = hex(entry["keyHex"].as_str().unwrap());
            let value = hex(entry["entryHex"].as_str().unwrap());
            validate_entry(&read(&key).unwrap(), &read(&value).unwrap(), None).unwrap();
            assert!(world.entries.insert(key, (value, None)).is_none());
        }
        let TransactionEnvelope::Tx(envelope) =
            read(&hex(row["envelopeHex"].as_str().unwrap())).unwrap()
        else {
            panic!("original v1");
        };
        let clock = parent::LedgerContext {
            header_sequence: admission_header.ledger_seq,
            validation_sequence: row["admission"]["validationSequence"]
                .as_u64()
                .unwrap()
                .try_into()
                .unwrap(),
            close_time: admission_header.scp_value.close_time.0,
        };
        assert_eq!(clock.validation_sequence, clock.header_sequence + 1);
        let before = snapshot(&world);
        let admission =
            parent::validate_v1(&world, &envelope, &clock, Some(clock.close_time)).unwrap();
        assert_eq!(
            snapshot(&world),
            before,
            "pure admission including failure: {name}"
        );
        let admitted = row["admitted"].as_bool().unwrap();
        let included = row["included"].as_bool().unwrap();
        assert_eq!(
            matches!(admission.result, TransactionResultResult::TxSuccess(_)),
            admitted,
            "original admission: {name}"
        );
        let expected_result: Option<TransactionResult> = row["transactionResultHex"]
            .as_str()
            .map(|value| read(&hex(value)).unwrap());
        if admitted {
            assert_eq!(
                crate::transaction_set::collectable(envelope.tx.seq_num.0, clock.header_sequence)
                    .unwrap(),
                included,
                "queue acceptance is distinct from next-ledger candidate collection: {name}"
            );
            let application_header = header(&row["closedLedger"]);
            assert_eq!(application_header.ledger_version, PROFILE.1);
            assert_eq!(application_header.ledger_seq, clock.validation_sequence);
            assert_eq!(
                application_header.scp_value.close_time.0,
                clock.close_time + 1
            );
            assert_eq!(application_header.base_fee, admission_header.base_fee);
            assert_eq!(
                application_header.base_reserve,
                admission_header.base_reserve
            );
            assert_eq!(
                application_header.ledger_seq,
                row["closedLedger"]["ledger"].as_u64().unwrap() as u32
            );
            assert_eq!(
                application_header.scp_value.close_time.0.to_string(),
                row["closedLedger"]["timestamp"].as_str().unwrap()
            );
            world.config.sequence = application_header.ledger_seq;
            world.config.timestamp = application_header.scp_value.close_time.0.to_string();
            if included {
                assert_eq!(row["application"], row["closedLedger"]);
                let config = serde_json::to_value(&world.config).unwrap();
                let fee = parent::prepare_fee_v1(
                    &mut world,
                    &envelope,
                    i64::from(application_header.base_fee),
                )
                .unwrap();
                let actual = parent::apply_charged_v1(
                    &mut world,
                    envelope,
                    fee,
                    Some(application_header.scp_value.close_time.0),
                    true,
                )
                .unwrap();
                assert!(
                    actual.included,
                    "selected transaction retains application failure: {name}"
                );
                assert_eq!(
                    actual.result,
                    expected_result.unwrap(),
                    "full original result and fee: {name}"
                );
                super::transaction::assert_metadata(
                    actual.metadata.as_ref().unwrap(),
                    &read(&hex(row["transactionMetaHex"].as_str().unwrap())).unwrap(),
                    name,
                );
                let expected_fee = LedgerEntryChanges(
                    row["feeProcessingHex"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|v| read(&hex(v.as_str().unwrap())).unwrap())
                        .collect::<Vec<_>>()
                        .try_into()
                        .unwrap(),
                );
                assert_eq!(
                    super::super::metadata::grouped(&actual.fee_changes),
                    super::super::metadata::grouped(&expected_fee),
                    "complete fee stage: {name}"
                );
                assert_eq!(
                    serde_json::to_value(&world.config).unwrap(),
                    config,
                    "Classic never runs host or closes ledger: {name}"
                );
            } else {
                assert!(
                    expected_result.is_none(),
                    "no fabricated included result: {name}"
                );
                assert!(row["application"].is_null());
                assert!(row["transactionMetaHex"].is_null());
                assert!(row["feeProcessingHex"].as_array().unwrap().is_empty());
                assert_eq!(
                    row["after"], row["beforeTransaction"],
                    "all fees/sequence/preauth/sponsor effects absent: {name}"
                );
            }
        } else {
            assert!(!included);
            assert_eq!(
                admission,
                expected_result.unwrap(),
                "full rejected result and nominal quote, no debit: {name}"
            );
            assert!(row["application"].is_null());
            assert!(row["closedLedger"].is_null());
            assert!(row["transactionMetaHex"].is_null());
            assert!(row["feeProcessingHex"].as_array().unwrap().is_empty());
            assert_eq!(snapshot(&world), before);
        }
        let after: BTreeMap<_, _> = row["after"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| {
                (
                    hex(e["keyHex"].as_str().unwrap()),
                    (hex(e["entryHex"].as_str().unwrap()), None),
                )
            })
            .collect();
        assert_eq!(after.len(), row["after"].as_array().unwrap().len());
        assert_eq!(world.entries, after, "all native entry fields, sequence stages, preauth/sponsor cleanup and no hidden writes: {name}");
    }
    assert_eq!(seen, expected, "all original Core phase variants execute");
}
