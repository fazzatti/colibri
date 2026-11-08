//! Atomic mixed-ledger ABI. The native preview owns selection, prices and state.
//! Retained witnesses establish complete replay consistency, not consensus provenance.
use super::*;
use crate::ledger_upgrade::{self, LedgerUpgrade};

fn submitted(originals: &[Vec<u8>]) -> R<Vec<TransactionEnvelope>> {
    originals
        .iter()
        .map(|bytes| {
            let envelope = read(bytes)?;
            operation_support::envelope(&envelope)?;
            Ok(envelope)
        })
        .collect()
}

fn options(value: &Value) -> R<transactions::SelectedMetadata> {
    if value.is_null() {
        return Ok(Default::default());
    }
    serde_json::from_value(value.clone()).map_err(|e| e.to_string())
}

fn witness(
    world: &World,
    originals: &[Vec<u8>],
    plan: &Plan,
    metadata: transactions::SelectedMetadata,
    upgrade: Option<&LedgerUpgrade>,
) -> R<Vec<u8>> {
    let (mut meta, mut blobs) = export(world)?;
    let indices = originals
        .iter()
        .map(|bytes| push(&mut blobs, bytes.clone()))
        .collect::<Vec<_>>();
    meta["ledgerBatch"] = json!({
        "kind":"native-ledger-batch-v1", "envelopes":indices,
        "closingTime":plan.closing_time.to_string(), "localTime":plan.local_time.map(|n| n.to_string()),
        "classicAllocationTieKeys":plan.classic.allocation_tie_keys.iter().map(|n|n.to_string()).collect::<Vec<_>>(),
        "sorobanAllocationTieKeys":plan.soroban.allocation_tie_keys.iter().map(|n|n.to_string()).collect::<Vec<_>>(),
        "metadata":metadata, "ledgerUpgrade":upgrade
    });
    bounded_packet(meta, blobs)
}

fn summary(plan: &Plan, blobs: &mut Vec<Vec<u8>>) -> R<Value> {
    let mut rejected = vec![];
    for (index, reason) in &plan.rejected {
        rejected.push(match reason {
            Rejection::Validation(result) => json!({"inputIndex":index,"reason":"validation",
                "transactionResult":push(blobs,xdr(result)?)}),
            Rejection::SharedPayerBalance => {
                json!({"inputIndex":index,"reason":"shared-payer-balance"})
            }
        });
    }
    let classic = plan
        .selected
        .classic_order
        .iter()
        .map(|&i| plan.classic_indices[i])
        .collect::<Vec<_>>();
    let parallel = plan
        .selected
        .parallel_order
        .iter()
        .map(|stage| {
            stage
                .iter()
                .map(|cluster| {
                    cluster
                        .iter()
                        .map(|&i| plan.soroban_indices[i])
                        .collect::<Vec<_>>()
                })
                .collect::<Vec<_>>()
        })
        .collect::<Vec<_>>();
    Ok(
        json!({"classic":classic,"soroban":parallel,"deferred":plan.deferred,"rejected":rejected,
        "classicBaseFee":plan.classic.base_fee.to_string(),"sorobanBaseFee":plan.soroban.base_fee.to_string(),
        "classicOperations":plan.classic.used_operations,"classicBytes":plan.classic.used_bytes,
        "sorobanResources":plan.soroban.used.map(|n|n.to_string())}),
    )
}

pub(crate) fn preview(
    world: &mut World,
    request: &Value,
    originals: &[Vec<u8>],
) -> R<(Value, Vec<Vec<u8>>)> {
    if request
        .as_object()
        .ok_or("invalid native ledger plan request")?
        .keys()
        .any(|key| {
            !matches!(
                key.as_str(),
                "op" | "closingTime" | "localTime" | "metadata" | "ledgerUpgrade"
            )
        })
    {
        return Err("unexpected native ledger planning input".into());
    }
    let policy = world
        .config
        .parallel_planning_context
        .as_ref()
        .ok_or("native parallel planning context is absent")?;
    let closing = decimal_u64(
        request["closingTime"]
            .as_str()
            .ok_or("missing ledger closing time")?,
    )?;
    let local = transactions::local_time(world, request)?;
    let metadata = options(&request["metadata"])?;
    let upgrade = ledger_upgrade::parse(&request["ledgerUpgrade"])?;
    if let Some(patch) = &upgrade {
        ledger_upgrade::apply(&mut world.clone(), patch)?;
    }
    if let Some(queue) = &world.pending_queue {
        queue.compatible(world)?;
        if queue.originals() != originals {
            return Err("native ledger candidates disagree with pending snapshot".into());
        }
    }
    let plan = plan(world, &submitted(originals)?, closing, local, policy)?;
    let proof = witness(world, originals, &plan, metadata, upgrade.as_ref())?;
    let token = Sha256::digest(&proof).to_vec();
    let mut out = vec![
        token.clone(),
        xdr(&plan.selected.wire)?,
        plan.selected.hash.to_vec(),
    ];
    let selection = summary(&plan, &mut out)?;
    let reply = json!({"ok":true,"kind":"native-ledger-plan","token":0,"transactionSet":1,"setHash":2,
        "sequence":world.config.sequence.checked_add(1).ok_or("ledger sequence overflow")?,
        "timestamp":closing.to_string(),"selection":selection,"envelopeAuth":world.config.envelope_auth,
        "contractAuth":world.config.contract_auth});
    bounded_packet(reply.clone(), out.clone())?;
    world.ledger_plan = Some((token, plan, proof));
    Ok((reply, out))
}

