//! Core-backed role-only cleanup proof capacity, with legacy formats unchanged.
use super::signer_lifecycle::{bytes, original_world};
use super::*;
fn captured() -> Value {
    let path = format!(
        "{}/../fixtures/soroban-sponsor-role-aliases-core-native.json",
        env!("CARGO_MANIFEST_DIR")
    );
    let data: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    assert_eq!(data["cases"].as_array().unwrap().len(), 16);
    assert_eq!(
        data["coreBinarySha256"],
        "1555378719cc9688a781fd40a749b027a6d3a0316a7bbd2cbe9aa74a80c91ab0"
    );
    data
}
#[test]
fn role_sponsor_live_application_matches_all_core_accounts_results_phases_and_rollback() {
    super::signer_lifecycle::assert_preauth_application(&captured(), 8);
}
#[test]
fn bounded_role_only_v3_replays_core_history_and_rejects_downgrade_forged_contexts_and_changes() {
    let data = captured();
    let mut seen = BTreeSet::new();
    let mut extended = 0;
    for row in data["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["protocol"] == PROFILE.1)
    {
        let name = row["name"].as_str().unwrap();
        assert!(seen.insert(name));
        let mut world = original_world(&data, row);
        let original = bytes(&row["envelopeXdr"]);
        let TransactionEnvelope::TxFeeBump(outer) = read(&original).unwrap() else {
            panic!("wrapper")
        };
        let FeeBumpTransactionInnerTx::Tx(inner) = &outer.tx.inner_tx;
        let source = source_account(&inner.tx);
        let payer = accounts::from_muxed(&outer.tx.fee_source);
        let actor = effective_operation_source(&inner.tx);
        let context = |id: &AccountId| {
            world.entries[&xdr(&LedgerKey::Account(LedgerKeyAccount {
                account_id: id.clone(),
            }))
            .unwrap()]
                .0
                .clone()
        };
        let contexts = [context(&source), context(&payer), context(&actor)];
        let reply = super::super::apply(&mut world, &original, None).unwrap();
        assert_eq!(reply.0["signerCleanup"], 1);
        let list: Vec<_> = reply.0["txChangesBefore"]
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
            .collect();
        let long = row["definition"]["role"] == "actor"
            && row["definition"]["signerSponsorRole"] == "outer";
        assert_eq!(
            list.len(),
            if long { 10 } else { 8 },
            "Core role topology {name}"
        );
        let version = if long { 3 } else { 1 };
        let request = json!({"op":"verify_signer_cleanup","version":version,"ledger":world.config.sequence,"timestamp":world.config.timestamp});
        let input = vec![
            original,
            xdr(&LedgerEntryChanges(list.clone().try_into().unwrap())).unwrap(),
            contexts[0].clone(),
            contexts[1].clone(),
            contexts[2].clone(),
        ];
        let before = snapshot(&world);
        let check =
            |req: &Value, b: &[Vec<u8>]| super::super::verify_signer_cleanup(&world, req, b);
        let proof = check(&request, &input).unwrap();
        assert_eq!(proof.0["verified"], true, "{name}");
        assert_eq!(proof.0["proof"], format!("preapply-accounts-v{version}"));
        let mut v3 = request.clone();
        v3["version"] = json!(3);
        if !long {
            assert_eq!(check(&v3, &input).unwrap().0["verified"], false);
            continue;
        }
        extended += 1;
        let mut legacy = request.clone();
        legacy["version"] = json!(1);
        assert_eq!(
            check(&legacy, &input).unwrap().0["verified"],
            false,
            "legacy bound remains closed"
        );
        let mut external = request.clone();
        external["version"] = json!(2);
        assert!(check(&external, &input).is_err());
        let mut extra = input.clone();
        extra.push(contexts[0].clone());
        assert!(check(&request, &extra).is_err());
        let mut swapped = input.clone();
        swapped.swap(2, 3);
        assert!(check(&request, &swapped).is_err());
        let mut missing_actor = input.clone();
        missing_actor[4].clear();
        assert!(check(&request, &missing_actor).is_err());
        let mut undeclared = input.clone();
        let mut entry: LedgerEntry = read(&contexts[2]).unwrap();
        let LedgerEntryData::Account(account) = &mut entry.data else {
            panic!("actor")
        };
        let v2 = accounts::prepare_v2(account).unwrap();
        let mut slots = v2.signer_sponsoring_i_ds.to_vec();
        slots[0] = SponsorshipDescriptor(None);
        v2.signer_sponsoring_i_ds = slots.try_into().unwrap();
        undeclared[4] = xdr(&entry).unwrap();
        assert!(
            check(&request, &undeclared).is_err(),
            "Rust derives actual role sponsorship"
        );
        let mut wrong_payer = input.clone();
        let mut entry: LedgerEntry = read(&contexts[1]).unwrap();
        let LedgerEntryData::Account(account) = &mut entry.data else {
            panic!("payer")
        };
        accounts::prepare_v2(account).unwrap().num_sponsoring += 1;
        wrong_payer[3] = xdr(&entry).unwrap();
        assert_eq!(check(&request, &wrong_payer).unwrap().0["verified"], false);
        for shape in [0, 1, 2, 3] {
            let mut forged = list.clone();
            match shape {
                0 => {
                    forged.truncate(8);
                }
                1 => {
                    forged.push(forged[0].clone());
                }
                2 => {
                    forged.extend_from_slice(&list[..4]);
                }
                _ => {
                    let LedgerEntryChange::Updated(entry) = &mut forged[1] else {
                        panic!("reserved")
                    };
                    let LedgerEntryData::Account(account) = &mut entry.data else {
                        panic!("payer")
                    };
                    account.balance += 1;
                }
            }
            let mut changed = input.clone();
            changed[1] = xdr(&LedgerEntryChanges(forged.try_into().unwrap())).unwrap();
            assert_eq!(
                check(&request, &changed).unwrap().0["verified"],
                false,
                "forged shape/counter {shape}"
            );
        }
        let mut clock = request.clone();
        clock["timestamp"] = json!((decimal_u64(&world.config.timestamp).unwrap() + 1).to_string());
        assert_eq!(check(&clock, &input).unwrap().0["verified"], false);
        assert_eq!(
            snapshot(&world),
            before,
            "all positive/negative proofs are pure {name}"
        );
    }
    assert_eq!(seen.len(), 8);
    assert_eq!(extended, 2);
}
