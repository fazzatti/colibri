// Copyright Stellar Development Foundation and contributors; Apache-2.0.
//! Core a9d72b0 NetworkConfig/TransactionFrame/FeeBumpTransactionFrame and
//! operation accessesFrozenKey. P28/P29 CAP77 is a transaction rule, not host
//! metering or an authorization mock. A wrapper passes its outer contents hash
//! through the inner freeze check; signature verification retains its own hash.
use super::*;
use std::collections::BTreeSet;

#[derive(Clone, Default)]
pub(crate) struct FrozenState {
    keys: BTreeSet<Vec<u8>>,
    bypass: BTreeSet<Hash>,
}
impl FrozenState {
    pub(super) fn from_settings(settings: &BTreeMap<ConfigSettingId, Vec<u8>>) -> R<Self> {
        let mut output = Self::default();
        if let Some(bytes) = settings.get(&ConfigSettingId::FrozenLedgerKeys) {
            let ConfigSettingEntry::FrozenLedgerKeys(value) = read(bytes)? else {
                return Err("invalid frozen configuration discriminant".into());
            };
            for encoded in value.keys.iter() {
                let key: LedgerKey =
                    read(encoded.0.as_slice()).map_err(|_| "INVALID_FROZEN_LEDGER_KEY")?;
                output.keys.insert(xdr(&key)?);
            }
        }
        if let Some(bytes) = settings.get(&ConfigSettingId::FreezeBypassTxs) {
            let ConfigSettingEntry::FreezeBypassTxs(value) = read(bytes)? else {
                return Err("invalid freeze-bypass configuration discriminant".into());
            };
            output.bypass.extend(value.tx_hashes.iter().cloned());
        }
        Ok(output)
    }
    fn key(&self, key: &LedgerKey) -> R<bool> {
        Ok(self.keys.contains(&xdr(key)?))
    }
    fn account(&self, id: AccountId) -> R<bool> {
        self.key(&LedgerKey::Account(LedgerKeyAccount { account_id: id }))
    }
    fn bypasses(&self, world: &World, envelope: &TransactionEnvelope) -> R<bool> {
        let network = world
            .config
            .network
            .as_slice()
            .try_into()
            .map_err(|_| "invalid signature network id")?;
        Ok(self
            .bypass
            .contains(&Hash(envelope_auth::envelope_hash(network, envelope)?)))
    }
    fn operation(&self, operation: &Operation, source: &AccountId) -> R<bool> {
        let source = operation
            .source_account
            .as_ref()
            .map(accounts::from_muxed)
            .unwrap_or_else(|| source.clone());
        if operation.source_account.is_some() && self.account(source.clone())? {
            return Ok(true);
        }
        Ok(match &operation.body {
            OperationBody::CreateAccount(op) => self.account(op.destination.clone())?,
            OperationBody::AccountMerge(destination) => {
                self.account(accounts::from_muxed(destination))?
            }
            OperationBody::ChangeTrust(op) => match &op.line {
                ChangeTrustAsset::CreditAlphanum4(asset) => self.key(&trustline(
                    source,
                    TrustLineAsset::CreditAlphanum4(asset.clone()),
                ))?,
                ChangeTrustAsset::CreditAlphanum12(asset) => self.key(&trustline(
                    source,
                    TrustLineAsset::CreditAlphanum12(asset.clone()),
                ))?,
                _ => false, // Core checks credit trustlines here, not pool-share lines.
            },
            OperationBody::SetTrustLineFlags(op) => {
                let asset = match &op.asset {
                    Asset::Native => TrustLineAsset::Native,
                    Asset::CreditAlphanum4(asset) => TrustLineAsset::CreditAlphanum4(asset.clone()),
                    Asset::CreditAlphanum12(asset) => {
                        TrustLineAsset::CreditAlphanum12(asset.clone())
                    }
                };
                self.key(&trustline(op.trustor.clone(), asset))?
            }
            OperationBody::RevokeSponsorship(op) => match op {
                RevokeSponsorshipOp::LedgerEntry(key) => self.key(key)?,
                RevokeSponsorshipOp::Signer(signer) => self.account(signer.account_id.clone())?,
            },
            OperationBody::SetOptions(_)
            | OperationBody::BeginSponsoringFutureReserves(_)
            | OperationBody::EndSponsoringFutureReserves
            | OperationBody::InvokeHostFunction(_)
            | OperationBody::ExtendFootprintTtl(_)
            | OperationBody::RestoreFootprint(_) => false,
            _ => {
                return Err(
                    "UNSUPPORTED_OPERATION: freeze inspection outside agreed operation subset"
                        .into(),
                )
            }
        })
    }
    fn accesses(&self, envelope: &TransactionV1Envelope) -> R<bool> {
        let source = accounts::from_muxed(&envelope.tx.source_account);
        if self.account(source.clone())? {
            return Ok(true);
        }
        if envelope.tx.operations.first().is_some_and(|op| {
            operation_support::support(op.body.discriminant())
                == operation_support::Support::Soroban
        }) {
            let TransactionExt::V1(data) = &envelope.tx.ext else {
                return Err(
                    "frozen footprint inspection requires validated native resources".into(),
                );
            };
            for key in data
                .resources
                .footprint
                .read_only
                .iter()
                .chain(data.resources.footprint.read_write.iter())
            {
                if self.key(key)? {
                    return Ok(true);
                }
            }
        }
        for operation in &envelope.tx.operations {
            if self.operation(operation, &source)? {
                return Ok(true);
            }
        }
        Ok(false)
    }
}
fn trustline(account_id: AccountId, asset: TrustLineAsset) -> LedgerKey {
    LedgerKey::Trustline(LedgerKeyTrustLine { account_id, asset })
}
pub(crate) fn transaction_blocked(world: &World, envelope: &TransactionV1Envelope) -> R<bool> {
    let network = world
        .config
        .network
        .as_slice()
        .try_into()
        .map_err(|_| "invalid signature network id")?;
    transaction_blocked_by_hash(
        world,
        envelope,
        envelope_auth::envelope_hash(network, &TransactionEnvelope::Tx(envelope.clone()))?,
    )
}
/// Core's envelopeContentsHash is the actual outer hash for a wrapped inner,
/// independently of the hash used to verify that inner's own signatures.
pub(crate) fn transaction_blocked_by_hash(
    world: &World,
    envelope: &TransactionV1Envelope,
    envelope_contents_hash: [u8; 32],
) -> R<bool> {
    let Some(config) = &world.captured else {
        return Ok(false);
    };
    if config.frozen.keys.is_empty() {
        return Ok(false);
    }
    Ok(config.frozen.accesses(envelope)?
        && !config.frozen.bypass.contains(&Hash(envelope_contents_hash)))
}
pub(crate) fn fee_source_blocked(world: &World, envelope: &FeeBumpTransactionEnvelope) -> R<bool> {
    let Some(config) = &world.captured else {
        return Ok(false);
    };
    Ok(config
        .frozen
        .account(accounts::from_muxed(&envelope.tx.fee_source))?
        && !config
            .frozen
            .bypasses(world, &TransactionEnvelope::TxFeeBump(envelope.clone()))?)
}

#[cfg(test)]
mod tests;
