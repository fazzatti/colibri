//! Ordinary unwrapped inclusion fee authority, shared by Classic and Soroban.
//! Derived from Core TransactionFrame::getFee / getMinInclusionFee at a9d72b0.
//! Copyright Stellar Development Foundation and contributors; Apache-2.0.
use super::*;

pub(super) struct Inclusion {
    pub bid: i64,
    pub required: i64,
    pub charged: i64,
}

/// Native XDRProvidesValidFee and actual container-derived fee partition.
/// A valid partition may have negative inclusion: the queue and direct common
/// validation reject that at different phases. Wrapped inner deficits are legal.
pub(super) struct EnvelopeFees {
    pub full: i64,
    pub resource: i64,
    pub inner_inclusion: i64,
    pub soroban: bool,
}
impl EnvelopeFees {
    pub(super) fn inclusion(&self) -> i64 {
        self.full - self.resource
    }
}
pub(super) fn envelope_fees(envelope: &TransactionEnvelope) -> R<Option<EnvelopeFees>> {
    let (inner, full) = match envelope {
        TransactionEnvelope::Tx(inner) => (inner, i64::from(inner.tx.fee)),
        TransactionEnvelope::TxFeeBump(wrapper) => match &wrapper.tx.inner_tx {
            FeeBumpTransactionInnerTx::Tx(inner) => (inner, wrapper.tx.fee),
        },
        TransactionEnvelope::TxV0(_) => {
            return Err("native fee partition requires canonical incoming envelope".into())
        }
    };
    if full < 0 {
        return Ok(None);
    }
    let soroban = inner.tx.operations.first().is_some_and(|operation| {
        operation_support::support(operation.body.discriminant())
            == operation_support::Support::Soroban
    });
    let resource = if soroban {
        let TransactionExt::V1(data) = &inner.tx.ext else {
            return Ok(None);
        };
        if !(0..=(1i64 << 50)).contains(&data.resource_fee) {
            return Ok(None);
        }
        data.resource_fee
    } else {
        0
    };
    Ok(Some(EnvelopeFees {
        full,
        resource,
        inner_inclusion: i64::from(inner.tx.fee) - resource,
        soroban,
    }))
}

pub(super) fn inclusion(
    fee: u32,
    resource_allowance: i64,
    base_fee: u32,
    operations: usize,
) -> R<Inclusion> {
    if operations == 0
        || operations > 100
        || resource_allowance < 0
        || resource_allowance > i64::from(fee)
    {
        return Err("invalid ordinary inclusion fee inputs".into());
    }
    let bid = i64::from(fee) - resource_allowance;
    let required = i64::from(base_fee)
        .checked_mul(operations as i64)
        .ok_or("inclusion fee overflow")?;
    Ok(Inclusion {
        bid,
        required,
        charged: bid.min(required),
    })
}
