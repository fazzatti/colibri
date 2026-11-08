use super::*;
use ed25519_dalek::{Signer as _, SigningKey};

const HASH: [u8; 32] = [17; 32];

fn ed(seed: u8, weight: u32) -> (SigningKey, Signer) {
    let key = SigningKey::from_bytes(&[seed; 32]);
    let signer = Signer {
        key: SignerKey::Ed25519(Uint256(key.verifying_key().to_bytes())),
        weight,
    };
    (key, signer)
}

fn proof(key: &SigningKey, message: &[u8]) -> DecoratedSignature {
    let public = key.verifying_key().to_bytes();
    DecoratedSignature {
        hint: SignatureHint(public[28..].try_into().unwrap()),
        signature: key.sign(message).to_bytes().to_vec().try_into().unwrap(),
    }
}

fn account(master: &SigningKey, thresholds: [u8; 4], signers: Vec<Signer>) -> AccountEntry {
    AccountEntry {
        account_id: AccountId(PublicKey::PublicKeyTypeEd25519(Uint256(
            master.verifying_key().to_bytes(),
        ))),
        thresholds: Thresholds(thresholds),
        signers: signers.try_into().unwrap(),
        ..AccountEntry::default()
    }
}

fn hash_x(preimage: &[u8], weight: u32) -> (Signer, DecoratedSignature) {
    let hash: [u8; 32] = Sha256::digest(preimage).into();
    (
        Signer {
            key: SignerKey::HashX(Uint256(hash)),
            weight,
        },
        DecoratedSignature {
            hint: SignatureHint(hash[28..].try_into().unwrap()),
            signature: preimage.to_vec().try_into().unwrap(),
        },
    )
}

fn hex_bytes(value: &str) -> Vec<u8> {
    value
        .as_bytes()
        .chunks_exact(2)
        .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
        .collect()
}

#[test]
fn independent_sdk_envelope_hashes_and_both_signature_domains_match() {
    let vectors: Value =
        serde_json::from_str(include_str!("../../fixtures/envelope-signatures.json")).unwrap();
    let network: [u8; 32] = hex_bytes(vectors["networkIdHex"].as_str().unwrap())
        .try_into()
        .unwrap();
    for (field, public) in [
        ("ordinary", "sourcePublicKeyHex"),
        ("feeBump", "payerPublicKeyHex"),
    ] {
        let encoded = hex_bytes(vectors[field]["envelopeHex"].as_str().unwrap());
        let envelope: TransactionEnvelope = read(&encoded).unwrap();
        let hash = envelope_hash(network, &envelope).unwrap();
        assert_eq!(
            hash.as_slice(),
            hex_bytes(vectors[field]["hashHex"].as_str().unwrap())
        );
        let signatures = match &envelope {
            TransactionEnvelope::Tx(e) => &e.signatures,
            TransactionEnvelope::TxFeeBump(e) => &e.signatures,
            _ => panic!("fixture envelope"),
        };
        let signer = Signer {
            key: SignerKey::Ed25519(Uint256(
                hex_bytes(vectors[public].as_str().unwrap())
                    .try_into()
                    .unwrap(),
            )),
            weight: 1,
        };
        let mut checker = SignatureChecker::new(hash, signatures);
        assert!(checker.check_signers(&[signer.clone()], 1));
        assert!(checker.all_signatures_used());
        let mut wrong_network = network;
        wrong_network[0] ^= 1;
        assert!(!SignatureChecker::new(
            envelope_hash(wrong_network, &envelope).unwrap(),
            signatures
        )
        .check_signers(&[signer], 1));
        let mut outer_changed = envelope.clone();
        let outer_signatures = match &mut outer_changed {
            TransactionEnvelope::Tx(e) => &mut e.signatures,
            TransactionEnvelope::TxFeeBump(e) => &mut e.signatures,
            _ => panic!("fixture envelope"),
        };
        *outer_signatures = VecM::default();
        assert_eq!(envelope_hash(network, &outer_changed).unwrap(), hash);
        if let TransactionEnvelope::TxFeeBump(e) = &mut outer_changed {
            let FeeBumpTransactionInnerTx::Tx(inner) = &mut e.tx.inner_tx;
            inner.signatures = VecM::default();
            assert_ne!(envelope_hash(network, &outer_changed).unwrap(), hash);
        }
    }
    assert!(envelope_hash(
        network,
        &TransactionEnvelope::TxV0(TransactionV0Envelope::default())
    )
    .is_err());
}

