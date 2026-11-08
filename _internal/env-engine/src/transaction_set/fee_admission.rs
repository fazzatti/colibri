// Copyright Stellar Development Foundation and contributors; Apache-2.0.
//! Core a9d72b0 TransactionQueue::tryAdd/canAdd fee guard, before ordinary
//! transaction checkValid. This is not the pending lifecycle or capacity model.
use super::*;

/// Canonical native envelope, after incoming legacy conversion. A zero-quote
/// malformed queue result differs from later direct transaction validation.
pub(crate) fn error(envelope: &TransactionEnvelope) -> R<Option<TransactionResult>> {
    let malformed =
        transaction_fees::envelope_fees(envelope)?.is_none_or(|fees| fees.inclusion() < 0);
    Ok(malformed.then_some(TransactionResult {
        fee_charged: 0,
        result: TransactionResultResult::TxMalformed,
        ext: TransactionResultExt::V0,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn queue_fee_guards_bind_actual_payer_bid_without_rejecting_wrapped_inner_resource_deficit() {
        let inner = TransactionV1Envelope {
            tx: Transaction {
                fee: 0,
                operations: vec![Operation {
                    source_account: None,
                    body: OperationBody::RestoreFootprint(RestoreFootprintOp {
                        ext: ExtensionPoint::V0,
                    }),
                }]
                .try_into()
                .unwrap(),
                ext: TransactionExt::V1(SorobanTransactionData {
                    resource_fee: 1000,
                    ..Default::default()
                }),
                ..Default::default()
            },
            signatures: VecM::default(),
        };
        let ordinary = TransactionEnvelope::Tx(inner.clone());
        assert_eq!(
            error(&ordinary).unwrap().unwrap(),
            TransactionResult {
                fee_charged: 0,
                result: TransactionResultResult::TxMalformed,
                ext: TransactionResultExt::V0
            }
        );
        for full_fee in [-1, 999, 1000, 1200] {
            let wrapper = TransactionEnvelope::TxFeeBump(FeeBumpTransactionEnvelope {
                tx: FeeBumpTransaction {
                    fee: full_fee,
                    inner_tx: FeeBumpTransactionInnerTx::Tx(inner.clone()),
                    ..Default::default()
                },
                signatures: VecM::default(),
            });
            assert_eq!(
                error(&wrapper).unwrap().is_some(),
                full_fee < 1000,
                "outer full bid owns the wrapper inclusion partition; no inner-fee substitution"
            );
        }
        let classic = TransactionEnvelope::Tx(TransactionV1Envelope::default());
        assert!(
            error(&classic).unwrap().is_none(),
            "this fee precheck is not common transaction validation"
        );
        assert!(error(&TransactionEnvelope::TxV0(TransactionV0Envelope::default())).is_err());
    }
}