fn succeeds(result: &TransactionResult) -> bool {
    matches!(
        result.result,
        TransactionResultResult::TxSuccess(_) | TransactionResultResult::TxFeeBumpInnerSuccess(_)
    )
}

fn row(
    input: usize,
    index: usize,
    envelope: &TransactionEnvelope,
    result: &TransactionResult,
    fee_changes: &LedgerEntryChanges,
    metadata: &TransactionMeta,
    out: &mut Vec<Vec<u8>>,
) -> R<Value> {
    let fees = transaction_fees::envelope_fees(envelope)?.ok_or("invalid applied fee container")?;
    Ok(
        json!({"inputIndex":input,"transactionIndex":index,"phase":"applied","success":succeeds(result),
        "bid":fees.inclusion().to_string(),"resourceAllowance":fees.resource.to_string(),
        "charged":result.fee_charged.to_string(),"transactionResult":push(out,xdr(result)?),
        "feeChanges":push(out,xdr(fee_changes)?),"transactionMeta":push(out,xdr(metadata)?)}),
    )
}

fn classic_metadata(outcome: &classic::SelectedOutcome) -> R<&TransactionMeta> {
    if !outcome.included {
        return Err("selected Classic outcome lost inclusion".into());
    }
    outcome
        .metadata
        .as_ref()
        .ok_or_else(|| "selected Classic metadata missing".into())
}

fn check_soroban_arity(positions: usize, outcomes: usize) -> R<()> {
    if positions != outcomes {
        return Err("inconsistent selected Soroban result arity".into());
    }
    Ok(())
}

fn check_soroban_index(input: usize, charged_input: usize) -> R<()> {
    if input != charged_input {
        return Err("inconsistent selected Soroban application index".into());
    }
    Ok(())
}

fn execute(mut world: World, plan: Plan, proof: Vec<u8>) -> R<(World, Value, Vec<Vec<u8>>)> {
    let (meta, _) = parse_packet(&proof)?;
    let metadata = options(&meta["ledgerBatch"]["metadata"])?;
    let upgrade = ledger_upgrade::parse(&meta["ledgerBatch"]["ledgerUpgrade"])?;
    let mut out = vec![
        proof,
        xdr(&plan.selected.wire)?,
        plan.selected.hash.to_vec(),
    ];
    let selection = summary(&plan, &mut out)?;
    // Both previews are ephemeral. All remaining state stays private through
    // fees, preapplications, bodies, final refunds, queue rebuild and encoding.
    world.creation_plan = None;
    world.ledger_plan = None;
    let applied = plan
        .reserve_fees(&world)?
        .apply_classic(metadata.fee_events)?
        .prepare_soroban()?
        .execute_bodies(metadata)?
        .settle()?;
    finish(applied, selection, upgrade, out)
}