#[test]
fn disabled_master_two_of_three_and_all_operation_thresholds_reuse_real_proofs() {
    let (master, _) = ed(1, 1);
    let (a, sa) = ed(2, 1);
    let (b, sb) = ed(3, 1);
    let (c, sc) = ed(4, 1);
    let account = account(&master, [0, 2, 2, 3], vec![sa, sb, sc]);
    let before = xdr(&account).unwrap();
    let proofs = vec![proof(&b, &HASH), proof(&a, &HASH)].try_into().unwrap();
    let mut checker = SignatureChecker::new(HASH, &proofs);
    assert!(checker.check_account(&account, Threshold::Low));
    assert!(checker.check_account(&account, Threshold::Medium));
    assert!(!checker.check_account(&account, Threshold::High));
    assert!(checker.all_signatures_used());
    assert_eq!(xdr(&account).unwrap(), before);
    let all = vec![proof(&a, &HASH), proof(&b, &HASH), proof(&c, &HASH)]
        .try_into()
        .unwrap();
    let mut checker = SignatureChecker::new(HASH, &all);
    assert!(checker.check_account(&account, Threshold::Low));
    assert!(!checker.all_signatures_used());
    assert!(checker.check_account(&account, Threshold::High));
    assert!(checker.all_signatures_used());
    let disabled = vec![proof(&master, &HASH)].try_into().unwrap();
    assert!(!SignatureChecker::new(HASH, &disabled).check_account(&account, Threshold::Low));
}

#[test]
fn master_weight_threshold_boundaries_and_zero_threshold_match_core_traversal() {
    let (key, signer) = ed(6, 1);
    let sigs = vec![proof(&key, &HASH)].try_into().unwrap();
    for weight in [0, 1, 2, 254, 255] {
        for threshold in [0, 1, 2, 254, 255] {
            let account = account(&key, [weight, threshold, threshold, threshold], vec![]);
            let expected = weight != 0 && weight >= threshold;
            assert_eq!(
                SignatureChecker::new(HASH, &sigs).check_account(&account, Threshold::Low),
                expected
            );
        }
    }
    let empty = VecM::default();
    assert!(!SignatureChecker::new(HASH, &empty).check_signers(&[signer.clone()], 0));
    let zero = Signer {
        weight: 0,
        ..signer
    };
    assert!(SignatureChecker::new(HASH, &sigs).check_signers(&[zero], 0));
}

#[test]
fn source_and_operation_accounts_can_share_a_proof_without_globally_consuming_it() {
    let (key, signer) = ed(7, 2);
    let (other, _) = ed(8, 1);
    let sigs = vec![proof(&key, &HASH)].try_into().unwrap();
    let a = account(&key, [2, 2, 2, 2], vec![]);
    let b = account(&other, [0, 2, 2, 2], vec![signer]);
    let mut checker = SignatureChecker::new(HASH, &sigs);
    assert!(checker.check_account(&a, Threshold::Low));
    assert!(checker.check_account(&b, Threshold::Medium));
    assert!(checker.all_signatures_used());
    assert_eq!(checker.verification_count(), 2);
}

#[test]
fn duplicate_and_unused_decorated_signatures_do_not_add_a_signer_twice() {
    let (key, signer) = ed(9, 1);
    let sigs = vec![proof(&key, &HASH); 2].try_into().unwrap();
    let mut checker = SignatureChecker::new(HASH, &sigs);
    assert!(!checker.check_signers(&[signer.clone()], 2));
    assert!(!checker.all_signatures_used());
    assert_eq!(checker.verification_count(), 1);
    let mut checker = SignatureChecker::new(HASH, &sigs);
    assert!(checker.check_signers(&[signer], 1));
    assert!(!checker.all_signatures_used());
}

