//! Actual offer-created Core account liabilities during Soroban settlement.
use super::signer_lifecycle::{bytes, original_world};
use super::*;

fn captured() -> Value {
    let path = format!(
        "{}/../fixtures/soroban-persistent-liabilities-core-native.json",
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
fn original_core_buying_and_selling_liabilities_preserve_settlement_accounts_and_rollback() {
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
            true
        );
        assert_eq!(snapshot(&world), before);
        let reply = super::super::apply(&mut world, &input, None).unwrap();
        assert_eq!(reply.0["phase"], "applied", "{name}");
        assert_eq!(
            reply.0["success"],
            !row["definition"]["failure"].as_bool().unwrap()
        );
        assert_eq!(
            xdr(&result(&reply)).unwrap(),
            bytes(&row["resultXdr"]),
            "Core result/fee {name}"
        );
        for value in row["accountsAfter"].as_array().unwrap() {
            let encoded = bytes(value);
            let entry: LedgerEntry = read(&encoded).unwrap();
            assert_eq!(
                world.entries[&xdr(&entry.to_key()).unwrap()].0,
                encoded,
                "full Core account/liability state {name}"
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
fn native_available_balance_retains_selling_liabilities_under_strict_and_bypass_policies() {
    // Controlled funding boundaries on real captured liability-bearing accounts.
    // Canonical application outcomes above remain the unmodified Core witnesses.
    let data = captured();
    for kind in ["buying", "selling"] {
        let row = data["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| {
                r["protocol"] == PROFILE.1
                    && r["definition"]["liability"] == kind
                    && r["definition"]["failure"] == false
            })
            .unwrap();
        let input = bytes(&row["envelopeXdr"]);
        let TransactionEnvelope::Tx(envelope): TransactionEnvelope = read(&input).unwrap() else {
            panic!("ordinary")
        };
        let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
            account_id: accounts::from_muxed(&envelope.tx.source_account),
        }))
        .unwrap();
        for policy in [EnvelopeAuthPolicy::Enforce, EnvelopeAuthPolicy::Bypass] {
            for delta in [-1, 0] {
                let mut world = original_world(&data, row);
                world.config.envelope_auth = policy;
                let mut entry: LedgerEntry = read(&world.entries[&key].0).unwrap();
                let LedgerEntryData::Account(account) = &mut entry.data else {
                    panic!("account")
                };
                let AccountEntryExt::V1(v1) = &account.ext else {
                    panic!("liabilities")
                };
                let expected_liabilities = (v1.liabilities.buying, v1.liabilities.selling);
                let full_fee = i64::from(envelope.tx.fee);
                account.balance =
                    accounting::minimum_balance(account, info(&world.config).unwrap().base_reserve)
                        .unwrap()
                        + expected_liabilities.1
                        + full_fee
                        + delta;
                let original_balance = account.balance;
                assert_eq!(
                    accounting::available_balance(
                        &entry,
                        info(&world.config).unwrap().base_reserve
                    )
                    .unwrap(),
                    full_fee + delta
                );
                world
                    .entries
                    .insert(key.clone(), (xdr(&entry).unwrap(), None));
                let before = snapshot(&world);
                assert_eq!(
                    super::super::validate(&mut world, &input, None).unwrap().0["accepted"],
                    delta == 0
                );
                assert_eq!(snapshot(&world), before);
                let reply = super::super::apply(&mut world, &input, None).unwrap();
                if delta < 0 {
                    assert_eq!(reply.0["phase"], "rejected");
                    assert!(matches!(
                        result(&reply).result,
                        TransactionResultResult::TxInsufficientBalance
                    ));
                    assert_eq!(result(&reply).fee_charged, 0);
                    assert_eq!(snapshot(&world), before);
                } else {
                    assert_eq!(reply.0["phase"], "applied");
                    let after: LedgerEntry = read(&world.entries[&key].0).unwrap();
                    assert_eq!(
                        accounting::liabilities(&after.data).unwrap(),
                        expected_liabilities
                    );
                    let LedgerEntryData::Account(account) = after.data else {
                        panic!("account")
                    };
                    assert_eq!(
                        account.balance,
                        original_balance - result(&reply).fee_charged
                    );
                }
            }
        }
    }
}

