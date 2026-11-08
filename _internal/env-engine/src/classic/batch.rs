//! Private fixed selected ordinary-set application. Core a9d72b0
//! LedgerManagerImpl::processFeesSeqNums plus sequential transaction application.
//! Copyright SDF/contributors, Apache-2.0. No public dispatch or congestion claim.
use super::*;
pub(super) struct AppliedSet {
    pub selected: transaction_set::SelectedClassic,
    /// Native application order; every included failure retains its own result.
    pub outcomes: Vec<transaction::Outcome>,
}
pub(super) fn apply_selected(
    world: &mut World,
    envelopes: &[TransactionV1Envelope],
    previous_hash: [u8; 32],
    closing_time: u64,
    local_time: Option<u64>,
    emit_events: bool,
) -> R<AppliedSet> {
    apply_envelopes(
        world,
        &envelopes
            .iter()
            .cloned()
            .map(TransactionEnvelope::Tx)
            .collect::<Vec<_>>(),
        previous_hash,
        closing_time,
        local_time,
        emit_events,
    )
}
enum Input<'a> {
    Ordinary(&'a TransactionV1Envelope),
    Wrapper(&'a FeeBumpTransactionEnvelope),
}
/// Incoming transport boundary mirrors Core's convertForV13 before admission.
/// Canonical set construction itself continues to reject raw v0 containers.
pub(super) fn apply_submitted(
    world: &mut World,
    submitted: &[TransactionEnvelope],
    previous_hash: [u8; 32],
    closing_time: u64,
    local_time: Option<u64>,
    emit_events: bool,
) -> R<AppliedSet> {
    for envelope in submitted {
        operation_support::envelope(envelope)?;
    }
    let canonical = submitted
        .iter()
        .map(envelopes::canonical)
        .collect::<Vec<_>>();
    apply_envelopes(
        world,
        &canonical,
        previous_hash,
        closing_time,
        local_time,
        emit_events,
    )
}
pub(super) fn apply_envelopes(
    world: &mut World,
    envelopes: &[TransactionEnvelope],
    previous_hash: [u8; 32],
    closing_time: u64,
    local_time: Option<u64>,
    emit_events: bool,
) -> R<AppliedSet> {
    apply_priced(
        world,
        envelopes,
        previous_hash,
        closing_time,
        local_time,
        emit_events,
        i64::from(world.config.base_fee),
    )
}
/// Called only by the native planner (or the original fixed-set kernel).
/// The public bridge must never accept this price from a caller.
pub(super) fn apply_priced(
    world: &mut World,
    envelopes: &[TransactionEnvelope],
    previous_hash: [u8; 32],
    closing_time: u64,
    local_time: Option<u64>,
    emit_events: bool,
    component_base_fee: i64,
) -> R<AppliedSet> {
    if component_base_fee < i64::from(world.config.base_fee) {
        return Err("selected Classic component fee is below the ledger base fee".into());
    }
    for envelope in envelopes {
        operation_support::envelope(envelope)?;
    }
    let inputs = envelopes
        .iter()
        .map(|envelope| match envelope {
            TransactionEnvelope::Tx(inner) => Ok(Input::Ordinary(inner)),
            TransactionEnvelope::TxFeeBump(wrapper) => Ok(Input::Wrapper(wrapper)),
            TransactionEnvelope::TxV0(_) => {
                Err("invalid native generalized-set envelope".to_string())
            }
        })
        .collect::<R<Vec<_>>>()?;
    let next = world
        .config
        .sequence
        .checked_add(1)
        .ok_or("ledger sequence overflow")?;
    if closing_time <= decimal_u64(&world.config.timestamp)? {
        return Err("ledger close time must advance".into());
    }
    let selected =
        transaction_set::assemble_envelopes(envelopes, previous_hash, component_base_fee)?;
    let admission_clock = transaction::LedgerContext {
        header_sequence: world.config.sequence,
        validation_sequence: next,
        close_time: decimal_u64(&world.config.timestamp)?,
    };
    let mut fee_bids = BTreeMap::<AccountId, i64>::new();
    for input in &inputs {
        let inner = match input {
            Input::Ordinary(inner) => *inner,
            Input::Wrapper(wrapper) => match &wrapper.tx.inner_tx {
                FeeBumpTransactionInnerTx::Tx(inner) => inner,
            },
        };
        if !transaction_set::collectable(inner.tx.seq_num.0, world.config.sequence)? {
            return Err("selected transaction excluded by native queue collection".into());
        }
        let (result, payer, bid) = match input {
            Input::Ordinary(inner) => (
                transaction::validate_v1(world, inner, &admission_clock, local_time)?,
                accounts::from_muxed(&inner.tx.source_account),
                i64::from(inner.tx.fee),
            ),
            Input::Wrapper(wrapper) => (
                fee_bump::validate(world, wrapper, &admission_clock, local_time)?,
                accounts::from_muxed(&wrapper.tx.fee_source),
                wrapper.tx.fee,
            ),
        };
        if !matches!(
            result.result,
            TransactionResultResult::TxSuccess(_)
                | TransactionResultResult::TxFeeBumpInnerSuccess(_)
        ) {
            return Err("supplied selected Classic set contains an invalid transaction".into());
        }
        let total = fee_bids.entry(payer).or_default();
        // Core caps this aggregate at INT64_MAX before affordability; overflow
        // is not another rejection code or a wrapped signed sum.
        *total = total.saturating_add(bid);
    }
    // TxSetUtils validates full aggregate bids from a shared payer before any
    // selected fees run. This is not a capacity auction or queue commitment.
    for (payer, bid) in fee_bids {
        if accounting::available_balance(
            &load_account(world, &payer)?,
            info(&world.config)?.base_reserve,
        )? < bid
        {
            return Err("selected aggregate full fee bids exceed payer availability".into());
        }
    }
    let mut candidate = world.clone();
    candidate.config.sequence = next;
    candidate.config.timestamp = closing_time.to_string();
    apply_validated(
        world,
        candidate,
        envelopes,
        selected,
        local_time,
        emit_events,
        component_base_fee,
    )
}

// The validated selection owns its staged ledger until every fee and body
// succeeds. Keep this publication boundary separate from admission so an
// inconsistent internal account cannot leak an earlier payer's staged debit.
fn apply_validated(
    world: &mut World,
    mut candidate: World,
    envelopes: &[TransactionEnvelope],
    selected: transaction_set::SelectedClassic,
    local_time: Option<u64>,
    emit_events: bool,
    component_base_fee: i64,
) -> R<AppliedSet> {
    let mut charged = Vec::with_capacity(envelopes.len());
    // Core processes all fees before any body or application-time validation.
    for &index in &selected.order {
        charged.push(SelectedFee::prepare(
            &mut candidate,
            &envelopes[index],
            component_base_fee,
        )?);
    }
    let mut outcomes = Vec::with_capacity(envelopes.len());
    for prepared in charged {
        outcomes.push(prepared.apply(
            &mut candidate,
            local_time,
            emit_events,
            &selected.maximum_sequences,
        )?);
    }
    *world = candidate;
    Ok(AppliedSet { selected, outcomes })
}

#[cfg(test)]
mod staged_fee_tests {
    use super::*;
    use crate::classic::planning::tests::{create, setup, wrap};

    fn state(world: &World) -> Vec<u8> {
        let (meta, blobs) = export(world).unwrap();
        packet(meta, blobs)
    }

    #[test]
    fn later_fee_preparation_failure_never_publishes_an_earlier_debit() {
        for wrapped in [false, true] {
            for corrupt in [false, true] {
                let (mut world, a, b) = setup();
                let mut inputs = vec![
                    create(&world, &a, &[232], 1000),
                    create(&world, &b, &[234], 1000),
                ];
                if wrapped {
                    inputs[0] = wrap(&world, inputs[0].clone(), &a, 2000);
                    inputs[1] = wrap(&world, inputs[1].clone(), &b, 2000);
                }
                let selected = transaction_set::assemble_envelopes(&inputs, [9; 32], 100).unwrap();
                let last = selected.order[1];
                let payer = fixture_signing::account_id(if last == 0 { &a } else { &b });
                let payer_key = account_key(&payer).unwrap();
                let original = state(&world);
                let original_inputs = inputs.iter().map(xdr).collect::<R<Vec<_>>>().unwrap();
                let mut candidate = world.clone();
                candidate.config.sequence += 1;
                candidate.config.timestamp = "1700000005".into();
                if corrupt {
                    candidate.entries.insert(payer_key, (vec![0], None));
                } else {
                    candidate.entries.remove(&payer_key);
                }
                let damaged_state = state(&candidate);
                let mut staged = candidate.clone();
                SelectedFee::prepare(&mut staged, &inputs[selected.order[0]], 100).unwrap();
                assert_ne!(
                    state(&staged),
                    damaged_state,
                    "first fee really stages a debit"
                );
                let expected = SelectedFee::prepare(&mut staged, &inputs[last], 100)
                    .err()
                    .unwrap();
                if corrupt {
                    assert_eq!(expected, read::<LedgerEntry>(&[0]).unwrap_err());
                } else {
                    assert_eq!(expected, "missing validated Classic account");
                }
                assert_eq!(
                    apply_validated(&mut world, candidate, &inputs, selected, None, true, 100)
                        .err()
                        .unwrap(),
                    expected
                );
                assert_eq!(
                    state(&world),
                    original,
                    "no staged fee, clock, sequence or body leaks"
                );
                assert_eq!(
                    inputs.iter().map(xdr).collect::<R<Vec<_>>>().unwrap(),
                    original_inputs
                );

                let mut normal = world.clone();
                let expected = apply_priced(
                    &mut normal,
                    &inputs,
                    [9; 32],
                    1_700_000_005,
                    None,
                    true,
                    100,
                )
                .unwrap();
                let selected = transaction_set::assemble_envelopes(&inputs, [9; 32], 100).unwrap();
                let mut candidate = world.clone();
                candidate.config.sequence += 1;
                candidate.config.timestamp = "1700000005".into();
                let actual =
                    apply_validated(&mut world, candidate, &inputs, selected, None, true, 100)
                        .unwrap();
                assert_eq!(state(&world), state(&normal));
                assert_eq!(actual.selected.hash, expected.selected.hash);
                assert_eq!(actual.outcomes.len(), 2);
                for (actual, expected) in actual.outcomes.iter().zip(&expected.outcomes) {
                    assert!(actual.included);
                    assert_eq!(actual.result, expected.result);
                    assert_eq!(actual.fee_changes, expected.fee_changes);
                    assert_eq!(actual.metadata, expected.metadata);
                }
            }
        }
    }
}
