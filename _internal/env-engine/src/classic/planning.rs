//! Creation-required Classic generic-lane planning, Core a9d72b0.
//! TxSetUtils::trimInvalid, SurgePricingUtils and the existing atomic batch
//! kernel remain separate phases. This internal plan has no public price input.
use super::*;
use std::collections::BTreeSet;
use transaction_set::classic_selection::{self, Candidate, Selection};

#[derive(Clone)]
pub(crate) struct Plan {
    state_hash: [u8; 32],
    envelopes: Vec<TransactionEnvelope>,
    previous_hash: [u8; 32],
    closing_time: u64,
    local_time: Option<u64>,
    emit_events: bool,
    pub selected: Vec<usize>,
    pub deferred: Vec<usize>,
    pub rejected: Vec<usize>,
    pub selection: Selection,
}

fn state_hash(world: &World) -> R<[u8; 32]> {
    let (meta, blobs) = export(world)?;
    Ok(Sha256::digest(bounded_packet(meta, blobs)?).into())
}
fn inner(envelope: &TransactionEnvelope) -> R<&TransactionV1Envelope> {
    match envelope {
        TransactionEnvelope::Tx(e) => Ok(e),
        TransactionEnvelope::TxFeeBump(e) => match &e.tx.inner_tx {
            FeeBumpTransactionInnerTx::Tx(e) => Ok(e),
        },
        TransactionEnvelope::TxV0(_) => Err("planner requires canonical incoming envelopes".into()),
    }
}
fn succeeded(result: &TransactionResult) -> bool {
    matches!(
        result.result,
        TransactionResultResult::TxSuccess(_) | TransactionResultResult::TxFeeBumpInnerSuccess(_)
    )
}

