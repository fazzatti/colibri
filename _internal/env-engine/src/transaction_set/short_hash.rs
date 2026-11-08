//! Core's noncryptographic node-local SipHash-2-4 primitive.
//! This is footprint conflict bucketing, never a transaction hash, signature,
//! authorization proof or cryptographic secret. The explicit 16-byte key is a
//! proposer input; LedgerKey field encoding remains a separate responsibility.
use std::hash::Hasher;

// The stable SipHasher type deliberately names SipHash-2-4. DefaultHasher does
// not promise that algorithm or expose Core's two explicit key words.
#[allow(deprecated)]
pub(crate) fn bytes(key: &[u8; 16], value: &[u8]) -> u64 {
    let first = u64::from_le_bytes([
        key[0], key[1], key[2], key[3], key[4], key[5], key[6], key[7],
    ]);
    let second = u64::from_le_bytes([
        key[8], key[9], key[10], key[11], key[12], key[13], key[14], key[15],
    ]);
    let mut hasher = std::hash::SipHasher::new_with_keys(first, second);
    hasher.write(value);
    hasher.finish()
}

#[cfg(test)]
#[path = "short-hash-tests.rs"]
mod tests;