#[test]
fn negative_liabilities_remain_atomic_and_unmatched_preauth_is_not_consumed() {
    let data = captured();
    let row = data["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["protocol"] == PROFILE.1 && r["definition"]["liability"] == "buying")
        .unwrap();
    let input = bytes(&row["envelopeXdr"]);
    let TransactionEnvelope::Tx(envelope): TransactionEnvelope = read(&input).unwrap() else {
        panic!("ordinary")
    };
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: accounts::from_muxed(&envelope.tx.source_account),
    }))
    .unwrap();
    for variant in 0..3 {
        let mut world = original_world(&data, row);
        let mut entry: LedgerEntry = read(&world.entries[&key].0).unwrap();
        let LedgerEntryData::Account(account) = &mut entry.data else {
            panic!("account")
        };
        let AccountEntryExt::V1(v1) = &mut account.ext else {
            panic!("v1")
        };
        if variant == 0 {
            v1.liabilities.buying = -1;
        } else if variant == 1 {
            v1.liabilities.selling = -1;
        } else {
            account.signers = vec![Signer {
                key: SignerKey::PreAuthTx(Uint256([42; 32])),
                weight: 1,
            }]
            .try_into()
            .unwrap();
            account.num_sub_entries += 1;
        }
        world
            .entries
            .insert(key.clone(), (xdr(&entry).unwrap(), None));
        let before = snapshot(&world);
        if variant < 2 {
            assert!(super::super::validate(&mut world, &input, None)
                .unwrap_err()
                .contains("UNSUPPORTED_TRANSACTION"));
            assert!(super::super::apply(&mut world, &input, None)
                .unwrap_err()
                .contains("UNSUPPORTED_TRANSACTION"));
            assert_eq!(snapshot(&world), before);
        } else {
            // An unrelated preauth key is not consumed by a master-signed tx.
            assert_eq!(
                super::super::validate(&mut world, &input, None).unwrap().0["accepted"],
                true
            );
            assert_eq!(snapshot(&world), before);
            let reply = super::super::apply(&mut world, &input, None).unwrap();
            assert_eq!(reply.0["phase"], "applied");
            assert_eq!(xdr(&result(&reply)).unwrap(), bytes(&row["resultXdr"]));
            let entry: LedgerEntry = read(&world.entries[&key].0).unwrap();
            let LedgerEntryData::Account(account) = entry.data else {
                panic!("account")
            };
            assert_eq!(account.signers.len(), 1);
            assert_eq!(
                account.signers[0].key,
                SignerKey::PreAuthTx(Uint256([42; 32]))
            );
            assert_eq!(account.num_sub_entries, 3);
            let AccountEntryExt::V1(v1) = account.ext else {
                panic!("liabilities")
            };
            assert_eq!(v1.liabilities.buying, 500);
            assert_eq!(v1.liabilities.selling, 0);
        }
    }
}

fn captured_preauth() -> Value {
    let path = format!(
        "{}/../fixtures/soroban-liability-preauth-core-native.json",
        env!("CARGO_MANIFEST_DIR")
    );
    let data: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    assert_eq!(
        data["coreBinarySha256"],
        "1555378719cc9688a781fd40a749b027a6d3a0316a7bbd2cbe9aa74a80c91ab0"
    );
    assert_eq!(data["cases"].as_array().unwrap().len(), 32);
    data
}
#[test]
fn original_core_liability_preauth_roles_preserve_cleanup_fees_reserves_and_failure_rollback() {
    super::signer_lifecycle::assert_preauth_application(&captured_preauth(), 16);
}
#[test]
fn liability_preauth_history_proofs_reject_forged_missing_extra_clock_and_context_without_mutation()
{
    super::signer_lifecycle::assert_preauth_cleanup_proof(&captured_preauth(), 16);
}
