use super::*;
#[test]
fn original_core_merge_envelopes_match_native_cleanup_value_metadata_and_rollback() {
    let path = std::env::var("COLIBRI_ACCOUNT_MERGE_VECTORS").unwrap_or_else(|_| {
        format!(
            "{}/../fixtures/account-merge-core.json",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    let data: Value = serde_json::from_str(
        &std::fs::read_to_string(path)
            .expect("original Core AccountMerge oracle required; no skip"),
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
    assert_eq!(data["casesPerProtocol"], 47);
    let expected: std::collections::BTreeSet<_> = data["caseNames"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x.as_str().unwrap())
        .collect();
    assert_eq!(expected.len(), 47);
    for name in [
        "plain",
        "missing-before-immutable",
        "immutable-before-subentry",
        "future-sponsorship-counter",
        "all-four-signers-cleanup",
        "signer-sponsor-is-destination",
        "twenty-signers-cleanup",
        "disabled-master-alternate-signer",
        "high-threshold-refused",
        "preauth-unsigned",
        "preauth-sponsored-cleanup",
        "preauth-included-failure",
        "sponsored-zero-destination-is-sponsor",
        "destination-buying-liabilities-full",
        "destination-full-rolls-back-signer-cleanup",
        "destination-pays-fee-exact-capacity",
        "later-operation-rolls-back-merge",
        "merge-and-recreate-source",
        "fresh-source-sequence-too-far",
        "second-merge-no-source",
        "explicit-missing-operation-source",
        "unsigned-refused",
        "muxed-destination-precedes-memo",
        "muxed-all-roles",
        "source-sequence-too-far",
        "missing-fee-source",
    ] {
        assert!(expected.contains(name), "required original variant {name}");
    }
    let rows = data["cases"].as_array().unwrap();
    assert_eq!(rows.len(), 94);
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
        let config = serde_json::to_value(&world.config).unwrap();
        let TransactionEnvelope::Tx(envelope) =
            read(&hex(row["envelopeHex"].as_str().unwrap())).unwrap()
        else {
            panic!("original v1")
        };
        let actual =
            super::super::transaction::apply_v1_with_events(&mut world, envelope, None, true)
                .unwrap();
        assert_eq!(
            actual.included,
            row["included"].as_bool().unwrap(),
            "inclusion phase {name}"
        );
        assert_eq!(
            actual.result,
            read::<TransactionResult>(&hex(row["transactionResultHex"].as_str().unwrap())).unwrap(),
            "full original transaction/operation/balance/fee result: {name}"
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
                "admission rejection purity {name}"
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
            "complete fee processing {name}"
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
            "every native balance/signer/sponsor/entry/sequence field: {name}"
        );
        assert_eq!(
            serde_json::to_value(&world.config).unwrap(),
            config,
            "Classic does not invoke/meter host or close ledger implicitly {name}"
        );
    }
    assert_eq!(seen, expected, "all original native variants must execute");
}
