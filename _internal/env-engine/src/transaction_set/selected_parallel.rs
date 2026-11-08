//! Core a9d72b0 parallelPhaseToXdr, sortParallelTxsInHashOrder and
//! sortedForApplyParallel. Copyright SDF/contributors, Apache-2.0.
//! Fixed selected sets only: no candidate selection, public price override,
//! authentication shortcut or application/settlement is exposed here.
use super::*;
use soroban_parallel::{Limits, Stages};

#[derive(Clone)]
pub(crate) struct SelectedGeneralized {
    pub wire: GeneralizedTransactionSet,
    pub hash: [u8; 32],
    /// Indices in the respective phase's supplied selected-envelope list.
    pub classic_order: Vec<usize>,
    pub parallel_order: Stages,
    pub maximum_sequences: BTreeMap<AccountId, i64>,
}

fn xor_key(hash: [u8; 32], set_hash: [u8; 32]) -> [u8; 32] {
    std::array::from_fn(|byte| hash[byte] ^ set_hash[byte])
}

/// Retain the destination XDR type's actual conversion/bound. A small bounded
/// destination in tests exercises rejection without allocating u32::MAX items.
fn bounded<T, U>(items: Vec<U>, context: &str) -> R<T>
where
    T: TryFrom<Vec<U>>,
{
    items
        .try_into()
        .map_err(|_| format!("{context} wire capacity"))
}

/// Pure bounded serialization, with the same production XDR types and
/// conversion guards. Tests can exercise an entire phase overflow at a small
/// outer bound while preserving every signed envelope byte.
fn wire_stages<const MAX: u32>(
    parallel: &[TransactionEnvelope],
    order: &Stages,
) -> R<VecM<ParallelTxExecutionStage, MAX>> {
    bounded::<VecM<ParallelTxExecutionStage, MAX>, _>(
        order
            .iter()
            .map(|stage| {
                bounded::<ParallelTxExecutionStage, _>(
                    stage
                        .iter()
                        .map(|cluster| {
                            bounded::<DependentTxCluster, _>(
                                cluster
                                    .iter()
                                    .map(|&index| parallel[index].clone())
                                    .collect(),
                                "parallel cluster",
                            )
                        })
                        .collect::<R<Vec<_>>>()?,
                    "parallel stage",
                )
            })
            .collect::<R<Vec<_>>>()?,
        "parallel phase",
    )
}

/// Serialize canonical hash order first. The set commitment then determines
/// application order. Fee-priority order cannot stand in for either phase.
pub(crate) fn assemble(
    classic: &[TransactionEnvelope],
    parallel: &[TransactionEnvelope],
    stages: &Stages,
    previous_hash: [u8; 32],
    classic_base_fee: i64,
    parallel_base_fee: i64,
    limits: &Limits,
) -> R<SelectedGeneralized> {
    if parallel_base_fee < 0 {
        return Err("negative selected Soroban base fee".into());
    }
    let mut selected =
        selected_classic::assemble_envelopes(classic, previous_hash, classic_base_fee)?;
    let decoded = parallel
        .iter()
        .map(soroban_parallel::Transaction::from_envelope)
        .collect::<R<Vec<_>>>()?;
    soroban_parallel::validate(&decoded, stages, limits)
        .map_err(|why| format!("invalid native selected Soroban phase: {why:?}"))?;
    let mut hashes = Vec::with_capacity(parallel.len());
    for envelope in parallel {
        let inner = selected_classic::inner_v1(envelope)?;
        if selected
            .maximum_sequences
            .insert(
                accounts::from_muxed(&inner.tx.source_account),
                inner.tx.seq_num.0,
            )
            .is_some()
        {
            return Err("duplicate generalized-set source across phases".into());
        }
        hashes.push(envelopes::full_hash(envelope)?);
    }
    let mut wire_order = stages.clone();
    for stage in &mut wire_order {
        for cluster in stage.iter_mut() {
            cluster.sort_unstable_by_key(|&index| hashes[index]);
        }
        stage.sort_unstable_by_key(|cluster| hashes[cluster[0]]);
    }
    wire_order.sort_unstable_by_key(|stage| hashes[stage[0][0]]);
    let wire_stages = wire_stages::<{ u32::MAX }>(parallel, &wire_order)?;
    let GeneralizedTransactionSet::V1(ref mut set) = selected.wire;
    // Core leaves the optional base fee absent for an empty parallel phase.
    let mut phases = set.phases.to_vec();
    phases[1] = TransactionPhase::V1(ParallelTxsComponent {
        base_fee: if parallel.is_empty() {
            None
        } else {
            Some(parallel_base_fee)
        },
        execution_stages: wire_stages,
    });
    set.phases = bounded(phases, "transaction phases")?;
    let hash: [u8; 32] = Sha256::digest(xdr(&selected.wire)?).into();
    let classic_hashes = classic
        .iter()
        .map(envelopes::full_hash)
        .collect::<R<Vec<_>>>()?;
    selected
        .order
        .sort_unstable_by_key(|&index| xor_key(classic_hashes[index], hash));
    let mut parallel_order = wire_order;
    for stage in &mut parallel_order {
        for cluster in stage {
            cluster.sort_unstable_by_key(|&index| xor_key(hashes[index], hash));
        }
    }
    // Core retains canonical wire cluster order; only transactions within a
    // cluster and stages themselves are sorted for application. This differs
    // from globally shuffling every Soroban transaction or cluster.
    parallel_order.sort_unstable_by_key(|stage| xor_key(hashes[stage[0][0]], hash));
    Ok(SelectedGeneralized {
        wire: selected.wire,
        hash,
        classic_order: selected.order,
        parallel_order,
        maximum_sequences: selected.maximum_sequences,
    })
}

#[cfg(test)]
mod tests;
