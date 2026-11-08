use super::*;
mod batch;
mod fee_bump;
mod frozen;
mod frozen_core;
mod merge;
mod merge_core;
mod metadata;
mod options;
mod phases;
mod preconditions;
mod preconditions_core;
mod revoke;
mod revoke_core;
mod soroban_admission;
mod soroban_v2_core;
mod transaction;
mod trust;
mod trust_core;
mod trust_flags;
mod trust_flags_core;

fn id(byte: u8) -> AccountId {
    AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([byte; 32])))
}
fn add(world: &mut World, identity: AccountId, balance: i64) {
    let entry = accounts::initialize(identity, balance, world.config.sequence, None).unwrap();
    world
        .entries
        .insert(xdr(&entry.to_key()).unwrap(), (xdr(&entry).unwrap(), None));
}
fn snapshot(world: &World) -> Vec<u8> {
    let (meta, blobs) = export(world).unwrap();
    packet(meta, blobs)
}
fn result(code: CreateAccountResult) -> OperationResult {
    OperationResult::OpInner(OperationResultTr::CreateAccount(code))
}
fn hex(value: &str) -> Vec<u8> {
    assert_eq!(value.len() % 2, 0);
    value
        .as_bytes()
        .chunks_exact(2)
        .map(|b| u8::from_str_radix(std::str::from_utf8(b).unwrap(), 16).unwrap())
        .collect()
}

#[test]
fn malformed_account_and_contradicted_creation_debit_fail_without_mutation() {
    let mut entry = LedgerEntry {
        data: LedgerEntryData::ConfigSetting(ConfigSettingEntry::ContractMaxSizeBytes(1)),
        ..Default::default()
    };
    let before = entry.clone();
    assert_eq!(account(&entry).unwrap_err(), "invalid Classic account");
    assert_eq!(
        account_mut(&mut entry).unwrap_err(),
        "invalid Classic account"
    );
    assert_eq!(entry, before);

    let mut funding = accounts::initialize(id(1), 10_000_000, 100, None).unwrap();
    let before = funding.clone();
    assert_eq!(
        debit_creation_funding(&mut funding, 1, 5_000_000).unwrap_err(),
        "CreateAccount debit contradicted validated funding capacity"
    );
    assert_eq!(
        funding, before,
        "a rejected debit retains reserve and account data"
    );
    debit_creation_funding(&mut funding, 0, 5_000_000).unwrap();
    assert_eq!(funding, before);
}

#[test]
fn creation_funding_contradiction_rolls_back_staged_sponsorship_and_destination() {
    for sponsored in [false, true] {
        let mut world = World::default();
        add(&mut world, id(1), i64::MAX);
        add(&mut world, id(3), 100_000_000);
        let mut funding = load_account(&world, &id(1)).unwrap();
        accounts::prepare_v1(account_mut(&mut funding).unwrap())
            .liabilities
            .buying = 500_000_000;
        world
            .entries
            .insert(account_key(&id(1)).unwrap(), (xdr(&funding).unwrap(), None));
        let operation = CreateAccountOp {
            destination: id(2),
            starting_balance: 10_000_000,
        };
        let sponsor = sponsored.then(|| id(3));
        let before = snapshot(&world);
        // A malformed captured buying liability can contradict final debit
        // capacity even though the earlier reserve/selling-liability check fits.
        assert!(
            accounting::available_balance(&funding, world.config.base_reserve).unwrap()
                >= operation.starting_balance
        );
        assert_eq!(
            create_account(&mut world, &id(1), &operation, sponsor.as_ref()).unwrap_err(),
            "CreateAccount debit contradicted validated funding capacity"
        );
        assert_eq!(
            snapshot(&world),
            before,
            "no staged sponsor or destination is published"
        );

        accounts::prepare_v1(account_mut(&mut funding).unwrap())
            .liabilities
            .buying = 0;
        world
            .entries
            .insert(account_key(&id(1)).unwrap(), (xdr(&funding).unwrap(), None));
        assert_eq!(
            create_account(&mut world, &id(1), &operation, sponsor.as_ref()).unwrap(),
            result(CreateAccountResult::Success)
        );
        assert_eq!(
            account(&load_account(&world, &id(1)).unwrap())
                .unwrap()
                .balance,
            i64::MAX - operation.starting_balance
        );
        assert_eq!(
            account(&load_account(&world, &id(2)).unwrap())
                .unwrap()
                .balance,
            operation.starting_balance
        );
        assert_eq!(
            accounting::sponsorship(account(&load_account(&world, &id(3)).unwrap()).unwrap()).0,
            if sponsored { 2 } else { 0 }
        );
    }
}

