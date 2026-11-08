//! Captured ordinary inputs share the canonical admission authority before the
//! narrower simulation/application capability guard. This grants no execution.
use super::*;

pub(super) fn rejection(
    world: &World,
    bytes: &[u8],
    local_time: Option<u64>,
    context: &str,
    apply: bool,
) -> R<Option<Reply>> {
    let original: TransactionEnvelope = read(bytes)?;
    let TransactionEnvelope::Tx(envelope) = &original else {
        return Ok(None);
    };
    let Some(first) = envelope.tx.operations.first() else {
        return Ok(None);
    };
    let Ok(operation) = operation_name(first) else {
        return Ok(None);
    };
    let tx = &envelope.tx;
    let invalid_invoke = matches!(first.body, OperationBody::InvokeHostFunction(_))
        && (!matches!(tx.memo, Memo::None)
            || matches!(tx.source_account, MuxedAccount::MuxedEd25519(_))
            || matches!(first.source_account, Some(MuxedAccount::MuxedEd25519(_))));
    // Complete captured settings make the canonical validator authoritative for
    // resource/fee/data-shape rejections as well as malformed containers. The
    // legacy bounded path must not substitute a different result or fee quote.
    if world.captured.is_none() && tx.operations.len() == 1 && !invalid_invoke {
        return Ok(None);
    }
    // The agreed operation allowlist still applies to every original operation,
    // including malformed mixed containers. Excluded operations stay unsupported.
    operation_support::envelope(&original)?;
    if world.captured.is_some() {
        // Core assumes stored account invariants. Explicit malformed fixture
        // state must retain the public infrastructure guard, rather than be
        // reinterpreted as a canonical transaction rejection by that authority.
        for account_id in [source_account(tx), effective_operation_source(tx)] {
            let key = xdr(&LedgerKey::Account(LedgerKeyAccount { account_id }))?;
            if let Some((entry, _)) = world.entries.get(&key) {
                authorization::supported_account(&read::<LedgerEntry>(entry)?)?;
            }
        }
    }
    let result = classic::validate_soroban_shape(world, envelope, local_time, context)?;
    if matches!(result.result, TransactionResultResult::TxSuccess(_)) {
        return Ok(None);
    }
    let (mut meta, blobs) = super::rejection(world, operation, result.result, apply)?;
    meta["admissionFeeQuote"] = json!(result.fee_charged.to_string());
    Ok(Some((meta, blobs)))
}
