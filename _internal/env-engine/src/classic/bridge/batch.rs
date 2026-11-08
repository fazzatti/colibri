//! Native creation-batch ABI. Preview capabilities remain inside the world;
//! callers supply original envelopes and clock inputs, never prices/indices.
//! Retained proof is bounded replay consistency, not consensus provenance.
use super::*;

use crate::ledger_upgrade::{apply as apply_upgrade, parse as upgrade, LedgerUpgrade};

fn submitted(blobs: &[Vec<u8>]) -> R<Vec<TransactionEnvelope>> {
    blobs
        .iter()
        .map(|bytes| {
            envelope(bytes)?; // Existing public creation capability boundary.
            read(bytes) // Preserve the original v0/v1/outer container in the proof.
        })
        .collect()
}

// Keep consistency checks on the real encoding path while allowing private
// boundary tests to supply contradictory internal results without forging a plan.
fn check_application_arity(order: usize, outcomes: usize) -> R<()> {
    if order != outcomes {
        return Err("inconsistent native batch application order".into());
    }
    Ok(())
}

fn upgrade_json(serialized: serde_json::Result<Value>) -> R<Value> {
    serialized.map_err(|error| error.to_string())
}

fn outcome_row(
    input: usize,
    outcome: &transaction::Outcome,
    originals: Option<&[Vec<u8>]>,
    out: &mut Vec<Vec<u8>>,
) -> R<(Value, Option<TransactionEnvelope>)> {
    let included = match originals {
        Some(originals) if outcome.included => Some(read(&originals[input])?),
        _ => None,
    };
    let result = push(out, xdr(&outcome.result)?);
    let changes = push(out, xdr(&outcome.fee_changes)?);
    let metadata = outcome
        .metadata
        .as_ref()
        .map(|meta| xdr(meta).map(|bytes| push(out, bytes)))
        .transpose()?;
    if outcome.included != metadata.is_some() {
        return Err("inconsistent native batch inclusion metadata".into());
    }
    let row = json!({"inputIndex":input,"transactionResult":result,"feeChanges":changes,"transactionMeta":metadata,
        "diagnostics":[],
        "phase":if outcome.included {"applied"}else{"rejected"},"success":outcome.included&&succeeds(&outcome.result),
        "charged":if outcome.included {outcome.result.fee_charged.to_string()}else{"0".into()}});
    Ok((row, included))
}

fn witness(
    world: &World,
    originals: &[Vec<u8>],
    plan: &planning::Plan,
    closing_time: u64,
    local_time: Option<u64>,
    ledger_upgrade: Option<&LedgerUpgrade>,
) -> R<Vec<u8>> {
    let (mut meta, mut out) = export(world)?;
    let indices = originals
        .iter()
        .map(|bytes| push(&mut out, bytes.clone()))
        .collect::<Vec<_>>();
    meta["creationBatch"] = json!({
        "kind":"native-creation-batch-v1", "envelopes":indices,
        "closingTime":closing_time.to_string(), "localTime":local_time.map(|time|time.to_string()),
        "allocationTieKeys":plan.selection.allocation_tie_keys.iter().map(|key|key.to_string()).collect::<Vec<_>>()
    });
    if let Some(patch) = ledger_upgrade {
        meta["creationBatch"]["kind"] = json!("native-creation-batch-upgrade-v2");
        meta["creationBatch"]["ledgerUpgrade"] = upgrade_json(serde_json::to_value(patch))?;
    }
    bounded_packet(meta, out)
}

pub(crate) fn preview(
    world: &mut World,
    request: &Value,
    originals: &[Vec<u8>],
) -> R<(Value, Vec<Vec<u8>>)> {
    if request
        .as_object()
        .ok_or("invalid native batch request")?
        .keys()
        .any(|key| {
            !matches!(
                key.as_str(),
                "op" | "closingTime" | "localTime" | "ledgerUpgrade"
            )
        })
    {
        return Err("unexpected native batch planning input".into());
    }
    let closing_time = decimal_u64(
        request["closingTime"]
            .as_str()
            .ok_or("missing batch closing time")?,
    )?;
    let local_time = transactions::local_time(world, request)?;
    let ledger_upgrade = upgrade(&request["ledgerUpgrade"])?;
    if let Some(patch) = &ledger_upgrade {
        // Validate the complete prospective header before minting a preview.
        apply_upgrade(&mut world.clone(), patch)?;
    }
    let envelopes = submitted(originals)?;
    if let Some(queue) = &world.pending_queue {
        queue.compatible(world)?;
        if queue.originals() != originals {
            return Err(
                "native batch candidates disagree with the Rust-owned pending snapshot".into(),
            );
        }
    }
    let plan = planning::plan(world, &envelopes, closing_time, local_time, true)?;
    let proof = witness(
        world,
        originals,
        &plan,
        closing_time,
        local_time,
        ledger_upgrade.as_ref(),
    )?;
    finish_preview(world, &envelopes, plan, proof, closing_time)
}

