use super::super::{set_options as native, signers};
use super::*;
fn success() -> OperationResult {
    OperationResult::OpInner(OperationResultTr::SetOptions(SetOptionsResult::Success))
}
fn failure(code: SetOptionsResult) -> OperationResult {
    OperationResult::OpInner(OperationResultTr::SetOptions(code))
}
fn store(world: &mut World, entry: LedgerEntry) {
    world
        .entries
        .insert(xdr(&entry.to_key()).unwrap(), (xdr(&entry).unwrap(), None));
}
fn signer(key: SignerKey, weight: u32) -> SetOptionsOp {
    SetOptionsOp {
        signer: Some(Signer { key, weight }),
        ..Default::default()
    }
}
fn v2(entry: &LedgerEntry) -> &AccountEntryExtensionV2 {
    let AccountEntryExt::V1(v1) = &account(entry).unwrap().ext else {
        panic!("v1")
    };
    let AccountEntryExtensionV1Ext::V2(v2) = &v1.ext else {
        panic!("v2")
    };
    v2
}

#[test]
fn set_options_validity_and_failure_precedence_leave_every_field_atomic() {
    let mut world = World::default();
    add(&mut world, id(1), 10_000_000);
    let before = snapshot(&world);
    for (op, code) in [
        (
            SetOptionsOp {
                set_flags: Some(16),
                clear_flags: Some(16),
                master_weight: Some(256),
                ..Default::default()
            },
            SetOptionsResult::UnknownFlag,
        ),
        (
            SetOptionsOp {
                set_flags: Some(1),
                clear_flags: Some(1),
                master_weight: Some(256),
                ..Default::default()
            },
            SetOptionsResult::BadFlags,
        ),
        (
            SetOptionsOp {
                low_threshold: Some(256),
                signer: Some(Signer {
                    key: SignerKey::Ed25519(Uint256([1; 32])),
                    weight: 1,
                }),
                ..Default::default()
            },
            SetOptionsResult::ThresholdOutOfRange,
        ),
        (
            signer(SignerKey::Ed25519(Uint256([1; 32])), 0),
            SetOptionsResult::BadSigner,
        ),
        (
            signer(SignerKey::HashX(Uint256([2; 32])), 256),
            SetOptionsResult::BadSigner,
        ),
        (
            signer(
                SignerKey::Ed25519SignedPayload(SignerKeyEd25519SignedPayload {
                    ed25519: Uint256([2; 32]),
                    payload: BytesM::default(),
                }),
                1,
            ),
            SetOptionsResult::BadSigner,
        ),
        (
            SetOptionsOp {
                home_domain: Some(vec![127].try_into().unwrap()),
                ..Default::default()
            },
            SetOptionsResult::InvalidHomeDomain,
        ),
        (
            SetOptionsOp {
                home_domain: Some(vec![128].try_into().unwrap()),
                ..Default::default()
            },
            SetOptionsResult::InvalidHomeDomain,
        ),
        (
            SetOptionsOp {
                set_flags: Some(8),
                home_domain: Some(String32("cannot-publish".try_into().unwrap())),
                ..Default::default()
            },
            SetOptionsResult::AuthRevocableRequired,
        ),
        (
            SetOptionsOp {
                inflation_dest: Some(id(9)),
                home_domain: Some(String32("cannot-publish".try_into().unwrap())),
                ..Default::default()
            },
            SetOptionsResult::InvalidInflation,
        ),
        (
            SetOptionsOp {
                home_domain: Some(String32("cannot-publish".try_into().unwrap())),
                ..signer(SignerKey::HashX(Uint256([2; 32])), 1)
            },
            SetOptionsResult::LowReserve,
        ),
    ] {
        assert_eq!(
            native::apply(&mut world, &id(1), &op, None).unwrap(),
            failure(code)
        );
        assert_eq!(snapshot(&world), before);
    }
    for (field, op) in [
        SetOptionsOp {
            master_weight: Some(256),
            ..Default::default()
        },
        SetOptionsOp {
            low_threshold: Some(256),
            ..Default::default()
        },
        SetOptionsOp {
            med_threshold: Some(256),
            ..Default::default()
        },
        SetOptionsOp {
            high_threshold: Some(256),
            ..Default::default()
        },
    ]
    .into_iter()
    .enumerate()
    {
        assert_eq!(
            native::validity(&id(1), &op),
            Some(SetOptionsResult::ThresholdOutOfRange),
            "field{field}"
        );
    }
}

