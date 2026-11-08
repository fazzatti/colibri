//! Private ordinary-v1 candidate around the state transition. Not exposed by
//! public bridge dispatch until envelope/batch/metadata requirements qualify.
//! Native decisions from Core TransactionFrame/OperationFrame and sponsorship
//! frames at a9d72b0. Copyright SDF and contributors; Apache-2.0.
use super::*;
use std::collections::BTreeSet;
mod soroban;
mod validation;
pub(super) use soroban::validate as validate_soroban_v1;
pub(super) use soroban::validate_for_queue as validate_soroban_queue_v1;
pub(super) use soroban::validate_wrapped_inner as validate_soroban_fee_bump_inner;
pub(crate) use soroban::{preapply_soroban, SorobanPreapply};
pub(super) use soroban::{
    queue_configuration as soroban_queue_configuration, queue_resources as soroban_queue_resources,
};

#[derive(Clone, Default)]
pub(super) struct Sponsorships {
    sponsors: BTreeMap<AccountId, AccountId>,
    counts: BTreeMap<AccountId, u32>,
}
impl Sponsorships {
    pub(super) fn begin(
        &mut self,
        source: &AccountId,
        destination: &AccountId,
    ) -> R<OperationResult> {
        let code = if source == destination {
            BeginSponsoringFutureReservesResult::Malformed
        } else if self.sponsors.contains_key(destination) {
            BeginSponsoringFutureReservesResult::AlreadySponsored
        } else if self.sponsors.contains_key(source) || self.counts.contains_key(destination) {
            BeginSponsoringFutureReservesResult::Recursive
        } else {
            let count = self
                .counts
                .get(source)
                .copied()
                .unwrap_or(0)
                .checked_add(1)
                .ok_or("sponsorship context count overflow")?;
            self.sponsors.insert(destination.clone(), source.clone());
            self.counts.insert(source.clone(), count);
            BeginSponsoringFutureReservesResult::Success
        };
        Ok(OperationResult::OpInner(
            OperationResultTr::BeginSponsoringFutureReserves(code),
        ))
    }
    pub(super) fn end(&mut self, source: &AccountId) -> R<OperationResult> {
        let code = if let Some(sponsor) = self.sponsors.get(source).cloned() {
            let count = self
                .counts
                .get(&sponsor)
                .copied()
                .ok_or("no sponsorship counter")?
                .checked_sub(1)
                .ok_or("bad sponsorship counter")?;
            if count == 0 {
                self.counts.remove(&sponsor);
            } else {
                self.counts.insert(sponsor, count);
            }
            self.sponsors.remove(source);
            EndSponsoringFutureReservesResult::Success
        } else {
            EndSponsoringFutureReservesResult::NotSponsored
        };
        Ok(OperationResult::OpInner(
            OperationResultTr::EndSponsoringFutureReserves(code),
        ))
    }
}

pub(super) fn remove_one_time(
    world: &mut World,
    identities: &BTreeSet<AccountId>,
    hash: [u8; 32],
) -> R<()> {
    let mut candidate = world.clone();
    let key = SignerKey::PreAuthTx(Uint256(hash));
    for identity in identities {
        if candidate.entries.contains_key(&account_key(identity)?) {
            signers::remove(&mut candidate, identity, &key)?;
        }
    }
    *world = candidate;
    Ok(())
}

fn default_result(operation: &Operation) -> R<OperationResult> {
    operation_support::operation(operation)?;
    Ok(OperationResult::OpInner(match operation.body{
        OperationBody::CreateAccount(_)=>OperationResultTr::CreateAccount(CreateAccountResult::Success),
        OperationBody::SetOptions(_)=>OperationResultTr::SetOptions(SetOptionsResult::Success),
        OperationBody::ChangeTrust(_)=>OperationResultTr::ChangeTrust(ChangeTrustResult::Success),
        OperationBody::AccountMerge(_)=>OperationResultTr::AccountMerge(AccountMergeResult::Success(0)),
        OperationBody::RevokeSponsorship(_)=>OperationResultTr::RevokeSponsorship(RevokeSponsorshipResult::Success),
        OperationBody::SetTrustLineFlags(_)=>OperationResultTr::SetTrustLineFlags(SetTrustLineFlagsResult::Success),
        OperationBody::BeginSponsoringFutureReserves(_)=>OperationResultTr::BeginSponsoringFutureReserves(BeginSponsoringFutureReservesResult::Success),
        OperationBody::EndSponsoringFutureReserves=>OperationResultTr::EndSponsoringFutureReserves(EndSponsoringFutureReservesResult::Success),
        _=>return Err("UNSUPPORTED_TRANSACTION: private Classic transaction candidate supports creation, options, trustlines, issuer flags, merge and sponsorship only".into()),
    }))
}
fn succeeds(result: &OperationResult) -> bool {
    matches!(
        result,
        OperationResult::OpInner(
            OperationResultTr::CreateAccount(CreateAccountResult::Success)
                | OperationResultTr::SetOptions(SetOptionsResult::Success)
                | OperationResultTr::ChangeTrust(ChangeTrustResult::Success)
                | OperationResultTr::AccountMerge(AccountMergeResult::Success(_))
                | OperationResultTr::RevokeSponsorship(RevokeSponsorshipResult::Success)
                | OperationResultTr::SetTrustLineFlags(SetTrustLineFlagsResult::Success)
                | OperationResultTr::BeginSponsoringFutureReserves(
                    BeginSponsoringFutureReservesResult::Success
                )
                | OperationResultTr::EndSponsoringFutureReserves(
                    EndSponsoringFutureReservesResult::Success
                )
        )
    )
}
fn optional_account(world: &World, identity: &AccountId) -> R<Option<LedgerEntry>> {
    if !world.entries.contains_key(&account_key(identity)?) {
        return Ok(None);
    }
    load_account(world, identity).map(Some)
}

#[derive(Debug)]
pub(crate) struct Outcome {
    pub included: bool,
    /// Native validation results retain the nominal fee quote even on rejection.
    /// Actual fee application requires inclusion and its fee-processing changes.
    pub result: TransactionResult,
    pub metadata: Option<TransactionMeta>,
    pub fee_changes: LedgerEntryChanges,
}

/// Pure account-context proof check for retained pending envelopes. It does not
/// re-admit an envelope, charge a fee, advance sequence or enforce a new clock.
pub(super) fn proof(world: &World, envelope: &TransactionV1Envelope) -> R<bool> {
    let source = accounts::from_muxed(&envelope.tx.source_account);
    let Some(entry) = optional_account(world, &source)? else {
        return Ok(false);
    };
    if world.config.envelope_auth == EnvelopeAuthPolicy::Bypass {
        return Ok(true);
    }
    let network = world
        .config
        .network
        .as_slice()
        .try_into()
        .map_err(|_| "invalid signature network id")?;
    let hash = envelope_auth::envelope_hash(network, &TransactionEnvelope::Tx(envelope.clone()))?;
    let mut checker = envelope_auth::SignatureChecker::new(hash, &envelope.signatures);
    let mut results = envelope
        .tx
        .operations
        .iter()
        .map(default_result)
        .collect::<R<Vec<_>>>()?;
    Ok(
        checker.check_account(account(&entry)?, envelope_auth::Threshold::Low)
            && envelope_auth::extra_signers(&mut checker, &envelope.tx.cond)
            && validation::operations(world, envelope, &mut checker, &mut results, true)?
            && checker.all_signatures_used(),
    )
}
// Called only after a successful AccountMerge. Keep the contradiction guard;
// its private boundary can be tested without weakening operation validation.
fn successful_merge_balance(result: &OperationResult) -> i64 {
    let OperationResult::OpInner(OperationResultTr::AccountMerge(AccountMergeResult::Success(
        balance,
    ))) = result
    else {
        unreachable!()
    };
    *balance
}

