// Copyright 2020 Stellar Development Foundation and contributors; Apache-2.0.
//! P28/P29 incoming v0 conversion, Core TransactionBridge::convertForV13 at
//! a9d72b0. This is the input boundary, not permission to put v0 in a native set.
use super::*;

/// Canonicalize the legacy container without changing proofs, fields or
/// operations. Callers retain original submitted bytes for ingress evidence;
/// native identity, queueing and set ordering use this canonical envelope.
pub(super) fn canonical(envelope: &TransactionEnvelope) -> TransactionEnvelope {
    match envelope {
        TransactionEnvelope::TxV0(legacy) => TransactionEnvelope::Tx(TransactionV1Envelope {
            tx: Transaction {
                source_account: MuxedAccount::Ed25519(legacy.tx.source_account_ed25519.clone()),
                fee: legacy.tx.fee,
                seq_num: legacy.tx.seq_num.clone(),
                cond: legacy
                    .tx
                    .time_bounds
                    .clone()
                    .map(Preconditions::Time)
                    .unwrap_or(Preconditions::None),
                memo: legacy.tx.memo.clone(),
                operations: legacy.tx.operations.clone(),
                ext: TransactionExt::V0,
            },
            signatures: legacy.signatures.clone(),
        }),
        TransactionEnvelope::Tx(_) | TransactionEnvelope::TxFeeBump(_) => envelope.clone(),
    }
}

/// Core TransactionFrame::getFullHash / FeeBumpTransactionFrame::getFullHash:
/// hash the complete canonical signed envelope, without a network prefix.
/// Ingress must call `canonical` first; raw v0 remains invalid at native boundaries.
pub(super) fn full_hash(envelope: &TransactionEnvelope) -> R<[u8; 32]> {
    if matches!(envelope, TransactionEnvelope::TxV0(_)) {
        return Err("queue identity requires canonical v1 or fee-bump envelope".into());
    }
    Ok(Sha256::digest(xdr(envelope)?).into())
}

/// Core TransactionQueue.cpp:isDuplicateTx at a9d72b0. Direction matters:
/// an already queued fee bump covers its original signed inner transaction;
/// an ordinary transaction does not make an incoming wrapper a duplicate.
/// This predicate neither validates nor admits/replaces a transaction.
pub(super) fn queue_duplicate(
    queued: &TransactionEnvelope,
    incoming: &TransactionEnvelope,
) -> R<bool> {
    let queued_hash = full_hash(queued)?;
    let incoming_hash = full_hash(incoming)?;
    match (queued, incoming) {
        (TransactionEnvelope::Tx(_), TransactionEnvelope::Tx(_))
        | (TransactionEnvelope::TxFeeBump(_), TransactionEnvelope::TxFeeBump(_)) => {
            Ok(queued_hash == incoming_hash)
        }
        (TransactionEnvelope::TxFeeBump(wrapper), TransactionEnvelope::Tx(_)) => {
            let FeeBumpTransactionInnerTx::Tx(inner) = &wrapper.tx.inner_tx;
            Ok(full_hash(&TransactionEnvelope::Tx(inner.clone()))? == incoming_hash)
        }
        (TransactionEnvelope::Tx(_), TransactionEnvelope::TxFeeBump(_)) => Ok(false),
        _ => unreachable!("raw v0 rejected by full_hash"),
    }
}

#[cfg(test)]
#[path = "envelopes/queue_identity_tests.rs"]
mod queue_identity_tests;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_normalization_preserves_every_field_proof_and_explicit_zero_time_bounds() {
        for time_bounds in [
            None,
            Some(TimeBounds {
                min_time: TimePoint(0),
                max_time: TimePoint(0),
            }),
            Some(TimeBounds {
                min_time: TimePoint(u64::MAX - 1),
                max_time: TimePoint(u64::MAX),
            }),
        ] {
            let legacy = TransactionEnvelope::TxV0(TransactionV0Envelope {
                tx: TransactionV0 {
                    source_account_ed25519: Uint256([71; 32]),
                    fee: u32::MAX,
                    seq_num: SequenceNumber(i64::MAX),
                    time_bounds: time_bounds.clone(),
                    memo: Memo::Return(Hash([9; 32])),
                    operations: vec![Operation {
                        source_account: Some(MuxedAccount::MuxedEd25519(MuxedAccountMed25519 {
                            id: u64::MAX,
                            ed25519: Uint256([72; 32]),
                        })),
                        body: OperationBody::SetOptions(SetOptionsOp {
                            master_weight: Some(0),
                            ..Default::default()
                        }),
                    }]
                    .try_into()
                    .unwrap(),
                    ext: TransactionV0Ext::V0,
                },
                signatures: vec![DecoratedSignature {
                    hint: SignatureHint([1, 2, 3, 4]),
                    signature: vec![8; 64].try_into().unwrap(),
                }]
                .try_into()
                .unwrap(),
            });
            let original = xdr(&legacy).unwrap();
            let native = canonical(&legacy);
            let TransactionEnvelope::Tx(v1) = &native else {
                panic!("canonical v1")
            };
            let TransactionEnvelope::TxV0(v0) = &legacy else {
                unreachable!()
            };
            assert_eq!(v1.signatures, v0.signatures);
            assert_eq!(
                v1.tx.source_account,
                MuxedAccount::Ed25519(v0.tx.source_account_ed25519.clone())
            );
            assert_eq!(v1.tx.fee, v0.tx.fee);
            assert_eq!(v1.tx.seq_num, v0.tx.seq_num);
            assert_eq!(v1.tx.memo, v0.tx.memo);
            assert_eq!(v1.tx.operations, v0.tx.operations);
            assert_eq!(
                v1.tx.cond,
                time_bounds
                    .map(Preconditions::Time)
                    .unwrap_or(Preconditions::None)
            );
            assert_eq!(v1.tx.ext, TransactionExt::V0);
            assert_eq!(canonical(&native), native, "idempotent");
            assert_eq!(
                xdr(&legacy).unwrap(),
                original,
                "original evidence is immutable"
            );
        }
        let wrapper = TransactionEnvelope::TxFeeBump(FeeBumpTransactionEnvelope::default());
        assert_eq!(canonical(&wrapper), wrapper);
    }
}
