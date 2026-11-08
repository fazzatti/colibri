use super::*;
use ed25519_dalek::{Signer as _, SigningKey};
fn signature(key: &SigningKey, message: &[u8]) -> DecoratedSignature {
    DecoratedSignature {
        hint: SignatureHint(key.verifying_key().to_bytes()[28..].try_into().unwrap()),
        signature: key.sign(message).to_bytes().to_vec().try_into().unwrap(),
    }
}
fn resign(
    world: &World,
    envelope: &mut FeeBumpTransactionEnvelope,
    inner_key: &SigningKey,
    outer_key: &SigningKey,
    sign_inner: bool,
) {
    let network = world.config.network.as_slice().try_into().unwrap();
    let FeeBumpTransactionInnerTx::Tx(inner) = &mut envelope.tx.inner_tx;
    if sign_inner {
        let hash =
            envelope_auth::envelope_hash(network, &TransactionEnvelope::Tx(inner.clone())).unwrap();
        inner.signatures = vec![signature(inner_key, &hash)].try_into().unwrap();
    }
    let hash =
        envelope_auth::envelope_hash(network, &TransactionEnvelope::TxFeeBump(envelope.clone()))
            .unwrap();
    envelope.signatures = vec![signature(outer_key, &hash)].try_into().unwrap();
}
fn setup() -> (World, SigningKey, SigningKey, FeeBumpTransactionEnvelope) {
    let (inner_key, outer_key) = (
        SigningKey::from_bytes(&[101; 32]),
        SigningKey::from_bytes(&[102; 32]),
    );
    let mut world = World::default();
    add(
        &mut world,
        fixture_signing::account_id(&inner_key),
        10_000_000,
    );
    add(
        &mut world,
        fixture_signing::account_id(&outer_key),
        100_000_000,
    );
    world.config.sequence += 1;
    let mut envelope = FeeBumpTransactionEnvelope {
        tx: FeeBumpTransaction {
            fee_source: MuxedAccount::Ed25519(Uint256(outer_key.verifying_key().to_bytes())),
            fee: 200,
            inner_tx: FeeBumpTransactionInnerTx::Tx(TransactionV1Envelope {
                tx: Transaction {
                    source_account: MuxedAccount::Ed25519(Uint256(
                        inner_key.verifying_key().to_bytes(),
                    )),
                    seq_num: SequenceNumber((100i64 << 32) + 1),
                    fee: 100,
                    operations: vec![Operation {
                        source_account: None,
                        body: OperationBody::SetOptions(SetOptionsOp {
                            home_domain: Some(b"inner".to_vec().try_into().unwrap()),
                            ..Default::default()
                        }),
                    }]
                    .try_into()
                    .unwrap(),
                    ..Default::default()
                },
                signatures: VecM::default(),
            }),
            ext: FeeBumpTransactionExt::V0,
        },
        signatures: VecM::default(),
    };
    resign(&world, &mut envelope, &inner_key, &outer_key, true);
    (world, inner_key, outer_key, envelope)
}
fn validate(world: &World, envelope: &FeeBumpTransactionEnvelope) -> TransactionResult {
    let before = snapshot(world);
    let result = super::super::fee_bump::validate(
        world,
        envelope,
        &super::super::transaction::LedgerContext {
            header_sequence: world.config.sequence,
            validation_sequence: world.config.sequence + 1,
            close_time: decimal_u64(&world.config.timestamp).unwrap(),
        },
        None,
    )
    .unwrap();
    assert_eq!(snapshot(world), before, "all nested outcomes are pure");
    result
}

