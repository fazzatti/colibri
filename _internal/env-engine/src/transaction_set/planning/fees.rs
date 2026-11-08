//! Selected-set fee processing, Core a9d72b0 processFeesSeqNums/getFee.
//! Copyright SDF/contributors, Apache-2.0. Only a state-bound native plan can
//! start this phase. The resulting world is private until all later phases
//! succeed; it is not a public application result or an admission bypass.
use super::*;

pub(crate) struct Charge {
    pub(super) input_index: usize,
    pub(super) charged: i64,
    pub(super) changes: LedgerEntryChanges,
    pub(super) classic: Option<classic::SelectedFee>,
}
pub(crate) struct Reservation {
    pub(super) plan: Plan,
    pub(super) world: World,
    pub(super) charges: Vec<Charge>,
}

pub(super) fn amount(envelope: &TransactionEnvelope, base_fee: i64) -> R<i64> {
    let partition =
        transaction_fees::envelope_fees(envelope)?.ok_or("invalid selected fee container")?;
    if base_fee < 0 || partition.inclusion() < 0 {
        return Err("negative selected component fee or inclusion bid".into());
    }
    let inner = selected_classic::inner_v1(envelope)?;
    let operations = inner.tx.operations.len()
        + usize::from(matches!(envelope, TransactionEnvelope::TxFeeBump(_)));
    let adjusted =
        (i128::from(base_fee) * operations.max(1) as i128).min(i128::from(i64::MAX)) as i64;
    // Full refundable allowance is reserved once, including for wrappers.
    // Settlement later returns only the actual post-set refundable amount.
    Ok(partition
        .resource
        .saturating_add(partition.inclusion().min(adjusted)))
}
pub(super) fn charge(
    world: &mut World,
    envelope: &TransactionEnvelope,
    base_fee: i64,
    input_index: usize,
) -> R<Charge> {
    let nominal = amount(envelope, base_fee)?;
    let account_id = payer(envelope)?;
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount { account_id }))?;
    let original: LedgerEntry = read(
        &world
            .entries
            .get(&key)
            .ok_or("selected fee source is absent")?
            .0,
    )?;
    let LedgerEntryData::Account(account) = &original.data else {
        return Err("selected fee source is not an account".into());
    };
    if account.balance < 0 {
        return Err("negative selected fee source balance".into());
    }
    let charged = nominal.min(account.balance);
    let updated = transactions::charged_account(&original, -charged, None, world.config.sequence)?;
    let mut candidate = world.clone();
    candidate
        .entries
        .insert(key.clone(), (xdr(&updated)?, None));
    let changes = classic::selected_fee_changes(world, &candidate, key)?;
    *world = candidate;
    Ok(Charge {
        input_index,
        charged,
        changes,
        classic: None,
    })
}
impl Plan {
    /// All selected Classic and Soroban fees precede all transaction bodies.
    /// Keep the caller's world unchanged even if a later reservation fails.
    pub(crate) fn reserve_fees(self, world: &World) -> R<Reservation> {
        self.verify_current(world)?;
        reserve_selected(self, world)
    }
}

/// Internal phase boundary. Only the state-checked Plan method enters this
/// from production; fault tests exercise failure after an earlier private
/// debit to prove that no partially processed world is published.
pub(super) fn reserve_selected(plan: Plan, world: &World) -> R<Reservation> {
    let next = world
        .config
        .sequence
        .checked_add(1)
        .ok_or("ledger sequence overflow")?;
    let mut candidate = world.clone();
    candidate.config.sequence = next;
    candidate.config.timestamp = plan.closing_time.to_string();
    let mut charges = Vec::with_capacity(plan.classic_indices.len() + plan.soroban_indices.len());
    for &index in &plan.selected.classic_order {
        let input_index = plan.classic_indices[index];
        let phase = classic::SelectedFee::prepare(
            &mut candidate,
            &plan.envelopes[input_index],
            plan.classic.base_fee,
        )?;
        charges.push(Charge {
            input_index,
            charged: phase.charged(),
            changes: phase.changes().clone(),
            classic: Some(phase),
        });
    }
    for &index in plan.selected.parallel_order.iter().flatten().flatten() {
        let input_index = plan.soroban_indices[index];
        charges.push(charge(
            &mut candidate,
            &plan.envelopes[input_index],
            plan.soroban.base_fee,
            input_index,
        )?);
    }
    Ok(Reservation {
        plan,
        world: candidate,
        charges,
    })
}
