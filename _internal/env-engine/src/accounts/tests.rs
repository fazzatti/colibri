use super::*;

fn identity(byte: u8) -> AccountId {
    AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([byte; 32])))
}

#[test]
fn captured_account_import_is_exact_public_only_duplicate_protected_and_atomic() {
    let mut world = World::default();
    let mut entry = initialize(identity(41), 50_000_000, 17, Some(9)).unwrap();
    let LedgerEntryData::Account(native) = &mut entry.data else {
        unreachable!()
    };
    native.flags = 3;
    native.num_sub_entries = 1;
    native.signers = vec![Signer {
        key: SignerKey::Ed25519(Uint256([42; 32])),
        weight: 2,
    }]
    .try_into()
    .unwrap();
    prepare_v1(native).liabilities.selling = 7;
    let encoded = xdr(&entry).unwrap();
    let config_before = serde_json::to_value(&world.config).unwrap();
    let reply = dispatch(
        &mut world,
        json!({"op":"import_account"}),
        vec![encoded.clone()],
    )
    .unwrap();
    assert_eq!(reply.1[1], encoded);
    assert_eq!(serde_json::to_value(&world.config).unwrap(), config_before);
    let before = fingerprint(&world);
    assert!(dispatch(
        &mut world,
        json!({"op":"import_account"}),
        vec![encoded.clone()]
    )
    .is_err());
    assert_eq!(fingerprint(&world), before);
    dispatch(
        &mut world,
        json!({"op":"import_account","onExists":"replace"}),
        vec![encoded.clone()],
    )
    .unwrap();
    assert_eq!(fingerprint(&world), before);
    for kind in 0..3 {
        let mut bad = entry.clone();
        if kind == 0 {
            bad.last_modified_ledger_seq = 101;
        }
        let LedgerEntryData::Account(a) = &mut bad.data else {
            unreachable!()
        };
        if kind == 1 {
            a.balance = -1;
        }
        if kind == 2 {
            a.seq_num.0 = -1;
        }
        assert!(dispatch(
            &mut world,
            json!({"op":"import_account","onExists":"replace"}),
            vec![xdr(&bad).unwrap()]
        )
        .is_err());
        assert_eq!(fingerprint(&world), before);
    }
    for inputs in [vec![], vec![vec![]], vec![encoded.clone(), encoded.clone()]] {
        assert!(dispatch(
            &mut world,
            json!({"op":"import_account","onExists":"replace"}),
            inputs
        )
        .is_err());
        assert_eq!(fingerprint(&world), before);
    }
}
fn fingerprint(world: &World) -> Vec<u8> {
    let (meta, blobs) = export(world).unwrap();
    packet(meta, blobs)
}

#[test]
fn captured_signer_structure_rejects_account_and_world_import_atomically() {
    let mut target = World::default();
    fixture(&mut target, &json!({"balance":"1"}), &[vec![95; 32]]).unwrap();
    let before = fingerprint(&target);
    let mut valid = initialize(identity(31), 100_000_000, 100, Some(47)).unwrap();
    let LedgerEntryData::Account(account) = &mut valid.data else {
        unreachable!()
    };
    account.signers = vec![40, 41]
        .into_iter()
        .map(|byte| Signer {
            key: SignerKey::Ed25519(Uint256([byte; 32])),
            weight: 1,
        })
        .collect::<Vec<_>>()
        .try_into()
        .unwrap();
    account.num_sub_entries = 2;
    prepare_v2(account).unwrap();
    for kind in 0..3 {
        let mut malformed = valid.clone();
        let LedgerEntryData::Account(account) = &mut malformed.data else {
            unreachable!()
        };
        if kind == 0 {
            let mut signers = account.signers.to_vec();
            signers[1] = signers[0].clone();
            account.signers = signers.try_into().unwrap();
        } else if kind == 1 {
            let mut signers = account.signers.to_vec();
            signers.reverse();
            account.signers = signers.try_into().unwrap();
        } else {
            prepare_v2(account).unwrap().signer_sponsoring_i_ds =
                vec![SponsorshipDescriptor(None)].try_into().unwrap();
        }
        let error = import_entry(
            &mut target,
            &json!({"onExists":"replace"}),
            &[xdr(&malformed).unwrap()],
        )
        .unwrap_err();
        assert!(error.contains("signer"));
        assert_eq!(fingerprint(&target), before);
        let mut forged = World::default();
        forged.entries.insert(
            xdr(&malformed.to_key()).unwrap(),
            (xdr(&malformed).unwrap(), None),
        );
        let (meta, blobs) = export(&forged).unwrap();
        for op in ["validate", "import"] {
            let mut req = meta.clone();
            req["op"] = json!(op);
            let error = dispatch(&mut target, req, blobs.clone()).unwrap_err();
            assert!(error.contains("signer"));
            assert_eq!(fingerprint(&target), before);
        }
    }
}

