use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
struct Vector {
    xdr: Vec<u8>,
    hash: u64,
}
#[derive(Deserialize)]
struct Reference {
    source: String,
    key: [u8; 16],
    vectors: Vec<Vector>,
}

#[test]
fn all_ten_key_types_match_original_core_field_hashes_and_exact_wire() {
    let reference: Reference = serde_json::from_str(include_str!(
        "../../fixtures/ledger-key-hash-reference.json"
    ))
    .unwrap();
    assert_eq!(reference.source, "Core-a9d72b0-original-LedgerHashUtils");
    assert_eq!(reference.vectors.len(), 1242);
    let mut types = std::collections::BTreeSet::new();
    for (index, vector) in reference.vectors.into_iter().enumerate() {
        let key = LedgerKey::from_xdr(&vector.xdr, DEFAULT_XDR_RW_LIMITS).unwrap();
        assert_eq!(key.to_xdr(DEFAULT_XDR_RW_LIMITS).unwrap(), vector.xdr);
        assert_eq!(
            ledger_key(&reference.key, &key).unwrap(),
            vector.hash,
            "Core vector {index}, type {:?}",
            key.discriminant()
        );
        types.insert(key.discriminant() as i32);
    }
    assert_eq!(types, (0..10).collect());
}

#[test]
fn a_real_xdr_encoder_limit_fails_closed_in_the_private_hash_primitive() {
    let seed = [0; 16];
    let value = ScVal::Void;
    let error = encoded(&seed, &value, XdrLimits { depth: 0, len: 0 }).unwrap_err();
    assert!(error.starts_with("native ledger-key hash XDR encoding failed:"));
    let expected = short_hash::bytes(&seed, &value.to_xdr(DEFAULT_XDR_RW_LIMITS).unwrap());
    assert_eq!(
        encoded(&seed, &value, DEFAULT_XDR_RW_LIMITS).unwrap(),
        expected
    );
}
