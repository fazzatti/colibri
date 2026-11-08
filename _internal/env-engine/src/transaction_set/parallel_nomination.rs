//! Core a9d72b0 parallel nomination, with explicit node-local choices.
//! Copyright SDF/contributors, Apache-2.0. Call after native candidate validity
//! and shared-payer affordability; this module never authenticates a candidate.
use super::*;
use std::collections::BTreeSet;

/// Core Config defaults are 1..=4 stages and a 2 MiB Soroban byte allowance.
/// These are proposer policy, not parallel transaction-set validity limits.
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Policy {
    pub minimum_stages: u32,
    pub maximum_stages: u32,
    pub byte_allowance: u32,
    pub hash_key: [u8; 16],
    pub comparison_seed: [u8; 8],
}

impl Policy {
    pub(crate) fn validate(&self) -> R<()> {
        if self.minimum_stages == 0 || self.minimum_stages > self.maximum_stages {
            return Err("invalid native parallel nomination stage range".into());
        }
        Ok(())
    }

    pub(crate) fn core_defaults(hash_key: [u8; 16], comparison_seed: [u8; 8]) -> Self {
        Self {
            minimum_stages: 1,
            maximum_stages: 4,
            byte_allowance: 2 * 1024 * 1024,
            hash_key,
            comparison_seed,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Selection {
    pub stages: soroban_parallel::Stages,
    pub deferred: Vec<usize>,
    pub base_fee: i64,
    pub used: QueueResources,
    pub score: i64,
    pub allocation_tie_keys: Vec<u64>,
}
struct Fees {
    bid: i64,
    operations: u32,
}
struct Attempt {
    stages: soroban_parallel::Stages,
    remaining: QueueResources,
    constrained: bool,
    score: i64,
}

fn one_stage_count(
    prepared: &[parallel_packing::Transaction],
    transactions: &[soroban_parallel::Transaction],
    fees: &[Fees],
    priority: &[usize],
    limits: &soroban_parallel::Limits,
    lane: QueueResources,
    count: u32,
) -> R<Attempt> {
    let mut stages = (0..count)
        .map(|_| {
            parallel_packing::Stage::new(
                limits.clusters_per_stage,
                limits.sequential_instructions as u64 / u64::from(count),
                prepared.len(),
            )
        })
        .collect::<R<Vec<_>>>()?;
    let mut remaining = lane;
    let mut constrained = false;
    for &id in priority {
        let resources = transactions[id].resources;
        if resources
            .iter()
            .zip(remaining)
            .any(|(&used, left)| used > left)
        {
            constrained = true;
            continue;
        }
        let mut added = false;
        for stage in &mut stages {
            if stage.try_add(&prepared[id])? {
                added = true;
                break;
            }
        }
        if added {
            for (left, used) in remaining.iter_mut().zip(resources) {
                *left -= used;
            }
        } else {
            constrained = true;
        }
    }
    let mut result = Attempt {
        stages: vec![],
        remaining,
        constrained,
        score: 0,
    };
    for stage in stages {
        let clusters = stage.transactions();
        for &id in clusters.iter().flatten() {
            // A valid fully affordable ledger cannot debit more than its
            // available total supply. Fail closed on an impossible native
            // aggregate instead of relying on signed C++ overflow.
            result.score = result
                .score
                .checked_add(fees[id].bid)
                .ok_or("native parallel nomination fee aggregate overflow")?;
        }
        result.stages.push(clusters);
    }
    while result.stages.last().is_some_and(Vec::is_empty) {
        result.stages.pop();
    }
    Ok(result)
}

fn choose(attempts: Vec<Attempt>) -> R<Attempt> {
    let maximum = attempts
        .iter()
        .map(|attempt| attempt.score)
        .max()
        .ok_or("native parallel nomination has no stage candidates")?;
    // Core intentionally converts through double and truncates back to int64.
    // Integer 999/1000 is not equivalent for wide values or rounding edges.
    let threshold = (maximum as f64 * 0.999) as i64;
    let mut best: Option<Attempt> = None;
    for attempt in attempts {
        if attempt.score < threshold {
            continue;
        }
        if best
            .as_ref()
            .is_none_or(|prior| attempt.stages.len() < prior.stages.len())
        {
            best = Some(attempt);
        }
    }
    best.ok_or_else(|| "native parallel nomination has no eligible stage candidate".into())
}

pub(crate) fn select(
    envelopes: &[TransactionEnvelope],
    limits: &soroban_parallel::Limits,
    policy: &Policy,
    base_fee: u32,
) -> R<Selection> {
    let seed = u64::from_le_bytes(policy.comparison_seed);
    let trace = envelopes
        .iter()
        .map(|tx| (tx as *const TransactionEnvelope as usize as u64) ^ seed)
        .collect::<Vec<_>>();
    select_with_trace(envelopes, limits, policy, base_fee, &trace)
}

/// Replay only recorded node allocation choices, never a chosen set or fee.
/// Source/world ownership and historical origin are established by the parent
/// plan boundary, not inferred from a caller's array of integers.
pub(crate) fn select_with_trace(
    envelopes: &[TransactionEnvelope],
    limits: &soroban_parallel::Limits,
    policy: &Policy,
    base_fee: u32,
    trace: &[u64],
) -> R<Selection> {
    if policy.minimum_stages == 0
        || policy.minimum_stages > policy.maximum_stages
        || limits.sequential_instructions < 0
        || limits.clusters_per_stage == 0
        || limits.aggregate.iter().any(|&value| value < 0)
        || trace.len() != envelopes.len()
        || trace.iter().copied().collect::<BTreeSet<_>>().len() != trace.len()
    {
        return Err("invalid native parallel nomination policy, limits or allocation trace".into());
    }
    let mut transactions = Vec::with_capacity(envelopes.len());
    let mut fees = Vec::with_capacity(envelopes.len());
    for envelope in envelopes {
        let partition = transaction_fees::envelope_fees(envelope)?
            .ok_or("invalid native parallel nomination fee container")?;
        if !partition.soroban || partition.inclusion() < 0 {
            return Err("native parallel nomination requires valid Soroban inclusion bids".into());
        }
        let inner = selected_classic::inner_v1(envelope)?;
        let operations = inner.tx.operations.len()
            + usize::from(matches!(envelope, TransactionEnvelope::TxFeeBump(_)));
        fees.push(Fees {
            bid: partition.inclusion(),
            operations: operations as u32,
        });
        transactions.push(soroban_parallel::Transaction::from_envelope(envelope)?);
    }
    let prepared = parallel_conflicts::prepare(&transactions, &policy.hash_key)?;
    let mut priority = (0..envelopes.len()).collect::<Vec<_>>();
    priority.sort_unstable_by(|&a, &b| {
        (i128::from(fees[b].bid) * i128::from(fees[a].operations))
            .cmp(&(i128::from(fees[a].bid) * i128::from(fees[b].operations)))
            .then_with(|| trace[b].cmp(&trace[a]))
    });
    let mut lane = limits.aggregate;
    lane[1] = i64::MAX;
    lane[2] = lane[2].min(i64::from(policy.byte_allowance));
    let attempts = (policy.minimum_stages..=policy.maximum_stages)
        .map(|count| {
            one_stage_count(
                &prepared,
                &transactions,
                &fees,
                &priority,
                limits,
                lane,
                count,
            )
        })
        .collect::<R<Vec<_>>>()?;
    let chosen = choose(attempts)?;
    let included = chosen
        .stages
        .iter()
        .flatten()
        .flatten()
        .copied()
        .collect::<BTreeSet<_>>();
    let mut base = i64::from(base_fee);
    if !included.is_empty() {
        let minimum = included.iter().fold(i64::MAX, |minimum, &id| {
            minimum.min(fees[id].bid / i64::from(fees[id].operations))
        });
        base = lane_base_fees(base_fee, &[minimum], &[chosen.constrained])?[0];
    }
    let mut used = [0; 7];
    for ((total, maximum), left) in used.iter_mut().zip(lane).zip(chosen.remaining) {
        *total = maximum - left;
    }
    Ok(Selection {
        stages: chosen.stages,
        deferred: (0..envelopes.len())
            .filter(|id| !included.contains(id))
            .collect(),
        base_fee: base,
        used,
        score: chosen.score,
        allocation_tie_keys: trace.to_vec(),
    })
}

#[cfg(test)]
#[path = "parallel-nomination-tests.rs"]
mod tests;
