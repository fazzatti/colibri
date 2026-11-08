//! Core TxSetFrame sequentialPhaseToXdr/sortedForApplySequential at a9d72b0.
//! Copyright SDF/contributors, Apache-2.0. P28/P29 only, supplied selected set;
//! no candidate auction, source chain admission or parallel Soroban planning.
use super::*;

pub(crate) struct SelectedClassic {
    pub wire: GeneralizedTransactionSet,
    pub hash: [u8; 32],
    pub order: Vec<usize>,
    pub maximum_sequences: BTreeMap<AccountId, i64>,
}

/// Construct the ordinary, single-fee-component set after selection. Modern
/// generalized sets require unique underlying transaction sources. Empty
/// Soroban phase uses its actual P23+ parallel wire representation.
pub(crate) fn assemble(
    envelopes: &[TransactionV1Envelope],
    previous_ledger_hash: [u8; 32],
    base_fee: i64,
) -> R<SelectedClassic> {
    assemble_envelopes(
        &envelopes
            .iter()
            .cloned()
            .map(TransactionEnvelope::Tx)
            .collect::<Vec<_>>(),
        previous_ledger_hash,
        base_fee,
    )
}
pub(super) fn inner_v1(envelope: &TransactionEnvelope) -> R<&TransactionV1Envelope> {
    match envelope {
        TransactionEnvelope::Tx(inner) => Ok(inner),
        TransactionEnvelope::TxFeeBump(wrapper) => match &wrapper.tx.inner_tx {
            FeeBumpTransactionInnerTx::Tx(inner) => Ok(inner),
        },
        TransactionEnvelope::TxV0(_) => {
            Err("v0 is not a valid native generalized-set envelope in these profiles".into())
        }
    }
}
pub(crate) fn assemble_envelopes(
    envelopes: &[TransactionEnvelope],
    previous_ledger_hash: [u8; 32],
    base_fee: i64,
) -> R<SelectedClassic> {
    if base_fee < 0 {
        return Err("negative selected Classic base fee".into());
    }
    let mut maximum_sequences = BTreeMap::new();
    let mut hashes = Vec::with_capacity(envelopes.len());
    for envelope in envelopes {
        let inner = inner_v1(envelope)?;
        if inner.tx.operations.iter().any(|op| {
            matches!(
                op.body,
                OperationBody::InvokeHostFunction(_)
                    | OperationBody::ExtendFootprintTtl(_)
                    | OperationBody::RestoreFootprint(_)
            )
        }) {
            return Err("selected Classic component contains a Soroban operation".into());
        }
        let source = accounts::from_muxed(&inner.tx.source_account);
        if maximum_sequences
            .insert(source, inner.tx.seq_num.0)
            .is_some()
        {
            return Err("duplicate generalized-set source".into());
        }
        hashes.push(envelopes::full_hash(envelope)?);
    }
    let mut wire_order: Vec<_> = (0..envelopes.len()).collect();
    wire_order.sort_unstable_by_key(|&index| hashes[index]);
    let components = if envelopes.is_empty() {
        vec![]
    } else {
        vec![TxSetComponent::TxsetCompTxsMaybeDiscountedFee(
            TxSetComponentTxsMaybeDiscountedFee {
                base_fee: Some(base_fee),
                txs: wire_order
                    .iter()
                    .map(|&index| envelopes[index].clone())
                    .collect::<Vec<_>>()
                    .try_into()
                    .map_err(|_| "selected Classic set capacity")?,
            },
        )]
    };
    let wire = GeneralizedTransactionSet::V1(TransactionSetV1 {
        previous_ledger_hash: Hash(previous_ledger_hash),
        phases: vec![
            TransactionPhase::V0(
                components
                    .try_into()
                    .map_err(|_| "Classic components capacity")?,
            ),
            TransactionPhase::V1(ParallelTxsComponent {
                base_fee: None,
                execution_stages: VecM::default(),
            }),
        ]
        .try_into()
        .map_err(|_| "transaction phases capacity")?,
    });
    let hash: [u8; 32] = Sha256::digest(xdr(&wire)?).into();
    // Unique-source modern sets have exactly one source batch. Never sort by
    // signature payload hash, bid, submission order or a supplied random seed.
    let mut order: Vec<_> = (0..envelopes.len()).collect();
    order.sort_unstable_by_key(|&index| {
        std::array::from_fn::<_, 32, _>(|byte| hashes[index][byte] ^ hash[byte])
    });
    Ok(SelectedClassic {
        wire,
        hash,
        order,
        maximum_sequences,
    })
}