#[test]
fn matching_preauth_is_first_weighted_and_never_consumes_a_decorated_signature() {
    let (key, ed) = ed(10, 1);
    let sigs = vec![proof(&key, &HASH)].try_into().unwrap();
    for weight in [0, 1, 255, 256, u32::MAX] {
        let pre = Signer {
            key: SignerKey::PreAuthTx(Uint256(HASH)),
            weight,
        };
        let mut checker = SignatureChecker::new(HASH, &sigs);
        assert_eq!(
            checker.check_signers(&[ed.clone(), pre.clone()], 255),
            weight >= 255
        );
        if weight >= 255 {
            assert!(!checker.all_signatures_used());
            assert_eq!(checker.verification_count(), 0);
        }
        let empty = VecM::default();
        assert!(!SignatureChecker::new(HASH, &empty).check_signers(&[pre.clone()], 256));
        assert!(!SignatureChecker::new([18; 32], &empty).check_signers(&[pre.clone()], 1));
        assert!(!SignatureChecker::new(HASH, &sigs).verify_decorated(&sigs[0], &pre.key));
    }
    let (hashx, hxproof) = hash_x(b"preimage", 1);
    let proofs = vec![proof(&key, &HASH), hxproof].try_into().unwrap();
    let pre = Signer {
        key: SignerKey::PreAuthTx(Uint256(HASH)),
        weight: 1,
    };
    let mut checker = SignatureChecker::new(HASH, &proofs);
    assert!(checker.check_signers(&[ed, hashx, pre], 2));
    assert_eq!(checker.used, [false, true]);
    assert_eq!(checker.verification_count(), 0);
}

#[test]
fn hash_x_verifies_empty_short_and_maximum_preimages_and_respects_hint_and_weight() {
    for preimage in [vec![], vec![1], vec![7; 64]] {
        let (signer, signature) = hash_x(&preimage, 2);
        let proofs = vec![signature.clone()].try_into().unwrap();
        let mut checker = SignatureChecker::new(HASH, &proofs);
        assert!(checker.check_signers(&[signer.clone()], 2));
        assert!(checker.all_signatures_used());
        assert_eq!(checker.verification_count(), 0);
        assert!(!SignatureChecker::new(HASH, &proofs).check_signers(&[signer.clone()], 3));
        let mut wrong = signature.clone();
        wrong.hint.0[0] ^= 1;
        let proofs = vec![wrong].try_into().unwrap();
        assert!(!SignatureChecker::new(HASH, &proofs).check_signers(&[signer.clone()], 1));
        let mut wrong = signature;
        wrong.signature = vec![8; 3].try_into().unwrap();
        let proofs = vec![wrong].try_into().unwrap();
        assert!(!SignatureChecker::new(HASH, &proofs).check_signers(&[signer], 1));
    }
    let oversized: Result<Signature, _> = vec![0; 65].try_into();
    assert!(oversized.is_err());
}

#[test]
fn payload_proof_uses_its_own_bytes_and_exact_empty_short_and_tail_hint_rules() {
    let (key, _) = ed(20, 1);
    let public = key.verifying_key().to_bytes();
    let cases = [
        (vec![], [0, 0, 0, 0]),
        (vec![1], [1, 0, 0, 0]),
        (vec![1, 2, 3], [1, 2, 3, 0]),
        (vec![1, 2, 3, 4], [1, 2, 3, 4]),
        ((0..64).collect::<Vec<u8>>(), [60, 61, 62, 63]),
    ];
    for (payload, payload_tail) in cases {
        let key_data = SignerKeyEd25519SignedPayload {
            ed25519: Uint256(public),
            payload: payload.clone().try_into().unwrap(),
        };
        let signer = Signer {
            key: SignerKey::Ed25519SignedPayload(key_data),
            weight: 2,
        };
        let mut signed = proof(&key, &payload);
        signed.hint = SignatureHint(std::array::from_fn(|i| public[28 + i] ^ payload_tail[i]));
        let proofs = vec![signed.clone()].try_into().unwrap();
        let mut checker = SignatureChecker::new(HASH, &proofs);
        assert!(checker.check_signers(&[signer.clone()], 2));
        assert!(checker.all_signatures_used());
        assert_eq!(checker.verification_count(), 1);
        assert!(SignatureChecker::new([99; 32], &proofs).check_signers(&[signer.clone()], 2));
        assert!(!SignatureChecker::new(HASH, &proofs).check_signers(&[signer.clone()], 3));
        let mut wrong = signed.clone();
        wrong.hint.0[0] ^= 1;
        let proofs = vec![wrong].try_into().unwrap();
        assert!(!SignatureChecker::new(HASH, &proofs).check_signers(&[signer.clone()], 1));
        let mut wrong = signed;
        wrong.signature = key.sign(&HASH).to_bytes().to_vec().try_into().unwrap();
        let proofs = vec![wrong].try_into().unwrap();
        assert!(!SignatureChecker::new(HASH, &proofs).check_signers(&[signer], 1));
    }
}

