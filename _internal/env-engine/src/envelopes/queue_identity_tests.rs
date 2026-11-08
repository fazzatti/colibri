// Copyright 2026 Colibri contributors. Core-derived predicates are attributed
// in envelopes.rs to Stellar Development Foundation (Apache-2.0), a9d72b0.
use super::*;

fn captured() -> TransactionEnvelope {
    let corpus: Value = serde_json::from_str(include_str!(
        "../../fixtures/soroban-post-removal-followup-core-native.json"
    ))
    .unwrap();
    let rows = corpus["cases"].as_array().unwrap();
    let row = rows
        .iter()
        .find(|row| row["protocol"] == PROFILE.1)
        .unwrap();
    let value = row["envelopeXdr"].as_str().unwrap();
    let bytes = (0..value.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&value[i..i + 2], 16).unwrap())
        .collect::<Vec<_>>();
    read(&bytes).unwrap()
}

fn signature(marker: u8) -> DecoratedSignature {
    DecoratedSignature {
        hint: SignatureHint([marker; 4]),
        signature: vec![marker; 64].try_into().unwrap(),
    }
}

#[test]
fn captured_full_signed_hash_is_distinct_from_the_network_signing_identity() {
    let envelope = captured();
    let hash = full_hash(&envelope).unwrap();
    let expected = [
        0x64, 0x7b, 0xce, 0x97, 0x65, 0xfe, 0x8a, 0x2f, 0xdd, 0x39, 0xfe, 0x53, 0x69, 0xad, 0x54,
        0x45, 0xef, 0x21, 0xe3, 0xa9, 0xbe, 0x24, 0x66, 0x09, 0xbf, 0x49, 0xc3, 0x27, 0x89, 0xff,
        0x16, 0xf0,
    ];
    assert_eq!(hash, expected);
    let first = envelope_auth::envelope_hash([1; 32], &envelope).unwrap();
    let second = envelope_auth::envelope_hash([2; 32], &envelope).unwrap();
    assert_ne!(first, second);
    assert_ne!(first, hash);
    assert_eq!(full_hash(&envelope).unwrap(), hash);
    let mut altered = envelope.clone();
    let TransactionEnvelope::TxFeeBump(wrapper) = &mut altered else {
        panic!("captured fee bump")
    };
    wrapper.signatures = vec![signature(92)].try_into().unwrap();
    assert_ne!(full_hash(&altered).unwrap(), hash);
    assert_eq!(
        envelope_auth::envelope_hash([1; 32], &altered).unwrap(),
        first
    );
    assert!(!queue_duplicate(&envelope, &altered).unwrap());
}

#[test]
fn signed_inner_duplicate_relationship_is_directional_and_never_body_hash_only() {
    let envelope = captured();
    let TransactionEnvelope::TxFeeBump(wrapper) = &envelope else {
        panic!("captured fee bump")
    };
    let FeeBumpTransactionInnerTx::Tx(inner) = &wrapper.tx.inner_tx;
    let ordinary = TransactionEnvelope::Tx(inner.clone());
    assert!(queue_duplicate(&envelope, &envelope).unwrap());
    assert!(queue_duplicate(&ordinary, &ordinary).unwrap());
    assert!(queue_duplicate(&envelope, &ordinary).unwrap());
    assert!(!queue_duplicate(&ordinary, &envelope).unwrap());

    let mut changed_inner = inner.clone();
    changed_inner.signatures = vec![signature(31)].try_into().unwrap();
    let incoming = TransactionEnvelope::Tx(changed_inner.clone());
    assert_eq!(
        envelope_auth::envelope_hash([3; 32], &ordinary).unwrap(),
        envelope_auth::envelope_hash([3; 32], &incoming).unwrap(),
    );
    assert!(!queue_duplicate(&ordinary, &incoming).unwrap());
    assert!(!queue_duplicate(&envelope, &incoming).unwrap());
    let mut changed_wrapper = wrapper.clone();
    changed_wrapper.tx.inner_tx = FeeBumpTransactionInnerTx::Tx(changed_inner);
    let wrapped_incoming = TransactionEnvelope::TxFeeBump(changed_wrapper);
    assert!(!queue_duplicate(&envelope, &wrapped_incoming).unwrap());
    assert!(queue_duplicate(&wrapped_incoming, &incoming).unwrap());
}

#[test]
fn native_hash_keeps_muxed_fields_and_requires_explicit_legacy_ingress_conversion() {
    let legacy = TransactionEnvelope::TxV0(TransactionV0Envelope {
        tx: TransactionV0 {
            source_account_ed25519: Uint256([11; 32]),
            fee: 100,
            seq_num: SequenceNumber(44),
            time_bounds: None,
            memo: Memo::None,
            operations: VecM::default(),
            ext: TransactionV0Ext::V0,
        },
        signatures: vec![signature(18)].try_into().unwrap(),
    });
    assert!(full_hash(&legacy).is_err());
    assert!(queue_duplicate(&legacy, &legacy).is_err());
    let native = canonical(&legacy);
    assert!(queue_duplicate(&native, &native).unwrap());
    assert!(queue_duplicate(&native, &legacy).is_err());
    assert!(queue_duplicate(&legacy, &native).is_err());
    let TransactionEnvelope::Tx(original) = &native else {
        panic!("converted v1")
    };
    assert_eq!(
        original.signatures,
        match &legacy {
            TransactionEnvelope::TxV0(v0) => v0.signatures.clone(),
            _ => unreachable!(),
        }
    );
    let mut muxed = original.clone();
    muxed.tx.source_account = MuxedAccount::MuxedEd25519(MuxedAccountMed25519 {
        id: 0,
        ed25519: Uint256([11; 32]),
    });
    let muxed = TransactionEnvelope::Tx(muxed);
    assert_ne!(full_hash(&native).unwrap(), full_hash(&muxed).unwrap());
    assert!(!queue_duplicate(&native, &muxed).unwrap());
    assert_eq!(canonical(&native), native);
}
