//! Public creation/SetOptions ingress. Reuse canonical transaction phases;
//! do not substitute fixture injection, host execution or JS fee arithmetic.
use super::*;
mod batch;
mod history;
mod pending;
pub(crate) use batch::{commit as apply_batch, preview as plan_batch, verify as verify_batch};
pub(crate) use history::verify as verify_packet;
pub(crate) use pending::verify as verify_admission_packet;

fn envelope(bytes: &[u8]) -> R<TransactionEnvelope> {
    let submitted: TransactionEnvelope = read(bytes)?;
    operation_support::envelope(&submitted)?;
    let canonical = envelopes::canonical(&submitted);
    let inner = match &canonical {
        TransactionEnvelope::Tx(e) => e,
        TransactionEnvelope::TxFeeBump(e) => match &e.tx.inner_tx {
            FeeBumpTransactionInnerTx::Tx(inner) => inner,
        },
        TransactionEnvelope::TxV0(_) => unreachable!(),
    };
    for operation in inner.tx.operations.iter() {
        if !matches!(
            operation.body,
            OperationBody::CreateAccount(_)
                | OperationBody::SetOptions(_)
                | OperationBody::BeginSponsoringFutureReserves(_)
                | OperationBody::EndSponsoringFutureReserves
        ) {
            return Err("UNSUPPORTED_TRANSACTION: public Classic ingress supports CreateAccount, SetOptions and their sponsorship operations".into());
        }
    }
    Ok(canonical)
}
fn succeeds(result: &TransactionResult) -> bool {
    matches!(
        result.result,
        TransactionResultResult::TxSuccess(_) | TransactionResultResult::TxFeeBumpInnerSuccess(_)
    )
}

pub(crate) fn verify_proof_packet(world: &World, bytes: &[u8]) -> R<(Value, Vec<Vec<u8>>)> {
    let accepted = match envelope(bytes)? {
        TransactionEnvelope::Tx(e) => transaction::proof(world, &e)?,
        TransactionEnvelope::TxFeeBump(e) => fee_bump::proof(world, &e)?,
        TransactionEnvelope::TxV0(_) => unreachable!(),
    };
    let proof = if !accepted {
        "rejected"
    } else if world.config.envelope_auth == EnvelopeAuthPolicy::Enforce {
        "verified"
    } else {
        "bypassed"
    };
    Ok((
        json!({"ok":true,"proof":proof,"envelopeAuth":world.config.envelope_auth}),
        vec![],
    ))
}

pub(crate) fn validate_packet(
    world: &World,
    bytes: &[u8],
    request: &Value,
) -> R<(Value, Vec<Vec<u8>>)> {
    let envelope = envelope(bytes)?;
    let now = transactions::local_time(world, request)?;
    let clock = transaction::LedgerContext {
        header_sequence: world.config.sequence,
        validation_sequence: world
            .config
            .sequence
            .checked_add(1)
            .ok_or("validation ledger overflow")?,
        close_time: decimal_u64(&world.config.timestamp)?,
    };
    let result = if let Some(error) = transaction_set::incoming_fee_error(&envelope)? {
        error
    } else {
        match &envelope {
            TransactionEnvelope::Tx(e) => transaction::validate_v1(world, e, &clock, now)?,
            TransactionEnvelope::TxFeeBump(e) => {
                fee_bump::validate_for_queue(world, e, &clock, now)?
            }
            TransactionEnvelope::TxV0(_) => unreachable!(),
        }
    };
    let inner = match &envelope {
        TransactionEnvelope::Tx(e) => e,
        TransactionEnvelope::TxFeeBump(e) => match &e.tx.inner_tx {
            FeeBumpTransactionInnerTx::Tx(inner) => inner,
        },
        TransactionEnvelope::TxV0(_) => unreachable!(),
    };
    let context = match request.get("context") {
        None => "admission",
        Some(value) if value.as_str() == Some("admission") => "admission",
        Some(value) if value.as_str() == Some("collection") => "collection",
        _ => return Err("invalid Classic validation context".into()),
    };
    let collectable = context == "collection"
        && succeeds(&result)
        && transaction_set::collectable(inner.tx.seq_num.0, world.config.sequence)?;
    let mut output = vec![xdr(&result)?];
    let admission_witness = if context == "admission" && succeeds(&result) {
        Some(push(
            &mut output,
            pending::witness(world, &envelope, bytes, request)?,
        ))
    } else {
        None
    };
    Ok((
        json!({"ok":true,"kind":"classic-account-creation","accepted":succeeds(&result),"transactionResult":0,
        "charged":"0","diagnostics":[],"sequence":world.config.sequence,"context":context,"collectable":collectable,
        "envelopeAuth":world.config.envelope_auth,"admissionWitness":admission_witness}),
        output,
    ))
}

pub(crate) fn apply_packet(
    world: &mut World,
    bytes: &[u8],
    request: &Value,
) -> R<(Value, Vec<Vec<u8>>)> {
    let envelope = envelope(bytes)?;
    let now = transactions::local_time(world, request)?;
    let witness = history::witness(world, &envelope, request)?;
    let mut candidate = world.clone();
    let outcome = match envelope {
        TransactionEnvelope::Tx(e) => {
            transaction::apply_v1_with_events(&mut candidate, e, now, true)?
        }
        TransactionEnvelope::TxFeeBump(e) => {
            fee_bump::apply_with_events(&mut candidate, e, now, true)?
        }
        TransactionEnvelope::TxV0(_) => unreachable!(),
    };
    let mut output = vec![xdr(&outcome.result)?, xdr(&outcome.fee_changes)?];
    let metadata = outcome
        .metadata
        .as_ref()
        .map(|m| xdr(m).map(|b| push(&mut output, b)))
        .transpose()?;
    if outcome.included != metadata.is_some() {
        return Err("invalid native Classic inclusion metadata".into());
    }
    let replay_witness = outcome.included.then(|| push(&mut output, witness));
    let response = json!({"ok":true,"kind":"classic-account-creation","phase":if outcome.included {"applied"}else{"rejected"},
        "success":outcome.included&&succeeds(&outcome.result),"transactionResult":0,"feeChanges":1,"transactionMeta":metadata,
        "charged":if outcome.included {outcome.result.fee_charged.to_string()}else{"0".into()},
        "diagnostics":[],"sequence":world.config.sequence,"replayWitness":replay_witness,
        "envelopeAuth":world.config.envelope_auth});
    check_snapshot_capacity(&candidate)?;
    bounded_packet(response.clone(), output.clone())?;
    *world = candidate;
    Ok((response, output))
}