#[test]
fn all_signer_kinds_share_sorted_add_update_remove_reserve_and_sponsorship_state() {
    let keys = [
        SignerKey::Ed25519(Uint256([3; 32])),
        SignerKey::PreAuthTx(Uint256([4; 32])),
        SignerKey::HashX(Uint256([5; 32])),
        SignerKey::Ed25519SignedPayload(SignerKeyEd25519SignedPayload {
            ed25519: Uint256([6; 32]),
            payload: vec![7; 64].try_into().unwrap(),
        }),
    ];
    let mut world = World::default();
    add(&mut world, id(1), 10_000_000);
    add(&mut world, id(2), 100_000_000);
    add(&mut world, id(9), 100_000_000);
    for key in keys.iter().rev() {
        assert_eq!(
            native::apply(&mut world, &id(1), &signer(key.clone(), 1), Some(&id(2))).unwrap(),
            success()
        );
    }
    let owner = load_account(&world, &id(1)).unwrap();
    assert_eq!(account(&owner).unwrap().num_sub_entries, 4);
    assert_eq!(v2(&owner).num_sponsored, 4);
    assert_eq!(
        account(&owner)
            .unwrap()
            .signers
            .iter()
            .map(|s| s.key.clone())
            .collect::<Vec<_>>(),
        keys
    );
    assert!(v2(&owner)
        .signer_sponsoring_i_ds
        .iter()
        .all(|s| s.0 == Some(id(2))));
    for key in &keys {
        assert_eq!(
            native::apply(&mut world, &id(1), &signer(key.clone(), 255), Some(&id(9))).unwrap(),
            success()
        );
    }
    assert_eq!(
        accounting::sponsorship(account(&load_account(&world, &id(9)).unwrap()).unwrap()),
        (0, 0)
    );
    assert!(v2(&load_account(&world, &id(1)).unwrap())
        .signer_sponsoring_i_ds
        .iter()
        .all(|s| s.0 == Some(id(2))));
    for key in [&keys[1], &keys[3], &keys[0], &keys[2]] {
        assert_eq!(
            native::apply(&mut world, &id(1), &signer(key.clone(), 0), Some(&id(9))).unwrap(),
            success()
        );
    }
    let owner = load_account(&world, &id(1)).unwrap();
    assert_eq!(account(&owner).unwrap().num_sub_entries, 0);
    assert!(account(&owner).unwrap().signers.is_empty());
    assert!(v2(&owner).signer_sponsoring_i_ds.is_empty());
    assert_eq!(v2(&owner).num_sponsored, 0);
    assert_eq!(
        accounting::sponsorship(account(&load_account(&world, &id(2)).unwrap()).unwrap()),
        (0, 0)
    );
}

#[test]
fn signer_capacity_subentry_limits_and_invalid_partial_counters_are_distinct() {
    let mut world = World::default();
    add(&mut world, id(1), i64::MAX);
    add(&mut world, id(2), i64::MAX);
    for n in 2..22 {
        assert_eq!(
            native::apply(
                &mut world,
                &id(1),
                &signer(SignerKey::Ed25519(Uint256([n; 32])), 1),
                None
            )
            .unwrap(),
            success()
        );
    }
    let before = snapshot(&world);
    assert_eq!(
        native::apply(
            &mut world,
            &id(1),
            &signer(SignerKey::HashX(Uint256([30; 32])), 1),
            None
        )
        .unwrap(),
        failure(SetOptionsResult::TooManySigners)
    );
    assert_eq!(snapshot(&world), before);
    assert_eq!(
        native::apply(
            &mut world,
            &id(1),
            &signer(SignerKey::Ed25519(Uint256([10; 32])), 255),
            None
        )
        .unwrap(),
        success()
    );
    assert_eq!(
        native::apply(
            &mut world,
            &id(1),
            &signer(SignerKey::Ed25519(Uint256([10; 32])), 0),
            None
        )
        .unwrap(),
        success()
    );
    let mut owner = load_account(&world, &id(1)).unwrap();
    account_mut(&mut owner).unwrap().num_sub_entries = 1000;
    store(&mut world, owner);
    let before = snapshot(&world);
    assert_eq!(
        native::apply(
            &mut world,
            &id(1),
            &signer(SignerKey::HashX(Uint256([30; 32])), 1),
            Some(&id(2))
        )
        .unwrap(),
        OperationResult::OpTooManySubentries
    );
    assert_eq!(snapshot(&world), before);
    let mut owner = load_account(&world, &id(1)).unwrap();
    account_mut(&mut owner).unwrap().num_sub_entries = 999;
    accounts::prepare_v2(account_mut(&mut owner).unwrap())
        .unwrap()
        .num_sponsoring = u32::MAX - 999;
    store(&mut world, owner);
    let before = snapshot(&world);
    assert_eq!(
        native::apply(
            &mut world,
            &id(1),
            &signer(SignerKey::HashX(Uint256([30; 32])), 1),
            None
        )
        .unwrap(),
        OperationResult::OpTooManySubentries
    );
    assert_eq!(snapshot(&world), before);
}