#[test]
fn captured_historical_weights_stay_exact_and_authorization_clamps_them() {
    use ed25519_dalek::{Signer as _, SigningKey};
    let signer = SigningKey::from_bytes(&[61; 32]);
    let public = signer.verifying_key().to_bytes();
    let contents = [17; 32];
    let proof = DecoratedSignature {
        hint: SignatureHint(public[28..].try_into().unwrap()),
        signature: signer
            .sign(&contents)
            .to_bytes()
            .to_vec()
            .try_into()
            .unwrap(),
    };
    let proofs = vec![proof].try_into().unwrap();
    for weight in [0, 256, u32::MAX] {
        let mut world = World::default();
        let mut entry = initialize(identity(31), 100_000_000, 100, Some(47)).unwrap();
        let LedgerEntryData::Account(account) = &mut entry.data else {
            unreachable!()
        };
        account.num_sub_entries = 1;
        account.thresholds = Thresholds([0, 255, 255, 255]);
        account.signers = vec![Signer {
            key: SignerKey::Ed25519(Uint256(public)),
            weight,
        }]
        .try_into()
        .unwrap();
        let original = xdr(&entry).unwrap();
        let (_, reply) = import_entry(&mut world, &json!({}), &[original.clone()]).unwrap();
        assert_eq!(reply[1], original);
        let LedgerEntryData::Account(account) = &entry.data else {
            unreachable!()
        };
        let mut checker = envelope_auth::SignatureChecker::new(contents, &proofs);
        assert_eq!(
            checker.check_account(account, envelope_auth::Threshold::Low),
            weight != 0
        );
        let (meta, blobs) = export(&world).unwrap();
        let mut restored = World::default();
        let mut req = meta;
        req["op"] = json!("import");
        dispatch(&mut restored, req, blobs).unwrap();
        assert_eq!(fingerprint(&restored), fingerprint(&world));
        assert_eq!(xdr(&entry).unwrap(), original);
    }
}

fn fixture_signing(signers: &[Signer]) -> Value {
    json!({"masterWeight":0,"low":1,"medium":2,"high":255,"signers":signers.iter().enumerate().map(|(index,s)|json!({"key":index+1,"weight":s.weight})).collect::<Vec<_>>()})
}

fn signing_blobs(signers: &[Signer]) -> Vec<Vec<u8>> {
    let mut blobs = vec![vec![31; 32]];
    blobs.extend(signers.iter().map(|s| xdr(&s.key).unwrap()));
    blobs
}

