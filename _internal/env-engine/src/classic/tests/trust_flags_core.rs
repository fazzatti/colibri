use super::*;
#[test]
fn original_core_trust_flags_envelopes_match_authorization_indirect_cleanup_fees_and_all_metadata()
{
    let path = std::env::var("COLIBRI_TRUST_FLAGS_VECTORS").unwrap_or_else(|_| {
        format!(
            "{}/../fixtures/trust-flags-core.json",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    let data: Value = serde_json::from_str(
        &std::fs::read_to_string(path)
            .expect("original Core SetTrustLineFlags oracle required; no skip"),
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
    assert_eq!(data["casesPerProtocol"], 112);
    let expected: std::collections::BTreeSet<_> = data["caseNames"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x.as_str().unwrap())
        .collect();
    assert_eq!(expected.len(), 112);
    for name in [
        "auth-0-to-0-revocable-false-clawback-false",
        "auth-0-to-1-revocable-false-clawback-false",
        "auth-0-to-2-revocable-false-clawback-false",
        "auth-1-to-0-revocable-false-clawback-false",
        "auth-1-to-1-revocable-false-clawback-false",
        "auth-1-to-2-revocable-false-clawback-false",
        "auth-2-to-0-revocable-false-clawback-false",
        "auth-2-to-1-revocable-false-clawback-false",
        "auth-2-to-2-revocable-false-clawback-false",
        "auth-0-to-0-revocable-false-clawback-true",
        "auth-0-to-1-revocable-false-clawback-true",
        "auth-0-to-2-revocable-false-clawback-true",
        "auth-1-to-0-revocable-false-clawback-true",
        "auth-1-to-1-revocable-false-clawback-true",
        "auth-1-to-2-revocable-false-clawback-true",
        "auth-2-to-0-revocable-false-clawback-true",
        "auth-2-to-1-revocable-false-clawback-true",
        "auth-2-to-2-revocable-false-clawback-true",
        "auth-0-to-0-revocable-true-clawback-false",
        "auth-0-to-1-revocable-true-clawback-false",
        "auth-0-to-2-revocable-true-clawback-false",
        "auth-1-to-0-revocable-true-clawback-false",
        "auth-1-to-1-revocable-true-clawback-false",
        "auth-1-to-2-revocable-true-clawback-false",
        "auth-2-to-0-revocable-true-clawback-false",
        "auth-2-to-1-revocable-true-clawback-false",
        "auth-2-to-2-revocable-true-clawback-false",
        "auth-0-to-0-revocable-true-clawback-true",
        "auth-0-to-1-revocable-true-clawback-true",
        "auth-0-to-2-revocable-true-clawback-true",
        "auth-1-to-0-revocable-true-clawback-true",
        "auth-1-to-1-revocable-true-clawback-true",
        "auth-1-to-2-revocable-true-clawback-true",
        "auth-2-to-0-revocable-true-clawback-true",
        "auth-2-to-1-revocable-true-clawback-true",
        "auth-2-to-2-revocable-true-clawback-true",
        "clear-clawback-auth-0-revocable-false",
        "clear-clawback-auth-0-revocable-true",
        "clear-clawback-auth-1-revocable-false",
        "clear-clawback-auth-1-revocable-true",
        "clear-clawback-auth-2-revocable-false",
        "clear-clawback-auth-2-revocable-true",
        "missing-line",
        "missing-trustor",
        "cant-revoke-before-missing-line",
        "clear-absent-auth-still-cant-revoke",
        "resulting-both-auth-flags",
        "resulting-both-auth-flags-without-revocable",
        "malformed-native",
        "malformed-wrong-issuer",
        "malformed-self",
        "malformed-code4",
        "malformed-code12",
        "malformed-overlap",
        "malformed-unknown-set",
        "malformed-unknown-clear",
        "malformed-both-set",
        "malformed-clawback-set",
        "offers-buy-sponsored-false",
        "offers-buy-sponsored-true",
        "offers-sell-sponsored-false",
        "offers-sell-sponsored-true",
        "offers-both-sponsored-false",
        "offers-both-sponsored-true",
        "maintain-keeps-offers",
        "pool-native-sponsored-false-zero-false",
        "pool-native-sponsored-false-zero-true",
        "pool-native-sponsored-true-zero-false",
        "pool-native-sponsored-true-zero-true",
        "pool-credit-sponsored-false-zero-false",
        "pool-credit-sponsored-false-zero-true",
        "pool-credit-sponsored-true-zero-false",
        "pool-credit-sponsored-true-zero-true",
        "pool-own-sponsored-false-zero-false",
        "pool-own-sponsored-false-zero-true",
        "pool-own-sponsored-true-zero-false",
        "pool-own-sponsored-true-zero-true",
        "pool-native-shared-rounding",
        "pool-credit-shared-rounding",
        "pool-own-shared-rounding",
        "maintain-keeps-pool",
        "pool-two-native-key-order",
        "pool-offers-removed-before-redemption",
        "pool-old-backer-underfunded-false",
        "pool-new-backer-false-available-4999999",
        "pool-new-backer-false-available-5000000",
        "pool-new-backer-false-available-9999999",
        "pool-new-backer-false-available-10000000",
        "pool-new-backer-false-available-10000001",
        "pool-old-backer-underfunded-true",
        "pool-new-backer-true-available-4999999",
        "pool-new-backer-true-available-5000000",
        "pool-new-backer-true-available-9999999",
        "pool-new-backer-true-available-10000000",
        "pool-new-backer-true-available-10000001",
        "pool-redemption-fee-owner",
        "offer-cleanup-fee-owner",
        "pool-redemption-fee-issuer",
        "offer-cleanup-fee-issuer",
        "pool-redemption-fee-sponsor",
        "offer-cleanup-fee-sponsor",
        "pool-redemption-fee-new",
        "offer-cleanup-fee-new",
        "issuer-low-threshold-one",
        "issuer-low-threshold-two-valid",
        "issuer-low-threshold-two-refused",
        "proof-unsigned",
        "proof-wrong",
        "proof-unused",
        "later-op-rolls-back-offers",
        "later-op-rolls-back-pools-claims-and-events",
        "muxed-source-and-payer",
    ] {
        assert!(expected.contains(name), "required original variant {name}");
    }
    let rows = data["cases"].as_array().unwrap();
    assert_eq!(rows.len(), 224);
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
