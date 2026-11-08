//! Mixed candidate validation and nomination, Core a9d72b0 TxSetFrame.cpp /
//! TxSetUtils.cpp. Copyright SDF/contributors, Apache-2.0.
//! A native plan owns its state commitment and computed component prices. It
//! does not expose a caller-selected price, application grant or public bypass.
use super::*;
use std::collections::BTreeSet;

mod application;
pub(crate) mod bridge;
mod fees;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Rejection {
    Validation(TransactionResult),
    SharedPayerBalance,
}

#[derive(Clone)]
pub(crate) struct Plan {
    state_hash: [u8; 32],
    pub(super) envelopes: Vec<TransactionEnvelope>,
    pub(crate) classic_indices: Vec<usize>,
    pub(crate) soroban_indices: Vec<usize>,
    pub(crate) deferred: Vec<usize>,
    pub(crate) rejected: Vec<(usize, Rejection)>,
    pub(crate) classic: classic_selection::Selection,
    pub(crate) soroban: parallel_nomination::Selection,
    pub(crate) selected: selected_parallel::SelectedGeneralized,
    pub(super) closing_time: u64,
    pub(super) local_time: Option<u64>,
}

fn state_hash(world: &World) -> R<[u8; 32]> {
    let (meta, blobs) = export(world)?;
    Ok(Sha256::digest(bounded_packet(meta, blobs)?).into())
}
impl Plan {
    /// Revalidate the complete world before a later atomic application phase.
    pub(crate) fn verify_current(&self, world: &World) -> R<()> {
        if state_hash(world)? != self.state_hash {
            return Err("native mixed plan is stale".into());
        }
        Ok(())
    }
}

struct Candidate {
    index: usize,
    payer: AccountId,
    full_bid: i64,
}

// Nomination is not yet an executable plan. Materialize and validate its exact
// generalized set before binding it to the complete current-world commitment.
struct Nominated {
    envelopes: Vec<TransactionEnvelope>,
    classic_indices: Vec<usize>,
    soroban_indices: Vec<usize>,
    deferred: Vec<usize>,
    rejected: Vec<(usize, Rejection)>,
    classic: classic_selection::Selection,
    soroban: parallel_nomination::Selection,
    stages: soroban_parallel::Stages,
}

fn payer(envelope: &TransactionEnvelope) -> R<AccountId> {
    Ok(match envelope {
        TransactionEnvelope::TxFeeBump(outer) => accounts::from_muxed(&outer.tx.fee_source),
        _ => accounts::from_muxed(&selected_classic::inner_v1(envelope)?.tx.source_account),
    })
}

/// Classic bids remain in this map when surge pricing defers a candidate or
/// aggregate affordability removes it. Core carries that same map into the
/// Soroban phase; recalculating it from the selected Classic set is incorrect.
fn affordable(
    world: &World,
    phase: &[Candidate],
    bids: &mut BTreeMap<AccountId, i64>,
    rejected: &mut Vec<(usize, Rejection)>,
) -> R<Vec<usize>> {
    for candidate in phase {
        let total = bids.entry(candidate.payer.clone()).or_default();
        *total = total.saturating_add(candidate.full_bid);
    }
    let mut eligible = vec![];
    for candidate in phase {
        let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
            account_id: candidate.payer.clone(),
        }))?;
        let (entry, _) = world
            .entries
            .get(&key)
            .ok_or("missing validated mixed-plan payer")?;
        if accounting::available_balance(&read(entry)?, info(&world.config)?.base_reserve)?
            < bids[&candidate.payer]
        {
            rejected.push((candidate.index, Rejection::SharedPayerBalance));
        } else {
            eligible.push(candidate.index);
        }
    }
    Ok(eligible)
}

fn classic_resources(envelope: &TransactionEnvelope) -> R<classic_selection::Candidate> {
    let tx = selected_classic::inner_v1(envelope)?;
    let wrapped = matches!(envelope, TransactionEnvelope::TxFeeBump(_));
    let resource_envelope = TransactionEnvelope::Tx(tx.clone());
    let fees =
        transaction_fees::envelope_fees(envelope)?.ok_or("invalid mixed-plan fee container")?;
    Ok(classic_selection::Candidate {
        inclusion_bid: fees.inclusion(),
        operations: (tx.tx.operations.len() + usize::from(wrapped))
            .try_into()
            .map_err(|_| "native operation count overflow")?,
        bytes: xdr(&resource_envelope)?
            .len()
            .try_into()
            .map_err(|_| "native envelope size overflow")?,
    })
}

pub(crate) fn plan(
    world: &World,
    submitted: &[TransactionEnvelope],
    closing_time: u64,
    local_time: Option<u64>,
    policy: &parallel_nomination::Policy,
) -> R<Plan> {
    plan_with_trace(world, submitted, closing_time, local_time, policy, None)
}