#[test]
fn signing_fixtures_construct_native_authority_sort_keys_and_preserve_default_replacement() {
    let mut world = World::default();
    let signers = vec![
        Signer {
            key: SignerKey::HashX(Uint256([44; 32])),
            weight: 255,
        },
        Signer {
            key: SignerKey::Ed25519(Uint256([43; 32])),
            weight: 2,
        },
        Signer {
            key: SignerKey::PreAuthTx(Uint256([42; 32])),
            weight: 1,
        },
        Signer {
            key: SignerKey::Ed25519SignedPayload(SignerKeyEd25519SignedPayload {
                ed25519: Uint256([45; 32]),
                payload: vec![1, 2, 3].try_into().unwrap(),
            }),
            weight: 254,
        },
    ];
    let (_, reply) = fixture(
        &mut world,
        &json!({"balance":"1","signing":fixture_signing(&signers)}),
        &signing_blobs(&signers),
    )
    .unwrap();
    let entry: LedgerEntry = read(&reply[1]).unwrap();
    let LedgerEntryData::Account(account) = entry.data else {
        panic!("account")
    };
    let mut sorted = signers;
    sorted.sort_by(|a, b| a.key.cmp(&b.key));
    assert_eq!(account.signers.to_vec(), sorted);
    assert_eq!(account.thresholds, Thresholds([0, 1, 2, 255]));
    assert_eq!(account.num_sub_entries, 4);
    assert_eq!(account.balance, 1); // Synthetic fixtures do not execute reserve economics.
    fixture(
        &mut world,
        &json!({"balance":"2","onExists":"replace"}),
        &[vec![31; 32]],
    )
    .unwrap();
    let key = LedgerKey::Account(LedgerKeyAccount {
        account_id: identity(31),
    });
    let entry: LedgerEntry = read(&world.entries[&xdr(&key).unwrap()].0).unwrap();
    let LedgerEntryData::Account(account) = entry.data else {
        panic!("account")
    };
    assert_eq!(account.signers.to_vec(), sorted);
    assert_eq!(account.thresholds, Thresholds([0, 1, 2, 255]));
    assert_eq!(account.balance, 2);
}

#[test]
fn signing_fixture_replacement_preserves_extensions_and_uses_shared_sponsor_removal() {
    let mut world = World::default();
    let mut owner = initialize(identity(31), 9_000_000_000, 100, Some(47)).unwrap();
    let LedgerEntryData::Account(account) = &mut owner.data else {
        unreachable!()
    };
    account.flags = 3;
    account.home_domain = b"fixture.example".to_vec().try_into().unwrap();
    account.inflation_dest = Some(identity(39));
    account.num_sub_entries = 5;
    account.signers = vec![
        Signer {
            key: SignerKey::Ed25519(Uint256([40; 32])),
            weight: 1,
        },
        Signer {
            key: SignerKey::Ed25519(Uint256([41; 32])),
            weight: 1,
        },
    ]
    .try_into()
    .unwrap();
    prepare_v1(account).liabilities = Liabilities {
        buying: 19,
        selling: 23,
    };
    let v2 = prepare_v2(account).unwrap();
    v2.num_sponsored = 1;
    v2.num_sponsoring = 2;
    v2.signer_sponsoring_i_ds = vec![
        SponsorshipDescriptor(Some(identity(50))),
        SponsorshipDescriptor(None),
    ]
    .try_into()
    .unwrap();
    let v3 = prepare_v3(account).unwrap();
    v3.seq_ledger = 77;
    v3.seq_time = TimePoint(88);
    let mut sponsor = initialize(identity(50), 100, 100, Some(7)).unwrap();
    let LedgerEntryData::Account(account) = &mut sponsor.data else {
        unreachable!()
    };
    prepare_v2(account).unwrap().num_sponsoring = 1;
    for entry in [&owner, &sponsor] {
        world
            .entries
            .insert(xdr(&entry.to_key()).unwrap(), (xdr(entry).unwrap(), None));
    }
    let signers = vec![
        Signer {
            key: SignerKey::Ed25519(Uint256([42; 32])),
            weight: 3,
        },
        Signer {
            key: SignerKey::Ed25519(Uint256([41; 32])),
            weight: 2,
        },
    ];
    configure_signing(
        &mut world,
        &json!({"signing":fixture_signing(&signers)}),
        &signing_blobs(&signers),
    )
    .unwrap();
    let updated: LedgerEntry = read(&world.entries[&xdr(&owner.to_key()).unwrap()].0).unwrap();
    let LedgerEntryData::Account(a) = updated.data else {
        unreachable!()
    };
    let LedgerEntryData::Account(original) = owner.data else {
        unreachable!()
    };
    assert_eq!(
        (
            a.balance,
            a.seq_num,
            a.flags,
            a.home_domain,
            a.inflation_dest
        ),
        (
            original.balance,
            original.seq_num,
            original.flags,
            original.home_domain,
            original.inflation_dest
        )
    );
    assert_eq!(a.num_sub_entries, 5);
    assert_eq!(a.thresholds, Thresholds([0, 1, 2, 255]));
    let AccountEntryExt::V1(v1) = a.ext else {
        unreachable!()
    };
    assert_eq!(
        v1.liabilities,
        Liabilities {
            buying: 19,
            selling: 23
        }
    );
    let AccountEntryExtensionV1Ext::V2(v2) = v1.ext else {
        unreachable!()
    };
    assert_eq!((v2.num_sponsored, v2.num_sponsoring), (0, 2));
    assert_eq!(
        v2.signer_sponsoring_i_ds.to_vec(),
        vec![SponsorshipDescriptor(None); 2]
    );
    let AccountEntryExtensionV2Ext::V3(v3) = v2.ext else {
        unreachable!()
    };
    assert_eq!((v3.seq_ledger, v3.seq_time), (77, TimePoint(88)));
    let sponsor: LedgerEntry = read(&world.entries[&xdr(&sponsor.to_key()).unwrap()].0).unwrap();
    let LedgerEntryData::Account(mut sponsor) = sponsor.data else {
        unreachable!()
    };
    assert_eq!(prepare_v2(&mut sponsor).unwrap().num_sponsoring, 0);
}

