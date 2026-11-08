//! Native Classic state transitions; transaction authorization, fee/sequence and
//! metadata phases must be supplied by the transaction layer before exposure.
//!
//! CreateAccountOpFrame.cpp / SponsorshipUtils.cpp at Core a9d72b0,
//! Copyright 2014, 2020 Stellar Development Foundation and contributors;
//! Apache-2.0. No host invocation or Soroban resource accounting occurs here.
use super::*;
mod admission;
mod bridge;
pub(super) use bridge::{
    apply_batch as apply_creation_batch, apply_packet as apply_creation_transaction,
    plan_batch as plan_creation_batch, validate_packet as validate_creation_transaction,
    verify_admission_packet as verify_creation_admission, verify_batch as verify_creation_batch,
    verify_packet as verify_creation_transaction, verify_proof_packet as verify_creation_proof,
};
mod batch;
mod change_trust;
mod entries;
mod fee_bump;
mod merge;
mod metadata;
pub(crate) use metadata::fee as selected_fee_event;
pub(crate) mod planning;
mod revoke;
mod selected;
pub(crate) use selected::Fee as SelectedFee;
pub(crate) use transaction::Outcome as SelectedOutcome;
pub(crate) use transaction::{preapply_soroban, SorobanPreapply};
mod set_options;
pub(crate) mod signers;
mod transaction;
mod trust_flags;
mod trust_flags_cleanup;

/// Reuse the complete original parent/inner admission authority for the public
/// Soroban validation bridge. This pure decision grants no application phase.
pub(super) fn validate_soroban_shape(
    world: &World,
    envelope: &TransactionV1Envelope,
    local_time: Option<u64>,
    context: &str,
) -> R<TransactionResult> {
    let clock = transaction::LedgerContext {
        header_sequence: world.config.sequence,
        validation_sequence: match context {
            "direct" => world.config.sequence,
            "admission" | "collection" => world
                .config
                .sequence
                .checked_add(1)
                .ok_or("validation ledger overflow")?,
            _ => return Err("invalid Soroban validation context".into()),
        },
        close_time: decimal_u64(&world.config.timestamp)?,
    };
    if context == "direct" {
        transaction::validate_soroban_v1(world, envelope, &clock, local_time)
    } else {
        transaction::validate_soroban_queue_v1(world, envelope, &clock, local_time)
    }
}

/// Keep original outer/inner proofs in their independent native domains.
pub(super) fn validate_soroban_fee_bump(
    world: &World,
    envelope: &FeeBumpTransactionEnvelope,
    local_time: Option<u64>,
    context: &str,
) -> R<TransactionResult> {
    let clock = transaction::LedgerContext {
        header_sequence: world.config.sequence,
        validation_sequence: match context {
            "direct" => world.config.sequence,
            "admission" | "collection" => world
                .config
                .sequence
                .checked_add(1)
                .ok_or("validation ledger overflow")?,
            _ => return Err("invalid Soroban validation context".into()),
        },
        close_time: decimal_u64(&world.config.timestamp)?,
    };
    if context == "direct" {
        fee_bump::validate(world, envelope, &clock, local_time)
    } else {
        fee_bump::validate_for_queue(world, envelope, &clock, local_time)
    }
}

/// Reuse the existing native per-key metadata authority for selected mixed fees.
/// This does not admit/apply a transaction or expose a public price override.
pub(crate) fn selected_fee_changes(
    before: &World,
    after: &World,
    payer_key: Vec<u8>,
) -> R<LedgerEntryChanges> {
    metadata::changes(before, after, std::collections::BTreeSet::from([payer_key]))
}

/// The native queue reuses the existing Rust ledger, proof, fee and precondition
/// authority; no caller-provided validity flag or fee discount is accepted.
pub(super) fn validate_pending(
    world: &World,
    envelope: &TransactionEnvelope,
    request: &Value,
) -> R<TransactionResult> {
    validate_candidate(world, envelope, transactions::local_time(world, request)?)
}

/// Shared read-only authority for the pending queue and native ledger builder.
/// Neither caller may substitute an admission flag or a discounted fee bid.
pub(super) fn validate_candidate(
    world: &World,
    envelope: &TransactionEnvelope,
    local: Option<u64>,
) -> R<TransactionResult> {
    let clock = transaction::LedgerContext {
        header_sequence: world.config.sequence,
        validation_sequence: world
            .config
            .sequence
            .checked_add(1)
            .ok_or("validation ledger overflow")?,
        close_time: decimal_u64(&world.config.timestamp)?,
    };
    match envelope {
        TransactionEnvelope::Tx(tx)
            if transaction_fees::envelope_fees(envelope)?.is_some_and(|f| f.soroban) =>
        {
            transaction::validate_soroban_queue_v1(world, tx, &clock, local)
        }
        TransactionEnvelope::Tx(tx) => transaction::validate_v1(world, tx, &clock, local),
        TransactionEnvelope::TxFeeBump(tx) => {
            fee_bump::validate_for_queue(world, tx, &clock, local)
        }
        TransactionEnvelope::TxV0(_) => {
            Err("native queue validation requires converted ingress".into())
        }
    }
}
pub(super) fn check_soroban_queue_configuration(world: &World) -> R<()> {
    transaction::soroban_queue_configuration(world)
}
pub(super) fn check_soroban_queue_resources(
    world: &World,
    envelope: &TransactionEnvelope,
) -> R<bool> {
    transaction::soroban_queue_resources(world, envelope)
}