// Keep the settled world private through result encoding and queue/header
// finalization. Tests can exercise real invalid metadata at this boundary
// without allowing callers to forge a public plan or settlement.
fn finish(
    applied: application::Settled,
    selection: Value,
    upgrade: Option<LedgerUpgrade>,
    mut out: Vec<Vec<u8>>,
) -> R<(World, Value, Vec<Vec<u8>>)> {
    let application::Settled {
        plan,
        mut world,
        classic_outcomes,
        soroban,
        fee_pool_delta,
    } = applied;
    let mut rows = vec![];
    let mut included = vec![];
    for (input, outcome) in classic_outcomes {
        let metadata = classic_metadata(&outcome)?;
        let mut item = row(
            input,
            rows.len(),
            &plan.envelopes[input],
            &outcome.result,
            &outcome.fee_changes,
            metadata,
            &mut out,
        )?;
        item["market"] = json!("classic");
        item["refunded"] = json!("0");
        rows.push(item);
        included.push(plan.envelopes[input].clone());
    }
    let mut positions = vec![];
    for (stage, clusters) in plan.selected.parallel_order.iter().enumerate() {
        for (cluster, txs) in clusters.iter().enumerate() {
            for &id in txs {
                positions.push((stage, cluster, plan.soroban_indices[id]));
            }
        }
    }
    check_soroban_arity(positions.len(), soroban.len())?;
    for ((stage, cluster, input), (charge, outcome)) in positions.into_iter().zip(soroban) {
        check_soroban_index(input, charge.input_index)?;
        let mut item = row(
            input,
            rows.len(),
            &plan.envelopes[input],
            &outcome.result,
            &charge.changes,
            &outcome.metadata,
            &mut out,
        )?;
        item["market"] = json!("soroban");
        item["stage"] = json!(stage);
        item["cluster"] = json!(cluster);
        item["reservedFee"] = json!(charge.charged.to_string());
        item["refunded"] = json!(outcome.refunded.to_string());
        item["postFeeChanges"] = json!(push(&mut out, xdr(&outcome.post_fee_changes)?));
        item["application"] = json!(push(
            &mut out,
            bounded_packet(outcome.reply.0, outcome.reply.1)?
        ));
        rows.push(item);
        included.push(plan.envelopes[input].clone());
    }
    if let Some(patch) = &upgrade {
        ledger_upgrade::apply(&mut world, patch)?;
    }
    if let Some(mut queue) = world.pending_queue.take() {
        // Existing unsupported Soroban queue rebuild stays fail-closed; task1116
        // owns its lifecycle. This guard must never publish a partial close.
        queue.closed(&world, &included)?;
        world.pending_queue = Some(queue);
    }
    local_context::closed(&mut world, &plan.selected.hash)?;
    let reply = json!({"ok":true,"kind":"native-ledger-batch","witness":0,"transactionSet":1,"setHash":2,
        "sequence":world.config.sequence,"timestamp":world.config.timestamp,"selection":selection,
        "envelopeAuth":world.config.envelope_auth,"contractAuth":world.config.contract_auth,
        "rows":rows,"feePoolDelta":fee_pool_delta.to_string(),"ledgerUpgrade":upgrade});
    check_snapshot_capacity(&world)?;
    bounded_packet(reply.clone(), out.clone())?;
    Ok((world, reply, out))
}

pub(crate) fn commit(world: &mut World, blobs: &[Vec<u8>]) -> R<(Value, Vec<Vec<u8>>)> {
    if blobs.len() != 1 {
        return Err("native ledger commit requires its opaque preview capability".into());
    }
    let (token, plan, proof) = world
        .ledger_plan
        .as_ref()
        .ok_or("native ledger preview is missing or consumed")?;
    if token != &blobs[0] {
        return Err("native ledger preview capability mismatch".into());
    }
    let (candidate, reply, out) = execute(world.clone(), plan.clone(), proof.clone())?;
    *world = candidate;
    Ok((reply, out))
}

fn trace(value: &Value) -> R<Vec<u64>> {
    value
        .as_array()
        .ok_or("missing native ledger allocation trace")?
        .iter()
        .map(|n| decimal_u64(n.as_str().ok_or("invalid native ledger allocation trace")?))
        .collect()
}

pub(crate) fn verify(world: &World, blobs: &[Vec<u8>]) -> R<(Value, Vec<Vec<u8>>)> {
    if blobs.len() != 1 {
        return Err("native ledger replay requires complete result packet".into());
    }
    let (expected, expected_blobs) = parse_packet(&blobs[0])?;
    if expected["kind"] != "native-ledger-batch" {
        return Err("invalid native ledger receipt".into());
    }
    let proof = blob(&expected_blobs, index(&expected, "witness")?)?;
    let (mut meta, inputs) = parse_packet(proof)?;
    let context = meta["ledgerBatch"].clone();
    if context["kind"] != "native-ledger-batch-v1" {
        return Err("invalid native ledger witness".into());
    }
    let originals = network::indexed_blobs(&context["envelopes"], &inputs)?;
    let classic = trace(&context["classicAllocationTieKeys"])?;
    let parallel = trace(&context["sorobanAllocationTieKeys"])?;
    let closing = decimal_u64(
        context["closingTime"]
            .as_str()
            .ok_or("invalid replay closing time")?,
    )?;
    let metadata = options(&context["metadata"])?;
    let upgrade = ledger_upgrade::parse(&context["ledgerUpgrade"])?;
    meta["op"] = json!("import");
    let mut candidate = World::default();
    dispatch(&mut candidate, meta, inputs)?;
    if candidate.config.network != world.config.network
        || candidate.config.envelope_auth != world.config.envelope_auth
        || candidate.config.contract_auth != world.config.contract_auth
    {
        return Err("native ledger replay network or authorization policy mismatch".into());
    }
    let local = transactions::local_time(&candidate, &json!({"localTime":context["localTime"]}))?;
    let policy = candidate
        .config
        .parallel_planning_context
        .as_ref()
        .ok_or("missing retained parallel planning context")?;
    let plan = plan_with_trace(
        &candidate,
        &submitted(&originals)?,
        closing,
        local,
        policy,
        Some((&classic, &parallel)),
    )?;
    let recreated = witness(&candidate, &originals, &plan, metadata, upgrade.as_ref())?;
    let (_, reply, out) = execute(candidate, plan, recreated)?;
    let verified = bounded_packet(reply, out)? == bounded_packet(expected, expected_blobs)?;
    Ok((json!({"ok":true,"verified":verified}), vec![]))
}

#[cfg(test)]
mod tests;