#[test]
fn pure_wrapper_proof_keeps_outer_inner_and_explicit_policy_domains_separate() {
    let (world, inner_key, outer_key, original) = setup();
    let proof = super::super::fee_bump::proof;
    let before = snapshot(&world);
    assert!(proof(&world, &original).unwrap());
    let mut missing = world.clone();
    missing
        .entries
        .remove(&account_key(&fixture_signing::account_id(&outer_key)).unwrap());
    assert!(!proof(&missing, &original).unwrap());
    let mut unsigned_outer = original.clone();
    unsigned_outer.signatures = VecM::default();
    assert!(!proof(&world, &unsigned_outer).unwrap());
    let mut extra_outer = original.clone();
    extra_outer.signatures = vec![
        original.signatures[0].clone(),
        original.signatures[0].clone(),
    ]
    .try_into()
    .unwrap();
    assert!(!proof(&world, &extra_outer).unwrap());
    let mut unsigned_inner = original.clone();
    let FeeBumpTransactionInnerTx::Tx(inner) = &mut unsigned_inner.tx.inner_tx;
    inner.signatures = VecM::default();
    resign(&world, &mut unsigned_inner, &inner_key, &outer_key, false);
    assert!(!proof(&world, &unsigned_inner).unwrap());
    let mut bypass = world.clone();
    bypass.config.envelope_auth = EnvelopeAuthPolicy::Bypass;
    let bypass_before = snapshot(&bypass);
    assert!(proof(&bypass, &unsigned_outer).unwrap());
    assert!(proof(&bypass, &unsigned_inner).unwrap());
    assert!(matches!(
        validate(&bypass, &unsigned_outer).result,
        TransactionResultResult::TxFeeBumpInnerSuccess(_)
    ));
    assert_eq!(snapshot(&bypass), bypass_before);
    assert_eq!(snapshot(&world), before);
    assert!(
        !proof(&world, &unsigned_outer).unwrap(),
        "explicit bypass never leaks to the strict world"
    );
}
#[test]
fn wrapper_pays_inner_fee_without_waiving_proofs_sequence_or_returning_verified_mutations() {
    let (world, inner_key, outer_key, mut envelope) = setup();
    let result = validate(&world, &envelope);
    assert_eq!(result.fee_charged, 200);
    let TransactionResultResult::TxFeeBumpInnerSuccess(pair) = result.result else {
        panic!("valid fee bump");
    };
    assert_eq!(pair.result.fee_charged, 0);
    let FeeBumpTransactionInnerTx::Tx(inner) = &envelope.tx.inner_tx;
    let ordinary = super::super::transaction::validate_v1(
        &world,
        inner,
        &super::super::transaction::LedgerContext::application(&world).unwrap(),
        None,
    )
    .unwrap();
    assert_eq!(
        ordinary.result,
        TransactionResultResult::TxInsufficientBalance
    );
    let FeeBumpTransactionInnerTx::Tx(inner) = &mut envelope.tx.inner_tx;
    inner.tx.fee = 0;
    resign(&world, &mut envelope, &inner_key, &outer_key, true);
    assert!(matches!(
        validate(&world, &envelope).result,
        TransactionResultResult::TxFeeBumpInnerSuccess(_)
    ));
    let FeeBumpTransactionInnerTx::Tx(inner) = &mut envelope.tx.inner_tx;
    inner.tx.seq_num.0 += 2;
    resign(&world, &mut envelope, &inner_key, &outer_key, true);
    let TransactionResultResult::TxFeeBumpInnerFailed(pair) = validate(&world, &envelope).result
    else {
        panic!("bad inner sequence remains enforced");
    };
    assert_eq!(pair.result.result, InnerTransactionResultResult::TxBadSeq);
}
#[test]
fn outer_and_inner_domains_and_unused_signature_bits_remain_independent() {
    let (world, inner_key, outer_key, original) = setup();
    let mut envelope = original.clone();
    envelope.signatures = VecM::default();
    assert_eq!(
        validate(&world, &envelope).result,
        TransactionResultResult::TxBadAuth
    );
    let mut envelope = original.clone();
    let FeeBumpTransactionInnerTx::Tx(inner) = &mut envelope.tx.inner_tx;
    inner.signatures = VecM::default();
    resign(&world, &mut envelope, &inner_key, &outer_key, false);
    let TransactionResultResult::TxFeeBumpInnerFailed(pair) = validate(&world, &envelope).result
    else {
        panic!("inner proof not supplied by outer");
    };
    assert_eq!(pair.result.result, InnerTransactionResultResult::TxBadAuth);
    let mut envelope = original.clone();
    envelope.signatures = vec![
        envelope.signatures[0].clone(),
        envelope.signatures[0].clone(),
    ]
    .try_into()
    .unwrap();
    assert_eq!(
        validate(&world, &envelope).result,
        TransactionResultResult::TxBadAuthExtra
    );
    let mut envelope = original;
    let FeeBumpTransactionInnerTx::Tx(inner) = &mut envelope.tx.inner_tx;
    inner.signatures = vec![inner.signatures[0].clone(), inner.signatures[0].clone()]
        .try_into()
        .unwrap();
    resign(&world, &mut envelope, &inner_key, &outer_key, false);
    let TransactionResultResult::TxFeeBumpInnerFailed(pair) = validate(&world, &envelope).result
    else {
        panic!("independent inner used bits");
    };
    assert_eq!(
        pair.result.result,
        InnerTransactionResultResult::TxBadAuthExtra
    );
}
#[test]
fn native_outer_fee_rate_rounding_precedence_and_negative_amount_are_exact_and_pure() {
    let (world, inner_key, outer_key, mut envelope) = setup();
    envelope.tx.fee = -1;
    let result = validate(&world, &envelope);
    assert_eq!(result.result, TransactionResultResult::TxMalformed);
    assert_eq!(result.fee_charged, 0);
    envelope.tx.fee = 199;
    let result = validate(&world, &envelope);
    assert_eq!(result.result, TransactionResultResult::TxInsufficientFee);
    assert_eq!(result.fee_charged, 200);
    let FeeBumpTransactionInnerTx::Tx(inner) = &mut envelope.tx.inner_tx;
    inner.tx.fee = u32::MAX;
    envelope.tx.fee = i64::from(u32::MAX) * 2 - 1;
    let result = validate(&world, &envelope);
    assert_eq!(result.result, TransactionResultResult::TxInsufficientFee);
    assert_eq!(result.fee_charged, i64::from(u32::MAX) * 2);
    envelope.tx.fee += 1;
    resign(&world, &mut envelope, &inner_key, &outer_key, true);
    assert_eq!(
        validate(&world, &envelope).result,
        TransactionResultResult::TxInsufficientBalance
    );
}