#[test]
fn invalid_validation_context_and_unconverted_v0_are_rejected_purely() {
    let world = World::default();
    let before = snapshot(&world);
    assert_eq!(
        validate_soroban_shape(&world, &Default::default(), None, "unknown").unwrap_err(),
        "invalid Soroban validation context"
    );
    assert_eq!(
        validate_soroban_fee_bump(&world, &Default::default(), None, "unknown").unwrap_err(),
        "invalid Soroban validation context"
    );
    assert_eq!(
        validate_candidate(&world, &TransactionEnvelope::TxV0(Default::default()), None)
            .unwrap_err(),
        "native queue validation requires converted ingress"
    );
    assert_eq!(snapshot(&world), before);
}

#[test]
fn creation_starting_sequence_overflow_preserves_the_complete_world() {
    let mut world = World::default();
    add(&mut world, id(1), 100_000_000);
    world.config.sequence = (i32::MAX as u32) + 1;
    let before = snapshot(&world);
    assert_eq!(
        create_account(
            &mut world,
            &id(1),
            &CreateAccountOp {
                destination: id(2),
                starting_balance: 10_000_000
            },
            None,
        )
        .unwrap_err(),
        "overflowed getStartingSequenceNumber"
    );
    assert_eq!(snapshot(&world), before);
}

#[test]
fn creation_validity_duplicate_reserve_and_missing_context_errors_are_atomic() {
    let mut world = World::default();
    add(&mut world, id(1), 100_000_000);
    let original = snapshot(&world);
    for (destination, starting_balance, code) in [
        (id(1), 10_000_000, CreateAccountResult::Malformed),
        (id(2), -1, CreateAccountResult::Malformed),
        (id(2), 0, CreateAccountResult::LowReserve),
        (id(2), 9_999_999, CreateAccountResult::LowReserve),
        (id(2), 90_000_001, CreateAccountResult::Underfunded),
    ] {
        assert_eq!(
            create_account(
                &mut world,
                &id(1),
                &CreateAccountOp {
                    destination,
                    starting_balance
                },
                None
            )
            .unwrap(),
            result(code)
        );
        assert_eq!(snapshot(&world), original);
    }
    let operation = CreateAccountOp {
        destination: id(2),
        starting_balance: 10_000_000,
    };
    assert!(create_account(&mut world, &id(9), &operation, None)
        .unwrap_err()
        .contains("missing validated Classic account"));
    assert!(create_account(&mut world, &id(1), &operation, Some(&id(9)))
        .unwrap_err()
        .contains("missing validated Classic account"));
    assert_eq!(snapshot(&world), original);
    add(&mut world, id(2), 10_000_000);
    let original = snapshot(&world);
    assert_eq!(
        create_account(
            &mut world,
            &id(1),
            &CreateAccountOp {
                destination: id(2),
                starting_balance: 0
            },
            None
        )
        .unwrap(),
        result(CreateAccountResult::AlreadyExist)
    );
    assert_eq!(snapshot(&world), original);
}