pub(super) fn plan(
    world: &World,
    submitted: &[TransactionEnvelope],
    closing_time: u64,
    local_time: Option<u64>,
    emit_events: bool,
) -> R<Plan> {
    plan_with_trace(
        world,
        submitted,
        closing_time,
        local_time,
        emit_events,
        None,
    )
}
pub(super) fn plan_with_trace(
    world: &World,
    submitted: &[TransactionEnvelope],
    closing_time: u64,
    local_time: Option<u64>,
    emit_events: bool,
    trace: Option<&[u64]>,
) -> R<Plan> {
    let context = world
        .config
        .classic_planning_context
        .as_ref()
        .ok_or("native Classic planning context is absent")?;
    if context.ledger_sequence != world.config.sequence {
        return Err("native Classic planning context is stale".into());
    }
    if closing_time <= decimal_u64(&world.config.timestamp)? {
        return Err("ledger close time must advance".into());
    }
    let clock = transaction::LedgerContext {
        header_sequence: world.config.sequence,
        validation_sequence: world
            .config
            .sequence
            .checked_add(1)
            .ok_or("ledger sequence overflow")?,
        close_time: decimal_u64(&world.config.timestamp)?,
    };
    let mut envelopes = Vec::with_capacity(submitted.len());
    let mut sources = BTreeSet::new();
    let mut rejected = vec![];
    let mut deferred = vec![];
    let mut eligible = vec![];
    let mut payer_bids = BTreeMap::<AccountId, i64>::new();
    let mut payers = vec![];
    for (index, submitted) in submitted.iter().enumerate() {
        operation_support::envelope(submitted)?;
        let envelope = envelopes::canonical(submitted);
        let fees = transaction_fees::envelope_fees(&envelope)?
            .ok_or("invalid native planner fee container")?;
        if fees.soroban {
            return Err("Classic generic-lane planner does not plan the Soroban phase".into());
        }
        let tx = inner(&envelope)?;
        if !sources.insert(accounts::from_muxed(&tx.tx.source_account)) {
            return Err("native candidate snapshot contains duplicate underlying sources".into());
        }
        let validation = if let Some(error) = transaction_set::incoming_fee_error(&envelope)? {
            error
        } else {
            match &envelope {
                TransactionEnvelope::Tx(e) => {
                    transaction::validate_v1(world, e, &clock, local_time)?
                }
                TransactionEnvelope::TxFeeBump(e) => {
                    fee_bump::validate_for_queue(world, e, &clock, local_time)?
                }
                TransactionEnvelope::TxV0(_) => unreachable!(),
            }
        };
        let payer = match &envelope {
            TransactionEnvelope::Tx(e) => accounts::from_muxed(&e.tx.source_account),
            TransactionEnvelope::TxFeeBump(e) => accounts::from_muxed(&e.tx.fee_source),
            TransactionEnvelope::TxV0(_) => unreachable!(),
        };
        if !succeeded(&validation) {
            rejected.push(index);
        } else if !transaction_set::collectable(tx.tx.seq_num.0, world.config.sequence)? {
            deferred.push(index);
        } else {
            eligible.push(index);
            let total = payer_bids.entry(payer.clone()).or_default();
            *total = total.saturating_add(fees.full);
        }
        payers.push(payer);
        envelopes.push(envelope);
    }
    // Native trimInvalid removes ALL candidates sharing an overcommitted fee
    // payer. It does not greedily spend a discounted clearing fee or keep just
    // a convenient prefix. Noncollectable entries were excluded before this.
    let mut affordable = vec![];
    for index in eligible {
        let payer = &payers[index];
        if accounting::available_balance(
            &load_account(world, payer)?,
            info(&world.config)?.base_reserve,
        )? < payer_bids[payer]
        {
            rejected.push(index);
        } else {
            affordable.push(index);
        }
    }
    let candidates = affordable
        .iter()
        .map(|&index| {
            let envelope = &envelopes[index];
            let operations = inner(envelope)?.tx.operations.len()
                + usize::from(matches!(envelope, TransactionEnvelope::TxFeeBump(_)));
            // Core FeeBumpTransactionFrame::getResources delegates bytes to
            // its inner TransactionFrame and changes only operations to +1.
            // Outer envelope size still belongs to transport/XDR bounds.
            let resource_envelope = match envelope {
                TransactionEnvelope::TxFeeBump(_) => {
                    TransactionEnvelope::Tx(inner(envelope)?.clone())
                }
                _ => envelope.clone(),
            };
            Ok(Candidate {
                inclusion_bid: transaction_fees::envelope_fees(envelope)?
                    .ok_or("invalid native fee container")?
                    .inclusion(),
                operations: operations
                    .try_into()
                    .map_err(|_| "native operation count overflow")?,
                bytes: xdr(&resource_envelope)?
                    .len()
                    .try_into()
                    .map_err(|_| "native envelope size overflow")?,
            })
        })
        .collect::<R<Vec<_>>>()?;
    let selection = match trace {
        Some(trace) => classic_selection::select_with_trace(
            &candidates,
            context,
            world.config.base_fee,
            trace,
        )?,
        None => classic_selection::select(&candidates, context, world.config.base_fee)?,
    };
    let selected = selection
        .selected
        .iter()
        .map(|&index| affordable[index])
        .collect();
    deferred.extend(selection.deferred.iter().map(|&index| affordable[index]));
    Ok(Plan {
        state_hash: state_hash(world)?,
        envelopes,
        previous_hash: context.previous_hash,
        closing_time,
        local_time,
        emit_events,
        selected,
        deferred,
        rejected,
        selection,
    })
}

/// An internal, immutable plan is consumed once. A changed account, policy,
/// network setting, clock or predecessor invalidates it before any fee debit.
pub(super) fn apply(world: &mut World, plan: Plan) -> R<batch::AppliedSet> {
    if state_hash(world)? != plan.state_hash {
        return Err("native Classic plan is stale".into());
    }
    let envelopes = plan
        .selected
        .iter()
        .map(|&index| plan.envelopes[index].clone())
        .collect::<Vec<_>>();
    batch::apply_priced(
        world,
        &envelopes,
        plan.previous_hash,
        plan.closing_time,
        plan.local_time,
        plan.emit_events,
        plan.selection.base_fee,
    )
}

#[cfg(test)]
pub(in crate::classic) mod tests;