fn outcome(code: TransactionResultResult, fee: i64, included: bool) -> Outcome {
    Outcome {
        included,
        metadata: None,
        fee_changes: LedgerEntryChanges(VecM::default()),
        result: TransactionResult {
            fee_charged: fee,
            result: code,
            ext: TransactionResultExt::V0,
        },
    }
}

/// One ordinary transaction in a stable pre-admission state. This candidate
/// does not perform ledger-set planning. Metadata records native transaction
/// phases; Classic events require an explicit caller policy.
pub(super) fn apply_v1(
    world: &mut World,
    envelope: TransactionV1Envelope,
    local_time: Option<u64>,
) -> R<Outcome> {
    apply_v1_with_events(world, envelope, local_time, false)
}

/// Header and validation sequence are separate in Core's queue path. Age uses
/// its header close time; an explicit next-ledger override only affects bounds
/// and gap. Application always derives all three from its actual current world.
pub(super) struct LedgerContext {
    pub header_sequence: u32,
    pub validation_sequence: u32,
    pub close_time: u64,
}
impl LedgerContext {
    pub(super) fn application(world: &World) -> R<Self> {
        Ok(Self {
            header_sequence: world.config.sequence,
            validation_sequence: world.config.sequence,
            close_time: decimal_u64(&world.config.timestamp)?,
        })
    }
}
fn network(world: &World) -> R<[u8; 32]> {
    world
        .config
        .network
        .as_slice()
        .try_into()
        .map_err(|_| "invalid signature network id".into())
}
fn quote(world: &World, envelope: &TransactionV1Envelope) -> R<transaction_fees::Inclusion> {
    transaction_fees::inclusion(
        envelope.tx.fee,
        0,
        world.config.base_fee,
        envelope.tx.operations.len().max(1),
    )
}
/// Pure current-state admission. This result is never an application grant:
/// selection, fee processing and application must recheck their actual state.
pub(super) fn validate_v1(
    world: &World,
    envelope: &TransactionV1Envelope,
    clock: &LedgerContext,
    local_time: Option<u64>,
) -> R<TransactionResult> {
    validate_with_fee_source(world, envelope, clock, local_time, None)
}
/// Only the actual fee-bump wrapper calls this canonical inner-fee path. It is
/// not an Env policy or authorization bypass; all inner proof/preconditions run.
pub(super) fn validate_fee_bump_inner(
    world: &World,
    wrapper: &FeeBumpTransactionEnvelope,
    clock: &LedgerContext,
    local_time: Option<u64>,
) -> R<TransactionResult> {
    let FeeBumpTransactionInnerTx::Tx(inner) = &wrapper.tx.inner_tx;
    validate_with_fee_source(world, inner, clock, local_time, Some(wrapper))
}
/// Freeze checks use the original outer contents hash for a fee-bump wrapper,
/// while ordinary transactions retain the already validated inner hash.
fn freeze_hash(
    world: &World,
    inner_hash: [u8; 32],
    wrapper: Option<&FeeBumpTransactionEnvelope>,
) -> R<[u8; 32]> {
    match wrapper {
        Some(wrapper) => envelope_auth::envelope_hash(
            network(world)?,
            &TransactionEnvelope::TxFeeBump(wrapper.clone()),
        ),
        None => Ok(inner_hash),
    }
}

#[cfg(test)]
mod freeze_hash_tests {
    use super::*;

