//! Exact original Core witnesses through the native transaction bridge.
use super::*;
use sha2::{Digest, Sha256};

fn hex_bytes(value: &Value) -> Vec<u8> {
    let text = value.as_str().unwrap();
    assert_eq!(text.len() % 2, 0);
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap())
        .collect()
}
fn world(row: &Value, network: &[u8], storage: &BTreeMap<Vec<u8>, LedgerEntry>) -> World {
    let header: LedgerHeader = read(&hex_bytes(&row["admissionHeaderHex"])).unwrap();
    let mut world = World::default();
    world.config.sequence = header.ledger_seq;
    world.config.timestamp = header.scp_value.close_time.0.to_string();
    world.config.base_fee = header.base_fee;
    world.config.base_reserve = header.base_reserve;
    world.config.network = network.to_vec();
    world.config.enforce_timeout = row["enforceTimeout"].as_bool().unwrap();
    let source_bytes = hex_bytes(&row["sourceBeforeHex"]);
    let source: LedgerEntry = read(&source_bytes).unwrap();
    world
        .entries
        .insert(xdr(&source.to_key()).unwrap(), (source_bytes, None));
    let entries: Vec<Vec<u8>> = row["configurationEntryHex"]
        .as_array()
        .unwrap()
        .iter()
        .map(hex_bytes)
        .collect();
    let settings = entries
        .iter()
        .map(|bytes| {
            let entry: LedgerEntry = read(bytes).unwrap();
            let LedgerEntryData::ConfigSetting(setting) = entry.data else {
                panic!("actual setting")
            };
            xdr(&setting).unwrap()
        })
        .collect();
    world.captured = Some(
        network::capture(
            json!({"label":"original Core V2 public-phase bridge"}),
            settings,
            Some(entries),
            header.ledger_seq,
        )
        .unwrap(),
    );
    for entry in storage.values() {
        if matches!(
            entry.data,
            LedgerEntryData::ContractCode(_) | LedgerEntryData::ContractData(_)
        ) {
            let key = xdr(&entry.to_key()).unwrap();
            let ttl_key = xdr(&LedgerKey::Ttl(LedgerKeyTtl {
                key_hash: Hash(Sha256::digest(&key).into()),
            }))
            .unwrap();
            let ttl = storage
                .get(&ttl_key)
                .expect("actual Core TTL prestate retained with code");
            let LedgerEntryData::Ttl(ttl) = &ttl.data else {
                panic!("actual TTL entry")
            };
            world
                .entries
                .insert(key, (xdr(entry).unwrap(), Some(ttl.live_until_ledger_seq)));
        }
    }
    world
}

