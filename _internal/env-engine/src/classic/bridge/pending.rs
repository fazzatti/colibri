//! Pending state certifies consistency with supplied original admission inputs,
//! not current admissibility or historical provenance. Closure checks live state.
use super::*;

pub(super) fn witness(
    world: &World,
    envelope: &TransactionEnvelope,
    original: &[u8],
    request: &Value,
) -> R<Vec<u8>> {
    let (mut meta, blobs) = parse_packet(&history::witness(world, envelope, request)?)?;
    let hash: [u8; 32] = Sha256::digest(original).into();
    meta["admissionKind"] = json!("classic-admission-v1");
    meta["admissionEnvelopeHash"] = json!(hash);
    bounded_packet(meta, blobs)
}

pub(crate) fn verify(world: &World, blobs: &[Vec<u8>]) -> R<(Value, Vec<Vec<u8>>)> {
    if blobs.len() != 2 {
        return Err("pending creation requires original envelope and admission prestate".into());
    }
    let submitted = envelope(blob(blobs, 0)?)?;
    let (candidate, request) = history::context(world, blob(blobs, 1)?)?;
    let source = match submitted {
        TransactionEnvelope::Tx(e) => accounts::from_muxed(&e.tx.source_account),
        TransactionEnvelope::TxFeeBump(e) => match e.tx.inner_tx {
            FeeBumpTransactionInnerTx::Tx(inner) => accounts::from_muxed(&inner.tx.source_account),
        },
        TransactionEnvelope::TxV0(_) => unreachable!("canonical envelope"),
    };
    // RPC keeps one pending slot per source, replacing it only after native
    // admission. Reject a consumed/mismatched source context,
    // while allowing V2 jumps and changes to fees, balances or signing state.
    let current = world.entries.get(&account_key(&source)?);
    let original = candidate.entries.get(&account_key(&source)?);
    let same_sequence = match (current, original) {
        (Some((current, _)), Some((original, _))) => {
            let current: LedgerEntry = read(current)?;
            let original: LedgerEntry = read(original)?;
            account(&current)?.seq_num == account(&original)?.seq_num
        }
        _ => false,
    };
    let (reply, output) = validate_packet(&candidate, blob(blobs, 0)?, &request)?;
    let consistent = same_sequence
        && reply["accepted"] == true
        && !reply["admissionWitness"].is_null()
        && output[index(&reply, "admissionWitness")?] == blobs[1];
    Ok((
        json!({"ok":true,"consistent":consistent,"envelopeAuth":world.config.envelope_auth}),
        vec![],
    ))
}
