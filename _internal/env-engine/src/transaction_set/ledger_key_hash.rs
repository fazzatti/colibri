//! Core a9d72b0 LedgerHashUtils.h / HashOfHash.cpp, explicit 64-bit node policy.
//! Copyright SDF/contributors, Apache-2.0. This is conservative conflict
//! bucketing, not canonical transaction identity or operation admission.
use super::*;
use soroban_env_host::xdr::Limits as XdrLimits;

fn mix(mut hash: u64, mut value: u64) -> u64 {
    value ^= value >> 23;
    value = value.wrapping_mul(0x2127_599b_f432_5c37);
    value ^= value >> 47;
    hash ^= value;
    hash.wrapping_mul(0x8803_55f2_1e6d_1965)
}

fn account(seed: &[u8; 16], id: &AccountId) -> u64 {
    let PublicKey::PublicKeyTypeEd25519(value) = &id.0;
    short_hash::bytes(seed, &value.0)
}

fn balance(seed: &[u8; 16], id: &ClaimableBalanceId) -> u64 {
    let ClaimableBalanceId::ClaimableBalanceIdTypeV0(value) = id;
    short_hash::bytes(seed, &value.0)
}

// Keep the real encoder guard and error. The private primitive also permits a
// small-limit test; production always supplies the unchanged native XDR limits.
fn encoded<T: WriteXdr>(seed: &[u8; 16], value: &T, limits: XdrLimits) -> R<u64> {
    let bytes = value
        .to_xdr(limits)
        .map_err(|error| format!("native ledger-key hash XDR encoding failed: {error}"))?;
    Ok(short_hash::bytes(seed, &bytes))
}

fn address(seed: &[u8; 16], value: &ScAddress) -> R<u64> {
    let field = match value {
        ScAddress::Account(value) => account(seed, value),
        ScAddress::Contract(value) => short_hash::bytes(seed, &value.0 .0),
        ScAddress::MuxedAccount(value) => encoded(seed, value, DEFAULT_XDR_RW_LIMITS)?,
        ScAddress::ClaimableBalance(value) => balance(seed, value),
        ScAddress::LiquidityPool(value) => short_hash::bytes(seed, &value.0 .0),
    };
    Ok(mix(value.discriminant() as i32 as u64, field))
}

fn asset(seed: &[u8; 16], value: &TrustLineAsset) -> u64 {
    let kind = value.discriminant() as i32 as u64;
    match value {
        TrustLineAsset::Native => kind,
        TrustLineAsset::CreditAlphanum4(value) => mix(
            mix(kind, account(seed, &value.issuer)),
            short_hash::bytes(seed, &value.asset_code.0),
        ),
        TrustLineAsset::CreditAlphanum12(value) => mix(
            mix(kind, account(seed, &value.issuer)),
            short_hash::bytes(seed, &value.asset_code.0),
        ),
        TrustLineAsset::PoolShare(value) => mix(kind, short_hash::bytes(seed, &value.0 .0)),
    }
}

/// Match Core's exact field selection. In particular offer seller identity is
/// intentionally absent from this bucket hash, and a string uses its raw bytes
/// while an SCVal uses its complete typed XDR. Collisions must remain conflicts.
/// Hashing a key variant does not make that variant an allowed Env operation.
pub(crate) fn ledger_key(seed: &[u8; 16], key: &LedgerKey) -> R<u64> {
    let kind = key.discriminant() as i32 as u64;
    let result = match key {
        LedgerKey::Account(value) => mix(kind, account(seed, &value.account_id)),
        LedgerKey::Trustline(value) => mix(
            mix(kind, account(seed, &value.account_id)),
            asset(seed, &value.asset),
        ),
        // Core hashes this native int64's bytes on its 64-bit little-endian
        // target. Preserve that target policy on the portable wasm32 host.
        LedgerKey::Offer(value) => {
            mix(kind, short_hash::bytes(seed, &value.offer_id.to_le_bytes()))
        }
        LedgerKey::Data(value) => mix(
            mix(kind, account(seed, &value.account_id)),
            short_hash::bytes(seed, value.data_name.0.as_vec()),
        ),
        LedgerKey::ClaimableBalance(value) => mix(kind, balance(seed, &value.balance_id)),
        LedgerKey::LiquidityPool(value) => {
            mix(kind, short_hash::bytes(seed, &value.liquidity_pool_id.0 .0))
        }
        LedgerKey::ContractData(value) => mix(
            mix(
                mix(kind, address(seed, &value.contract)?),
                encoded(seed, &value.key, DEFAULT_XDR_RW_LIMITS)?,
            ),
            value.durability as i32 as u64,
        ),
        LedgerKey::ContractCode(value) => mix(kind, short_hash::bytes(seed, &value.hash.0)),
        LedgerKey::ConfigSetting(value) => mix(kind, value.config_setting_id as i32 as u64),
        LedgerKey::Ttl(value) => mix(kind, short_hash::bytes(seed, &value.key_hash.0)),
    };
    Ok(result)
}

#[cfg(test)]
#[path = "ledger-key-hash-tests.rs"]
mod tests;