/// Replay records the native allocator choices, never selected indices/prices.
fn plan_with_trace(
    world: &World,
    submitted: &[TransactionEnvelope],
    closing_time: u64,
    local_time: Option<u64>,
    policy: &parallel_nomination::Policy,
    trace: Option<(&[u64], &[u64])>,
) -> R<Plan> {
    policy.validate()?;
    let context = world
        .config
        .classic_planning_context
        .as_ref()
        .ok_or("native mixed planning context is absent")?;
    if context.ledger_sequence != world.config.sequence {
        return Err("native mixed planning context is stale".into());
    }
    if closing_time <= decimal_u64(&world.config.timestamp)? {
        return Err("ledger close time must advance".into());
    }
    if world.config.enforce_timeout && local_time.is_none() {
        return Err("missing local transaction clock".into());
    }
    let mut sources = BTreeSet::new();
    let mut envelopes = Vec::with_capacity(submitted.len());
    let mut phases: [Vec<Candidate>; 2] = [vec![], vec![]];
    let mut deferred = vec![];
    let mut rejected = vec![];
    for (index, submitted) in submitted.iter().enumerate() {
        operation_support::envelope(submitted)?;
        let envelope = envelopes::canonical(submitted);
        let inner = selected_classic::inner_v1(&envelope)?;
        if !sources.insert(accounts::from_muxed(&inner.tx.source_account)) {
            return Err("native candidate snapshot contains duplicate underlying sources".into());
        }
        let fees = transaction_fees::envelope_fees(&envelope)?
            .ok_or("invalid mixed-plan fee container")?;
        let result = match incoming_fee_error(&envelope)? {
            Some(result) => result,
            None => classic::validate_candidate(world, &envelope, local_time)?,
        };
        if !matches!(
            result.result,
            TransactionResultResult::TxSuccess(_)
                | TransactionResultResult::TxFeeBumpInnerSuccess(_)
        ) {
            rejected.push((index, Rejection::Validation(result)));
        } else if !collectable(inner.tx.seq_num.0, world.config.sequence)? {
            deferred.push(index);
        } else {
            phases[usize::from(fees.soroban)].push(Candidate {
                index,
                payer: payer(&envelope)?,
                full_bid: fees.full,
            });
        }
        envelopes.push(envelope);
    }
    let mut bids = BTreeMap::new();
    let classic_eligible = affordable(world, &phases[0], &mut bids, &mut rejected)?;
    let resources = classic_eligible
        .iter()
        .map(|&id| classic_resources(&envelopes[id]))
        .collect::<R<Vec<_>>>()?;
    let classic = match trace {
        Some((classic, _)) => classic_selection::select_with_trace(
            &resources,
            context,
            world.config.base_fee,
            classic,
        )?,
        None => classic_selection::select(&resources, context, world.config.base_fee)?,
    };
    let classic_indices = classic
        .selected
        .iter()
        .map(|&id| classic_eligible[id])
        .collect::<Vec<_>>();
    deferred.extend(classic.deferred.iter().map(|&id| classic_eligible[id]));

    let parallel_eligible = affordable(world, &phases[1], &mut bids, &mut rejected)?;
    let parallel = parallel_eligible
        .iter()
        .map(|&id| envelopes[id].clone())
        .collect::<Vec<_>>();
    let limits = soroban_parallel::Limits::from_world(world)?;
    let soroban = match trace {
        Some((_, parallel_trace)) => parallel_nomination::select_with_trace(
            &parallel,
            &limits,
            policy,
            world.config.base_fee,
            parallel_trace,
        )?,
        None => parallel_nomination::select(&parallel, &limits, policy, world.config.base_fee)?,
    };
    deferred.extend(soroban.deferred.iter().map(|&id| parallel_eligible[id]));
    let included = soroban
        .stages
        .iter()
        .flatten()
        .flatten()
        .copied()
        .collect::<BTreeSet<_>>();
    let mut mapping = vec![0; parallel.len()];
    let mut soroban_indices = vec![];
    for id in included {
        mapping[id] = soroban_indices.len();
        soroban_indices.push(parallel_eligible[id]);
    }
    let mut stages = soroban.stages.clone();
    for id in stages.iter_mut().flatten().flatten() {
        *id = mapping[*id];
    }
    finish_nomination(
        world,
        Nominated {
            envelopes,
            classic_indices,
            soroban_indices,
            deferred,
            rejected,
            classic,
            soroban,
            stages,
        },
        context.previous_hash,
        &limits,
        closing_time,
        local_time,
    )
}

fn finish_nomination(
    world: &World,
    nominated: Nominated,
    previous_hash: [u8; 32],
    limits: &soroban_parallel::Limits,
    closing_time: u64,
    local_time: Option<u64>,
) -> R<Plan> {
    let Nominated {
        envelopes,
        classic_indices,
        soroban_indices,
        mut deferred,
        mut rejected,
        classic,
        soroban,
        stages,
    } = nominated;
    let selected = selected_parallel::assemble(
        &classic_indices
            .iter()
            .map(|&id| envelopes[id].clone())
            .collect::<Vec<_>>(),
        &soroban_indices
            .iter()
            .map(|&id| envelopes[id].clone())
            .collect::<Vec<_>>(),
        &stages,
        previous_hash,
        classic.base_fee,
        soroban.base_fee,
        limits,
    )?;
    deferred.sort_unstable();
    rejected.sort_unstable_by_key(|(id, _)| *id);
    Ok(Plan {
        state_hash: state_hash(world)?,
        envelopes,
        classic_indices,
        soroban_indices,
        deferred,
        rejected,
        classic,
        soroban,
        selected,
        closing_time,
        local_time,
    })
}

#[cfg(test)]
mod tests;