/// Wrap the actual applied Soroban result using the original inner proof domain.
/// This does not admit a transaction or grant a mutable fee phase.
pub(super) fn soroban_fee_bump_result(
    world: &World,
    inner: &TransactionV1Envelope,
    result: TransactionResult,
) -> R<TransactionResult> {
    let network = world
        .config
        .network
        .as_slice()
        .try_into()
        .map_err(|_| "invalid signature network id")?;
    let charged = result.fee_charged;
    fee_bump::nested(network, inner, result, charged)
}

/// Reuse Core-derived signer/reserve accounting for the Soroban pre-apply phase.
/// The transaction caller supplies the independently computed proof domain and
/// stages this change together with its fee, sequence and operation rollback.
pub(super) fn remove_soroban_one_time(
    world: &mut World,
    identities: &std::collections::BTreeSet<AccountId>,
    contents_hash: [u8; 32],
) -> R<()> {
    transaction::remove_one_time(world, identities, contents_hash)
}

fn account_key(id: &AccountId) -> R<Vec<u8>> {
    xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: id.clone(),
    }))
}
fn load_account(world: &World, id: &AccountId) -> R<LedgerEntry> {
    let key = account_key(id)?;
    let (bytes, ttl) = world
        .entries
        .get(&key)
        .ok_or("missing validated Classic account")?;
    let entry: LedgerEntry = read(bytes)?;
    validate_entry(&read(&key)?, &entry, *ttl)?;
    Ok(entry)
}
fn account(entry: &LedgerEntry) -> R<&AccountEntry> {
    let LedgerEntryData::Account(account) = &entry.data else {
        return Err("invalid Classic account".into());
    };
    Ok(account)
}
fn account_mut(entry: &mut LedgerEntry) -> R<&mut AccountEntry> {
    let LedgerEntryData::Account(account) = &mut entry.data else {
        return Err("invalid Classic account".into());
    };
    Ok(account)
}

/// Preserve the final debit invariant even if an earlier capacity calculation
/// ever regresses. Keeping this boundary private lets tests exercise the
/// contradiction without bypassing transaction authorization.
fn debit_creation_funding(
    funding: &mut LedgerEntry,
    starting_balance: i64,
    base_reserve: u32,
) -> R<()> {
    if !accounting::add_balance(funding, -starting_balance, base_reserve)? {
        return Err("CreateAccount debit contradicted validated funding capacity".into());
    }
    Ok(())
}

/// State-only CreateAccount transition. The caller supplies an already validated
/// effective operation source and the sponsorship context for the destination.
/// It must run real transaction authorization and retain the proper fee/sequence
/// phase separately. This private function is not a public transaction bypass.
pub(super) fn create_account(
    world: &mut World,
    source: &AccountId,
    operation: &CreateAccountOp,
    sponsor: Option<&AccountId>,
) -> R<OperationResult> {
    let result = |code| OperationResult::OpInner(OperationResultTr::CreateAccount(code));
    if operation.starting_balance < 0 || &operation.destination == source {
        return Ok(result(CreateAccountResult::Malformed));
    }
    let destination_key = account_key(&operation.destination)?;
    if world.entries.contains_key(&destination_key) {
        return Ok(result(CreateAccountResult::AlreadyExist));
    }
    let ledger = info(&world.config)?;
    let mut destination = accounts::initialize(
        operation.destination.clone(),
        operation.starting_balance,
        ledger.sequence_number,
        None,
    )?;
    // Stage sponsor and funder together. In particular, when source == sponsor,
    // the funding check must observe its newly increased sponsorship obligation.
    let mut candidate = world.clone();
    if let Some(sponsor) = sponsor {
        let mut sponsoring = load_account(&candidate, sponsor)?;
        let reserve = 2i64 * i64::from(ledger.base_reserve);
        if accounting::available_balance(&sponsoring, ledger.base_reserve)? < reserve {
            return Ok(result(CreateAccountResult::LowReserve));
        }
        if accounting::too_many_sponsoring(account(&sponsoring)?, 2) {
            return Ok(OperationResult::OpTooManySponsoring);
        }
        let sponsoring_v2 = accounts::prepare_v2(account_mut(&mut sponsoring)?)?;
        sponsoring_v2.num_sponsoring = sponsoring_v2
            .num_sponsoring
            .checked_add(2)
            .ok_or("sponsoring count overflow")?;
        sponsoring.last_modified_ledger_seq = ledger.sequence_number;
        let sponsored_v2 = accounts::prepare_v2(account_mut(&mut destination)?)?;
        sponsored_v2.num_sponsored = 2;
        destination.ext = LedgerEntryExt::V1(LedgerEntryExtensionV1 {
            ext: LedgerEntryExtensionV1Ext::V0,
            sponsoring_id: SponsorshipDescriptor(Some(sponsor.clone())),
        });
        candidate
            .entries
            .insert(account_key(sponsor)?, (xdr(&sponsoring)?, None));
    } else if operation.starting_balance
        < accounting::minimum_balance(account(&destination)?, ledger.base_reserve)?
    {
        return Ok(result(CreateAccountResult::LowReserve));
    }
    let mut funding = load_account(&candidate, source)?;
    if accounting::available_balance(&funding, ledger.base_reserve)? < operation.starting_balance {
        return Ok(result(CreateAccountResult::Underfunded));
    }
    debit_creation_funding(
        &mut funding,
        operation.starting_balance,
        ledger.base_reserve,
    )?;
    // Core's mutable load is recorded even when addBalance has zero delta;
    // LedgerTxn::maybeUpdateLastModified stamps its loaded ledger entries.
    funding.last_modified_ledger_seq = ledger.sequence_number;
    candidate
        .entries
        .insert(account_key(source)?, (xdr(&funding)?, None));
    candidate
        .entries
        .insert(destination_key, (xdr(&destination)?, None));
    *world = candidate;
    Ok(result(CreateAccountResult::Success))
}

#[cfg(test)]
mod tests;
