use super::*;
#[test]
fn original_core_change_trust_envelopes_match_all_native_state_results_and_metadata() {
    let path = std::env::var("COLIBRI_CHANGE_TRUST_VECTORS").unwrap_or_else(|_| {
        format!(
            "{}/../fixtures/change-trust-core.json",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    let data: Value = serde_json::from_str(
        &std::fs::read_to_string(path)
            .expect("original signed actual Core ChangeTrust oracle required; no skip"),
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
    assert_eq!(data["casesPerProtocol"], 64);
    let names = data["caseNames"].as_array().unwrap();
    assert_eq!(names.len(), 64);
    let expected: std::collections::BTreeSet<_> =
        names.iter().map(|x| x.as_str().unwrap()).collect();
    assert_eq!(expected.len(), 64);
    for name in [
        "credit4-create",
        "credit12-create",
        "maximum-limit",
        "credit12-maximum-limit",
        "missing-issuer-zero",
        "existing-missing-issuer-delete",
        "buying-limit-exact",
        "selling-limit-exact",
        "sponsored-delete-releases",
        "pool-underlying-maintain",
        "pool-owner-is-issuer",
        "pool-missing-issuer-existing-line",
        "pool-two-remove-first",
        "pool-two-remove-second",
        "pool-create-shared",
        "pool-delete-shared",
        "pool-sponsored-delete",
        "pool-late-reserve-rollback",
        "pool-invalid-fee",
        "pool-invalid-order",
        "pool-equal-assets",
        "multiple-operation-rollback",
        "alternate-fee-payer",
    ] {
        assert!(expected.contains(name), "required variant {name}");
    }
    let checks = data["restorationChecks"].as_array().unwrap();
    assert_eq!(checks.len(), 4);
    for protocol in [28, 29] {
        for mode in ["physical", "replay"] {
            let row = checks
                .iter()
                .find(|c| c["protocol"] == protocol && c["mode"] == mode)
                .expect("original rejected XDR retained and replayed by actual Core");
            assert_eq!(row["status"], "ERROR");
            assert_eq!(row["case"], "pool-invalid-fee");
        }
    }
    let rows = data["cases"].as_array().unwrap();
    assert_eq!(rows.len(), 128);
    let mut seen = std::collections::BTreeSet::new();
    for row in rows.iter().filter(|r| r["protocol"] == PROFILE.1) {
        let name = row["name"].as_str().unwrap();
        assert!(seen.insert(name));
        let mut world = World::default();
        world.config.sequence = row["ledger"].as_u64().unwrap().try_into().unwrap();
        world.config.timestamp = row["timestamp"].as_str().unwrap().into();
        world.config.network = hex(row["networkIdHex"].as_str().unwrap());
        assert_eq!(row["baseFee"], world.config.base_fee);
        assert_eq!(
            row["baseReserve"],
            info(&world.config).unwrap().base_reserve
        );
        for entry in row["beforeTransaction"].as_array().unwrap() {
            let key = hex(entry["keyHex"].as_str().unwrap());
            let value = hex(entry["entryHex"].as_str().unwrap());
            validate_entry(&read(&key).unwrap(), &read(&value).unwrap(), None).unwrap();
            assert!(world.entries.insert(key, (value, None)).is_none());
        }
        let before = snapshot(&world);
        let TransactionEnvelope::Tx(envelope) =
            read(&hex(row["envelopeHex"].as_str().unwrap())).unwrap()
        else {
            panic!("original ordinary envelope")
        };
        let actual =
            super::super::transaction::apply_v1_with_events(&mut world, envelope, None, true)
                .unwrap();
        assert_eq!(
            actual.included,
            row["included"].as_bool().unwrap(),
            "native inclusion phase: {name}"
        );
        assert_eq!(
            actual.result,
            read::<TransactionResult>(&hex(row["transactionResultHex"].as_str().unwrap())).unwrap(),
            "all native result/fee fields: {name}"
        );
        if actual.included {
            super::transaction::assert_metadata(
                actual.metadata.as_ref().unwrap(),
                &read(&hex(row["transactionMetaHex"].as_str().unwrap())).unwrap(),
                name,
            );
        } else {
            assert!(actual.metadata.is_none());
            assert_eq!(
                snapshot(&world),
                before,
                "rejection has no state/clock/fee/sequence effect: {name}"
            );
        }
        let fee = LedgerEntryChanges(
            row["feeProcessingHex"]
                .as_array()
                .unwrap()
                .iter()
                .map(|x| read(&hex(x.as_str().unwrap())).unwrap())
                .collect::<Vec<_>>()
                .try_into()
                .unwrap(),
        );
        assert_eq!(
            super::super::metadata::grouped(&actual.fee_changes),
            super::super::metadata::grouped(&fee),
            "complete fee-processing phases: {name}"
        );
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
        assert_eq!(
            world.entries, after,
            "all account/trustline/pool/offer bytes and counters: {name}"
        );
    }
    assert_eq!(seen, expected, "every recorded original case must execute");
}
