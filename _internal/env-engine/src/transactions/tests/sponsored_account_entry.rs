//! Actual Core account-entry sponsorship through Soroban settlement.
use super::signer_lifecycle::{bytes, original_world};
use super::*;

fn captured() -> Value {
    let path = format!(
        "{}/../fixtures/soroban-sponsored-account-entry-core-native.json",
        env!("CARGO_MANIFEST_DIR")
    );
    let data: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    assert_eq!(
        data["coreBinarySha256"],
        "1555378719cc9688a781fd40a749b027a6d3a0316a7bbd2cbe9aa74a80c91ab0"
    );
    assert_eq!(data["cases"].as_array().unwrap().len(), 16);
    data
}
fn owner(row: &Value) -> LedgerEntry {
    row["accountsBefore"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| read::<LedgerEntry>(&bytes(v)).unwrap())
        .find(|entry| matches!(&entry.ext, LedgerEntryExt::V1(v1) if v1.sponsoring_id.0.is_some()))
        .unwrap()
}
#[test]
fn actual_core_sponsored_entries_preserve_all_role_accounts_reserve_units_fees_and_failure_rollback(
) {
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
        assert_eq!(
            super::super::validate(&mut world, &input, None).unwrap().0["accepted"],
            true,
            "{name}"
        );
        assert_eq!(snapshot(&world), before, "pure validation {name}");
        let reply = super::super::apply(&mut world, &input, None).unwrap();
        assert_eq!(reply.0["phase"], "applied");
        assert_eq!(
            reply.0["success"],
            !row["definition"]["failure"].as_bool().unwrap()
        );
        assert_eq!(
            xdr(&result(&reply)).unwrap(),
            bytes(&row["resultXdr"]),
            "exact Core nested result/fee {name}"
        );
        for value in row["accountsAfter"].as_array().unwrap() {
            let encoded = bytes(value);
            let entry: LedgerEntry = read(&encoded).unwrap();
            assert_eq!(
                world.entries[&xdr(&entry.to_key()).unwrap()].0,
                encoded,
                "all account/entry/clock/sponsorship fields {name}"
            );
        }
        for key in row["storageKeys"].as_array().unwrap() {
            assert!(
                !world.entries.contains_key(&bytes(key)),
                "operation rollback {name}"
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
    assert_eq!(seen.len(), 8);
}
#[test]
fn malformed_entry_sponsors_and_missing_or_excess_reserve_units_fail_without_debit_or_mutation() {
    let data = captured();
    for row in data["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["protocol"] == PROFILE.1)
    {
        for variant in 0..4 {
            let mut world = original_world(&data, row);
            let mut entry = owner(row);
            let key = xdr(&entry.to_key()).unwrap();
            let LedgerEntryData::Account(account) = &mut entry.data else {
                panic!("owner")
            };
            match variant {
                0 => {
                    let LedgerEntryExt::V1(v1) = &mut entry.ext else {
                        panic!("sponsorship")
                    };
                    v1.sponsoring_id = SponsorshipDescriptor(Some(account.account_id.clone()));
                }
                1 => {
                    account.ext = AccountEntryExt::V0;
                }
                2 => {
                    accounts::prepare_v2(account).unwrap().num_sponsored = 1;
                }
                3 => {
                    accounts::prepare_v2(account).unwrap().num_sponsored =
                        3 + account.num_sub_entries;
                }
                _ => unreachable!(),
            }
            assert!(super::super::authorization::supported_account(&entry)
                .unwrap_err()
                .starts_with("UNSUPPORTED_TRANSACTION:"));
            world.entries.insert(key, (xdr(&entry).unwrap(), None));
            let before = snapshot(&world);
            let error =
                super::super::apply(&mut world, &bytes(&row["envelopeXdr"]), None).unwrap_err();
            assert_eq!(snapshot(&world), before);
            if variant == 3 {
                // An impossible reserve count may fail canonical affordability
                // before the extension guard. Both native checks stay enabled;
                // no other malformed variant permits an accounting diagnostic.
                assert!(
                    error == "unexpected account state"
                        || error.starts_with("UNSUPPORTED_TRANSACTION:"),
                    "{variant}: {error}"
                );
            } else {
                assert!(
                    error.starts_with("UNSUPPORTED_TRANSACTION:"),
                    "{variant}: {error}"
                );
            }
        }
    }
}
#[test]
fn unchanged_sponsors_need_no_fabricated_capture_and_revoked_promoted_extensions_stay_valid() {
    let data = captured();
    for row in data["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["protocol"] == PROFILE.1)
    {
        for revoked in [false, true] {
            let mut world = original_world(&data, row);
            let mut entry = owner(row);
            let key = xdr(&entry.to_key()).unwrap();
            let LedgerEntryExt::V1(v1) = &mut entry.ext else {
                panic!("sponsor")
            };
            let sponsor = v1.sponsoring_id.0.clone().unwrap();
            let sponsor_key = xdr(&LedgerKey::Account(LedgerKeyAccount {
                account_id: sponsor,
            }))
            .unwrap();
            if revoked {
                v1.sponsoring_id = SponsorshipDescriptor(None);
                let LedgerEntryData::Account(account) = &mut entry.data else {
                    panic!("owner")
                };
                accounts::prepare_v2(account).unwrap().num_sponsored = 0;
                let mut external: LedgerEntry = read(&world.entries[&sponsor_key].0).unwrap();
                let LedgerEntryData::Account(account) = &mut external.data else {
                    panic!("sponsor")
                };
                accounts::prepare_v2(account).unwrap().num_sponsoring = 0;
                world
                    .entries
                    .insert(sponsor_key.clone(), (xdr(&external).unwrap(), None));
                world
                    .entries
                    .insert(key.clone(), (xdr(&entry).unwrap(), None));
            } else {
                world.entries.remove(&sponsor_key);
            }
            let before = snapshot(&world);
            let input = bytes(&row["envelopeXdr"]);
            assert_eq!(
                super::super::validate(&mut world, &input, None).unwrap().0["accepted"],
                true
            );
            assert_eq!(snapshot(&world), before);
            let reply = super::super::apply(&mut world, &input, None).unwrap();
            assert_eq!(reply.0["phase"], "applied");
            assert_eq!(xdr(&result(&reply)).unwrap(), bytes(&row["resultXdr"]));
            let after: LedgerEntry = read(&world.entries[&key].0).unwrap();
            assert_eq!(after.ext, entry.ext);
            let LedgerEntryData::Account(account) = &after.data else {
                panic!("owner")
            };
            assert_eq!(
                accounting::sponsorship(account).1,
                if revoked { 0 } else { 2 }
            );
            if !revoked {
                assert!(
                    !world.entries.contains_key(&sponsor_key),
                    "partial capture must not create unrelated sponsor entries"
                );
            }
        }
    }
}