#[test]
fn signing_fixture_invalid_keys_weights_shapes_and_counts_reject_atomically() {
    let mut world = World::default();
    fixture(&mut world, &json!({"balance":"1"}), &[vec![31; 32]]).unwrap();
    let before = fingerprint(&world);
    let signer = Signer {
        key: SignerKey::Ed25519(Uint256([32; 32])),
        weight: 1,
    };
    let valid = fixture_signing(&[signer.clone()]);
    let blobs = signing_blobs(&[signer.clone()]);
    let mut invalid = vec![Value::Null, json!({}), json!({"masterWeight":1})];
    for field in ["masterWeight", "low", "medium", "high"] {
        for value in [json!(-1), json!(256), json!(1.5), json!("1"), Value::Null] {
            let mut state = valid.clone();
            state[field] = value;
            invalid.push(state);
        }
    }
    for weight in [json!(0), json!(256), json!(-1), json!(1.5)] {
        let mut state = valid.clone();
        state["signers"][0]["weight"] = weight;
        invalid.push(state);
    }
    let mut extra = valid.clone();
    extra["ignored"] = json!(true);
    invalid.push(extra);
    for state in invalid {
        assert!(configure_signing(&mut world, &json!({"signing":state}), &blobs).is_err());
        assert_eq!(fingerprint(&world), before);
    }
    for signers in [
        vec![signer.clone(), signer.clone()],
        vec![Signer {
            key: SignerKey::Ed25519(Uint256([31; 32])),
            weight: 1,
        }],
        vec![Signer {
            key: SignerKey::Ed25519SignedPayload(SignerKeyEd25519SignedPayload {
                ed25519: Uint256([32; 32]),
                payload: Default::default(),
            }),
            weight: 1,
        }],
        vec![signer.clone(); 21],
    ] {
        assert!(configure_signing(
            &mut world,
            &json!({"signing":fixture_signing(&signers)}),
            &signing_blobs(&signers)
        )
        .is_err());
        assert_eq!(fingerprint(&world), before);
    }
    for bad in [
        vec![],
        vec![vec![31; 31]],
        vec![vec![31; 32], vec![]],
        vec![vec![31; 32], vec![255; 4]],
    ] {
        assert!(configure_signing(&mut world, &json!({"signing":valid}), &bad).is_err());
        assert_eq!(fingerprint(&world), before);
    }
    let maximum: Vec<_> = (40..60)
        .map(|byte| Signer {
            key: SignerKey::Ed25519(Uint256([byte; 32])),
            weight: 1,
        })
        .collect();
    configure_signing(
        &mut world,
        &json!({"signing":fixture_signing(&maximum)}),
        &signing_blobs(&maximum),
    )
    .unwrap();
    configure_signing(
        &mut world,
        &json!({"signing":fixture_signing(&[])}),
        &signing_blobs(&[]),
    )
    .unwrap();
}