#[test]
fn flags_thresholds_domains_and_readonly_inflation_preserve_native_omission_and_zero() {
    let mut world = World::default();
    add(&mut world, id(1), 0);
    add(&mut world, id(2), 0);
    let target = load_account(&world, &id(2)).unwrap();
    let op = SetOptionsOp {
        inflation_dest: Some(id(2)),
        set_flags: Some(10),
        master_weight: Some(255),
        low_threshold: Some(0),
        med_threshold: Some(2),
        high_threshold: Some(3),
        home_domain: Some(String32(" ~".try_into().unwrap())),
        ..Default::default()
    };
    assert_eq!(
        native::apply(&mut world, &id(1), &op, None).unwrap(),
        success()
    );
    let entry = load_account(&world, &id(1)).unwrap();
    let a = account(&entry).unwrap();
    assert_eq!(a.thresholds.0, [255, 0, 2, 3]);
    assert_eq!(a.flags, 10);
    assert_eq!(a.inflation_dest, Some(id(2)));
    assert_eq!(
        load_account(&world, &id(2)).unwrap(),
        target,
        "inflation lookup must not stamp target"
    );
    let before = snapshot(&world);
    assert_eq!(
        native::apply(
            &mut world,
            &id(1),
            &SetOptionsOp {
                clear_flags: Some(2),
                ..Default::default()
            },
            None
        )
        .unwrap(),
        failure(SetOptionsResult::AuthRevocableRequired)
    );
    assert_eq!(snapshot(&world), before);
    assert_eq!(
        native::apply(
            &mut world,
            &id(1),
            &SetOptionsOp {
                clear_flags: Some(10),
                set_flags: Some(4),
                ..Default::default()
            },
            None
        )
        .unwrap(),
        success()
    );
    let before = snapshot(&world);
    assert_eq!(
        native::apply(
            &mut world,
            &id(1),
            &SetOptionsOp {
                clear_flags: Some(4),
                ..Default::default()
            },
            None
        )
        .unwrap(),
        failure(SetOptionsResult::CantChange)
    );
    assert_eq!(snapshot(&world), before);
    assert_eq!(
        native::apply(
            &mut world,
            &id(1),
            &SetOptionsOp {
                set_flags: Some(0),
                clear_flags: Some(0),
                master_weight: Some(0),
                home_domain: Some(Default::default()),
                ..Default::default()
            },
            None
        )
        .unwrap(),
        success()
    );
    let e = load_account(&world, &id(1)).unwrap();
    assert_eq!(account(&e).unwrap().thresholds.0, [0, 0, 2, 3]);
    assert!(account(&e).unwrap().home_domain.is_empty());
    assert!(signers::remove(&mut world, &id(9), &SignerKey::HashX(Uint256([30; 32]))).is_err());
}