// Publish the cached capability only after the selected set and complete reply
// encode successfully. The caller still performs admission and witness binding.
fn finish_preview(
    world: &mut World,
    envelopes: &[TransactionEnvelope],
    plan: planning::Plan,
    proof: Vec<u8>,
    closing_time: u64,
) -> R<(Value, Vec<Vec<u8>>)> {
    let token: Vec<u8> = Sha256::digest(&proof).to_vec();
    let selected = transaction_set::assemble_envelopes(
        &plan
            .selected
            .iter()
            .map(|&index| envelopes::canonical(&envelopes[index]))
            .collect::<Vec<_>>(),
        world
            .config
            .classic_planning_context
            .as_ref()
            .ok_or("missing native planning context")?
            .previous_hash,
        plan.selection.base_fee,
    )?;
    let reply = json!({"ok":true,"kind":"classic-account-creation-plan","token":0,"transactionSet":1,"setHash":2,
        "sequence":world.config.sequence.checked_add(1).ok_or("ledger sequence overflow")?,
        "timestamp":closing_time.to_string(),"selected":plan.selected,"deferred":plan.deferred,"rejected":plan.rejected,
        "componentBaseFee":plan.selection.base_fee.to_string(),"usedOperations":plan.selection.used_operations,
        "usedBytes":plan.selection.used_bytes,"envelopeAuth":world.config.envelope_auth});
    let out = vec![token.clone(), xdr(&selected.wire)?, selected.hash.to_vec()];
    bounded_packet(reply.clone(), out.clone())?;
    // This cache is excluded from native exports. No account, clock, fee,
    // invocation counter or RPC queue changes merely because a preview exists.
    world.creation_plan = Some((token, plan, proof));
    Ok((reply, out))
}

fn execute(
    mut candidate: World,
    plan: planning::Plan,
    proof: Vec<u8>,
) -> R<(World, Value, Vec<Vec<u8>>)> {
    let indices = plan.selected.clone();
    let (meta, blobs) = parse_packet(&proof)?;
    let ledger_upgrade = upgrade(&meta["creationBatch"]["ledgerUpgrade"])?;
    let originals = if candidate.pending_queue.is_some() {
        network::indexed_blobs(&meta["creationBatch"]["envelopes"], &blobs)?
    } else {
        vec![]
    };
    candidate.creation_plan = None;
    candidate.ledger_plan = None;
    let applied = planning::apply(&mut candidate, plan)?;
    finish(
        candidate,
        applied,
        indices,
        proof,
        ledger_upgrade,
        originals,
    )
}

// Own the applied candidate until every result, queue transition and bounded
// receipt is encoded. A malformed internal result can therefore never publish
// the otherwise successful fee/body effects to the caller's world.
fn finish(
    mut candidate: World,
    applied: crate::classic::batch::AppliedSet,
    indices: Vec<usize>,
    proof: Vec<u8>,
    ledger_upgrade: Option<LedgerUpgrade>,
    originals: Vec<Vec<u8>>,
) -> R<(World, Value, Vec<Vec<u8>>)> {
    let mut included_envelopes = vec![];
    let order = applied
        .selected
        .order
        .iter()
        .map(|&index| indices[index])
        .collect::<Vec<_>>();
    check_application_arity(order.len(), applied.outcomes.len())?;
    let mut out = vec![
        proof,
        xdr(&applied.selected.wire)?,
        applied.selected.hash.to_vec(),
    ];
    let mut rows = vec![];
    for (input, outcome) in order.iter().zip(applied.outcomes) {
        let (row, included) = outcome_row(
            *input,
            &outcome,
            candidate
                .pending_queue
                .as_ref()
                .map(|_| originals.as_slice()),
            &mut out,
        )?;
        if let Some(envelope) = included {
            included_envelopes.push(envelope);
        }
        rows.push(row);
    }
    // Apply transactions under the old fee/reserve/capacity. Only now publish
    // the new header to the staged candidate, before pending revalidation.
    if let Some(patch) = &ledger_upgrade {
        apply_upgrade(&mut candidate, patch)?;
    }
    let mut reply = json!({"ok":true,"kind":"classic-account-creation-batch","witness":0,"transactionSet":1,"setHash":2,
        "sequence":candidate.config.sequence,"timestamp":candidate.config.timestamp,"envelopeAuth":candidate.config.envelope_auth,
        "rows":rows});
    if let Some(patch) = &ledger_upgrade {
        reply["ledgerUpgrade"] = upgrade_json(serde_json::to_value(patch))?;
    }
    if let Some(mut queue) = candidate.pending_queue.take() {
        queue.closed(&candidate, &included_envelopes)?;
        candidate.pending_queue = Some(queue);
    }
    transaction_set::local_context::closed(&mut candidate, &applied.selected.hash)?;
    check_snapshot_capacity(&candidate)?;
    bounded_packet(reply.clone(), out.clone())?;
    Ok((candidate, reply, out))
}