#[test]
fn original_128_core_v2_cases_match_public_native_phases_fees_and_source_state() {
    let path = std::env::var("COLIBRI_SOROBAN_V2_PUBLIC_VECTORS").unwrap_or_else(|_| {
        format!(
            "{}/../fixtures/soroban-v2-public-core-reference.json",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    let data: Value = serde_json::from_str(
        &std::fs::read_to_string(path).expect("complete original V2 fixture required; never skip"),
    )
    .unwrap();
    assert_eq!(data["casesPerProtocol"], 64);
    assert_eq!(data["cases"].as_array().unwrap().len(), 128);
    assert_eq!(
        data["coreRevision"],
        "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7"
    );
    let network = Sha256::digest(data["networkPassphrase"].as_str().unwrap().as_bytes()).to_vec();
    assert_eq!(network, hex_bytes(&data["networkIdHex"]));
    let mut seen = std::collections::BTreeSet::new();
    let mut storage = BTreeMap::new();
    for row in data["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["protocol"] == PROFILE.1)
    {
        let name = row["name"].as_str().unwrap();
        assert!(seen.insert(name));
        // The original Core world persists across cases. Carry only actual
        // observed Soroban code/data/TTL transitions; rebuilding every row with
        // empty storage would charge fresh-upload rent for an existing WASM.
        let metadata: Option<TransactionMeta> = row["resultMetaHex"]
            .as_str()
            .map(|_| read(&hex_bytes(&row["resultMetaHex"])).unwrap());
        let changes: Vec<&LedgerEntryChange> = match &metadata {
            Some(TransactionMeta::V4(meta)) => meta
                .operations
                .iter()
                .flat_map(|op| op.changes.iter())
                .collect(),
            None => vec![],
            _ => panic!("actual V4 Core metadata"),
        };
        for change in &changes {
            if let LedgerEntryChange::State(entry) = change {
                if matches!(
                    entry.data,
                    LedgerEntryData::ContractCode(_)
                        | LedgerEntryData::ContractData(_)
                        | LedgerEntryData::Ttl(_)
                ) {
                    let key = xdr(&entry.to_key()).unwrap();
                    if let Some(previous) = storage.get(&key) {
                        assert_eq!(
                            previous, entry,
                            "retained original Core storage chain: {name}"
                        );
                    }
                    storage.insert(key, entry.clone());
                }
            }
        }
        let mut w = world(row, &network, &storage);
        let wire = hex_bytes(&row["envelopeHex"]);
        let mut core: TransactionResult = read(&hex_bytes(&row["coreResultHex"])).unwrap();
        let before = snapshot(&w);
        let now = w
            .config
            .enforce_timeout
            .then(|| decimal_u64(&w.config.timestamp).unwrap());
        let admitted = super::super::validate_context(&mut w, &wire, now, "admission").unwrap();
        assert_eq!(snapshot(&w), before, "validation is pure: {name}");
        let accepted = row["expectedAdmissionAccepted"].as_bool().unwrap();
        assert_eq!(
            admitted.0["accepted"], accepted,
            "original Core admission: {name}"
        );
        if !accepted {
            assert_eq!(
                admitted.0["admissionFeeQuote"],
                core.fee_charged.to_string(),
                "Core ingress quote: {name}"
            );
            core.fee_charged = 0;
            assert_eq!(
                xdr(&result(&admitted)).unwrap(),
                xdr(&core).unwrap(),
                "exact rejection/no debit: {name}"
            );
            w.config.sequence = row["validationLedger"].as_u64().unwrap() as u32;
            let before = snapshot(&w);
            let rejected = super::super::apply(&mut w, &wire, now).unwrap();
            assert_eq!(
                rejected.0["phase"], "rejected",
                "pre-inclusion rejection: {name}"
            );
            assert_eq!(snapshot(&w), before, "rejection has no effects: {name}");
            assert_eq!(
                xdr(&result(&rejected)).unwrap(),
                xdr(&core).unwrap(),
                "application guard result: {name}"
            );
        } else {
            let header: LedgerHeader = read(&hex_bytes(&row["closedHeaderHex"])).unwrap();
            w.config.sequence = header.ledger_seq;
            w.config.timestamp = header.scp_value.close_time.0.to_string();
            let now = w
                .config
                .enforce_timeout
                .then(|| header.scp_value.close_time.0);
            let applied = super::super::apply(&mut w, &wire, now).unwrap();
            assert_eq!(applied.0["phase"], "applied", "included: {name}");
            assert_eq!(applied.0["success"], true, "actual operation: {name}");
            assert_eq!(
                xdr(&result(&applied)).unwrap(),
                xdr(&core).unwrap(),
                "actual Core result/charged fees: {name}"
            );
            let expected = hex_bytes(&row["sourceAfterHex"]);
            let entry: LedgerEntry = read(&expected).unwrap();
            assert_eq!(
                w.entries.get(&xdr(&entry.to_key()).unwrap()).unwrap().0,
                expected,
                "all Core source fields: {name}"
            );
        }
        for change in changes {
            match change {
                LedgerEntryChange::Created(entry) | LedgerEntryChange::Updated(entry)
                    if matches!(
                        entry.data,
                        LedgerEntryData::ContractCode(_)
                            | LedgerEntryData::ContractData(_)
                            | LedgerEntryData::Ttl(_)
                    ) =>
                {
                    storage.insert(xdr(&entry.to_key()).unwrap(), entry.clone());
                }
                LedgerEntryChange::Removed(key) => {
                    storage.remove(&xdr(key).unwrap());
                }
                _ => {}
            }
        }
    }
    assert_eq!(seen.len(), 64);
}
