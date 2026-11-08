//! Original wrapper proofs match explicit roles without re-admitting history.
use super::*;

fn bytes(value: &Value) -> Vec<u8> {
    let text = value.as_str().unwrap();
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap())
        .collect()
}

fn insert(world: &mut World, encoded: &[u8]) {
    let entry: LedgerEntry = read(encoded).unwrap();
    world
        .entries
        .insert(xdr(&entry.to_key()).unwrap(), (encoded.to_vec(), None));
}

#[test]
fn original_core_wrapper_proofs_bind_all_role_prestates_and_reject_conflicting_aliases() {
    let path = format!(
        "{}/../fixtures/soroban-fee-bump-application-core-native.json",
        env!("CARGO_MANIFEST_DIR")
    );
    let data: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let mut seen = BTreeSet::new();
    for row in data["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["protocol"] == PROFILE.1)
    {
        let name = row["name"].as_str().unwrap();
        assert!(seen.insert(name));
        let wire = bytes(&row["envelopeXdr"]);
        let original_source = bytes(&row["sourceBefore"]);
        let original_payer = bytes(&row["payerBefore"]);
        let roles = vec![
            wire.clone(),
            original_source.clone(),
            original_payer.clone(),
            original_source.clone(),
        ];
        let mut world = World::default();
        world.config.network = bytes(&data["networkIdHex"]);
        insert(&mut world, &original_source);
        insert(&mut world, &original_payer);
        let before = snapshot(&world);
        let expected = if row["phase"] == "applied" {
            "verified"
        } else {
            "rejected"
        };
        let current = super::super::verify_authorization(&world, &[wire.clone()]).unwrap();
        assert_eq!(
            current.0["proof"], expected,
            "current original proofs: {name}"
        );
        assert_eq!(current.0["context"], "current-fee-bump-accounts");
        assert_eq!(snapshot(&world), before, "pure proof matching: {name}");
        // History does not recheck current sequence or charge resource fees.
        // Change current authorization so only the complete historical roles
        // can match the original proofs; provenance is a separate journal check.
        for value in world.entries.values_mut() {
            let mut entry: LedgerEntry = read(&value.0).unwrap();
            if let LedgerEntryData::Account(account) = &mut entry.data {
                account.thresholds = Thresholds([0, 1, 1, 1]);
                value.0 = xdr(&entry).unwrap();
            }
        }
        let changed = snapshot(&world);
        assert_eq!(
            super::super::verify_authorization(&world, &[wire.clone()])
                .unwrap()
                .0["proof"],
            "rejected"
        );
        let historical = super::super::verify_authorization(&world, &roles).unwrap();
        assert_eq!(
            historical.0["proof"], expected,
            "original role contexts: {name}"
        );
        assert_eq!(historical.0["context"], "provided-fee-bump-prestates-v1");
        assert_eq!(
            snapshot(&world),
            changed,
            "historical verification cannot replace current roles"
        );
        assert!(super::super::verify_authorization(&world, &roles[..3]).is_err());
        let mut conflicting = roles.clone();
        let mut actor: LedgerEntry = read(&conflicting[3]).unwrap();
        let LedgerEntryData::Account(account) = &mut actor.data else {
            panic!("account")
        };
        account.balance += 1;
        conflicting[3] = xdr(&actor).unwrap();
        assert!(super::super::verify_authorization(&world, &conflicting)
            .unwrap_err()
            .contains("conflicting"));
        if original_source != original_payer {
            let mut swapped = roles.clone();
            swapped.swap(1, 2);
            assert!(super::super::verify_authorization(&world, &swapped)
                .unwrap_err()
                .contains("account mismatch"));
        }
        let mut tampered = roles.clone();
        let TransactionEnvelope::TxFeeBump(mut wrapper) = read(&wire).unwrap() else {
            panic!("wrapper")
        };
        wrapper.tx.fee += 1;
        tampered[0] = xdr(&TransactionEnvelope::TxFeeBump(wrapper)).unwrap();
        assert_eq!(
            super::super::verify_authorization(&world, &tampered)
                .unwrap()
                .0["proof"],
            "rejected"
        );
        world.config.envelope_auth = EnvelopeAuthPolicy::Bypass;
        assert_eq!(
            super::super::verify_authorization(&world, &roles)
                .unwrap()
                .0["proof"],
            "bypassed"
        );
        assert!(super::super::verify_authorization(&world, &conflicting).is_err());
    }
    assert_eq!(seen.len(), 8);
}