pub(crate) fn commit(world: &mut World, blobs: &[Vec<u8>]) -> R<(Value, Vec<Vec<u8>>)> {
    if blobs.len() != 1 {
        return Err("native batch commit requires its opaque preview capability".into());
    }
    let (token, plan, proof) = world
        .creation_plan
        .as_ref()
        .ok_or("native batch preview is missing or consumed")?;
    if token != &blobs[0] {
        return Err("native batch preview capability mismatch".into());
    }
    // A stale plan fails before debit. Infrastructure/encoding failure changes
    // neither the original world nor its still-owned preview capability.
    let (candidate, reply, out) = execute(world.clone(), plan.clone(), proof.clone())?;
    *world = candidate;
    Ok((reply, out))
}

pub(crate) fn verify(world: &World, blobs: &[Vec<u8>]) -> R<(Value, Vec<Vec<u8>>)> {
    if blobs.len() != 1 {
        return Err("native batch replay requires the complete retained result packet".into());
    }
    let (expected, expected_blobs) = parse_packet(&blobs[0])?;
    if expected["kind"] != "classic-account-creation-batch" {
        return Err("invalid native creation batch receipt".into());
    }
    let proof = blob(&expected_blobs, index(&expected, "witness")?)?;
    let (mut meta, inputs) = parse_packet(proof)?;
    let context = meta["creationBatch"].clone();
    let ledger_upgrade = upgrade(&context["ledgerUpgrade"])?;
    if (context["kind"] != "native-creation-batch-v1" || ledger_upgrade.is_some())
        && (context["kind"] != "native-creation-batch-upgrade-v2" || ledger_upgrade.is_none())
    {
        return Err("invalid native creation batch witness".into());
    }
    let originals = network::indexed_blobs(&context["envelopes"], &inputs)?;
    let trace = context["allocationTieKeys"]
        .as_array()
        .ok_or("missing native allocation trace")?
        .iter()
        .map(|value| decimal_u64(value.as_str().ok_or("invalid native allocation trace")?))
        .collect::<R<Vec<_>>>()?;
    let closing_time = decimal_u64(
        context["closingTime"]
            .as_str()
            .ok_or("invalid replay closing time")?,
    )?;
    meta["op"] = json!("import");
    let mut candidate = World::default();
    dispatch(&mut candidate, meta, inputs)?;
    if candidate.config.network != world.config.network
        || candidate.config.envelope_auth != world.config.envelope_auth
    {
        return Err("native batch replay network or authorization policy mismatch".into());
    }
    let local_time =
        transactions::local_time(&candidate, &json!({"localTime":context["localTime"]}))?;
    let envelopes = submitted(&originals)?;
    let plan = planning::plan_with_trace(
        &candidate,
        &envelopes,
        closing_time,
        local_time,
        true,
        Some(&trace),
    )?;
    replay(
        candidate,
        &originals,
        plan,
        closing_time,
        local_time,
        ledger_upgrade,
        (expected, expected_blobs),
    )
}

// Own the imported candidate while recreating its bounded witness and complete
// result. Only an exact receipt comparison can report verified; this final
// replay phase cannot publish the candidate world or an intermediate result.
fn replay(
    candidate: World,
    originals: &[Vec<u8>],
    plan: planning::Plan,
    closing_time: u64,
    local_time: Option<u64>,
    ledger_upgrade: Option<LedgerUpgrade>,
    expected: (Value, Vec<Vec<u8>>),
) -> R<(Value, Vec<Vec<u8>>)> {
    let recreated = witness(
        &candidate,
        originals,
        &plan,
        closing_time,
        local_time,
        ledger_upgrade.as_ref(),
    )?;
    let (_, reply, out) = execute(candidate, plan, recreated)?;
    // JSON object ordering in a transport re-encoding is not native authority.
    // Canonicalize both control maps while preserving every exact binary blob.
    let verified = bounded_packet(reply, out)? == bounded_packet(expected.0, expected.1)?;
    Ok((json!({"ok":true,"verified":verified}), vec![]))
}

#[cfg(test)]
mod tests;
