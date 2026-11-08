// Copyright 2016, 2025 Stellar Development Foundation and contributors.
// Portions adapted under Apache-2.0 from pinned Stellar Core a9d72b0:
// transactions/SignatureChecker.cpp, transactions/SignatureUtils.cpp,
// transactions/TransactionFrame.cpp and rust/src/ed25519_verify.rs.
//! Native signature primitives for the supported P28/P29 profiles.
//!
//! Matching is shared by transaction admission and the forthcoming history
//! verifier. This module applies no fees, sequence, signer cleanup or bypass.
use super::*;
use ed25519_dalek::{Signature as DalekSignature, VerifyingKey};
mod roles;
pub(super) use roles::{
    extra_signers, operation as operation_proof, threshold as operation_threshold,
};

const MAX_VERIFICATIONS: u32 = 1000;

pub(super) enum Threshold {
    Low = 1,
    Medium = 2,
    High = 3,
}

/// Hash original native envelope contents in their actual network/type domain.
/// Outer fee-bump signatures are excluded; its signed inner envelope is included.
pub(super) fn envelope_hash(network: [u8; 32], envelope: &TransactionEnvelope) -> R<[u8; 32]> {
    let tagged_transaction = match envelope {
        TransactionEnvelope::Tx(envelope) => {
            TransactionSignaturePayloadTaggedTransaction::Tx(envelope.tx.clone())
        }
        TransactionEnvelope::TxFeeBump(envelope) => {
            TransactionSignaturePayloadTaggedTransaction::TxFeeBump(envelope.tx.clone())
        }
        TransactionEnvelope::TxV0(_) => {
            return Err("v0 envelopes are invalid in the supported protocol profiles".into())
        }
    };
    let payload = TransactionSignaturePayload {
        network_id: Hash(network),
        tagged_transaction,
    };
    Ok(Sha256::digest(xdr(&payload)?).into())
}

// Core getHint copies a short payload into the beginning of the zeroed hint.
// A payload of at least four bytes contributes its final four bytes.
fn hint(bytes: &[u8]) -> [u8; 4] {
    let mut result = [0; 4];
    let start = bytes.len().saturating_sub(4);
    let tail = &bytes[start..];
    result[..tail.len()].copy_from_slice(tail);
    result
}

fn payload_hint(payload: &SignerKeyEd25519SignedPayload) -> [u8; 4] {
    let key = hint(&payload.ed25519.0);
    let value = hint(&payload.payload);
    std::array::from_fn(|i| key[i] ^ value[i])
}

/// One envelope's matching state, reused across its eligible account roles.
/// Used bits reject extras; they do not globally consume a reusable proof.
pub(super) struct SignatureChecker<'a> {
    contents_hash: [u8; 32],
    signatures: &'a VecM<DecoratedSignature, 20>,
    used: Vec<bool>,
    verifications: u32,
}

impl<'a> SignatureChecker<'a> {
    pub(super) fn new(
        contents_hash: [u8; 32],
        signatures: &'a VecM<DecoratedSignature, 20>,
    ) -> Self {
        Self {
            contents_hash,
            signatures,
            used: vec![false; signatures.len()],
            verifications: 0,
        }
    }

    /// Match Core's master inclusion; threshold is low/medium/high index1/2/3.
    /// Caller selects the operation/transaction role and validates native state.
    pub(super) fn check_account(&mut self, account: &AccountEntry, threshold: Threshold) -> bool {
        let mut signers = Vec::with_capacity(account.signers.len() + 1);
        if account.thresholds.0[0] != 0 {
            let PublicKey::PublicKeyTypeEd25519(key) = &account.account_id.0;
            signers.push(Signer {
                key: SignerKey::Ed25519(key.clone()),
                weight: u32::from(account.thresholds.0[0]),
            });
        }
        signers.extend(account.signers.iter().cloned());
        self.check_signers(
            &signers,
            u32::from(account.thresholds.0[threshold as usize]),
        )
    }

    /// Native accounts supply at most20 signers plus their master; V2 supplies2.
    /// P28/P29 clamp historical weights to255 and visit preauth, Hash-X,
    /// Ed25519, then payload signers, preserving order inside each type.
    pub(super) fn check_signers(&mut self, signers: &[Signer], needed_weight: u32) -> bool {
        let signatures = self.signatures;
        let mut weight = 0;
        for signer in signers {
            if matches!(&signer.key, SignerKey::PreAuthTx(hash) if hash.0 == self.contents_hash) {
                weight += signer.weight.min(255);
                if weight >= needed_weight {
                    return true;
                }
            }
        }
        for kind in [
            SignerKeyType::HashX,
            SignerKeyType::Ed25519,
            SignerKeyType::Ed25519SignedPayload,
        ] {
            let mut remaining: Vec<_> = signers
                .iter()
                .filter(|signer| signer.key.discriminant() == kind)
                .collect();
            for i in 0..signatures.len() {
                let signature = &signatures[i];
                for j in 0..remaining.len() {
                    let signer = remaining[j];
                    if self.verify_decorated(signature, &signer.key) {
                        self.used[i] = true;
                        weight += signer.weight.min(255);
                        if weight >= needed_weight {
                            return true;
                        }
                        remaining.remove(j);
                        break;
                    }
                }
            }
            if kind == SignerKeyType::Ed25519 && self.verifications >= MAX_VERIFICATIONS {
                return false;
            }
        }
        false
    }

    fn verify_decorated(&mut self, signature: &DecoratedSignature, key: &SignerKey) -> bool {
        match key {
            SignerKey::PreAuthTx(_) => false,
            SignerKey::HashX(key) => {
                if signature.hint.0 != hint(&key.0) {
                    return false;
                }
                let digest: [u8; 32] = Sha256::digest(&signature.signature).into();
                digest == key.0
            }
            SignerKey::Ed25519(key) => {
                let message = self.contents_hash;
                self.verify_ed25519(signature, &key.0, &hint(&key.0), &message)
            }
            SignerKey::Ed25519SignedPayload(key) => {
                self.verify_ed25519(signature, &key.ed25519.0, &payload_hint(key), &key.payload)
            }
        }
    }

    fn verify_ed25519(
        &mut self,
        signature: &DecoratedSignature,
        public_key: &[u8; 32],
        expected_hint: &[u8; 4],
        message: &[u8],
    ) -> bool {
        if self.verifications >= MAX_VERIFICATIONS || &signature.hint.0 != expected_hint {
            return false;
        }
        let Ok(bytes) = <&[u8; 64]>::try_from(signature.signature.as_slice()) else {
            return false;
        };
        // Core increments its work counter for every cache lookup, including
        // hits. We have no global cache: repeated eligible checks still count.
        self.verifications += 1;
        let Ok(key) = VerifyingKey::from_bytes(public_key) else {
            return false;
        };
        // Same primitive/strict entrypoint used by pinned Core's Rust helper.
        key.verify_strict(message, &DalekSignature::from_bytes(bytes))
            .is_ok()
    }

    pub(super) fn all_signatures_used(&self) -> bool {
        self.used.iter().all(|used| *used)
    }

    pub(super) fn verification_count(&self) -> u32 {
        self.verifications
    }
}

#[cfg(test)]
mod tests;