#[test]
fn sponsored_counter_error_precedence_and_failed_funding_keep_every_account_unchanged() {
    for (balance, count, subentries, expected) in [
        (0, u32::MAX, 0, result(CreateAccountResult::LowReserve)),
        (i64::MAX, u32::MAX, 0, OperationResult::OpTooManySponsoring),
        (
            i64::MAX,
            u32::MAX - 2,
            1,
            OperationResult::OpTooManySponsoring,
        ),
    ] {
        let mut world = World::default();
        add(&mut world, id(1), 100_000_000);
        add(&mut world, id(2), balance);
        let key = account_key(&id(2)).unwrap();
        let mut entry: LedgerEntry = read(&world.entries[&key].0).unwrap();
        let native = account_mut(&mut entry).unwrap();
        native.num_sub_entries = subentries;
        accounts::prepare_v2(native).unwrap().num_sponsoring = count;
        world.entries.insert(key, (xdr(&entry).unwrap(), None));
        let before = snapshot(&world);
        assert_eq!(
            create_account(
                &mut world,
                &id(1),
                &CreateAccountOp {
                    destination: id(3),
                    starting_balance: 0
                },
                Some(&id(2))
            )
            .unwrap(),
            expected
        );
        assert_eq!(snapshot(&world), before);
    }
    let mut world = World::default();
    add(&mut world, id(1), 20_000_000);
    let before = snapshot(&world);
    assert_eq!(
        create_account(
            &mut world,
            &id(1),
            &CreateAccountOp {
                destination: id(3),
                starting_balance: 1
            },
            Some(&id(1))
        )
        .unwrap(),
        result(CreateAccountResult::Underfunded)
    );
    assert_eq!(
        snapshot(&world),
        before,
        "new sponsor counters roll back with failed same-source funding"
    );
}

#[test]
fn creation_is_independent_of_host_costs_counter_and_parent_transaction_phases() {
    let mut world = World::default();
    world.config.cpu_limit = 1;
    world.config.memory_limit = 1;
    world.config.instruction_price = i64::MAX;
    add(&mut world, id(1), 30_000_000);
    let config = serde_json::to_value(&world.config).unwrap();
    assert_eq!(
        create_account(
            &mut world,
            &id(1),
            &CreateAccountOp {
                destination: id(2),
                starting_balance: 10_000_000
            },
            None
        )
        .unwrap(),
        result(CreateAccountResult::Success)
    );
    assert_eq!(serde_json::to_value(&world.config).unwrap(), config);
    let source = load_account(&world, &id(1)).unwrap();
    assert_eq!(account(&source).unwrap().balance, 20_000_000);
    assert_eq!(
        account(&source).unwrap().seq_num.0,
        100i64 << 32,
        "this component never invents a parent transaction's sequence effect"
    );
    let destination = load_account(&world, &id(2)).unwrap();
    assert_eq!(
        destination,
        accounts::initialize(id(2), 10_000_000, 100, None).unwrap()
    );
}

