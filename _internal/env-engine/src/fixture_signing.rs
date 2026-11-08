//! Explicit real signing for unit fixture construction only. Never an auth bypass.
//! Original signed capture frames are not passed through these helpers; mutated
//! test variants are signed again using the same documented synthetic identity.
use super::*;
use ed25519_dalek::{Signer as _, SigningKey};

pub(super) fn unit_key() -> SigningKey {
    SigningKey::from_bytes(&[1; 32])
}

pub(super) fn account_id(key: &SigningKey) -> AccountId {
    AccountId(PublicKey::PublicKeyTypeEd25519(Uint256(
        key.verifying_key().to_bytes(),
    )))
}

pub(super) fn signed_bytes(
    world: &World,
    envelope: &TransactionEnvelope,
    key: &SigningKey,
    authentic: bool,
) -> Vec<u8> {
    let mut envelope = envelope.clone();
    let hash = envelope_auth::envelope_hash(
        world.config.network.as_slice().try_into().unwrap(),
        &envelope,
    )
    .unwrap();
    let TransactionEnvelope::Tx(tx) = &mut envelope else {
        panic!("unit fixture requires V1")
    };
    let public = key.verifying_key().to_bytes();
    let mut signature = key.sign(&hash).to_bytes();
    if !authentic {
        signature[0] ^= 1;
    }
    let proof = DecoratedSignature {
        hint: SignatureHint(public[28..].try_into().unwrap()),
        signature: signature.to_vec().try_into().unwrap(),
    };
    // Preserve intentionally unsigned/multiple-signature fixture shapes.
    tx.signatures = vec![proof; tx.signatures.len()].try_into().unwrap();
    xdr(&envelope).unwrap()
}

pub(super) fn signed_unit(world: &World, bytes: &[u8], authentic: bool) -> Vec<u8> {
    signed_bytes(
        world,
        &read::<TransactionEnvelope>(bytes).unwrap(),
        &unit_key(),
        authentic,
    )
}

pub(super) fn signed_capture_variant(world: &World, envelope: &TransactionEnvelope) -> Vec<u8> {
    let TransactionEnvelope::Tx(tx) = envelope else {
        panic!("captured V1")
    };
    let MuxedAccount::Ed25519(public) = &tx.tx.source_account else {
        panic!("captured unmuxed source")
    };
    // Public synthetic recipes verified against both opaque capture identities.
    let seed: [u8; 32] = Sha256::digest(b"captured-cap-qualificationC1:account:payer").into();
    let key = [
        SigningKey::from_bytes(&seed),
        SigningKey::from_bytes(&[171; 32]),
    ]
    .into_iter()
    .find(|key| key.verifying_key().to_bytes() == public.0)
    .expect("variant must retain its known original synthetic signing identity");
    signed_bytes(world, envelope, &key, true)
}