    #[test]
    fn original_wrapper_hash_preserves_domains_and_rejects_invalid_private_inputs() {
        let mut world = World::default();
        let inner_hash = [19; 32];
        let mut wrapper = FeeBumpTransactionEnvelope {
            tx: FeeBumpTransaction {
                fee_source: MuxedAccount::Ed25519(Uint256([21; 32])),
                fee: 200,
                inner_tx: FeeBumpTransactionInnerTx::Tx(TransactionV1Envelope {
                    tx: Transaction {
                        source_account: MuxedAccount::Ed25519(Uint256([22; 32])),
                        fee: 100,
                        seq_num: SequenceNumber(1),
                        cond: Preconditions::None,
                        memo: Memo::None,
                        operations: VecM::default(),
                        ext: TransactionExt::V0,
                    },
                    signatures: VecM::default(),
                }),
                ext: FeeBumpTransactionExt::V0,
            },
            signatures: VecM::default(),
        };
        assert_eq!(freeze_hash(&world, inner_hash, None).unwrap(), inner_hash);
        let expected = envelope_auth::envelope_hash(
            network(&world).unwrap(),
            &TransactionEnvelope::TxFeeBump(wrapper.clone()),
        )
        .unwrap();
        assert_ne!(expected, inner_hash);
        assert_eq!(
            freeze_hash(&world, inner_hash, Some(&wrapper)).unwrap(),
            expected
        );
        wrapper.signatures = vec![DecoratedSignature {
            hint: SignatureHint([31; 4]),
            signature: vec![32; 64].try_into().unwrap(),
        }]
        .try_into()
        .unwrap();
        assert_eq!(
            freeze_hash(&world, inner_hash, Some(&wrapper)).unwrap(),
            expected
        );
        wrapper.tx.fee += 1;
        assert_ne!(
            freeze_hash(&world, inner_hash, Some(&wrapper)).unwrap(),
            expected
        );
        // A malformed private wrapper must propagate the actual bounded-XDR
        // failure rather than substitute the already known inner hash.
        let valid_wrapper = wrapper.clone();
        let mut nested = ScVal::Void;
        for _ in 0..256 {
            nested = ScVal::Vec(Some(ScVec(vec![nested].try_into().unwrap())));
        }
        let FeeBumpTransactionInnerTx::Tx(ref mut malformed) = wrapper.tx.inner_tx;
        malformed.tx.operations = vec![Operation {
            source_account: None,
            body: OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
                host_function: HostFunction::InvokeContract(InvokeContractArgs {
                    contract_address: ScAddress::Contract(ContractId(Hash([3; 32]))),
                    function_name: ScSymbol(b"f".to_vec().try_into().unwrap()),
                    args: vec![nested].try_into().unwrap(),
                }),
                auth: VecM::default(),
            }),
        }]
        .try_into()
        .unwrap();
        assert_eq!(
            freeze_hash(&world, inner_hash, Some(&wrapper)).unwrap_err(),
            soroban_env_host::xdr::Error::DepthLimitExceeded.to_string(),
        );
        wrapper = valid_wrapper;
        world.config.network.clear();
        assert_eq!(
            freeze_hash(&world, inner_hash, Some(&wrapper)).unwrap_err(),
            "invalid signature network id"
        );
        assert_eq!(freeze_hash(&world, inner_hash, None).unwrap(), inner_hash);
    }
}
fn validate_with_fee_source(
    world: &World,
    envelope: &TransactionV1Envelope,
    clock: &LedgerContext,
    local_time: Option<u64>,
    wrapper: Option<&FeeBumpTransactionEnvelope>,
) -> R<TransactionResult> {
    let mut results = envelope
        .tx
        .operations
        .iter()
        .map(default_result)
        .collect::<R<Vec<_>>>()?;
    let fee = quote(world, envelope)?;
    let hash =
        envelope_auth::envelope_hash(network(world)?, &TransactionEnvelope::Tx(envelope.clone()))?;
    let mut checker = envelope_auth::SignatureChecker::new(hash, &envelope.signatures);
    let freeze_hash = freeze_hash(world, hash, wrapper)?;
    let common = validation::common(
        world,
        envelope,
        clock,
        false,
        wrapper.is_none(),
        local_time,
        &fee,
        &mut checker,
        freeze_hash,
    )?;
    let code = if let Some(error) = common.error {
        error
    } else if !validation::operations(world, envelope, &mut checker, &mut results, false)? {
        TransactionResultResult::TxFailed(
            results
                .try_into()
                .map_err(|_| "operation results capacity")?,
        )
    } else if world.config.envelope_auth == EnvelopeAuthPolicy::Enforce
        && !checker.all_signatures_used()
    {
        TransactionResultResult::TxBadAuthExtra
    } else {
        TransactionResultResult::TxSuccess(
            results
                .try_into()
                .map_err(|_| "operation results capacity")?,
        )
    };
    Ok(outcome(
        code,
        if wrapper.is_none() { fee.required } else { 0 },
        false,
    )
    .result)
}
/// An owned native fee-phase value, bound to the exact signed wire and closing
/// world clock. It cannot be cloned/constructed by an external adapter and is
/// not proof of admission, selection, history provenance or snapshot validity.
pub(super) struct FeePhase {
    envelope_hash: [u8; 32],
    envelope_contents_hash: [u8; 32],
    network: [u8; 32],
    protocol: u32,
    base_fee: u32,
    enforce_timeout: bool,
    envelope_auth: EnvelopeAuthPolicy,
    ledger: u32,
    timestamp: String,
    charged: i64,
    result_fee: i64,
    payer: AccountId,
    charge_source: bool,
    changes: LedgerEntryChanges,
}
impl FeePhase {
    pub(super) fn charged_fee(&self) -> i64 {
        self.charged
    }
    pub(super) fn fee_changes(&self) -> &LedgerEntryChanges {
        &self.changes
    }
}
struct FeeInput {
    payer: AccountId,
    bid: i64,
    operations: usize,
    source_pays: bool,
    envelope_contents_hash: [u8; 32],
}
/// Ledger planning calls this for selected ordinary transactions before any
/// operations. Core allows reserve underfunding here, and caps the debit at
/// actual balance; application then checks current reserve without another fee.
pub(super) fn prepare_fee_v1(
    world: &mut World,
    envelope: &TransactionV1Envelope,
    base_fee: i64,
) -> R<FeePhase> {
    let envelope_contents_hash =
        envelope_auth::envelope_hash(network(world)?, &TransactionEnvelope::Tx(envelope.clone()))?;
    prepare_fee_for(
        world,
        envelope,
        base_fee,
        FeeInput {
            payer: accounts::from_muxed(&envelope.tx.source_account),
            bid: i64::from(envelope.tx.fee),
            operations: envelope.tx.operations.len().max(1),
            source_pays: true,
            envelope_contents_hash,
        },
    )
}
/// Derive the fee responsibility from an actual native wrapper, never a caller
/// Boolean. Admission belongs to the outer controller before set selection.
pub(super) fn prepare_fee_bump_inner(
    world: &mut World,
    envelope: &FeeBumpTransactionEnvelope,
    base_fee: i64,
) -> R<FeePhase> {
    let envelope_contents_hash = envelope_auth::envelope_hash(
        network(world)?,
        &TransactionEnvelope::TxFeeBump(envelope.clone()),
    )?;
    let FeeBumpTransactionInnerTx::Tx(inner) = &envelope.tx.inner_tx;
    prepare_fee_for(
        world,
        inner,
        base_fee,
        FeeInput {
            payer: accounts::from_muxed(&envelope.tx.fee_source),
            bid: envelope.tx.fee,
            operations: inner.tx.operations.len() + 1,
            source_pays: false,
            envelope_contents_hash,
        },
    )
}
fn prepare_fee_for(
    world: &mut World,
    envelope: &TransactionV1Envelope,
    base_fee: i64,
    input: FeeInput,
) -> R<FeePhase> {
    for op in envelope.tx.operations.iter() {
        default_result(op)?;
    }
    if base_fee < 0 || input.bid < 0 {
        return Err("negative ledger base fee or selected fee bid".into());
    }
    let entry = load_account(world, &input.payer)?;
    let balance = account(&entry)?.balance;
    if balance < 0 {
        return Err("invalid fee source balance".into());
    }
    let adjusted =
        (i128::from(base_fee) * input.operations.max(1) as i128).min(i128::from(i64::MAX)) as i64;
    let charged = balance.min(input.bid.min(adjusted));
    let updated = transactions::charged_account(&entry, -charged, None, world.config.sequence)?;
    let mut candidate = world.clone();
    candidate
        .entries
        .insert(account_key(&input.payer)?, (xdr(&updated)?, None));
    finish_fee(world, candidate, envelope, input, charged)
}

// The staged debit becomes observable only after its metadata and original
// envelope seal are complete. Keep this private publication boundary explicit.
fn finish_fee(
    world: &mut World,
    candidate: World,
    envelope: &TransactionV1Envelope,
    input: FeeInput,
    charged: i64,
) -> R<FeePhase> {
    let changes = metadata::changes(
        world,
        &candidate,
        BTreeSet::from([account_key(&input.payer)?]),
    )?;
    let envelope_hash = Sha256::digest(xdr(&TransactionEnvelope::Tx(envelope.clone()))?).into();
    let network = network(world)?;
    *world = candidate;
    Ok(FeePhase {
        envelope_hash,
        envelope_contents_hash: input.envelope_contents_hash,
        network,
        protocol: world.config.protocol,
        base_fee: world.config.base_fee,
        enforce_timeout: world.config.enforce_timeout,
        envelope_auth: world.config.envelope_auth,
        ledger: world.config.sequence,
        timestamp: world.config.timestamp.clone(),
        charged,
        result_fee: if input.source_pays { charged } else { 0 },
        payer: input.payer,
        charge_source: input.source_pays,
        changes,
    })
}
pub(super) fn apply_v1_with_events(
    world: &mut World,
    envelope: TransactionV1Envelope,
    local_time: Option<u64>,
    emit_events: bool,
) -> R<Outcome> {
    let admission = validate_v1(
        world,
        &envelope,
        &LedgerContext::application(world)?,
        local_time,
    )?;
    if !matches!(admission.result, TransactionResultResult::TxSuccess(_)) {
        return Ok(Outcome {
            included: false,
            result: admission,
            metadata: None,
            fee_changes: LedgerEntryChanges(VecM::default()),
        });
    }
    let mut candidate = world.clone();
    let fee = prepare_fee_v1(&mut candidate, &envelope, i64::from(world.config.base_fee))?;
    let result = apply_charged_v1(&mut candidate, envelope, fee, local_time, emit_events)?;
    *world = candidate;
    Ok(result)
}
/// Apply against the current post-fee ledger. The ledger planner owns all fee
/// phases first; this method never reuses an earlier admission/proof decision.
pub(super) fn apply_charged_v1(
    world: &mut World,
    envelope: TransactionV1Envelope,
    fee: FeePhase,
    local_time: Option<u64>,
    emit_events: bool,
) -> R<Outcome> {
    let maximum_sequences = BTreeMap::from([(
        accounts::from_muxed(&envelope.tx.source_account),
        envelope.tx.seq_num.0,
    )]);
    apply_charged_with_set(
        world,
        envelope,
        fee,
        local_time,
        emit_events,
        &maximum_sequences,
    )
}
struct OperationContext<'a> {
    source: &'a AccountId,
    sequence: &'a SequenceNumber,
    index: usize,
    sponsor: Option<&'a AccountId>,
    maximum_sequences: &'a BTreeMap<AccountId, i64>,
}
struct OperationEffects {
    result: OperationResult,
    events: Vec<ContractEvent>,
    touched: BTreeSet<Vec<u8>>,
}

