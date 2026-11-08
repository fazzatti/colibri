//! Fixed parallel-phase invariants from Core a9d72b0 TxSetFrame.cpp:1827-2010.
//! Copyright Stellar Development Foundation/contributors, Apache-2.0.
//! This is validation of an already selected native phase, not nomination,
//! candidate authentication, canonical XDR ordering or public batch settlement.
use super::*;
use std::collections::BTreeSet;

pub(crate) type Stages = Vec<Vec<Vec<usize>>>;

pub(crate) struct Limits {
    pub aggregate: QueueResources,
    pub sequential_instructions: i64,
    pub clusters_per_stage: u32,
}

impl Limits {
    /// Reuse the native resource/configuration authority. In parallel ledger
    /// validation, aggregate instructions are not queue-scaled capacity: Core
    /// checks all transaction instructions for int64 overflow, then separately
    /// bounds the sum of the largest dependent cluster in every stage.
    pub(crate) fn from_world(world: &World) -> R<Self> {
        let (mut aggregate, sequential_instructions, clusters_per_stage) =
            soroban_pool::ledger_configuration(world)?;
        aggregate[1] = i64::MAX;
        Ok(Self {
            aggregate,
            sequential_instructions,
            clusters_per_stage,
        })
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Invalid {
    Structure,
    ResourceOverflow,
    ResourceLimit,
    ClusterLimit,
    SequentialInstructionOverflow,
    InstructionOverflow,
    InstructionLimit,
    Conflict,
}

pub(crate) struct Transaction {
    pub(super) resources: QueueResources,
    pub(super) footprint: LedgerFootprint,
}

impl Transaction {
    /// Decode actual signed inner resources. Wrapper operation count and byte
    /// rules come from the existing native Core-derived extractor, not a
    /// public caller's claimed resource vector. Authentication remains owned
    /// by candidate validation before this phase-boundary check.
    pub(crate) fn from_envelope(envelope: &TransactionEnvelope) -> R<Self> {
        let inner = match envelope {
            TransactionEnvelope::Tx(inner) => inner,
            TransactionEnvelope::TxFeeBump(outer) => match &outer.tx.inner_tx {
                FeeBumpTransactionInnerTx::Tx(inner) => inner,
            },
            TransactionEnvelope::TxV0(_) => {
                return Err("parallel phase requires canonical Soroban envelope".into())
            }
        };
        let TransactionExt::V1(data) = &inner.tx.ext else {
            return Err("parallel phase requires native Soroban resources".into());
        };
        Ok(Self {
            resources: soroban_pool::requested(envelope)?,
            footprint: data.resources.footprint.clone(),
        })
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Usage {
    pub aggregate: QueueResources,
    pub sequential_instructions: i64,
}

/// Indices bind this private representation to its complete selected-envelope
/// list. No transaction may be duplicated, missing or outside that list.
/// Empty phases are legal; empty stages/clusters are not serialized by Core.
fn valid_structure(transactions: &[Transaction], stages: &Stages) -> bool {
    let mut seen = BTreeSet::new();
    for stage in stages {
        if stage.is_empty() {
            return false;
        }
        for cluster in stage {
            if cluster.is_empty() {
                return false;
            }
            for &index in cluster {
                if index >= transactions.len() || !seen.insert(index) {
                    return false;
                }
            }
        }
    }
    seen.len() == transactions.len()
}

fn instructions(transactions: &[Transaction], stages: &Stages) -> Result<i64, Invalid> {
    let mut total = 0i64;
    for stage in stages {
        let mut maximum = 0;
        for cluster in stage {
            let mut sum = 0i64;
            for &index in cluster {
                sum = sum
                    .checked_add(transactions[index].resources[1])
                    .ok_or(Invalid::SequentialInstructionOverflow)?;
            }
            maximum = maximum.max(sum);
        }
        total = total
            .checked_add(maximum)
            .ok_or(Invalid::InstructionOverflow)?;
    }
    Ok(total)
}

fn independent_clusters(transactions: &[Transaction], stages: &Stages) -> bool {
    for stage in stages {
        let mut prior_read = BTreeSet::new();
        let mut prior_write = BTreeSet::new();
        for cluster in stage {
            // Commit footprint keys only after the whole cluster. Dependent
            // transactions inside one cluster may share read/write keys.
            let mut read = BTreeSet::new();
            let mut write = BTreeSet::new();
            for &index in cluster {
                let footprint = &transactions[index].footprint;
                for key in &footprint.read_only {
                    if prior_write.contains(key) {
                        return false;
                    }
                    read.insert(key.clone());
                }
                for key in &footprint.read_write {
                    if prior_read.contains(key) || prior_write.contains(key) {
                        return false;
                    }
                    write.insert(key.clone());
                }
            }
            prior_read.extend(read);
            prior_write.extend(write);
        }
    }
    true
}

/// Core's validation order is observable in diagnostics: aggregate resource
/// overflow/limits, cluster count, sequential instruction bounds, conflicts.
/// Node-local builder min/max stage count is intentionally not a validity
/// constraint; Core places no protocol limit on the number of stages.
pub(crate) fn validate(
    transactions: &[Transaction],
    stages: &Stages,
    limits: &Limits,
) -> Result<Usage, Invalid> {
    if !valid_structure(transactions, stages) {
        return Err(Invalid::Structure);
    }
    let mut aggregate = [0i64; 7];
    for transaction in transactions {
        for (total, value) in aggregate.iter_mut().zip(transaction.resources) {
            *total = total.checked_add(value).ok_or(Invalid::ResourceOverflow)?;
        }
    }
    if aggregate
        .iter()
        .zip(limits.aggregate)
        .any(|(&used, max)| used > max)
    {
        return Err(Invalid::ResourceLimit);
    }
    if stages
        .iter()
        .any(|stage| stage.len() > limits.clusters_per_stage as usize)
    {
        return Err(Invalid::ClusterLimit);
    }
    let sequential_instructions = instructions(transactions, stages)?;
    if sequential_instructions > limits.sequential_instructions {
        return Err(Invalid::InstructionLimit);
    }
    if !independent_clusters(transactions, stages) {
        return Err(Invalid::Conflict);
    }
    Ok(Usage {
        aggregate,
        sequential_instructions,
    })
}

#[cfg(test)]
mod tests;