#[test]
fn core_initial_fields_and_ledger_sequences_are_exact_at_supported_boundaries() {
    for (ledger, expected) in [
        (0, 0),
        (1, 4_294_967_296),
        (100, 429_496_729_600),
        (i32::MAX as u32, 9_223_372_032_559_808_512),
    ] {
        let entry = initialize(identity(31), 9_007_199_254_740_993, ledger, None).unwrap();
        assert_eq!(entry.last_modified_ledger_seq, ledger);
        assert_eq!(entry.ext, LedgerEntryExt::V0);
        let LedgerEntryData::Account(account) = entry.data else {
            panic!("account")
        };
        assert_eq!(account.account_id, identity(31));
        assert_eq!(account.balance, 9_007_199_254_740_993);
        assert_eq!(account.seq_num.0, expected);
        assert_eq!(account.thresholds, Thresholds([1, 0, 0, 0]));
        assert_eq!(account.num_sub_entries, 0);
        assert_eq!(account.flags, 0);
        assert!(account.signers.is_empty());
        assert!(account.home_domain.is_empty());
        assert_eq!(account.inflation_dest, None);
        assert_eq!(account.ext, AccountEntryExt::V0);
        if ledger != 0 {
            assert_ne!(account.seq_num.0, 0, "former zero default is not canonical");
        }
    }
}

#[test]
fn canonical_creation_rejects_overflow_and_keeps_explicit_sequence_controls_distinct() {
    for ledger in [i32::MAX as u32 + 1, u32::MAX] {
        for sequence in [None, Some(0), Some(i64::MAX)] {
            assert_eq!(
                initialize(identity(31), 1, ledger, sequence).unwrap_err(),
                "overflowed getStartingSequenceNumber"
            );
        }
    }
    for invalid in [i64::MIN, -1] {
        assert!(initialize(identity(31), invalid, 100, None).is_err());
        assert!(initialize(identity(31), 1, 100, Some(invalid)).is_err());
    }
    for sequence in [0, 1, 9_007_199_254_740_993, i64::MAX] {
        let entry = initialize(identity(31), i64::MAX, 100, Some(sequence)).unwrap();
        let LedgerEntryData::Account(account) = entry.data else {
            panic!("account")
        };
        assert_eq!(account.seq_num.0, sequence);
        assert_eq!(account.balance, i64::MAX);
    }
}