// Admission and application validation establish the supported-operation set.
// This private boundary retains the contradiction guard if that contract breaks;
// it must never turn a new/unsupported operation into a successful no-op.
fn apply_supported_operation(
    candidate: &mut World,
    identity: &AccountId,
    body: &OperationBody,
    contexts: &mut Sponsorships,
    context: OperationContext<'_>,
) -> R<OperationEffects> {
    let mut events = vec![];
    let mut touched = BTreeSet::new();
    let result = match body {
        OperationBody::CreateAccount(op) => {
            create_account(candidate, identity, op, context.sponsor)?
        }
        OperationBody::SetOptions(op) => {
            set_options::apply(candidate, identity, op, context.sponsor)?
        }
        OperationBody::ChangeTrust(op) => {
            change_trust::apply(candidate, identity, op, context.sponsor)?
        }
        OperationBody::RevokeSponsorship(op) => {
            revoke::apply(candidate, identity, op, context.sponsor)?
        }
        OperationBody::SetTrustLineFlags(op) => {
            let applied = trust_flags::apply(
                candidate,
                identity,
                op,
                &trust_flags::Context {
                    source: context.source,
                    sequence: context.sequence.clone(),
                    index: context
                        .index
                        .try_into()
                        .map_err(|_| "operation index overflow")?,
                    sponsors: &contexts.sponsors,
                },
            )?;
            events = applied.events;
            touched = applied.touched;
            applied.result
        }
        OperationBody::AccountMerge(destination) => merge::apply(
            candidate,
            identity,
            destination,
            merge::Context {
                future_sponsoring: contexts.counts.contains_key(identity),
                max_sequence_to_apply: context.maximum_sequences.get(identity).copied(),
            },
        )?,
        OperationBody::BeginSponsoringFutureReserves(op) => {
            contexts.begin(identity, &op.sponsored_id)?
        }
        OperationBody::EndSponsoringFutureReserves => contexts.end(identity)?,
        _ => unreachable!(),
    };
    Ok(OperationEffects {
        result,
        events,
        touched,
    })
}

pub(super) fn apply_charged_with_set(
    world: &mut World,
    envelope: TransactionV1Envelope,
    fee: FeePhase,
    local_time: Option<u64>,
    emit_events: bool,
    maximum_sequences: &BTreeMap<AccountId, i64>,
) -> R<Outcome> {
    let prepared = prepare_application(world, envelope, fee, local_time)?;
    finish_application(world, prepared, emit_events, maximum_sequences)
}

/// Own pre-operation sequence/signer effects until metadata and all operation
/// effects have been assembled. No intermediate ledger is published.
struct Preapplied {
    envelope: TransactionV1Envelope,
    fee: FeePhase,
    retained: World,
    early_error: Option<TransactionResultResult>,
    results: Vec<OperationResult>,
}

fn prepare_application(
    world: &World,
    envelope: TransactionV1Envelope,
    fee: FeePhase,
    local_time: Option<u64>,
) -> R<Preapplied> {
    let full_hash: [u8; 32] =
        Sha256::digest(xdr(&TransactionEnvelope::Tx(envelope.clone()))?).into();
    if fee.envelope_hash != full_hash
        || fee.network != network(world)?
        || fee.protocol != world.config.protocol
        || fee.base_fee != world.config.base_fee
        || fee.enforce_timeout != world.config.enforce_timeout
        || fee.envelope_auth != world.config.envelope_auth
        || fee.ledger != world.config.sequence
        || fee.timestamp != world.config.timestamp
    {
        return Err("fee phase does not match original envelope/closing ledger".into());
    }
    let tx = &envelope.tx;
    let source = accounts::from_muxed(&tx.source_account);
    let network = network(world)?;
    let hash = envelope_auth::envelope_hash(network, &TransactionEnvelope::Tx(envelope.clone()))?;
    let mut checker = envelope_auth::SignatureChecker::new(hash, &envelope.signatures);
    let mut results = tx
        .operations
        .iter()
        .map(default_result)
        .collect::<R<Vec<_>>>()?;
    let common = validation::common(
        world,
        &envelope,
        &LedgerContext::application(world)?,
        true,
        fee.charge_source,
        local_time,
        &quote(world, &envelope)?,
        &mut checker,
        fee.envelope_contents_hash,
    )?;
    let mut retained = world.clone();
    if common.update_sequence {
        let entry = load_account(&retained, &source)?;
        let before_ops = transactions::charged_account(
            &entry,
            0,
            Some((tx.seq_num.0, decimal_u64(&world.config.timestamp)?)),
            world.config.sequence,
        )?;
        retained
            .entries
            .insert(account_key(&source)?, (xdr(&before_ops)?, None));
    }
    let mut early_error = common.error;
    if early_error.is_none() {
        if !validation::operations(&retained, &envelope, &mut checker, &mut results, true)? {
            early_error = Some(TransactionResultResult::TxFailed(
                results
                    .clone()
                    .try_into()
                    .map_err(|_| "operation results capacity")?,
            ));
        } else if world.config.envelope_auth == EnvelopeAuthPolicy::Enforce
            && !checker.all_signatures_used()
        {
            early_error = Some(TransactionResultResult::TxBadAuthExtra);
        }
    }
    // P13+ processSignatures removes matching one-time signers on every apply
    // validation failure, including failures that do not advance sequence.
    let identities: BTreeSet<_> = std::iter::once(source.clone())
        .chain(tx.operations.iter().map(|op| {
            op.source_account
                .as_ref()
                .map(accounts::from_muxed)
                .unwrap_or_else(|| source.clone())
        }))
        .collect();
    remove_one_time(&mut retained, &identities, hash)?;
    Ok(Preapplied {
        envelope,
        fee,
        retained,
        early_error,
        results,
    })
}

fn finish_application(
    world: &mut World,
    prepared: Preapplied,
    emit_events: bool,
    maximum_sequences: &BTreeMap<AccountId, i64>,
) -> R<Outcome> {
    finish_application_with_event_builders(
        world,
        prepared,
        emit_events,
        maximum_sequences,
        metadata::transfer,
        metadata::transfer_muxed,
    )
}

