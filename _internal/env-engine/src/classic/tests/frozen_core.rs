//! Original actual Core governance/admission evidence. No operation application,
//! RPC simulation, complete queue or public consumer parity is inferred here.
use super::*;

#[test]
fn original_core_freeze_governance_admission_matches_operations_roles_hashes_and_precedence() {
    let path = std::env::var("COLIBRI_FREEZE_CORE_ORACLE").unwrap_or_else(|_| {
        format!(
            "{}/../fixtures/freeze-core.json",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    let oracle: Value = serde_json::from_str(
        &std::fs::read_to_string(path).expect("all actual Core freeze cases required; never skip"),
    )
    .unwrap();
    assert_eq!(oracle["schema"], 1);
    assert_eq!(
        oracle["coreRevision"],
        "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7"
    );
    assert_eq!(
        oracle["coreSha256"],
        "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14"
    );
    assert_eq!(oracle["testingHighLimits"], false);
    let names: Vec<String> =
        serde_json::from_str(include_str!("../../../fixtures/freeze-cases.json")).unwrap();
    assert_eq!(names.len(), 73);
    let required = names.into_iter().collect::<std::collections::BTreeSet<_>>();
    assert_eq!(required.len(), 73);
    assert_eq!(
        oracle["caseNames"],
        json!(serde_json::from_str::<Vec<String>>(include_str!(
            "../../../fixtures/freeze-cases.json"
        ))
        .unwrap())
    );
    assert_eq!(oracle["casesPerProtocol"], 73);
    let rows = oracle["cases"].as_array().unwrap();
    assert_eq!(rows.len(), 146);
    for protocol in [28, 29] {
        assert_eq!(
            rows.iter().filter(|r| r["protocol"] == protocol).count(),
            73
        );
    }
    let mut seen = std::collections::BTreeSet::new();
    let (mut accepted, mut rejected) = (0, 0);
    for row in rows.iter().filter(|r| r["protocol"] == PROFILE.1) {
        let name = row["name"].as_str().unwrap();
        assert!(seen.insert(name.to_owned()));
        let header: LedgerHeader =
            read(&hex(row["admission"]["headerHex"].as_str().unwrap())).unwrap();
        assert_eq!(header.ledger_version, PROFILE.1);
        assert_eq!(row["admission"]["ledger"], header.ledger_seq);
        let mut world = World::default();
        world.config.sequence = header.ledger_seq;
        world.config.timestamp = header.scp_value.close_time.0.to_string();
        world.config.base_fee = header.base_fee;
        world.config.network = hex(row["networkIdHex"].as_str().unwrap());
        assert_eq!(
            header.base_reserve,
            info(&world.config).unwrap().base_reserve
        );
        let mut entry_keys = std::collections::BTreeSet::new();
        for record in row["beforeTransaction"].as_array().unwrap() {
            let key = hex(record["keyHex"].as_str().unwrap());
            assert!(entry_keys.insert(key.clone()));
            if let Some(value) = record["entryHex"].as_str() {
                let bytes = hex(value);
                validate_entry(&read(&key).unwrap(), &read(&bytes).unwrap(), None).unwrap();
                assert!(world.entries.insert(key, (bytes, None)).is_none());
            } else {
                assert!(
                    !world.entries.contains_key(&key),
                    "actual absent entry retained: {name}"
                );
            }
        }
        let records = row["configuration"].as_array().unwrap();
        assert_eq!(records.len(), 19);
        world.captured = Some(network::capture_complete(
            PROFILE.1, json!({"label":"actual Core freeze governance and admission","ledger":header.ledger_seq}),
            records.iter().map(|r| hex(r["settingHex"].as_str().unwrap())).collect(),
            Some(records.iter().map(|r| hex(r["entryHex"].as_str().unwrap())).collect()),
            header.ledger_seq,
        ).unwrap());
        let envelope: TransactionEnvelope =
            read(&hex(row["envelopeHex"].as_str().unwrap())).unwrap();
        let clock = super::super::transaction::LedgerContext {
            header_sequence: header.ledger_seq,
            validation_sequence: header.ledger_seq + 1,
            close_time: header.scp_value.close_time.0,
        };
        let before = snapshot(&world);
        let soro = ["invoke", "extend", "restore"].contains(&row["kind"].as_str().unwrap());
        let actual = if soro {
            match super::super::admission::empty_soroban_pool(&world, &envelope, &clock, None, 2)
                .unwrap()
            {
                super::super::admission::EmptyPoolAdmission::Result(result) => result,
                super::super::admission::EmptyPoolAdmission::TryAgainLater => {
                    panic!("actual original case reaches validation: {name}")
                }
            }
        } else {
            match &envelope {
                TransactionEnvelope::Tx(inner) => {
                    super::super::transaction::validate_v1(&world, inner, &clock, None).unwrap()
                }
                TransactionEnvelope::TxFeeBump(outer) => {
                    super::super::fee_bump::validate_for_queue(&world, outer, &clock, None).unwrap()
                }
                _ => panic!("original container required: {name}"),
            }
        };
        match row["status"].as_str().unwrap() {
            "PENDING" => {
                accepted += 1;
                assert!(
                    matches!(
                        actual.result,
                        TransactionResultResult::TxSuccess(_)
                            | TransactionResultResult::TxFeeBumpInnerSuccess(_)
                    ),
                    "actual Core positive admission, not execution proof: {name}: {actual:?}"
                );
                assert!(
                    row["resultHex"].is_null(),
                    "no fabricated result on PENDING: {name}"
                );
            }
            "ERROR" => {
                rejected += 1;
                let expected: TransactionResult =
                    read(&hex(row["resultHex"].as_str().unwrap())).unwrap();
                assert_eq!(
                    actual, expected,
                    "original signed input; exact error, nominal fee and nested result: {name}"
                );
                assert_eq!(
                    xdr(&actual).unwrap(),
                    xdr(&expected).unwrap(),
                    "exact canonical result XDR: {name}"
                );
            }
            _ => panic!("unqualified admission status: {name}"),
        }
        assert_eq!(
            snapshot(&world),
            before,
            "no admission mutation, fees, sequence, signer cleanup or operation effects: {name}"
        );
    }
    assert_eq!(seen, required);
    assert!(
        accepted > 0 && rejected > 0,
        "both controls and rejected cases required"
    );
}