#[test]
fn raw_fixture_creation_is_fee_free_purely_synthetic_and_duplicate_protected() {
    let mut world = World::default();
    world.config.sequence = 123;
    let config = serde_json::to_value(&world.config).unwrap();
    let request = json!({"op":"account","balance":"17"});
    let reply = dispatch(&mut world, request.clone(), vec![vec![31; 32]]).unwrap();
    let entry: LedgerEntry = read(&reply.1[1]).unwrap();
    assert_eq!(entry, initialize(identity(31), 17, 123, None).unwrap());
    assert_eq!(serde_json::to_value(&world.config).unwrap(), config);
    assert_eq!(world.entries.len(), 1);
    assert!(world.archive.is_empty());
    assert!(world.ttl_entries.is_empty());
    let before = fingerprint(&world);
    assert!(dispatch(&mut world, request, vec![vec![31; 32]])
        .unwrap_err()
        .contains("onExists: replace"));
    assert_eq!(fingerprint(&world), before);
    for meta in [
        json!({"op":"account","balance":"17","onExists":"merge"}),
        json!({"op":"account","balance":"17","onExists":true}),
        json!({"op":"account","balance":"17","sequence":1}),
        json!({"op":"account","balance":"-1"}),
        json!({"op":"account","balance":"9223372036854775808"}),
    ] {
        assert!(dispatch(&mut world, meta, vec![vec![32; 32]]).is_err());
        assert_eq!(fingerprint(&world), before);
    }
    for blobs in [vec![], vec![vec![31; 31]], vec![vec![31; 32], vec![]]] {
        assert!(dispatch(&mut world, json!({"op":"account","balance":"17"}), blobs).is_err());
        assert_eq!(fingerprint(&world), before);
    }
}

#[test]
fn explicit_fixture_replacement_preserves_unrelated_partial_native_state_and_default_sequence() {
    let mut original = initialize(identity(31), 1234, 100, Some(7)).unwrap();
    original.ext = LedgerEntryExt::V1(LedgerEntryExtensionV1 {
        ext: LedgerEntryExtensionV1Ext::V0,
        sponsoring_id: SponsorshipDescriptor(Some(identity(99))),
    });
    let LedgerEntryData::Account(account) = &mut original.data else {
        panic!("account")
    };
    account.flags = 10;
    account.thresholds = Thresholds([0, 2, 128, 255]);
    account.num_sub_entries = 3;
    account.home_domain = b"example.test".to_vec().try_into().unwrap();
    account.inflation_dest = Some(identity(98));
    account.signers = vec![Signer {
        key: SignerKey::Ed25519(Uint256([41; 32])),
        weight: 200,
    }]
    .try_into()
    .unwrap();
    account.ext = AccountEntryExt::V1(AccountEntryExtensionV1 {
        liabilities: Liabilities {
            buying: 17,
            selling: 19,
        },
        ext: AccountEntryExtensionV1Ext::V2(AccountEntryExtensionV2 {
            num_sponsored: 1,
            num_sponsoring: 2,
            signer_sponsoring_i_ds: vec![SponsorshipDescriptor(Some(identity(99)))]
                .try_into()
                .unwrap(),
            ext: AccountEntryExtensionV2Ext::V3(AccountEntryExtensionV3 {
                ext: ExtensionPoint::V0,
                seq_ledger: 91,
                seq_time: TimePoint(9_007_199_254_740_993),
            }),
        }),
    });
    // Explicit partial fixture: absent trustline/sponsor entries do not authorize
    // reconstructing or zeroing its native counters. This is not a whole-ledger
    // invariant or canonical sponsorship-operation qualification.
    for sequence in [None, Some(11)] {
        let mut world = World::default();
        world.config.sequence = 123;
        let key = xdr(&original.to_key()).unwrap();
        world
            .entries
            .insert(key.clone(), (xdr(&original).unwrap(), None));
        let mut request = json!({"op":"account","balance":"99","onExists":"replace"});
        if let Some(sequence) = sequence {
            request["sequence"] = json!(sequence.to_string());
        }
        dispatch(&mut world, request, vec![vec![31; 32]]).unwrap();
        let mut expected = original.clone();
        expected.last_modified_ledger_seq = 123;
        let LedgerEntryData::Account(account) = &mut expected.data else {
            panic!("account")
        };
        account.balance = 99;
        account.seq_num = SequenceNumber(sequence.unwrap_or(7));
        assert_eq!(world.entries[&key].0, xdr(&expected).unwrap());
        assert_eq!(world.entries.len(), 1);
    }
}
