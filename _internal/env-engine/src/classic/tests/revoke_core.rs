use super::*;
#[test]
fn original_core_revoke_envelopes_match_every_eligible_target_reserve_role_and_native_phase() {
    let path = std::env::var("COLIBRI_REVOKE_SPONSORSHIP_VECTORS").unwrap_or_else(|_| {
        format!(
            "{}/../fixtures/revoke-sponsorship-core.json",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    let data: Value = serde_json::from_str(
        &std::fs::read_to_string(path)
            .expect("original Core RevokeSponsorship oracle required; no skip"),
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
    assert_eq!(data["casesPerProtocol"], 181);
    let expected: std::collections::BTreeSet<_> = data["caseNames"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x.as_str().unwrap())
        .collect();
    assert_eq!(expected.len(), 181);
    for name in [
        "account-noop",
        "account-establish",
        "account-remove",
        "account-transfer",
        "account-return",
        "line4-noop",
        "line4-establish",
        "line4-remove",
        "line4-transfer",
        "line4-return",
        "line12-noop",
        "line12-establish",
        "line12-remove",
        "line12-transfer",
        "line12-return",
        "pool-noop",
        "pool-establish",
        "pool-remove",
        "pool-transfer",
        "pool-return",
        "offer-noop",
        "offer-establish",
        "offer-remove",
        "offer-transfer",
        "offer-return",
        "data-noop",
        "data-establish",
        "data-remove",
        "data-transfer",
        "data-return",
        "signer-ed25519-noop",
        "signer-ed25519-establish",
        "signer-ed25519-remove",
        "signer-ed25519-transfer",
        "signer-ed25519-return",
        "signer-preauth-noop",
        "signer-preauth-establish",
        "signer-preauth-remove",
        "signer-preauth-transfer",
        "signer-preauth-return",
        "signer-hashx-noop",
        "signer-hashx-establish",
        "signer-hashx-remove",
        "signer-hashx-transfer",
        "signer-hashx-return",
        "signer-payload-noop",
        "signer-payload-establish",
        "signer-payload-remove",
        "signer-payload-transfer",
        "signer-payload-return",
        "claim1-transfer",
        "claim2-transfer",
        "claim10-transfer",
        "claim10-remove",
        "claim10-transfer-to-owner-account",
        "claim10-transfer-reserve--1",
        "claim10-transfer-reserve-0",
        "claim10-transfer-reserve-1",
        "account-remove-reserve--1",
        "account-establish-reserve-0",
        "account-transfer-fee-new",
        "account-remove-fee-owner",
        "pool-noop-underfunded-owner",
        "pool-transfer-underfunded-owner",
        "signer-payload-establish-underfunded-owner",
        "empty-payload-lookup-is-missing",
        "malformed-native-line",
        "malformed-contract-data",
        "malformed-ttl",
        "malformed-config",
        "proof-unsigned",
        "proof-wrong",
        "proof-unused",
        "dangling-context-rolls-back-ownership",
        "account-late-operation-rollback",
        "claim10-late-operation-rollback",
        "muxed-source-and-payer",
        "multiple-unrelated-signer-sponsors",
    ] {
        assert!(expected.contains(name), "required original variant {name}");
    }
    let rows = data["cases"].as_array().unwrap();
    assert_eq!(rows.len(), 362);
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
