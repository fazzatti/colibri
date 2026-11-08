//! Native ordinary commonValid/checkValid/processSignatures decisions at Core
//! a9d72b0, P28/P29. Copyright SDF and contributors, Apache-2.0.
use super::*;
pub(super) struct Common {
    pub update_sequence: bool,
    pub error: Option<TransactionResultResult>,
}
pub(super) fn common(
    world: &World,
    envelope: &TransactionV1Envelope,
    clock: &LedgerContext,
    applying: bool,
    charge_fee: bool,
    local_time: Option<u64>,
    fee: &transaction_fees::Inclusion,
    checker: &mut envelope_auth::SignatureChecker<'_>,
    envelope_contents_hash: [u8; 32],
) -> R<Common> {
    common_with_format(
        world,
        envelope,
        clock,
        applying,
        charge_fee,
        local_time,
        fee,
        checker,
        (!matches!(envelope.tx.ext, TransactionExt::V0))
            .then_some(TransactionResultResult::TxMalformed),
        envelope_contents_hash,
    )
}
/// Resource/shape validation is distinct from account-state rules. The native
/// Soroban parent supplies its own format decision at this same Core phase.
pub(super) fn common_with_format(
    world: &World,
    envelope: &TransactionV1Envelope,
    clock: &LedgerContext,
    applying: bool,
    charge_fee: bool,
    local_time: Option<u64>,
    fee: &transaction_fees::Inclusion,
    checker: &mut envelope_auth::SignatureChecker<'_>,
    format_error: Option<TransactionResultResult>,
    envelope_contents_hash: [u8; 32],
) -> R<Common> {
    let tx = &envelope.tx;
    let mut update_sequence = false;
    let mut check = || -> R<Option<TransactionResultResult>> {
        if let Some(code) = preconditions::shape(&tx.cond) {
            return Ok(Some(code));
        }
        if tx.operations.is_empty() {
            return Ok(Some(TransactionResultResult::TxMissingOperation));
        }
        if let Some(error) = format_error.clone() {
            return Ok(Some(error));
        }
        let enforced_time = if world.config.enforce_timeout {
            Some(local_time.ok_or("missing local transaction clock")?)
        } else {
            None
        };
        if let Some(code) =
            preconditions::bounds(&tx.cond, clock.validation_sequence, enforced_time)
        {
            return Ok(Some(code));
        }
        if charge_fee && fee.bid < fee.required {
            return Ok(Some(TransactionResultResult::TxInsufficientFee));
        }
        let source = accounts::from_muxed(&tx.source_account);
        let Some(source_entry) = optional_account(world, &source)? else {
            return Ok(Some(TransactionResultResult::TxNoAccount));
        };
        if network::transaction_blocked_by_hash(world, envelope, envelope_contents_hash)? {
            return Ok(Some(TransactionResultResult::TxFrozenKeyAccessed));
        }
        let native = account(&source_entry)?;
        if let Some(code) = preconditions::sequence(
            &tx.cond,
            native.seq_num.0,
            tx.seq_num.0,
            clock.header_sequence,
        )? {
            return Ok(Some(code));
        }
        // Core reaches kInvalidUpdateSeqNum before age/gap and source auth.
        update_sequence = true;
        if let Some(code) = preconditions::account_age(
            &tx.cond,
            native,
            clock.validation_sequence,
            clock.close_time,
        ) {
            return Ok(Some(code));
        }
        if world.config.envelope_auth == EnvelopeAuthPolicy::Enforce
            && (!checker.check_account(native, envelope_auth::Threshold::Low)
                || !envelope_auth::extra_signers(checker, &tx.cond))
        {
            return Ok(Some(TransactionResultResult::TxBadAuth));
        }
        let remaining_fee = if applying { 0 } else { i64::from(tx.fee) };
        if charge_fee
            && accounting::available_balance(&source_entry, info(&world.config)?.base_reserve)?
                < remaining_fee
        {
            return Ok(Some(TransactionResultResult::TxInsufficientBalance));
        }
        Ok(None)
    };
    let error = check()?;
    Ok(Common {
        update_sequence,
        error,
    })
}
pub(super) fn malformed(identity: &AccountId, operation: &Operation) -> Option<OperationResult> {
    match &operation.body {
        OperationBody::CreateAccount(op)
            if op.starting_balance < 0 || &op.destination == identity =>
        {
            Some(OperationResult::OpInner(OperationResultTr::CreateAccount(
                CreateAccountResult::Malformed,
            )))
        }
        OperationBody::BeginSponsoringFutureReserves(op) if &op.sponsored_id == identity => Some(
            OperationResult::OpInner(OperationResultTr::BeginSponsoringFutureReserves(
                BeginSponsoringFutureReservesResult::Malformed,
            )),
        ),
        OperationBody::SetOptions(op) => set_options::validity(identity, op)
            .map(|code| OperationResult::OpInner(OperationResultTr::SetOptions(code))),
        OperationBody::ChangeTrust(op) => change_trust::validity(identity, op)
            .map(|code| OperationResult::OpInner(OperationResultTr::ChangeTrust(code))),
        OperationBody::AccountMerge(destination) => merge::validity(identity, destination)
            .map(|code| OperationResult::OpInner(OperationResultTr::AccountMerge(code))),
        OperationBody::RevokeSponsorship(op) => revoke::validity(op)
            .map(|code| OperationResult::OpInner(OperationResultTr::RevokeSponsorship(code))),
        OperationBody::SetTrustLineFlags(op) => trust_flags::validity(identity, op)
            .map(|code| OperationResult::OpInner(OperationResultTr::SetTrustLineFlags(code))),
        _ => None,
    }
}
/// Admission fast-fails on the first operation's signature/shape failure. During
/// pre-application Core checks every operation signature, then all used bits;
/// operation shape/state validity runs later in the actual operation stage.
pub(super) fn operations(
    world: &World,
    envelope: &TransactionV1Envelope,
    checker: &mut envelope_auth::SignatureChecker<'_>,
    results: &mut [OperationResult],
    applying: bool,
) -> R<bool> {
    let source = accounts::from_muxed(&envelope.tx.source_account);
    let mut valid = true;
    for (index, operation) in envelope.tx.operations.iter().enumerate() {
        let identity = operation
            .source_account
            .as_ref()
            .map(accounts::from_muxed)
            .unwrap_or_else(|| source.clone());
        let entry = optional_account(world, &identity)?;
        let native = entry.as_ref().map(account).transpose()?;
        // Bypass changes proof decisions only. Effective-source existence and
        // actual operation validity/effects are still checked by application.
        let proof = if world.config.envelope_auth == EnvelopeAuthPolicy::Bypass {
            None
        } else {
            envelope_auth::operation_proof(checker, &source, operation, native)?
        };
        let error = if applying {
            proof
        } else {
            proof.or_else(|| malformed(&identity, operation))
        };
        if let Some(error) = error {
            results[index] = error;
            valid = false;
            if !applying {
                break;
            }
        }
    }
    Ok(valid)
}