#[test]
fn original_core_set_options_envelopes_match_full_results_metadata_and_native_state() {
    let path = std::env::var("COLIBRI_SET_OPTIONS_VECTORS").unwrap_or_else(|_| {
        format!(
            "{}/../fixtures/set-options-core.json",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    let data: Value = serde_json::from_str(
        &std::fs::read_to_string(path).expect("actual signed SetOptions oracle required; no skip"),
    )
    .unwrap();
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
    let mut count = 0;
    let mut names = std::collections::BTreeSet::new();
    for row in data["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["protocol"] == PROFILE.1)
    {
        let name = row["name"].as_str().unwrap();
        assert!(names.insert(name));
        let mut world = World::default();
        world.config.sequence = row["ledger"].as_u64().unwrap().try_into().unwrap();
        world.config.timestamp = row["timestamp"].as_str().unwrap().into();
        world.config.network = hex(row["networkIdHex"].as_str().unwrap());
        for entry in row["beforeTransaction"].as_array().unwrap() {
            let k = hex(entry["keyHex"].as_str().unwrap());
            let v = hex(entry["entryHex"].as_str().unwrap());
            validate_entry(&read(&k).unwrap(), &read(&v).unwrap(), None).unwrap();
            assert!(world.entries.insert(k, (v, None)).is_none());
        }
        let TransactionEnvelope::Tx(envelope) =
            read(&hex(row["envelopeHex"].as_str().unwrap())).unwrap()
        else {
            panic!("originalv1")
        };
        let actual =
            super::super::transaction::apply_v1_with_events(&mut world, envelope, None, true)
                .unwrap();
        assert_eq!(
            actual.included,
            row["included"].as_bool().unwrap(),
            "included phase {name}"
        );
        assert_eq!(
            actual.result,
            read::<TransactionResult>(&hex(row["transactionResultHex"].as_str().unwrap())).unwrap(),
            "all result fields {name}"
        );
        if actual.included {
            super::transaction::assert_metadata(
                actual.metadata.as_ref().unwrap(),
                &read(&hex(row["transactionMetaHex"].as_str().unwrap())).unwrap(),
                name,
            );
        } else {
            assert!(actual.metadata.is_none());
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
        assert_eq!(world.entries, after, "every account field {name}");
        count += 1;
    }
    assert_eq!(count, data["casesPerProtocol"].as_u64().unwrap());
    assert!(count >= 50, "full concrete matrix required");
    for name in [
        "noop",
        "inflation-missing",
        "immutable-change",
        "add-preauth",
        "add-hashx",
        "add-payload-max",
        "remove-releases-old-sponsor",
        "update-retains-old-sponsor",
        "high-threshold-refused",
        "cap-remove-middle",
        "add-reserve-exact",
        "combined-fields-rollback",
    ] {
        assert!(names.contains(name), "missing required {name}");
    }
}

#[test]
fn public_set_options_bridge_preserves_all_original_core_results_and_replay_dependencies() {
    let data: Value =
        serde_json::from_str(include_str!("../../../fixtures/set-options-core.json")).unwrap();
    assert_eq!(
        crate::metadata()["classicSetOptions"],
        "native-set-options-v1"
    );
    let mut checked = 0;
    for row in data["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["protocol"] == PROFILE.1)
    {
        let name = row["name"].as_str().unwrap();
        let mut world = World::default();
        world.config.sequence = row["ledger"].as_u64().unwrap().try_into().unwrap();
        world.config.timestamp = row["timestamp"].as_str().unwrap().into();
        world.config.network = hex(row["networkIdHex"].as_str().unwrap());
        for entry in row["beforeTransaction"].as_array().unwrap() {
            world.entries.insert(
                hex(entry["keyHex"].as_str().unwrap()),
                (hex(entry["entryHex"].as_str().unwrap()), None),
            );
        }
        let wire = hex(row["envelopeHex"].as_str().unwrap());
        let before = snapshot(&world);
        let (validation, _) =
            super::super::bridge::validate_packet(&world, &wire, &json!({})).unwrap();
        assert_eq!(validation["accepted"], row["included"], "admission {name}");
        assert_eq!(snapshot(&world), before, "pure validation {name}");
        let (reply, output) =
            super::super::bridge::apply_packet(&mut world, &wire, &json!({})).unwrap();
        assert_eq!(
            reply["phase"],
            if row["included"] == true {
                "applied"
            } else {
                "rejected"
            },
            "phase {name}"
        );
        let result = output[index(&reply, "transactionResult").unwrap()].clone();
        assert_eq!(
            result,
            hex(row["transactionResultHex"].as_str().unwrap()),
            "result {name}"
        );
        let fees = output[index(&reply, "feeChanges").unwrap()].clone();
        let expected_fees = LedgerEntryChanges(
            row["feeProcessingHex"]
                .as_array()
                .unwrap()
                .iter()
                .map(|value| read(&hex(value.as_str().unwrap())).unwrap())
                .collect::<Vec<_>>()
                .try_into()
                .unwrap(),
        );
        assert_eq!(
            super::super::metadata::grouped(&read::<LedgerEntryChanges>(&fees).unwrap()),
            super::super::metadata::grouped(&expected_fees),
            "fee changes {name}"
        );
        if row["included"] == true {
            let metadata = output[index(&reply, "transactionMeta").unwrap()].clone();
            super::transaction::assert_metadata(
                &read(&metadata).unwrap(),
                &read(&hex(row["transactionMetaHex"].as_str().unwrap())).unwrap(),
                name,
            );
            let witness = output[index(&reply, "replayWitness").unwrap()].clone();
            let after = snapshot(&world);
            let verified = super::super::bridge::verify_packet(
                &world,
                &[wire, witness, result, metadata, fees],
            )
            .unwrap();
            assert_eq!(
                verified.0["verified"], true,
                "complete native replay context {name}"
            );
            assert_eq!(snapshot(&world), after, "pure replay verification {name}");
        } else {
            assert!(reply["transactionMeta"].is_null());
            assert!(reply["replayWitness"].is_null());
            assert_eq!(snapshot(&world), before, "rejected before mutation {name}");
        }
        let expected = row["after"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| {
                (
                    hex(entry["keyHex"].as_str().unwrap()),
                    (hex(entry["entryHex"].as_str().unwrap()), None),
                )
            })
            .collect::<BTreeMap<_, _>>();
        assert_eq!(world.entries, expected, "all native account fields {name}");
        checked += 1;
    }
    assert_eq!(checked, 50);
}