#[test]
fn original_core_fee_bump_admission_matches_domains_thresholds_fee_precedence_and_nested_results() {
    let path = std::env::var("COLIBRI_FEE_BUMP_VALIDATION_VECTORS").unwrap_or_else(|_| {
        format!(
            "{}/../fixtures/fee-bump-validation-core.json",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    let data: Value = serde_json::from_str(
        &std::fs::read_to_string(path)
            .expect("original Core fee-bump validation oracle required; no skip"),
    )
    .unwrap();
    assert_eq!(data["schema"], 1);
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
    let required = [
        "valid-different-payer",
        "valid-same-payer",
        "zero-inner-fee",
        "maximum-inner-fee",
        "inner-source-exact-reserve",
        "inner-zero-fee-exact-reserve",
        "outer-source-exact-reserve",
        "muxed-inner-and-outer",
        "outer-low-not-medium-threshold",
        "inner-high-operation-threshold",
        "inner-complete-v2-zero",
        "inner-v2-bad-sequence",
        "inner-v2-future-ledger",
        "inner-no-operations",
        "two-inner-operations-below-ordinary-fee",
        "explicit-operation-source",
        "outer-minimum-below",
        "outer-zero-fee",
        "outer-negative-fee",
        "outer-rate-below",
        "outer-rate-equal",
        "outer-rate-above",
        "maximum-inner-rate-one-below",
        "outer-i64-max-full-bid-affordability",
        "outer-missing-account",
        "inner-missing-account",
        "outer-fee-before-account",
        "outer-auth-before-inner-auth",
        "outer-unused-before-inner-auth",
        "outer-balance-before-unused",
        "outer-account-before-inner-shape",
        "outer-master-missing",
        "outer-master-wrong",
        "outer-master-hint",
        "outer-master-network",
        "outer-master-domain",
        "outer-master-duplicate",
        "outer-master-unused",
        "outer-ed-valid",
        "outer-ed-missing",
        "outer-hashx-valid",
        "outer-hashx-missing",
        "outer-payload-valid",
        "outer-payload-missing",
        "outer-weighted-valid",
        "outer-weighted-missing",
        "outer-multi-valid",
        "outer-multi-missing",
        "outer-preauth-valid",
        "outer-preauth-nonmatching",
        "inner-master-missing",
        "inner-master-wrong",
        "inner-master-hint",
        "inner-master-network",
        "inner-master-domain",
        "inner-master-duplicate",
        "inner-master-unused",
        "inner-ed-valid",
        "inner-ed-missing",
        "inner-hashx-valid",
        "inner-hashx-missing",
        "inner-payload-valid",
        "inner-payload-missing",
        "inner-weighted-valid",
        "inner-weighted-missing",
        "inner-multi-valid",
        "inner-multi-missing",
        "inner-preauth-valid",
        "inner-preauth-nonmatching",
        "both-preauth-domains",
        "same-account-both-preauth-domains",
        "both-shared-ed25519-key",
        "shared-key-inner-cannot-supply-outer",
        "sponsored-outer-preauth",
        "sponsored-inner-preauth",
        "outer-payload64",
        "inner-payload64",
        "outer-empty-hashx-preimage",
        "inner-empty-hashx-preimage",
        "outer-multi-one-of-two",
        "outer-weighted-below-threshold",
        "inner-multi-one-of-two",
        "inner-weighted-below-threshold",
    ];
    let expected: std::collections::BTreeSet<_> = required.into_iter().collect();
    assert_eq!(data["casesPerProtocol"], required.len());
    assert_eq!(
        data["caseNames"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_str().unwrap())
            .collect::<std::collections::BTreeSet<_>>(),
        expected
    );
    let rows = data["cases"].as_array().unwrap();
    assert_eq!(rows.len(), required.len() * 2);
    for protocol in [28, 29] {
        assert_eq!(
            rows.iter().filter(|r| r["protocol"] == protocol).count(),
            required.len()
        );
    }
    let mut seen = std::collections::BTreeSet::new();
    for row in rows.iter().filter(|r| r["protocol"] == PROFILE.1) {
        let name = row["name"].as_str().unwrap();
        assert!(seen.insert(name));
        let header: LedgerHeader =
            read(&hex(row["admission"]["headerHex"].as_str().unwrap())).unwrap();
        assert_eq!(header.ledger_version, PROFILE.1);
        assert_eq!(row["admission"]["ledger"], header.ledger_seq);
        assert_eq!(
            row["admission"]["timestamp"].as_str().unwrap(),
            header.scp_value.close_time.0.to_string()
        );
        assert_eq!(row["baseFee"], header.base_fee);
        assert_eq!(row["baseReserve"], header.base_reserve);
        let mut world = World::default();
        world.config.sequence = header.ledger_seq;
        world.config.timestamp = header.scp_value.close_time.0.to_string();
        world.config.network = hex(row["networkIdHex"].as_str().unwrap());
        assert_eq!(world.config.base_fee, header.base_fee);
        assert_eq!(
            info(&world.config).unwrap().base_reserve,
            header.base_reserve
        );
        for value in row["beforeTransaction"].as_array().unwrap() {
            let key = hex(value["keyHex"].as_str().unwrap());
            let bytes = hex(value["entryHex"].as_str().unwrap());
            validate_entry(&read(&key).unwrap(), &read(&bytes).unwrap(), None).unwrap();
            assert!(world.entries.insert(key, (bytes, None)).is_none());
        }
        let TransactionEnvelope::TxFeeBump(envelope) =
            read(&hex(row["envelopeHex"].as_str().unwrap())).unwrap()
        else {
            panic!("original fee-bump envelope required");
        };
        let before = snapshot(&world);
        let result = super::super::fee_bump::validate(
            &world,
            &envelope,
            &super::super::transaction::LedgerContext {
                header_sequence: header.ledger_seq,
                validation_sequence: row["admission"]["validationLedger"]
                    .as_u64()
                    .unwrap()
                    .try_into()
                    .unwrap(),
                close_time: header.scp_value.close_time.0,
            },
            None,
        )
        .unwrap();
        assert_eq!(
            snapshot(&world),
            before,
            "pure outer/inner validation never debits/consumes/removes/stamps: {name}"
        );
        assert_eq!(result, read::<TransactionResult>(&hex(row["resultHex"].as_str().unwrap())).unwrap(), "all outer/inner codes, nominal quote, required fee override, nested hash/fee/operation results: {name}");
        assert_eq!(
            matches!(
                result.result,
                TransactionResultResult::TxFeeBumpInnerSuccess(_)
            ),
            row["admitted"].as_bool().unwrap(),
            "exact original queue admission: {name}"
        );
        if row["admitted"] == true {
            assert!(
                row["application"].is_object(),
                "retain native application evidence for later integration: {name}"
            );
        } else {
            assert!(row["application"].is_null());
        }
    }
    assert_eq!(seen, expected, "all named original variants must execute");
}

#[test]
fn wrapper_application_debits_only_actual_payer_once_and_rejection_is_atomic() {
    let (mut world, inner_key, outer_key, envelope) = setup();
    let before = snapshot(&world);
    let mut unsigned = envelope.clone();
    unsigned.signatures = VecM::default();
    let rejected =
        super::super::fee_bump::apply_with_events(&mut world, unsigned, None, true).unwrap();
    assert!(!rejected.included);
    assert!(rejected.metadata.is_none());
    assert!(rejected.fee_changes.0.is_empty());
    assert_eq!(snapshot(&world), before);
    let result =
        super::super::fee_bump::apply_with_events(&mut world, envelope, None, true).unwrap();
    assert!(result.included);
    assert_eq!(result.result.fee_charged, 200);
    let TransactionResultResult::TxFeeBumpInnerSuccess(pair) = result.result.result else {
        panic!("valid wrapper application");
    };
    assert_eq!(pair.result.fee_charged, 0);
    let inner = load_account(&world, &fixture_signing::account_id(&inner_key)).unwrap();
    let outer = load_account(&world, &fixture_signing::account_id(&outer_key)).unwrap();
    assert_eq!(account(&inner).unwrap().balance, 10_000_000);
    assert_eq!(account(&outer).unwrap().balance, 100_000_000 - 200);
    assert_eq!(account(&inner).unwrap().seq_num.0, (100i64 << 32) + 1);
    assert_eq!(account(&outer).unwrap().seq_num.0, 100i64 << 32);
    let Some(TransactionMeta::V4(meta)) = result.metadata else {
        panic!("native metadata");
    };
    let touched = super::super::metadata::grouped(&meta.tx_changes_before);
    assert_eq!(
        touched.get(&outer.to_key()).unwrap(),
        &vec![
            LedgerEntryChange::State(outer.clone()),
            LedgerEntryChange::Updated(outer)
        ],
        "Core retains the unchanged mutable outer-payer load even with no preauth signer"
    );
}
#[test]
fn charged_wrapper_binds_outer_signatures_and_rechecks_inner_state_without_rechecking_outer_auth() {
    for revoke_inner in [false, true] {
        let (mut world, inner_key, outer_key, envelope) = setup();
        let phase = super::super::fee_bump::prepare_fee(&mut world, &envelope, 100).unwrap();
        let before = snapshot(&world);
        let mut tampered = envelope.clone();
        tampered.signatures = VecM::default();
        assert!(super::super::fee_bump::apply_charged(
            &mut world,
            tampered,
            phase,
            None,
            true,
            &BTreeMap::new()
        )
        .unwrap_err()
        .contains("original signed wrapper"));
        assert_eq!(snapshot(&world), before);
        // A fresh independent world, not another charge in the same scenario.
        let (mut world, _, _, envelope) = setup();
        let phase = super::super::fee_bump::prepare_fee(&mut world, &envelope, 100).unwrap();
        for k in if revoke_inner {
            vec![&outer_key, &inner_key]
        } else {
            vec![&outer_key]
        } {
            assert_eq!(
                super::super::set_options::apply(
                    &mut world,
                    &fixture_signing::account_id(k),
                    &SetOptionsOp {
                        master_weight: Some(0),
                        ..Default::default()
                    },
                    None
                )
                .unwrap(),
                OperationResult::OpInner(OperationResultTr::SetOptions(SetOptionsResult::Success))
            );
        }
        let result = super::super::fee_bump::apply_charged(
            &mut world,
            envelope,
            phase,
            None,
            true,
            &BTreeMap::new(),
        )
        .unwrap();
        assert!(result.included);
        assert_eq!(result.result.fee_charged, 200);
        if revoke_inner {
            let TransactionResultResult::TxFeeBumpInnerFailed(pair) = result.result.result else {
                panic!("current inner proof remains enforced");
            };
            assert_eq!(pair.result.result, InnerTransactionResultResult::TxBadAuth);
        } else {
            assert!(matches!(
                result.result.result,
                TransactionResultResult::TxFeeBumpInnerSuccess(_)
            ));
        }
        assert_eq!(
            account(&load_account(&world, &fixture_signing::account_id(&inner_key)).unwrap())
                .unwrap()
                .seq_num
                .0,
            (100i64 << 32) + 1
        );
    }
}

fn compare_application(row: &Value, world: &mut World) {
    let name = row["name"].as_str().unwrap();
    let TransactionEnvelope::TxFeeBump(envelope) =
        read(&hex(row["envelopeHex"].as_str().unwrap())).unwrap()
    else {
        panic!("original wrapper");
    };
    let native: LedgerCloseMeta =
        read(&hex(row["application"]["metadataHex"].as_str().unwrap())).unwrap();
    let (header, pair, fee_changes, metadata) = match &native {
        LedgerCloseMeta::V1(value) => {
            assert_eq!(value.tx_processing.len(), 1);
            let record = &value.tx_processing[0];
            (
                &value.ledger_header.header,
                &record.result,
                &record.fee_processing,
                &record.tx_apply_processing,
            )
        }
        LedgerCloseMeta::V2(value) => {
            assert_eq!(value.tx_processing.len(), 1);
            let record = &value.tx_processing[0];
            assert_eq!(record.ext, ExtensionPoint::V0);
            assert!(
                record.post_tx_apply_fee_processing.0.is_empty(),
                "Classic wrapper has no refundable Soroban fee: {name}"
            );
            (
                &value.ledger_header.header,
                &record.result,
                &record.fee_processing,
                &record.tx_apply_processing,
            )
        }
        _ => panic!("supported original generalized metadata required"),
    };
    assert_eq!(header.ledger_version, PROFILE.1);
    assert_eq!(header.ledger_seq, world.config.sequence + 1);
    assert_eq!(
        header.scp_value.close_time.0,
        decimal_u64(&world.config.timestamp).unwrap() + 1
    );
    assert_eq!(row["application"]["ledger"], header.ledger_seq);
    assert_eq!(
        row["application"]["timestamp"].as_str().unwrap(),
        header.scp_value.close_time.0.to_string()
    );
    let FeeBumpTransactionInnerTx::Tx(inner) = &envelope.tx.inner_tx;
    let sequences = BTreeMap::from([(
        accounts::from_muxed(&inner.tx.source_account),
        inner.tx.seq_num.0,
    )]);
    world.config.sequence = header.ledger_seq;
    world.config.timestamp = header.scp_value.close_time.0.to_string();
    let config = serde_json::to_value(&world.config).unwrap();
    let phase =
        super::super::fee_bump::prepare_fee(world, &envelope, i64::from(header.base_fee)).unwrap();
    let outcome =
        super::super::fee_bump::apply_charged(world, envelope, phase, None, true, &sequences)
            .unwrap();
    assert!(outcome.included);
    assert_eq!(
        outcome.result, pair.result,
        "all outer/inner fee/hash/result/operation fields: {name}"
    );
    assert_eq!(
        outcome.result,
        read::<TransactionResult>(&hex(row["resultHex"].as_str().unwrap())).unwrap()
    );
    assert_eq!(
        super::super::metadata::grouped(&outcome.fee_changes),
        super::super::metadata::grouped(fee_changes),
        "exact actual payer debit: {name}"
    );
    super::transaction::assert_metadata(outcome.metadata.as_ref().unwrap(), metadata, name);
    let after: BTreeMap<_, _> = row["application"]["after"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| {
            (
                hex(x["keyHex"].as_str().unwrap()),
                (hex(x["entryHex"].as_str().unwrap()), None),
            )
        })
        .collect();
    assert_eq!(
        after.len(),
        row["application"]["after"].as_array().unwrap().len()
    );
    assert_eq!(
        world.entries, after,
        "all physical balances/sequence/signers/sponsors/flags/extensions: {name}"
    );
    assert_eq!(
        serde_json::to_value(&world.config).unwrap(),
        config,
        "no implicit close or Soroban budget/counter changes: {name}"
    );
}
#[test]
fn original_core_wrapper_application_matches_original_successes_and_included_failure_cleanup() {
    let original = format!(
        "{}/../fixtures/fee-bump-validation-core.json",
        env!("CARGO_MANIFEST_DIR")
    );
    let failures = std::env::var("COLIBRI_FEE_BUMP_APPLICATION_VECTORS").unwrap_or_else(|_| {
        format!(
            "{}/../fixtures/fee-bump-application-core.json",
            env!("CARGO_MANIFEST_DIR")
        )
    });
    let required = [
        "failure-distinct-payer",
        "failure-same-payer",
        "failure-outer-preauth",
        "failure-sponsored-outer-preauth",
        "failure-inner-preauth",
        "failure-sponsored-inner-preauth",
        "failure-same-account-both-preauth",
        "failure-multisig-roles",
        "failure-same-account-both-sponsored-preauth",
    ];
    let mut counts = [0usize; 2];
    for (index, path) in [original, failures].into_iter().enumerate() {
        let data: Value = serde_json::from_str(
            &std::fs::read_to_string(path)
                .expect("both original Core corpora required, never skip"),
        )
        .unwrap();
        assert_eq!(data["schema"], 1);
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
        assert_eq!(data["casesPerProtocol"], if index == 0 { 83 } else { 9 });
        let rows = data["cases"].as_array().unwrap();
        assert_eq!(rows.len(), if index == 0 { 166 } else { 18 });
        let mut names = std::collections::BTreeSet::new();
        for row in rows
            .iter()
            .filter(|r| r["protocol"] == PROFILE.1 && r["admitted"] == true)
        {
            let name = row["name"].as_str().unwrap();
            assert!(names.insert(name));
            let admission: LedgerHeader =
                read(&hex(row["admission"]["headerHex"].as_str().unwrap())).unwrap();
            let mut world = World::default();
            world.config.sequence = admission.ledger_seq;
            world.config.timestamp = admission.scp_value.close_time.0.to_string();
            world.config.network = hex(row["networkIdHex"].as_str().unwrap());
            assert_eq!(admission.ledger_version, PROFILE.1);
            assert_eq!(admission.base_fee, world.config.base_fee);
            assert_eq!(
                admission.base_reserve,
                info(&world.config).unwrap().base_reserve
            );
            for entry in row["beforeTransaction"].as_array().unwrap() {
                let key = hex(entry["keyHex"].as_str().unwrap());
                let value = hex(entry["entryHex"].as_str().unwrap());
                validate_entry(&read(&key).unwrap(), &read(&value).unwrap(), None).unwrap();
                assert!(world.entries.insert(key, (value, None)).is_none());
            }
            compare_application(row, &mut world);
            counts[index] += 1;
        }
        if index == 1 {
            assert_eq!(names, required.into_iter().collect());
        }
    }
    assert_eq!(
        counts,
        [34, 9],
        "all admitted original successes and every included failure must apply"
    );
}
