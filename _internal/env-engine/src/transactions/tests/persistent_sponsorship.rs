//! Actual Core persistent signer sponsorship state during Soroban settlement.
use super::signer_lifecycle::{bytes, original_world};
use super::*;
fn captured() -> Value {
    let path = format!(
        "{}/../fixtures/soroban-persistent-sponsorship-core-native.json",
        env!("CARGO_MANIFEST_DIR")
    );
    let data: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    assert_eq!(
        data["coreBinarySha256"],
        "1555378719cc9688a781fd40a749b027a6d3a0316a7bbd2cbe9aa74a80c91ab0"
    );
    assert_eq!(data["cases"].as_array().unwrap().len(), 8);
    data
}
#[test]
fn actual_core_persistent_sponsorship_settlement_preserves_all_accounts_counters_and_signer_slots()
{
    let data = captured();
    let mut seen = BTreeSet::new();
    for row in data["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["protocol"] == PROFILE.1)
    {
        let name = row["name"].as_str().unwrap();
        assert!(seen.insert(name));
        let mut world = original_world(&data, row);
        let input = bytes(&row["envelopeXdr"]);
        let before = snapshot(&world);
        let admission = super::super::validate(&mut world, &input, None).unwrap();
        assert_eq!(admission.0["accepted"], true, "{name}");
        assert_eq!(snapshot(&world), before);
        let reply = super::super::apply(&mut world, &input, None).unwrap();
        assert_eq!(reply.0["phase"], "applied");
        assert_eq!(
            reply.0["success"],
            !row["definition"]["failure"].as_bool().unwrap()
        );
        assert_eq!(
            xdr(&result(&reply)).unwrap(),
            bytes(&row["resultXdr"]),
            "exact Core fee/result {name}"
        );
        for value in row["accountsAfter"].as_array().unwrap() {
            let encoded = bytes(value);
            let entry: LedgerEntry = read(&encoded).unwrap();
            assert_eq!(
                world.entries[&xdr(&entry.to_key()).unwrap()].0,
                encoded,
                "full source/sponsor/owner state {name}"
            );
        }
        if row["definition"]["failure"] == true {
            assert_eq!(reply.0["events"], json!([]));
            assert_eq!(reply.0["changes"], json!([]));
        }
        let after = snapshot(&world);
        let replay = super::super::apply(&mut world, &input, None).unwrap();
        assert_eq!(replay.0["phase"], "rejected");
        assert_eq!(result(&replay).fee_charged, 0);
        assert_eq!(snapshot(&world), after);
    }
    assert_eq!(seen.len(), 4);
}
#[test]
fn invalid_sponsorship_bounds_are_atomic_and_unmatched_preauth_keeps_its_sponsor() {
    let data = captured();
    let row = data["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["protocol"] == PROFILE.1 && r["definition"]["rich"] == "sponsored-signer")
        .unwrap();
    for variant in 0..3 {
        let mut world = original_world(&data, row);
        let input = bytes(&row["envelopeXdr"]);
        let TransactionEnvelope::Tx(envelope): TransactionEnvelope = read(&input).unwrap() else {
            panic!("ordinary witness")
        };
        let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
            account_id: accounts::from_muxed(&envelope.tx.source_account),
        }))
        .unwrap();
        let mut entry: LedgerEntry = read(&world.entries[&key].0).unwrap();
        let LedgerEntryData::Account(account) = &mut entry.data else {
            panic!("account")
        };
        if variant == 0 {
            let mut signers = account.signers.to_vec();
            signers[0].key = SignerKey::PreAuthTx(Uint256([42; 32]));
            account.signers = signers.try_into().unwrap();
        }
        let AccountEntryExt::V1(v1) = &mut account.ext else {
            panic!("v1")
        };
        if variant == 1 {
            v1.liabilities.buying = -1;
        } else if variant == 2 {
            let AccountEntryExtensionV1Ext::V2(v2) = &mut v1.ext else {
                panic!("v2")
            };
            v2.signer_sponsoring_i_ds = VecM::default();
        }
        world
            .entries
            .insert(key.clone(), (xdr(&entry).unwrap(), None));
        let before = snapshot(&world);
        if variant == 0 {
            assert_eq!(
                super::super::validate(&mut world, &input, None).unwrap().0["accepted"],
                true
            );
            assert_eq!(snapshot(&world), before);
            let reply = super::super::apply(&mut world, &input, None).unwrap();
            assert_eq!(reply.0["phase"], "applied");
            assert_eq!(xdr(&result(&reply)).unwrap(), bytes(&row["resultXdr"]));
            let next: LedgerEntry = read(&world.entries[&key].0).unwrap();
            let LedgerEntryData::Account(next) = next.data else {
                panic!("account")
            };
            assert_eq!(next.signers[0].key, SignerKey::PreAuthTx(Uint256([42; 32])));
            let LedgerEntryData::Account(original) = entry.data else {
                panic!("account")
            };
            let AccountEntryExt::V1(v1) = next.ext else {
                panic!("v1")
            };
            let AccountEntryExt::V1(old) = original.ext else {
                panic!("v1")
            };
            let AccountEntryExtensionV1Ext::V2(v2) = v1.ext else {
                panic!("v2")
            };
            let AccountEntryExtensionV1Ext::V2(previous) = old.ext else {
                panic!("v2")
            };
            assert_eq!(v2.num_sponsored, previous.num_sponsored);
            assert_eq!(v2.signer_sponsoring_i_ds, previous.signer_sponsoring_i_ds);
        } else {
            assert!(super::super::validate(&mut world, &input, None)
                .unwrap_err()
                .contains("UNSUPPORTED_TRANSACTION"));
            assert!(super::super::apply(&mut world, &input, None)
                .unwrap_err()
                .contains("UNSUPPORTED_TRANSACTION"));
            assert_eq!(snapshot(&world), before);
        }
    }
}
