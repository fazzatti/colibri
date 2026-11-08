//! Shared proof decisions for live application and retained account contexts.
use super::*;
mod fee_bump_proof;

pub(super) fn supported_account(entry: &LedgerEntry) -> R<&AccountEntry> {
    let LedgerEntryData::Account(account) = &entry.data else {
        return Err("invalid account fixture entry".into());
    };
    if !supported_account_extension(account)
        || !supported_entry_sponsorship(entry, account)
        || account.signers.len() > account.num_sub_entries as usize
        || account
            .signers
            .windows(2)
            .any(|pair| pair[0].key >= pair[1].key)
    {
        return Err("UNSUPPORTED_TRANSACTION: fee source must be an account with supported native extension bounds and ordered signers".into());
    }
    Ok(account)
}

/// Observe captured entry sponsorship without reconstructing the whole ledger.
/// Account entries cost two reserve units; unchanged external sponsor state need
/// not be present in a partial capture. Settlement preserves the original entry.
fn supported_entry_sponsorship(entry: &LedgerEntry, account: &AccountEntry) -> bool {
    match &entry.ext {
        LedgerEntryExt::V0 => true,
        LedgerEntryExt::V1(v1) => match &v1.sponsoring_id.0 {
            // Revocation may leave a promoted native extension with no sponsor.
            None => true,
            Some(sponsor) => {
                let sponsored = accounting::sponsorship(account).1;
                sponsor != &account.account_id
                    && sponsored >= 2
                    && u64::from(sponsored) <= 2 + u64::from(account.num_sub_entries)
            }
        },
    }
}

pub(super) fn check(
    world: &World,
    envelope: &TransactionV1Envelope,
    account: &AccountEntry,
    available_balance: Option<i64>,
) -> R<Option<TransactionResultResult>> {
    let operation_source = effective_operation_source(&envelope.tx);
    if operation_source == account.account_id {
        return check_roles(world, envelope, account, Some(account), available_balance);
    }
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: operation_source,
    }))?;
    let operation_entry = world
        .entries
        .get(&key)
        .map(|(entry, _)| read::<LedgerEntry>(entry))
        .transpose()?;
    let operation_account = operation_entry
        .as_ref()
        .map(supported_account)
        .transpose()?;
    check_roles(
        world,
        envelope,
        account,
        operation_account,
        available_balance,
    )
}

/// Match both roles using one signature-use tracker. The caller must supply
/// the operation account from the appropriate current or historical context.
pub(super) fn check_roles(
    world: &World,
    envelope: &TransactionV1Envelope,
    account: &AccountEntry,
    operation_account: Option<&AccountEntry>,
    available_balance: Option<i64>,
) -> R<Option<TransactionResultResult>> {
    if account.account_id != source_account(&envelope.tx) {
        return Err("AUTHORIZATION_CONTEXT_ACCOUNT_MISMATCH".into());
    }
    if operation_account
        .is_some_and(|operation| operation.account_id != effective_operation_source(&envelope.tx))
    {
        return Err("OPERATION_AUTHORIZATION_CONTEXT_ACCOUNT_MISMATCH".into());
    }
    let insufficient_balance =
        available_balance.is_some_and(|available| available < i64::from(envelope.tx.fee));
    if world.config.envelope_auth == EnvelopeAuthPolicy::Bypass {
        return Ok(insufficient_balance.then_some(TransactionResultResult::TxInsufficientBalance));
    }
    let network = world
        .config
        .network
        .as_slice()
        .try_into()
        .map_err(|_| "invalid signature network id")?;
    let hash = envelope_auth::envelope_hash(network, &TransactionEnvelope::Tx(envelope.clone()))?;
    let mut checker = envelope_auth::SignatureChecker::new(hash, &envelope.signatures);
    if !checker.check_account(account, envelope_auth::Threshold::Low)
        || !envelope_auth::extra_signers(&mut checker, &envelope.tx.cond)
    {
        return Ok(Some(TransactionResultResult::TxBadAuth));
    }
    if insufficient_balance {
        return Ok(Some(TransactionResultResult::TxInsufficientBalance));
    }
    if let Some(operation_result) = envelope_auth::operation_proof(
        &mut checker,
        &account.account_id,
        &envelope.tx.operations[0],
        operation_account,
    )? {
        return Ok(Some(TransactionResultResult::TxFailed(
            vec![operation_result]
                .try_into()
                .map_err(|_| "operation result capacity")?,
        )));
    }
    Ok((!checker.all_signatures_used()).then_some(TransactionResultResult::TxBadAuthExtra))
}

pub(super) fn packet(world: &World, blobs: &[Vec<u8>]) -> R<Reply> {
    if !(1..=4).contains(&blobs.len()) {
        return Err(
            "authorization verification requires an envelope and optional account prestates".into(),
        );
    }
    if let TransactionEnvelope::TxFeeBump(wrapper) = read(blob(blobs, 0)?)? {
        return fee_bump_proof::packet(world, &wrapper, blobs);
    }
    let envelope = parse_envelope(blob(blobs, 0)?)?;
    packet_for_envelope(world, &envelope, blobs)
}

/// A distinct historical operation account must be explicit, including an
/// explicit absence. This checks proofs against the supplied contexts; it
/// does not certify that a caller-supplied historical context is authentic.
pub(super) fn packet_for_envelope(
    world: &World,
    envelope: &TransactionV1Envelope,
    blobs: &[Vec<u8>],
) -> R<Reply> {
    let distinct = effective_operation_source(&envelope.tx) != source_account(&envelope.tx);
    if !(1..=3).contains(&blobs.len())
        || (distinct && blobs.len() == 2)
        || (!distinct && blobs.len() == 3)
    {
        return Err("invalid authorization prestate contexts".into());
    }
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: source_account(&envelope.tx),
    }))?;
    let context = match blobs.len() {
        1 => "current-account",
        2 => "provided-prestate",
        3 => "provided-prestates-v2",
        _ => unreachable!("validated context count"),
    };
    let encoded = if let Some(prestate) = blobs.get(1) {
        prestate.as_slice()
    } else if let Some((entry, _)) = world.entries.get(&key) {
        entry.as_slice()
    } else {
        return Ok((
            json!({"ok":true,"proof":"rejected","context":context,"failure":"missingAccount"}),
            vec![],
        ));
    };
    let entry: LedgerEntry = read(encoded)?;
    let account = supported_account(&entry)?;
    let decision = if blobs.len() == 3 {
        let operation_entry: Option<LedgerEntry> = if blobs[2].is_empty() {
            None
        } else {
            Some(read(&blobs[2])?)
        };
        let operation_account = operation_entry
            .as_ref()
            .map(supported_account)
            .transpose()?;
        check_roles(world, envelope, account, operation_account, None)?
    } else {
        check(world, envelope, account, None)?
    };
    match decision {
        None => Ok((
            json!({"ok":true,"proof":if world.config.envelope_auth == EnvelopeAuthPolicy::Enforce {"verified"} else {"bypassed"},"context":context}),
            vec![],
        )),
        Some(code) => {
            let failure = match code {
                TransactionResultResult::TxBadAuth => "badAuth",
                TransactionResultResult::TxBadAuthExtra => "badAuthExtra",
                TransactionResultResult::TxFailed(results)
                    if results.len() == 1 && results[0] == OperationResult::OpBadAuth =>
                {
                    "operationBadAuth"
                }
                _ => return Err("invalid authorization-only decision".into()),
            };
            Ok((
                json!({"ok":true,"proof":"rejected","context":context,"failure":failure}),
                vec![],
            ))
        }
    }
}
