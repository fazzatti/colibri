// Copyright Stellar Development Foundation and contributors; Apache-2.0.
//! Core a9d72b0 TransactionFrame/FeeBumpTransactionFrame::getResources,
//! NetworkConfig::maxLedgerResources, TxQueueLimiter and TxResource.
//! Resource extraction, scaling and limits shared with native pending state.
//! fits_empty_pool specifically assumes no retained work/evictions/bans; live
//! pending transitions belong to pending_queue. This is not ledger selection.
use super::*;

pub(crate) type Resources = [i64; 7];

/// Core scales through double, not exact integer multiplication. Rust's
/// saturating float-to-int cast agrees with numeric.h's explicit upper bound
/// for these checked nonnegative finite inputs, including rounding above2^53.
pub(crate) fn scaled(value: i64, multiplier: u32) -> R<i64> {
    if value < 0 {
        return Err("invalid negative native ledger resource limit".into());
    }
    Ok(scaled_nonnegative(value as u64, multiplier))
}

/// Already-unsigned limits cannot take the signed-input rejection path. Keep
/// the same Core double rounding and saturation for this explicit domain.
pub(crate) fn scaled_nonnegative(value: u64, multiplier: u32) -> i64 {
    (value as f64 * f64::from(multiplier)) as i64
}
pub(crate) fn scaled_limits(world: &World, multiplier: u32) -> R<Resources> {
    if multiplier == 0 {
        return Err("native pool multiplier must be positive".into());
    }
    let mut limits = ledger_limits(world)?;
    for value in &mut limits {
        *value = scaled(*value, multiplier)?;
    }
    Ok(limits)
}

pub(crate) fn ledger_limits(world: &World) -> R<Resources> {
    let (mut limits, instructions, clusters) = ledger_configuration(world)?;
    limits[1] = instructions.saturating_mul(i64::from(clusters.max(1)));
    Ok(limits)
}

/// Unscaled protocol limits, shared by queue capacity and ledger validation.
/// Only the queue authority multiplies instructions by dependent clusters.
pub(super) fn ledger_configuration(world: &World) -> R<(Resources, i64, u32)> {
    let mut count = None;
    let mut compute = None;
    let mut clusters = None;
    let mut bandwidth = None;
    let mut io = None;
    for entry in configuration_settings(world)? {
        match entry {
            ConfigSettingEntry::ContractExecutionLanes(v) => count = Some(v.ledger_max_tx_count),
            ConfigSettingEntry::ContractComputeV0(v) => compute = Some(v.ledger_max_instructions),
            ConfigSettingEntry::ContractParallelComputeV0(v) => {
                clusters = Some(v.ledger_max_dependent_tx_clusters)
            }
            ConfigSettingEntry::ContractBandwidthV0(v) => {
                bandwidth = Some(v.ledger_max_txs_size_bytes)
            }
            ConfigSettingEntry::ContractLedgerCostV0(v) => io = Some(v),
            _ => {}
        }
    }
    let missing = "MISSING_NATIVE_POOL_CONFIGURATION";
    let instructions = compute.ok_or(missing)?;
    if instructions < 0 {
        return Err("invalid negative native ledger instruction limit".into());
    }
    let io = io.ok_or(missing)?;
    let clusters = clusters.ok_or(missing)?;
    let limits = [
        i64::from(count.ok_or(missing)?),
        instructions,
        i64::from(bandwidth.ok_or(missing)?),
        i64::from(io.ledger_max_disk_read_bytes),
        i64::from(io.ledger_max_write_bytes),
        i64::from(io.ledger_max_disk_read_entries),
        i64::from(io.ledger_max_write_ledger_entries),
    ];
    Ok((limits, instructions, clusters))
}

pub(crate) fn requested(envelope: &TransactionEnvelope) -> R<Resources> {
    let (inner, wrapper) = match envelope {
        TransactionEnvelope::Tx(inner) => (inner, false),
        TransactionEnvelope::TxFeeBump(outer) => match &outer.tx.inner_tx {
            FeeBumpTransactionInnerTx::Tx(inner) => (inner, true),
        },
        TransactionEnvelope::TxV0(_) => {
            return Err("pool capacity requires canonical incoming envelope".into())
        }
    };
    let first = inner
        .tx
        .operations
        .first()
        .ok_or("missing Soroban operation")?;
    if operation_support::support(first.body.discriminant()) != operation_support::Support::Soroban
    {
        return Err("Soroban pool requires a Soroban first operation".into());
    }
    let TransactionExt::V1(data) = &inner.tx.ext else {
        return Err("Soroban pool requires native resources after incoming fee guard".into());
    };
    // Wrapper delegates byte and declared resource accounting to the actual
    // signed inner envelope, but substitutes inner-operation-count +1. The
    // ordinary Soroban count remains1 even for a malformed multi-op envelope.
    let bytes = u32::try_from(xdr(&TransactionEnvelope::Tx(inner.clone()))?.len())
        .map_err(|_| "native envelope resource byte size overflow")?;
    let resource = transactions::fee_resources(first, data, bytes, 0);
    Ok([
        if wrapper {
            inner.tx.operations.len() as i64 + 1
        } else {
            1
        },
        i64::from(resource.instructions),
        i64::from(bytes),
        i64::from(resource.disk_read_bytes),
        i64::from(resource.write_bytes),
        i64::from(resource.disk_read_entries),
        i64::from(resource.write_entries),
    ])
}

/// Pool multiplier is an explicit node setting, not protocol configuration.
/// Call only after incoming fee guards and only with a known fresh empty pool.
/// A false result means TRY_AGAIN_LATER with no TransactionResult. No
/// ledger/account state, fee, sequence or signer effect occurs at this phase.
pub(crate) fn fits_empty_pool(
    world: &World,
    envelope: &TransactionEnvelope,
    multiplier: u32,
) -> R<bool> {
    if multiplier == 0 {
        return Err("native pool multiplier must be positive".into());
    }
    let requested = requested(envelope)?;
    let limits = ledger_limits(world)?;
    for (used, maximum) in requested.into_iter().zip(limits) {
        if used > scaled(maximum, multiplier)? {
            return Ok(false);
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests;
