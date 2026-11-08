//! Actual original Soroban V2 Core admission witnesses; no application/public claim.
use super::*;
use sha2::{Digest, Sha256};

#[test]
fn original_soroban_v2_admission_matches_core_and_never_mutates_world() {
    let path = std::env::var("COLIBRI_SOROBAN_V2_CORE_VECTORS").unwrap_or_else(|_| {
        format!(
            "{}/../fixtures/soroban-v2-core-reference.json",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    let data: Value = serde_json::from_str(
        &std::fs::read_to_string(path)
            .expect("original Soroban V2 Core witnesses required; never skip"),
    )
    .unwrap();
    assert_eq!(data["schema"], 1);
    assert_eq!(
        data["coreRevision"],
        "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7"
    );
    assert_eq!(
        data["coreSha256"],
        "1555378719cc9688a781fd40a749b027a6d3a0316a7bbd2cbe9aa74a80c91ab0"
    );
    assert_eq!(data["testingHighLimits"], true);
    let required = [
        "ordinary-restore-control",
        "ordinary-extension-control",
        "v2-all-zero",
        "v2-time-zero",
        "strict-sequence-jump",
        "minimum-zero-jump",
        "minimum-current-jump",
        "minimum-above-current",
        "minimum-i64-max",
        "proposed-same",
        "proposed-i64-max",
        "ledger-min-below",
        "ledger-min-at",
        "ledger-min-above",
        "ledger-max-before",
        "ledger-max-at",
        "ledger-max-after",
        "ledger-zero",
        "ledger-reversed",
        "ledger-u32max",
        "age-below-actual-v3",
        "age-at-actual-v3",
        "age-above-actual-v3",
        "age-max-actual-v3",
        "gap-below-actual-v3",
        "gap-at-actual-v3",
        "gap-above-actual-v3",
        "gap-max-actual-v3",
        "extra-source",
        "extra-ed",
        "extra-hashx",
        "extra-hashx-empty",
        "extra-payload",
        "extra-payload64",
        "two-extra-ed",
        "extra-source-reuse-and-hashx",
        "duplicate-extra-ed",
        "duplicate-extra-hashx",
        "duplicate-extra-payload",
        "empty-payload-key",
        "preauth-extra-wrong-domain",
        "extra-ed-missing",
        "extra-ed-wrong",
        "extra-ed-hint",
        "extra-hashx-missing",
        "extra-hashx-wrong",
        "extra-hashx-hint",
        "extra-payload-missing",
        "extra-payload-wrong",
        "extra-payload-hint",
        "unused-extra-proof",
        "unsigned",
        "time-min-at",
        "time-min-above",
        "time-expired",
        "lower-ledger-before-expired-time",
        "malformed-extra-before-ledger",
        "bad-sequence-before-age",
        "extend-all-zero-v2",
        "extend-extra-ed",
        "extend-missing-extra-ed",
        "invoke-all-zero-v2",
        "invoke-extra-ed",
        "invoke-missing-extra-ed",
    ];
    assert_eq!(data["casesPerProtocol"], required.len());
    let names: std::collections::BTreeSet<_> = data["caseNames"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s.as_str().unwrap())
        .collect();
    assert_eq!(names, required.into_iter().collect());
    let rows = data["cases"].as_array().unwrap();
    assert_eq!(rows.len(), required.len() * 2);
    for protocol in [28, 29] {
        assert_eq!(
            rows.iter().filter(|r| r["protocol"] == protocol).count(),
            required.len()
        );
    }
    let network = hex(data["networkIdHex"].as_str().unwrap());
    assert_eq!(
        network,
        Sha256::digest(data["networkPassphrase"].as_str().unwrap().as_bytes()).to_vec()
    );
    let mut seen = std::collections::BTreeSet::new();
    for row in rows.iter().filter(|r| r["protocol"] == PROFILE.1) {
        let name = row["name"].as_str().unwrap();
        assert!(seen.insert(name));
        let header: LedgerHeader = read(&hex(row["admissionHeaderHex"].as_str().unwrap())).unwrap();
        assert_eq!(header.ledger_version, PROFILE.1);
        assert_eq!(row["validationLedger"], header.ledger_seq + 1);
        let mut world = World::default();
        world.config.sequence = header.ledger_seq;
        world.config.timestamp = header.scp_value.close_time.0.to_string();
        world.config.base_fee = header.base_fee;
        world.config.base_reserve = header.base_reserve;
        world.config.network = network.clone();
        world.config.enforce_timeout = row["enforceTimeout"].as_bool().unwrap();
        assert!(world.config.envelope_auth == EnvelopeAuthPolicy::Enforce);
        let before_bytes = hex(row["sourceBeforeHex"].as_str().unwrap());
        let source: LedgerEntry = read(&before_bytes).unwrap();
        let source_key = source.to_key();
        validate_entry(&source_key, &source, None).unwrap();
        world
            .entries
            .insert(xdr(&source_key).unwrap(), (before_bytes, None));
        let entries: Vec<Vec<u8>> = row["configurationEntryHex"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| hex(value.as_str().unwrap()))
            .collect();
        assert_eq!(entries.len(), 13);
        let settings = entries
            .iter()
            .map(|bytes| {
                let entry: LedgerEntry = read(bytes).unwrap();
                let LedgerEntryData::ConfigSetting(setting) = entry.data else {
                    panic!("actual captured configuration entry")
                };
                xdr(&setting).unwrap()
            })
            .collect();
        world.captured = Some(network::capture(json!({"label":"actual original Soroban V2 Core admission","ledger":header.ledger_seq}),settings,Some(entries),header.ledger_seq).unwrap());
        let wire = hex(row["envelopeHex"].as_str().unwrap());
        let envelope: TransactionEnvelope = read(&wire).unwrap();
        assert_eq!(xdr(&envelope).unwrap(), wire);
        let TransactionEnvelope::Tx(tx) = envelope else {
            panic!("original V1")
        };
        let clock = super::super::transaction::LedgerContext {
            header_sequence: header.ledger_seq,
            validation_sequence: header.ledger_seq + 1,
            close_time: header.scp_value.close_time.0,
        };
        let before = snapshot(&world);
        let actual = super::super::transaction::validate_soroban_v1(
            &world,
            &tx,
            &clock,
            Some(clock.close_time),
        )
        .unwrap();
        assert_eq!(snapshot(&world), before, "pure native admission: {name}");
        let accepted = row["expectedAdmissionAccepted"].as_bool().unwrap();
        assert_eq!(
            matches!(actual.result, TransactionResultResult::TxSuccess(_)),
            accepted,
            "actual Core admission: {name}"
        );
        if accepted {
            // Core applied result charges/refunds and invoke return hashes are
            // not its pure admission result. Keep those distinct.
            let TransactionExt::V1(resources) = &tx.tx.ext else {
                panic!("Soroban resources")
            };
            assert_eq!(
                actual.fee_charged,
                resources.resource_fee + i64::from(header.base_fee)
            );
            let TransactionResultResult::TxSuccess(operations) = &actual.result else {
                unreachable!()
            };
            assert_eq!(operations.len(), 1);
            assert!(matches!(
                read::<TransactionResult>(&hex(row["coreResultHex"].as_str().unwrap()))
                    .unwrap()
                    .result,
                TransactionResultResult::TxSuccess(_)
            ));
        } else {
            assert_eq!(
                xdr(&actual).unwrap(),
                hex(row["coreResultHex"].as_str().unwrap()),
                "exact Core rejection XDR/quote: {name}"
            );
        }
    }
    assert_eq!(seen, names);
}