fn finish_application_with_event_builders(
    world: &mut World,
    prepared: Preapplied,
    emit_events: bool,
    maximum_sequences: &BTreeMap<AccountId, i64>,
    mut build_creation_event: impl FnMut(
        [u8; 32],
        &MuxedAccount,
        &AccountId,
        i64,
        &Memo,
    ) -> R<ContractEvent>,
    mut build_merge_event: impl FnMut(
        [u8; 32],
        &MuxedAccount,
        &MuxedAccount,
        i64,
        &Memo,
    ) -> R<ContractEvent>,
) -> R<Outcome> {
    let Preapplied {
        envelope,
        fee,
        retained,
        early_error,
        mut results,
    } = prepared;
    let tx = &envelope.tx;
    let source = accounts::from_muxed(&tx.source_account);
    let network = fee.network;
    let fee_changes = fee.changes;
    let charged = fee.charged;
    let result_fee = fee.result_fee;
    let fee_payer = fee.payer;
    let tx_changes_before =
        metadata::changes(world, &retained, metadata::changed_keys(world, &retained))?;
    if let Some(code) = early_error {
        let metadata = TransactionMeta::V4(TransactionMetaV4 {
            ext: ExtensionPoint::V0,
            tx_changes_before,
            operations: VecM::default(),
            tx_changes_after: LedgerEntryChanges(VecM::default()),
            soroban_meta: None,
            events: if emit_events {
                metadata::fee(network, &fee_payer, charged)?
                    .into_iter()
                    .collect::<Vec<_>>()
            } else {
                vec![]
            }
            .try_into()
            .map_err(|_| "Classic transaction event capacity")?,
            diagnostic_events: VecM::default(),
        });
        *world = retained;
        let mut result = outcome(code, result_fee, true);
        result.metadata = Some(metadata);
        result.fee_changes = fee_changes;
        return Ok(result);
    }
    let mut candidate = retained.clone();
    let mut contexts = Sponsorships::default();
    let mut success = true;
    let mut operation_metadata = vec![];
    for (index, operation) in tx.operations.iter().enumerate() {
        let identity = operation
            .source_account
            .as_ref()
            .map(accounts::from_muxed)
            .unwrap_or_else(|| source.clone());
        let operation_before = candidate.clone();
        let sponsor = if let OperationBody::CreateAccount(op) = &operation.body {
            contexts.sponsors.get(&op.destination).cloned()
        } else if matches!(
            &operation.body,
            OperationBody::SetOptions(_)
                | OperationBody::ChangeTrust(_)
                | OperationBody::RevokeSponsorship(_)
        ) {
            contexts.sponsors.get(&identity).cloned()
        } else {
            None
        };
        let OperationEffects {
            result,
            events: extra_events,
            touched: extra_touched,
        } = if optional_account(&candidate, &identity)?.is_none() {
            OperationEffects {
                result: OperationResult::OpNoAccount,
                events: vec![],
                touched: BTreeSet::new(),
            }
        } else {
            apply_supported_operation(
                &mut candidate,
                &identity,
                &operation.body,
                &mut contexts,
                OperationContext {
                    source: &source,
                    sequence: &tx.seq_num,
                    index,
                    sponsor: sponsor.as_ref(),
                    maximum_sequences,
                },
            )?
        };
        success &= succeeds(&result);
        if success {
            let mut touched = metadata::changed_keys(&operation_before, &candidate);
            touched.extend(extra_touched);
            let mut events = if emit_events { extra_events } else { vec![] };
            if let OperationBody::CreateAccount(op) = &operation.body {
                touched.insert(account_key(&identity)?);
                touched.insert(account_key(&op.destination)?);
                if let Some(sponsor) = sponsor {
                    touched.insert(account_key(&sponsor)?);
                }
                if emit_events {
                    events.push(build_creation_event(
                        network,
                        operation
                            .source_account
                            .as_ref()
                            .unwrap_or(&tx.source_account),
                        &op.destination,
                        op.starting_balance,
                        &tx.memo,
                    )?);
                }
            }
            if matches!(operation.body, OperationBody::SetOptions(_)) {
                touched.insert(account_key(&identity)?);
            }
            if let OperationBody::ChangeTrust(op) = &operation.body {
                touched.insert(change_trust::key(&identity, &op.line)?);
            }
            if let OperationBody::RevokeSponsorship(op) = &operation.body {
                touched.insert(revoke::key(op)?);
            }
            if let OperationBody::SetTrustLineFlags(op) = &operation.body {
                touched.insert(trust_flags::key(&op.trustor, &op.asset)?);
            }
            if let OperationBody::AccountMerge(destination) = &operation.body {
                touched.insert(account_key(&accounts::from_muxed(destination))?);
                if emit_events {
                    let balance = successful_merge_balance(&result);
                    events.push(build_merge_event(
                        network,
                        operation
                            .source_account
                            .as_ref()
                            .unwrap_or(&tx.source_account),
                        destination,
                        balance,
                        &tx.memo,
                    )?);
                }
            }
            operation_metadata.push(OperationMetaV2 {
                ext: ExtensionPoint::V0,
                changes: metadata::changes(&operation_before, &candidate, touched)?,
                events: events.try_into().map_err(|_| "Classic event capacity")?,
            });
        }
        results[index] = result;
    }
    let code = if !success {
        TransactionResultResult::TxFailed(
            results
                .try_into()
                .map_err(|_| "operation results capacity")?,
        )
    } else if !contexts.sponsors.is_empty() {
        TransactionResultResult::TxBadSponsorship
    } else {
        TransactionResultResult::TxSuccess(
            results
                .try_into()
                .map_err(|_| "operation results capacity")?,
        )
    };
    let transaction_success = matches!(code, TransactionResultResult::TxSuccess(_));
    if !transaction_success {
        operation_metadata.clear();
    }
    let events = if emit_events {
        metadata::fee(network, &fee_payer, charged)?
            .into_iter()
            .collect::<Vec<_>>()
    } else {
        vec![]
    };
    let metadata = TransactionMeta::V4(TransactionMetaV4 {
        ext: ExtensionPoint::V0,
        tx_changes_before,
        operations: operation_metadata
            .try_into()
            .map_err(|_| "Classic operation metadata capacity")?,
        tx_changes_after: LedgerEntryChanges(VecM::default()),
        soroban_meta: None,
        events: events
            .try_into()
            .map_err(|_| "Classic transaction event capacity")?,
        diagnostic_events: VecM::default(),
    });
    *world = if transaction_success {
        candidate
    } else {
        retained
    };
    let mut result = outcome(code, result_fee, true);
    result.metadata = Some(metadata);
    result.fee_changes = fee_changes;
    Ok(result)
}

#[cfg(test)]
mod settlement_guard_tests {
    use super::*;

    fn event_snapshot(world: &World) -> Vec<u8> {
        let (meta, blobs) = export(world).unwrap();
        packet(meta, blobs)
    }

