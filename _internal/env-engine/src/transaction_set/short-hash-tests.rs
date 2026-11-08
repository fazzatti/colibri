use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
struct Vector {
    key: [u8; 16],
    bytes: Vec<u8>,
    hash: u64,
}
#[derive(Deserialize)]
struct Reference {
    source: String,
    vectors: Vec<Vector>,
}

#[test]
fn exact_core_byte_and_xdr_stream_hashes_match_rust_at_block_boundaries() {
    let reference: Reference =
        serde_json::from_str(include_str!("../../fixtures/short-hash-reference.json")).unwrap();
    assert_eq!(reference.source, "Core-a9d72b0-SipHash24-and-libsodium");
    assert_eq!(reference.vectors.len(), 252);
    let mut keys = std::collections::BTreeSet::new();
    let mut lengths = std::collections::BTreeSet::new();
    for vector in reference.vectors {
        assert_eq!(
            bytes(&vector.key, &vector.bytes),
            vector.hash,
            "length={} key={:?}",
            vector.bytes.len(),
            vector.key
        );
        keys.insert(vector.key);
        lengths.insert(vector.bytes.len());
    }
    assert_eq!(keys.len(), 3);
    assert!(lengths.contains(&0) && lengths.contains(&1025));
    assert!(lengths.contains(&255) && lengths.contains(&256) && lengths.contains(&257));
}