#[test]
fn wrong_hash_hint_width_scalar_and_weak_key_fail_without_authority_or_unused_bits() {
    let (key, signer) = ed(21, 1);
    let valid = proof(&key, &HASH);
    let proofs = vec![valid.clone()].try_into().unwrap();
    assert!(!SignatureChecker::new([22; 32], &proofs).check_signers(&[signer.clone()], 1));
    for variant in 0..4 {
        let mut invalid = valid.clone();
        match variant {
            0 => invalid.hint.0[0] ^= 1,
            1 => invalid.signature = vec![0; 63].try_into().unwrap(),
            2 => invalid.signature = vec![0; 64].try_into().unwrap(),
            _ => {
                let mut bytes = valid.signature.to_vec();
                bytes[32..].fill(255);
                invalid.signature = bytes.try_into().unwrap();
            }
        }
        let proofs = vec![invalid].try_into().unwrap();
        let mut checker = SignatureChecker::new(HASH, &proofs);
        assert!(!checker.check_signers(&[signer.clone()], 1));
        assert!(!checker.all_signatures_used());
        assert_eq!(
            checker.verification_count(),
            if variant < 2 { 0 } else { 1 }
        );
    }
    let weak = Signer {
        key: SignerKey::Ed25519(Uint256([0; 32])),
        weight: 1,
    };
    let proof = DecoratedSignature {
        hint: SignatureHint([0; 4]),
        signature: vec![0; 64].try_into().unwrap(),
    };
    let proofs = vec![proof].try_into().unwrap();
    assert!(!SignatureChecker::new(HASH, &proofs).check_signers(&[weak], 1));
    let invalid = (0..=255)
        .map(|byte| [byte; 32])
        .find(|bytes| VerifyingKey::from_bytes(bytes).is_err())
        .expect("a malformed encoded curve point");
    let signer = Signer {
        key: SignerKey::Ed25519(Uint256(invalid)),
        weight: 1,
    };
    let signature = DecoratedSignature {
        hint: SignatureHint(invalid[28..].try_into().unwrap()),
        signature: vec![0; 64].try_into().unwrap(),
    };
    let proofs = vec![signature].try_into().unwrap();
    let mut checker = SignatureChecker::new(HASH, &proofs);
    assert!(!checker.check_signers(&[signer], 1));
    assert_eq!(checker.verification_count(), 1);
}

#[test]
fn colliding_hints_search_other_real_point_candidates_instead_of_trusting_the_hint() {
    let (key, signer) = ed(23, 1);
    let (wrong, _) = ed(24, 1);
    let public = key.verifying_key().to_bytes();
    let mut collision = wrong.verifying_key().to_bytes();
    collision[28..].copy_from_slice(&public[28..]);
    let first = (0..=255)
        .find(|byte| {
            collision[0] = *byte;
            VerifyingKey::from_bytes(&collision).is_ok_and(|key| !key.is_weak())
        })
        .expect("a valid point with the chosen hint");
    collision[0] = first;
    assert_ne!(collision, public);
    let wrong = Signer {
        key: SignerKey::Ed25519(Uint256(collision)),
        weight: 1,
    };
    let proofs = vec![proof(&key, &HASH)].try_into().unwrap();
    let mut checker = SignatureChecker::new(HASH, &proofs);
    assert!(checker.check_signers(&[wrong, signer], 1));
    assert!(checker.all_signatures_used());
    assert_eq!(checker.verification_count(), 2);
}

#[test]
fn exact_verification_budget_counts_reuse_and_leaves_hash_x_independent() {
    let (key, signer) = ed(25, 1);
    let (hx, hxproof) = hash_x(b"after-budget", 1);
    let proofs = vec![proof(&key, &HASH), hxproof].try_into().unwrap();
    let mut checker = SignatureChecker::new(HASH, &proofs);
    for count in 1..=1000 {
        assert!(checker.check_signers(&[signer.clone()], 1));
        assert_eq!(checker.verification_count(), count);
    }
    assert!(!checker.check_signers(&[signer], 1));
    assert_eq!(checker.verification_count(), 1000);
    assert!(checker.check_signers(&[hx], 1));
    assert_eq!(checker.verification_count(), 1000);
    assert!(checker.all_signatures_used());
    let mut fresh = SignatureChecker::new([26; 32], &proofs);
    assert_eq!(fresh.verification_count(), 0);
    assert!(!fresh.check_signers(&[ed(25, 1).1], 1));
    assert!(!fresh.all_signatures_used());
}
