//! Real Core external-sponsored signer removal and pure native history replay.
use super::signer_lifecycle::{bytes, original_world};
use super::*;

fn captured() -> Value {
    let path = format!(
        "{}/../fixtures/soroban-sponsored-preauth-core-native.json",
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
#[test]
fn original_core_external_sponsored_preauth_removes_exact_owner_sponsor_obligations_on_success_and_body_failure(
) {
    super::signer_lifecycle::assert_preauth_application(&captured(), 8);
}

#[test]
fn external_sponsor_history_requires_exact_contexts_counters_and_all_native_phases() {
    let data = captured();
    let mut seen = BTreeSet::new();
    for row in data["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["protocol"] == PROFILE.1)
    {
        assert!(seen.insert(row["name"].as_str().unwrap()));
        let mut world = original_world(&data, row);
        let original = bytes(&row["envelopeXdr"]);
        let TransactionEnvelope::TxFeeBump(wrapper) = read(&original).unwrap() else {
            panic!("wrapper")
        };
        let FeeBumpTransactionInnerTx::Tx(inner) = &wrapper.tx.inner_tx;
        let source = source_account(&inner.tx);
        let payer = accounts::from_muxed(&wrapper.tx.fee_source);
        let actor = effective_operation_source(&inner.tx);
        let roles = BTreeSet::from([source.clone(), payer.clone(), actor.clone()]);
        let context = |id: &AccountId| {
            world.entries[&xdr(&LedgerKey::Account(LedgerKeyAccount {
                account_id: id.clone(),
            }))
            .unwrap()]
                .0
                .clone()
        };
        let role_contexts = [context(&source), context(&payer), context(&actor)];
        let sponsor = row["accountsBefore"]
            .as_array()
            .unwrap()
            .iter()
            .map(bytes)
            .find(|v| {
                let entry: LedgerEntry = read(v).unwrap();
                let LedgerEntryData::Account(a) = entry.data else {
                    panic!("account")
                };
                !roles.contains(&a.account_id)
            })
            .unwrap();
        let reply = super::super::apply(&mut world, &original, None).unwrap();
        assert_eq!(reply.0["signerCleanup"], 1);
        let changes = LedgerEntryChanges(
            reply.0["txChangesBefore"]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|c| {
                    [
                        LedgerEntryChange::State(
                            read::<LedgerEntry>(&reply.1[index(c, "before").unwrap()]).unwrap(),
                        ),
                        LedgerEntryChange::Updated(
                            read::<LedgerEntry>(&reply.1[index(c, "after").unwrap()]).unwrap(),
                        ),
                    ]
                })
                .collect::<Vec<_>>()
                .try_into()
                .unwrap(),
        );
        let request = json!({"op":"verify_signer_cleanup","version":2,"ledger":world.config.sequence,"timestamp":world.config.timestamp});
        let input = vec![
            original,
            xdr(&changes).unwrap(),
            role_contexts[0].clone(),
            role_contexts[1].clone(),
            role_contexts[2].clone(),
            sponsor.clone(),
        ];
        let before = snapshot(&world);
        let check =
            |req: &Value, b: &[Vec<u8>]| super::super::verify_signer_cleanup(&world, req, b);
        let proof = check(&request, &input).unwrap();
        assert_eq!(proof.0["verified"], true);
        assert_eq!(proof.0["proof"], "preapply-accounts-v2");
        assert!(check(&request, &input[..5]).is_err());
        let mut duplicate = input.clone();
        duplicate.push(sponsor.clone());
        assert!(check(&request, &duplicate).is_err());
        let mut wrong = input.clone();
        wrong[5] = role_contexts[0].clone();
        assert!(check(&request, &wrong).is_err());
        let mut altered = input.clone();
        let mut entry: LedgerEntry = read(&sponsor).unwrap();
        let LedgerEntryData::Account(a) = &mut entry.data else {
            panic!("account")
        };
        let AccountEntryExt::V1(v1) = &mut a.ext else {
            panic!("v1")
        };
        let AccountEntryExtensionV1Ext::V2(v2) = &mut v1.ext else {
            panic!("v2")
        };
        v2.num_sponsoring += 1;
        altered[5] = xdr(&entry).unwrap();
        assert_eq!(check(&request, &altered).unwrap().0["verified"], false);
        let sponsor_entry: LedgerEntry = read(&sponsor).unwrap();
        let sponsor_key = sponsor_entry.to_key();
        for variant in 0..3 {
            let mut list = changes.0.to_vec();
            if variant == 0 {
                list.retain(|c| match c {
                    LedgerEntryChange::State(e) | LedgerEntryChange::Updated(e) => {
                        e.to_key() != sponsor_key
                    }
                    _ => true,
                });
            } else if variant == 1 {
                list.extend(list[list.len() - 2..].to_vec());
            } else {
                let changed = list
                    .iter_mut()
                    .find(|c| matches!(c,LedgerEntryChange::Updated(e)if e.to_key()==sponsor_key))
                    .unwrap();
                let LedgerEntryChange::Updated(e) = changed else {
                    panic!("updated")
                };
                let LedgerEntryData::Account(a) = &mut e.data else {
                    panic!("account")
                };
                let AccountEntryExt::V1(v1) = &mut a.ext else {
                    panic!("v1")
                };
                let AccountEntryExtensionV1Ext::V2(v2) = &mut v1.ext else {
                    panic!("v2")
                };
                v2.num_sponsoring += 1;
            }
            let mut forged = input.clone();
            forged[1] = xdr(&LedgerEntryChanges(list.try_into().unwrap())).unwrap();
            assert_eq!(check(&request, &forged).unwrap().0["verified"], false);
        }
        let mut clock = request.clone();
        clock["timestamp"] = json!((decimal_u64(&world.config.timestamp).unwrap() + 1).to_string());
        assert_eq!(check(&clock, &input).unwrap().0["verified"], false);
        let mut legacy = request.clone();
        legacy["version"] = json!(1);
        assert!(check(&legacy, &input).is_err());
        assert_eq!(
            snapshot(&world),
            before,
            "pure sponsor verification cannot mutate state"
        );
    }
    assert_eq!(seen.len(), 8);
}
#[test]
fn missing_external_sponsor_or_inconsistent_sponsoring_counter_never_partially_debits_or_consumes()
{
    let data = captured();
    let row = data["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| {
            r["protocol"] == PROFILE.1
                && r["definition"]["role"] == "same"
                && r["definition"]["failure"] == false
        })
        .unwrap();
    let original = bytes(&row["envelopeXdr"]);
    let TransactionEnvelope::TxFeeBump(wrapper) = read(&original).unwrap() else {
        panic!("wrapper")
    };
    let FeeBumpTransactionInnerTx::Tx(inner) = &wrapper.tx.inner_tx;
    let owner = source_account(&inner.tx);
    let sponsor = row["accountsBefore"]
        .as_array()
        .unwrap()
        .iter()
        .map(bytes)
        .find(|v| {
            let e: LedgerEntry = read(v).unwrap();
            let LedgerEntryData::Account(a) = e.data else {
                panic!("account")
            };
            a.account_id != owner
        })
        .unwrap();
    let mut entry: LedgerEntry = read(&sponsor).unwrap();
    let key = xdr(&entry.to_key()).unwrap();
    let LedgerEntryData::Account(a) = &mut entry.data else {
        panic!("account")
    };
    let AccountEntryExt::V1(v1) = &mut a.ext else {
        panic!("v1")
    };
    let AccountEntryExtensionV1Ext::V2(v2) = &mut v1.ext else {
        panic!("v2")
    };
    v2.num_sponsoring = 0;
    for missing in [false, true] {
        let mut world = original_world(&data, row);
        if missing {
            world.entries.remove(&key);
        } else {
            world
                .entries
                .insert(key.clone(), (xdr(&entry).unwrap(), None));
        }
        let before = snapshot(&world);
        assert!(super::super::apply(&mut world, &original, None).is_err());
        assert_eq!(snapshot(&world), before);
    }
}