    fn operation_event_fixture(merge: bool) -> (World, TransactionV1Envelope, AccountId) {
        use ed25519_dalek::Signer as _;
        let key = fixture_signing::unit_key();
        let source = fixture_signing::account_id(&key);
        let destination = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([2; 32])));
        let mut world = World::default();
        assert!(world.config.envelope_auth == EnvelopeAuthPolicy::Enforce);
        let entry =
            accounts::initialize(source.clone(), 100_000_000, world.config.sequence, None)
                .unwrap();
        let sequence = account(&entry).unwrap().seq_num.0 + 1;
        world
            .entries
            .insert(account_key(&source).unwrap(), (xdr(&entry).unwrap(), None));
        if merge {
            let entry = accounts::initialize(
                destination.clone(),
                100_000_000,
                world.config.sequence,
                None,
            )
            .unwrap();
            world.entries.insert(
                account_key(&destination).unwrap(),
                (xdr(&entry).unwrap(), None),
            );
        }
        world.config.sequence += 1;
        let body = if merge {
            OperationBody::AccountMerge(MuxedAccount::MuxedEd25519(MuxedAccountMed25519 {
                id: 77,
                ed25519: Uint256([2; 32]),
            }))
        } else {
            OperationBody::CreateAccount(CreateAccountOp {
                destination: destination.clone(),
                starting_balance: 10_000_000,
            })
        };
        let mut envelope = TransactionV1Envelope {
            tx: Transaction {
                source_account: MuxedAccount::Ed25519(Uint256(key.verifying_key().to_bytes())),
                fee: 500,
                seq_num: SequenceNumber(sequence),
                memo: Memo::Text(b"event-boundary".to_vec().try_into().unwrap()),
                operations: vec![Operation {
                    source_account: None,
                    body,
                }]
                .try_into()
                .unwrap(),
                ..Default::default()
            },
            signatures: VecM::default(),
        };
        let hash = envelope_auth::envelope_hash(
            network(&world).unwrap(),
            &TransactionEnvelope::Tx(envelope.clone()),
        )
        .unwrap();
        envelope.signatures = vec![DecoratedSignature {
            hint: SignatureHint(key.verifying_key().to_bytes()[28..].try_into().unwrap()),
            signature: key.sign(&hash).to_bytes().to_vec().try_into().unwrap(),
        }]
        .try_into()
        .unwrap();
        (world, envelope, destination)
    }

    fn stage_operation_event(
        opening: &World,
        envelope: &TransactionV1Envelope,
    ) -> (World, Preapplied, BTreeMap<AccountId, i64>) {
        let source = accounts::from_muxed(&envelope.tx.source_account);
        let mut charged = opening.clone();
        let fee = prepare_fee_v1(&mut charged, envelope, 100).unwrap();
        assert_eq!(fee.charged_fee(), 100);
        let prepared = prepare_application(&charged, envelope.clone(), fee, None).unwrap();
        assert!(
            prepared.early_error.is_none(),
            "authentic fixture must pass preapply"
        );
        assert_eq!(
            account(&load_account(&charged, &source).unwrap()).unwrap().balance,
            99_999_900
        );
        let maximum_sequences = BTreeMap::from([(source, envelope.tx.seq_num.0)]);
        (charged, prepared, maximum_sequences)
    }

    fn assert_operation_event_state(
        world: &World,
        envelope: &TransactionV1Envelope,
        destination: &AccountId,
        merge: bool,
    ) {
        let source = accounts::from_muxed(&envelope.tx.source_account);
        let receiving = load_account(world, destination).unwrap();
        if merge {
            assert!(optional_account(world, &source).unwrap().is_none());
            assert_eq!(account(&receiving).unwrap().balance, 199_999_900);
        } else {
            let sending = load_account(world, &source).unwrap();
            assert_eq!(account(&sending).unwrap().balance, 89_999_900);
            assert_eq!(account(&sending).unwrap().seq_num, envelope.tx.seq_num);
            assert_eq!(account(&receiving).unwrap().balance, 10_000_000);
        }
    }

    #[test]
    fn operation_event_builder_failure_preserves_charged_state_and_signed_envelope() {
        for merge in [false, true] {
            let (opening, envelope, destination) = operation_event_fixture(merge);
            let original = xdr(&envelope).unwrap();
            let opening_snapshot = event_snapshot(&opening);
            let (mut charged, prepared, maximum_sequences) =
                stage_operation_event(&opening, &envelope);
            let charged_snapshot = event_snapshot(&charged);
            let creation_calls = std::cell::Cell::new(0);
            let merge_calls = std::cell::Cell::new(0);
            let error = finish_application_with_event_builders(
                &mut charged,
                prepared,
                true,
                &maximum_sequences,
                |domain, source, to, amount, memo| {
                    creation_calls.set(creation_calls.get() + 1);
                    assert!(!merge);
                    assert_eq!(domain, network(&opening).unwrap());
                    assert_eq!(source, &envelope.tx.source_account);
                    assert_eq!(to, &destination);
                    assert_eq!(amount, 10_000_000);
                    assert_eq!(memo, &envelope.tx.memo);
                    Err("creation-event-builder-failure".into())
                },
                |domain, source, to, amount, memo| {
                    merge_calls.set(merge_calls.get() + 1);
                    assert!(merge);
                    assert_eq!(domain, network(&opening).unwrap());
                    assert_eq!(source, &envelope.tx.source_account);
                    let OperationBody::AccountMerge(expected) = &envelope.tx.operations[0].body
                    else {
                        panic!("merge fixture");
                    };
                    assert_eq!(to, expected);
                    assert_eq!(amount, 99_999_900);
                    assert_eq!(memo, &envelope.tx.memo);
                    Err("merge-event-builder-failure".into())
                },
            )
            .err()
            .expect("event failure must prevent publication");
            assert_eq!(
                error,
                if merge {
                    "merge-event-builder-failure"
                } else {
                    "creation-event-builder-failure"
                }
            );
            assert_eq!(creation_calls.get(), if merge { 0 } else { 1 });
            assert_eq!(merge_calls.get(), if merge { 1 } else { 0 });
            assert_eq!(event_snapshot(&charged), charged_snapshot);
            assert_eq!(event_snapshot(&opening), opening_snapshot);
            assert_eq!(xdr(&envelope).unwrap(), original);
        }
    }

    #[test]
    fn real_operation_event_builders_preserve_publication_and_exact_metadata() {
        for merge in [false, true] {
            let (opening, envelope, destination) = operation_event_fixture(merge);
            let original = xdr(&envelope).unwrap();
            let (mut actual_world, prepared, maximum_sequences) =
                stage_operation_event(&opening, &envelope);
            let actual = finish_application_with_event_builders(
                &mut actual_world,
                prepared,
                true,
                &maximum_sequences,
                metadata::transfer,
                metadata::transfer_muxed,
            )
            .unwrap();
            let (mut expected_world, prepared, _) = stage_operation_event(&opening, &envelope);
            let expected =
                finish_application(&mut expected_world, prepared, true, &maximum_sequences)
                    .unwrap();
            assert!(actual.included);
            assert!(matches!(actual.result.result, TransactionResultResult::TxSuccess(_)));
            assert_eq!(actual.result.fee_charged, 100);
            assert_eq!(actual.result, expected.result);
            assert_eq!(actual.fee_changes, expected.fee_changes);
            assert_eq!(actual.metadata, expected.metadata);
            assert_eq!(event_snapshot(&actual_world), event_snapshot(&expected_world));
            assert_operation_event_state(&actual_world, &envelope, &destination, merge);
            let Some(TransactionMeta::V4(meta)) = &actual.metadata else {
                panic!("complete Classic metadata");
            };
            assert_eq!(meta.events.len(), 1);
            assert_eq!(meta.events[0].stage, TransactionEventStage::BeforeAllTxs);
            assert_eq!(meta.operations.len(), 1);
            let expected_event = match &envelope.tx.operations[0].body {
                OperationBody::CreateAccount(op) => metadata::transfer(
                    network(&opening).unwrap(),
                    &envelope.tx.source_account,
                    &op.destination,
                    10_000_000,
                    &envelope.tx.memo,
                ),
                OperationBody::AccountMerge(to) => metadata::transfer_muxed(
                    network(&opening).unwrap(),
                    &envelope.tx.source_account,
                    to,
                    99_999_900,
                    &envelope.tx.memo,
                ),
                _ => panic!("event fixture operation"),
            }
            .unwrap();
            assert_eq!(meta.operations[0].events.as_slice(), &[expected_event]);
            assert!(!meta.operations[0].changes.0.is_empty());
            assert_eq!(xdr(&envelope).unwrap(), original);
        }
    }

    #[test]
    fn operation_event_policy_controls_builder_calls_without_changing_settlement() {
        for merge in [false, true] {
            for emit_events in [false, true] {
                let (opening, envelope, destination) = operation_event_fixture(merge);
                let original = xdr(&envelope).unwrap();
                let (mut actual_world, prepared, maximum_sequences) =
                    stage_operation_event(&opening, &envelope);
                let creation_calls = std::cell::Cell::new(0);
                let merge_calls = std::cell::Cell::new(0);
                let actual = finish_application_with_event_builders(
                    &mut actual_world,
                    prepared,
                    emit_events,
                    &maximum_sequences,
                    |domain, source, to, amount, memo| {
                        creation_calls.set(creation_calls.get() + 1);
                        metadata::transfer(domain, source, to, amount, memo)
                    },
                    |domain, source, to, amount, memo| {
                        merge_calls.set(merge_calls.get() + 1);
                        metadata::transfer_muxed(domain, source, to, amount, memo)
                    },
                )
                .unwrap();
                assert_eq!(creation_calls.get(), usize::from(emit_events && !merge));
                assert_eq!(merge_calls.get(), usize::from(emit_events && merge));
                let (mut expected_world, prepared, _) = stage_operation_event(&opening, &envelope);
                let expected = finish_application(
                    &mut expected_world,
                    prepared,
                    emit_events,
                    &maximum_sequences,
                )
                .unwrap();
                assert!(actual.included);
                assert!(matches!(
                    actual.result.result,
                    TransactionResultResult::TxSuccess(_)
                ));
                assert_eq!(actual.result.fee_charged, 100);
                assert_eq!(actual.result, expected.result);
                assert_eq!(actual.fee_changes, expected.fee_changes);
                assert_eq!(actual.metadata, expected.metadata);
                assert_eq!(event_snapshot(&actual_world), event_snapshot(&expected_world));
                assert_operation_event_state(&actual_world, &envelope, &destination, merge);
                let Some(TransactionMeta::V4(meta)) = &actual.metadata else {
                    panic!("complete Classic metadata");
                };
                assert_eq!(meta.events.len(), usize::from(emit_events));
                assert_eq!(meta.operations.len(), 1);
                assert_eq!(meta.operations[0].events.len(), usize::from(emit_events));
                assert!(!meta.operations[0].changes.0.is_empty());
                assert_eq!(xdr(&envelope).unwrap(), original);
            }
        }
    }

    #[test]
    fn merge_result_and_self_sponsorship_guards_preserve_valid_boundaries() {
        assert_eq!(
            successful_merge_balance(&OperationResult::OpInner(OperationResultTr::AccountMerge(
                AccountMergeResult::Success(100)
            ))),
            100
        );
        let a = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([18; 32])));
        let b = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([19; 32])));
        let mut contexts = Sponsorships::default();
        assert_eq!(
            contexts.begin(&a, &a).unwrap(),
            OperationResult::OpInner(OperationResultTr::BeginSponsoringFutureReserves(
                BeginSponsoringFutureReservesResult::Malformed
            ))
        );
        assert!(contexts.sponsors.is_empty());
        assert!(contexts.counts.is_empty());
        assert_eq!(
            contexts.begin(&a, &b).unwrap(),
            OperationResult::OpInner(OperationResultTr::BeginSponsoringFutureReserves(
                BeginSponsoringFutureReservesResult::Success
            ))
        );
        assert_eq!(
            contexts.end(&b).unwrap(),
            OperationResult::OpInner(OperationResultTr::EndSponsoringFutureReserves(
                EndSponsoringFutureReservesResult::Success
            ))
        );
        assert!(contexts.sponsors.is_empty());
        assert!(contexts.counts.is_empty());
    }
    #[test]
    #[should_panic]
    fn merge_transfer_never_fabricates_a_balance_for_a_failed_result() {
        successful_merge_balance(&OperationResult::OpInner(OperationResultTr::AccountMerge(
            AccountMergeResult::NoAccount,
        )));
    }

    #[test]
    fn fee_publication_rejects_corrupt_metadata_and_preserves_the_original_world() {
        use ed25519_dalek::Signer as _;
        let key = fixture_signing::unit_key();
        let payer = fixture_signing::account_id(&key);
        let mut world = World::default();
        let original =
            accounts::initialize(payer.clone(), 100_000_000, world.config.sequence, None).unwrap();
        let ledger_key = account_key(&payer).unwrap();
        world
            .entries
            .insert(ledger_key.clone(), (xdr(&original).unwrap(), None));
        world.config.sequence += 1;
        let mut envelope = TransactionV1Envelope {
            tx: Transaction {
                source_account: MuxedAccount::Ed25519(Uint256(key.verifying_key().to_bytes())),
                fee: 500,
                seq_num: SequenceNumber(account(&original).unwrap().seq_num.0 + 1),
                operations: vec![Operation {
                    source_account: None,
                    body: OperationBody::SetOptions(Default::default()),
                }]
                .try_into()
                .unwrap(),
                ..Default::default()
            },
            signatures: VecM::default(),
        };
        let contents_hash = envelope_auth::envelope_hash(
            network(&world).unwrap(),
            &TransactionEnvelope::Tx(envelope.clone()),
        )
        .unwrap();
        envelope.signatures = vec![DecoratedSignature {
            hint: SignatureHint(key.verifying_key().to_bytes()[28..].try_into().unwrap()),
            signature: key
                .sign(&contents_hash)
                .to_bytes()
                .to_vec()
                .try_into()
                .unwrap(),
        }]
        .try_into()
        .unwrap();
        let input = || FeeInput {
            payer: payer.clone(),
            bid: 500,
            operations: 1,
            source_pays: true,
            envelope_contents_hash: contents_hash,
        };
        let snapshot = |world: &World| {
            let (meta, blobs) = export(world).unwrap();
            packet(meta, blobs)
        };
        let changed =
            transactions::charged_account(&original, -100, None, world.config.sequence).unwrap();
        let mut candidate = world.clone();
        candidate
            .entries
            .insert(ledger_key.clone(), (xdr(&changed).unwrap(), None));
        for corrupt_original in [false, true] {
            let mut observed = world.clone();
            let mut staged = candidate.clone();
            let target = if corrupt_original {
                &mut observed
            } else {
                &mut staged
            };
            target
                .entries
                .insert(ledger_key.clone(), (vec![0, 1, 2], None));
            let before = snapshot(&observed);
            let error = finish_fee(&mut observed, staged, &envelope, input(), 100)
                .err()
                .expect("malformed native metadata must fail");
            assert_eq!(error, read::<LedgerEntry>(&[0, 1, 2]).unwrap_err());
            assert_eq!(
                snapshot(&observed),
                before,
                "failed metadata never publishes the staged debit"
            );
        }
        let mut expected_world = world.clone();
        let expected = prepare_fee_v1(&mut expected_world, &envelope, 100).unwrap();
        let actual = finish_fee(&mut world, candidate, &envelope, input(), 100).unwrap();
        assert_eq!(snapshot(&world), snapshot(&expected_world));
        assert_eq!(actual.charged_fee(), 100);
        assert_eq!(actual.fee_changes(), expected.fee_changes());
        assert_eq!(actual.envelope_hash, expected.envelope_hash);
        let outcome = apply_charged_v1(&mut world, envelope.clone(), actual, None, true).unwrap();
        let expected_outcome =
            apply_charged_v1(&mut expected_world, envelope, expected, None, true).unwrap();
        assert!(matches!(
            outcome.result.result,
            TransactionResultResult::TxSuccess(_)
        ));
        assert_eq!(outcome.result, expected_outcome.result);
        assert_eq!(outcome.metadata, expected_outcome.metadata);
        assert_eq!(outcome.fee_changes, expected_outcome.fee_changes);
        assert_eq!(snapshot(&world), snapshot(&expected_world));
    }

    #[test]
    fn pre_operation_metadata_failure_never_publishes_sequence_or_signer_effects() {
        use ed25519_dalek::Signer as _;
        let key = fixture_signing::unit_key();
        let source = fixture_signing::account_id(&key);
        let snapshot = |world: &World| {
            let (meta, blobs) = export(world).unwrap();
            packet(meta, blobs)
        };
        for auth_failure in [false, true] {
            for emit_events in [false, true] {
                let mut opening = World::default();
                let mut entry = accounts::initialize(
                    source.clone(),
                    100_000_000,
                    opening.config.sequence,
                    None,
                )
                .unwrap();
                let sequence = account(&entry).unwrap().seq_num.0 + 1;
                opening.config.sequence += 1;
                let mut envelope = TransactionV1Envelope {
                    tx: Transaction {
                        source_account: MuxedAccount::Ed25519(Uint256(
                            key.verifying_key().to_bytes(),
                        )),
                        fee: 500,
                        seq_num: SequenceNumber(sequence),
                        operations: vec![Operation {
                            source_account: None,
                            body: OperationBody::SetOptions(Default::default()),
                        }]
                        .try_into()
                        .unwrap(),
                        ..Default::default()
                    },
                    signatures: VecM::default(),
                };
                let hash = envelope_auth::envelope_hash(
                    network(&opening).unwrap(),
                    &TransactionEnvelope::Tx(envelope.clone()),
                )
                .unwrap();
                let mut stored = account(&entry).unwrap().clone();
                // The matching signer contributes one of the two required weights.
                // The positive control also needs the master-key signature.
                stored.signers = vec![Signer {
                    key: SignerKey::PreAuthTx(Uint256(hash)),
                    weight: 1,
                }]
                .try_into()
                .unwrap();
                stored.num_sub_entries = 1;
                stored.thresholds = Thresholds([1, 2, 2, 2]);
                entry.data = LedgerEntryData::Account(stored);
                let ledger_key = account_key(&source).unwrap();
                opening
                    .entries
                    .insert(ledger_key.clone(), (xdr(&entry).unwrap(), None));
                if !auth_failure {
                    envelope.signatures = vec![DecoratedSignature {
                        hint: SignatureHint(
                            key.verifying_key().to_bytes()[28..].try_into().unwrap(),
                        ),
                        signature: key.sign(&hash).to_bytes().to_vec().try_into().unwrap(),
                    }]
                    .try_into()
                    .unwrap();
                }
                let original = xdr(&envelope).unwrap();
                let maximum_sequences = BTreeMap::from([(source.clone(), sequence)]);
                let staging = || {
                    let mut charged = opening.clone();
                    let fee = prepare_fee_v1(&mut charged, &envelope, 100).unwrap();
                    let staged =
                        prepare_application(&charged, envelope.clone(), fee, None).unwrap();
                    assert_eq!(
                        account(&load_account(&charged, &source).unwrap())
                            .unwrap()
                            .balance,
                        99_999_900
                    );
                    assert_eq!(
                        account(&load_account(&charged, &source).unwrap())
                            .unwrap()
                            .signers
                            .len(),
                        1
                    );
                    assert!(account(&load_account(&staged.retained, &source).unwrap())
                        .unwrap()
                        .signers
                        .is_empty());
                    assert_ne!(snapshot(&charged), snapshot(&staged.retained));
                    (charged, staged)
                };
                for corrupt_original in [false, true] {
                    let (mut charged, mut staged) = staging();
                    let target = if corrupt_original {
                        &mut charged
                    } else {
                        &mut staged.retained
                    };
                    target
                        .entries
                        .insert(ledger_key.clone(), (vec![0, 1, 2], None));
                    let before = snapshot(&charged);
                    let error =
                        finish_application(&mut charged, staged, emit_events, &maximum_sequences)
                            .err()
                            .expect("invalid staged ledger metadata must reject publication");
                    assert_eq!(error, read::<LedgerEntry>(&[0, 1, 2]).unwrap_err());
                    assert_eq!(snapshot(&charged), before);
                    assert_eq!(xdr(&envelope).unwrap(), original);
                }
                let (mut actual_world, staged) = staging();
                let actual =
                    finish_application(&mut actual_world, staged, emit_events, &maximum_sequences)
                        .unwrap();
                let mut expected_world = opening.clone();
                let fee = prepare_fee_v1(&mut expected_world, &envelope, 100).unwrap();
                let expected = apply_charged_with_set(
                    &mut expected_world,
                    envelope.clone(),
                    fee,
                    None,
                    emit_events,
                    &maximum_sequences,
                )
                .unwrap();
                assert!(actual.included);
                assert_eq!(actual.result, expected.result);
                assert_eq!(actual.metadata, expected.metadata);
                assert_eq!(actual.fee_changes, expected.fee_changes);
                assert_eq!(snapshot(&actual_world), snapshot(&expected_world));
                assert_eq!(actual.result.fee_charged, 100);
                if auth_failure {
                    assert!(matches!(
                        actual.result.result,
                        TransactionResultResult::TxBadAuth
                    ));
                } else {
                    assert!(matches!(
                        actual.result.result,
                        TransactionResultResult::TxSuccess(_)
                    ));
                    assert_eq!(
                        account(&load_account(&actual_world, &source).unwrap())
                            .unwrap()
                            .seq_num
                            .0,
                        sequence
                    );
                }
                assert!(account(&load_account(&actual_world, &source).unwrap())
                    .unwrap()
                    .signers
                    .is_empty());
            }
        }
    }

    #[test]
    fn supported_operation_boundary_retains_contradiction_and_index_guards() {
        let source = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([31; 32])));
        let destination = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([32; 32])));
        let mut world = World::default();
        let source_entry =
            accounts::initialize(source.clone(), 100_000_000, world.config.sequence, None).unwrap();
        world.entries.insert(
            account_key(&source).unwrap(),
            (xdr(&source_entry).unwrap(), None),
        );
        let sequence = SequenceNumber(account(&source_entry).unwrap().seq_num.0 + 1);
        let maximum_sequences = BTreeMap::from([(source.clone(), sequence.0)]);
        let context = |index| OperationContext {
            source: &source,
            sequence: &sequence,
            index,
            sponsor: None,
            maximum_sequences: &maximum_sequences,
        };
        let snapshot = |world: &World| {
            let (meta, blobs) = export(world).unwrap();
            packet(meta, blobs)
        };
        let mut sponsorships = Sponsorships::default();
        let before = snapshot(&world);
        let excluded = OperationBody::Payment(Default::default());
        assert!(default_result(&Operation {
            source_account: None,
            body: excluded.clone()
        })
        .unwrap_err()
        .contains("UNSUPPORTED_OPERATION"));
        let contradiction = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            // Only an internal caller can contradict the earlier allowlist.
            // Keep the production panic; a new operation must never silently pass.
            let _ = apply_supported_operation(
                &mut world,
                &source,
                &excluded,
                &mut sponsorships,
                context(0),
            );
        }));
        assert!(contradiction.is_err());
        assert_eq!(snapshot(&world), before);
        let error = apply_supported_operation(
            &mut world,
            &source,
            &OperationBody::SetTrustLineFlags(Default::default()),
            &mut sponsorships,
            context(usize::MAX),
        )
        .err()
        .expect("unrepresentable operation index");
        assert_eq!(error, "operation index overflow");
        assert_eq!(snapshot(&world), before);
        assert!(sponsorships.sponsors.is_empty());
        assert!(sponsorships.counts.is_empty());
        let created = apply_supported_operation(
            &mut world,
            &source,
            &OperationBody::CreateAccount(CreateAccountOp {
                destination: destination.clone(),
                starting_balance: 10_000_000,
            }),
            &mut sponsorships,
            context(0),
        )
        .unwrap();
        assert_eq!(
            created.result,
            OperationResult::OpInner(OperationResultTr::CreateAccount(
                CreateAccountResult::Success,
            ))
        );
        assert!(created.events.is_empty());
        assert!(created.touched.is_empty());
        assert_eq!(
            account(&load_account(&world, &source).unwrap())
                .unwrap()
                .balance,
            90_000_000
        );
        assert_eq!(
            account(&load_account(&world, &destination).unwrap())
                .unwrap()
                .balance,
            10_000_000
        );
    }
}
