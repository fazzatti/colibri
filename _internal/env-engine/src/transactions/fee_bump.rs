//! Original signed Soroban fee-bump validation and bounded native settlement.
use super::*;

pub(super) fn validate(
    world: &World,
    wrapper: &FeeBumpTransactionEnvelope,
    local_time: Option<u64>,
    context: &str,
) -> R<Reply> {
    let FeeBumpTransactionInnerTx::Tx(inner) = &wrapper.tx.inner_tx;
    let operation = operation_name(
        inner
            .tx
            .operations
            .first()
            .ok_or("missing fee-bump inner operation")?,
    )?;
    let mut result = classic::validate_soroban_fee_bump(world, wrapper, local_time, context)?;
    let accepted = matches!(
        result.result,
        TransactionResultResult::TxFeeBumpInnerSuccess(_)
    );
    let mut meta = json!({"ok":true,"accepted":accepted,"operation":operation,
        "envelopeAuth":world.config.envelope_auth,"diagnostics":[],
        "configurationFingerprint":configuration_fingerprint(world)?});
    if accepted {
        // Protocol-invalid memo/muxed forms must receive the canonical nested
        // result above before applying this bounded execution capability guard.
        // Never unwrap the original proof/fee authority or admit invalid forms.
        parse_envelope(&xdr(&TransactionEnvelope::Tx(inner.clone()))?)?;
        if context == "collection" {
            meta["collectable"] = json!(transaction_set::collectable(
                inner.tx.seq_num.0,
                world.config.sequence
            )?);
        }
        Ok((meta, vec![]))
    } else {
        // Retain the complete nested result and real ingress quote, while the
        // public pure rejection remains explicitly uncharged and uncommitted.
        meta["admissionFeeQuote"] = json!(result.fee_charged.to_string());
        result.fee_charged = 0;
        meta["transactionResult"] = json!(0);
        Ok((meta, vec![xdr(&result)?]))
    }
}

/// Native-only candidate application. The public facade remains guarded until
/// result/history/snapshot consumers are qualified against the complete wrapper.
pub(super) fn apply(
    world: &mut World,
    wrapper: &FeeBumpTransactionEnvelope,
    local_time: Option<u64>,
) -> R<Reply> {
    let FeeBumpTransactionInnerTx::Tx(inner) = &wrapper.tx.inner_tx;
    let (mut meta, blobs) = validate(world, wrapper, local_time, "direct")?;
    if meta["accepted"] != true {
        meta["phase"] = json!("rejected");
        meta["success"] = json!(false);
        meta["sequence"] = json!(world.config.sequence);
        for field in [
            "auth",
            "events",
            "changes",
            "effects",
            "txChangesBefore",
            "txChangesAfter",
        ] {
            meta[field] = json!([]);
        }
        return Ok((meta, blobs));
    }
    let inner_bytes = xdr(&TransactionEnvelope::Tx(inner.clone()))?;
    let supported = parse_envelope(&inner_bytes)?;
    let operation = operation_name(&supported.tx.operations[0])?;
    // Native parent/inner validation above already owns both proof domains,
    // sequence, current-state admission, outer balance and exact fee decisions.
    // Keep sponsorship/liability capabilities bounded while the shared native
    // signer cleanup is integrated; never charge an inner source for the outer fee.
    let source = source_account(&inner.tx);
    let payer = accounts::from_muxed(&wrapper.tx.fee_source);
    let source_key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: source.clone(),
    }))?;
    let payer_key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: payer.clone(),
    }))?;
    let original = |key: &Vec<u8>| -> R<LedgerEntry> {
        read(
            &world
                .entries
                .get(key)
                .ok_or("missing admitted fee-bump account")?
                .0,
        )
    };
    let source_entry = original(&source_key)?;
    let payer_entry = original(&payer_key)?;
    authorization::supported_account(&source_entry)?;
    authorization::supported_account(&payer_entry)?;
    let actor = effective_operation_source(&inner.tx);
    let actor_key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: actor.clone(),
    }))?;
    if let Some((entry, _)) = world.entries.get(&actor_key) {
        authorization::supported_account(&read(entry)?)?;
    }
    supported_admission(world, &inner.tx.operations[0])?;
    let TransactionExt::V1(data) = &inner.tx.ext else {
        return Err("missing admitted fee-bump Soroban resources".into());
    };
    let cfg = network_config(world)?;
    let size = u32::try_from(inner_bytes.len()).map_err(|_| "inner envelope size overflow")?;
    let (non_refundable, _) = compute_transaction_resource_fee(
        &fee_resources(&inner.tx.operations[0], data, size, 0),
        &cfg.fee_configuration,
    );
    let inclusion_charged = i64::from(world.config.base_fee)
        .checked_mul((inner.tx.operations.len() + 1) as i64)
        .ok_or("fee-bump inclusion overflow")?;
    let inclusion_bid = wrapper
        .tx
        .fee
        .checked_sub(data.resource_fee)
        .ok_or("fee-bump inclusion bid overflow")?;
    let admission = Admission {
        tx: inner.tx.clone(),
        data: data.clone(),
        operation_source: actor,
        key: payer_key,
        original_entry: payer_entry,
        sequence_source: (source != payer).then_some((source_key, source_entry)),
        fee_bump_inner: Some(inner.clone()),
        outer_authorization_hash: Some(envelope_auth::envelope_hash(
            world
                .config
                .network
                .as_slice()
                .try_into()
                .map_err(|_| "invalid signature network id")?,
            &TransactionEnvelope::TxFeeBump(wrapper.clone()),
        )?),
        non_refundable,
        inclusion_bid,
        inclusion_charged,
    };
    let reply = apply_admitted(world, admission, size)?;
    debug_assert_eq!(reply.0["operation"], operation);
    Ok(reply)
}