#[test]
fn actual_core_creation_witnesses_match_every_native_entry_and_operation_result() {
    let path = std::env::var("COLIBRI_CREATE_ACCOUNT_VECTORS").unwrap_or_else(|_| {
        format!(
            "{}/../fixtures/create-account-core.json",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    let vectors: Value = serde_json::from_str(
        &std::fs::read_to_string(path)
            .expect("actual Core creation witnesses are required; never skip missing oracle data"),
    )
    .unwrap();
    assert_eq!(vectors["schema"], 1);
    assert_eq!(
        vectors["coreRevision"],
        "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7"
    );
    assert_eq!(
        vectors["coreSha256"],
        "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14"
    );
    assert_eq!(vectors["testingHighLimits"], false);
    let required = [
        "zero-unsponsored",
        "destination-reserve-below",
        "destination-reserve-exact",
        "destination-reserve-above",
        "funding-below",
        "funding-exact",
        "funding-above",
        "existing-before-reserve",
        "maximum-starting-balance",
        "alternate-payer-exact",
        "sponsored-zero-distinct",
        "sponsored-zero-same-source",
        "sponsor-source-exact",
        "sponsor-source-above",
        "sponsor-low-reserve",
        "rich-native-funding",
        "rich-native-sponsored-funding",
        "memo-text",
        "memo-id",
        "memo-hash",
        "memo-return",
    ];
    let rows = vectors["cases"].as_array().unwrap();
    assert_eq!(
        vectors["classicEventModes"],
        serde_json::json!([false, true])
    );
    for protocol in [28, 29] {
        for events in [false, true] {
            assert_eq!(
                rows.iter()
                    .filter(|r| r["protocol"] == protocol && r["classicEventsEnabled"] == events)
                    .count(),
                required.len()
            );
        }
    }
    let mut seen = std::collections::BTreeSet::new();
    for row in rows.iter().filter(|r| r["protocol"] == PROFILE.1) {
        let name = row["name"].as_str().unwrap();
        let events = row["classicEventsEnabled"]
            .as_bool()
            .expect("explicit Core event setting");
        assert!(seen.insert((name, events)));
        assert!(required.contains(&name));
        let mut world = World::default();
        world.config.sequence = u32::try_from(row["ledger"].as_u64().unwrap()).unwrap();
        assert_eq!(
            info(&world.config).unwrap().base_reserve,
            row["baseReserve"].as_u64().unwrap() as u32
        );
        for entry in row["before"].as_array().unwrap() {
            let key = hex(entry["keyHex"].as_str().unwrap());
            let bytes = hex(entry["entryHex"].as_str().unwrap());
            validate_entry(&read(&key).unwrap(), &read(&bytes).unwrap(), None).unwrap();
            assert!(world.entries.insert(key, (bytes, None)).is_none());
        }
        let source: AccountId = read(&hex(row["sourceHex"].as_str().unwrap())).unwrap();
        let sponsor: Option<AccountId> = row["sponsorHex"].as_str().map(|s| read(&hex(s)).unwrap());
        let operation: CreateAccountOp = read(&hex(row["operationHex"].as_str().unwrap())).unwrap();
        let envelope: TransactionEnvelope =
            read(&hex(row["envelopeHex"].as_str().unwrap())).unwrap();
        let TransactionEnvelope::Tx(envelope) = envelope else {
            panic!("ordinary original Core transaction")
        };
        assert!(
            matches!(envelope.tx.ext, TransactionExt::V0),
            "Classic has no Soroban resource declaration"
        );
        let index = if sponsor.is_some() { 1 } else { 0 };
        assert_eq!(
            envelope.tx.operations[index].body,
            OperationBody::CreateAccount(operation.clone())
        );
        assert_eq!(
            envelope.tx.operations[index].source_account,
            Some(MuxedAccount::Ed25519(match &source.0 {
                PublicKey::PublicKeyTypeEd25519(key) => key.clone(),
            }))
        );
        if let Some(sponsor) = &sponsor {
            assert_eq!(
                envelope.tx.operations[0].body,
                OperationBody::BeginSponsoringFutureReserves(BeginSponsoringFutureReservesOp {
                    sponsored_id: operation.destination.clone()
                })
            );
            assert_eq!(
                envelope.tx.operations[0].source_account,
                Some(MuxedAccount::Ed25519(match &sponsor.0 {
                    PublicKey::PublicKeyTypeEd25519(key) => key.clone(),
                }))
            );
        }
        let before = snapshot(&world);
        let actual = create_account(&mut world, &source, &operation, sponsor.as_ref()).unwrap();
        let expected: OperationResult = read(&hex(row["resultHex"].as_str().unwrap())).unwrap();
        assert_eq!(actual, expected, "{name}");
        let expected_entries: BTreeMap<Vec<u8>, (Vec<u8>, Option<u32>)> = row["after"]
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
        assert_eq!(
            expected_entries.len(),
            row["after"].as_array().unwrap().len()
        );
        assert_eq!(
            world.entries, expected_entries,
            "all native fields and entry timestamps: {name}"
        );
        if actual != result(CreateAccountResult::Success) {
            assert_eq!(
                snapshot(&world),
                before,
                "failed native transition is atomic: {name}"
            );
        }
    }
    assert_eq!(seen.len(), required.len() * 2);
}
