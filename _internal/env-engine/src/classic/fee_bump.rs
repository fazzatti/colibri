//! Pure Classic/Soroban-inner fee-bump validation, pinned Core a9d72b0 P28/P29.
//! FeeBumpTransactionFrame / MutableTransactionResult. Copyright SDF and
//! contributors, Apache-2.0. No application, public bypass or fee debit here.
use super::*;

/// Pure original outer/inner proof domains, independent of current fee/clock admission.
pub(super) fn proof(world: &World, envelope: &FeeBumpTransactionEnvelope) -> R<bool> {
    let source = accounts::from_muxed(&envelope.tx.fee_source);
    if !world.entries.contains_key(&account_key(&source)?) {
        return Ok(false);
    }
    if world.config.envelope_auth == EnvelopeAuthPolicy::Bypass {
        let FeeBumpTransactionInnerTx::Tx(inner) = &envelope.tx.inner_tx;
        return transaction::proof(world, inner);
    }
    let native = load_account(world, &source)?;
    let network = world
        .config
        .network
        .as_slice()
        .try_into()
        .map_err(|_| "invalid signature network id")?;
    let hash =
        envelope_auth::envelope_hash(network, &TransactionEnvelope::TxFeeBump(envelope.clone()))?;
    let mut checker = envelope_auth::SignatureChecker::new(hash, &envelope.signatures);
    let FeeBumpTransactionInnerTx::Tx(inner) = &envelope.tx.inner_tx;
    Ok(
        checker.check_account(account(&native)?, envelope_auth::Threshold::Low)
            && checker.all_signatures_used()
            && transaction::proof(world, inner)?,
    )
}

fn outer_error(code: TransactionResultResult, nominal_fee: i64) -> TransactionResult {
    TransactionResult {
        fee_charged: nominal_fee,
        result: code,
        ext: TransactionResultExt::V0,
    }
}
pub(super) fn nested(
    network: [u8; 32],
    inner: &TransactionV1Envelope,
    result: TransactionResult,
    fee: i64,
) -> R<TransactionResult> {
    let success = matches!(result.result, TransactionResultResult::TxSuccess(_));
    let pair = InnerTransactionResultPair {
        transaction_hash: Hash(envelope_auth::envelope_hash(
            network,
            &TransactionEnvelope::Tx(inner.clone()),
        )?),
        result: InnerTransactionResult {
            fee_charged: 0,
            result: read(&xdr(&result.result)?)?,
            ext: InnerTransactionResultExt::V0,
        },
    };
    Ok(outer_error(
        if success {
            TransactionResultResult::TxFeeBumpInnerSuccess(pair)
        } else {
            TransactionResultResult::TxFeeBumpInnerFailed(pair)
        },
        fee,
    ))
}
/// Initial native queue fee precheck, then direct parent/inner validation.
/// Complete pending lifecycle and selection are separate authorities.
pub(super) fn validate_for_queue(
    world: &World,
    envelope: &FeeBumpTransactionEnvelope,
    clock: &transaction::LedgerContext,
    local_time: Option<u64>,
) -> R<TransactionResult> {
    let wire = TransactionEnvelope::TxFeeBump(envelope.clone());
    operation_support::envelope(&wire)?;
    if let Some(error) = transaction_set::incoming_fee_error(&wire)? {
        return Ok(error);
    }
    validate(world, envelope, clock, local_time)
}
pub(super) fn validate(
    world: &World,
    envelope: &FeeBumpTransactionEnvelope,
    clock: &transaction::LedgerContext,
    local_time: Option<u64>,
) -> R<TransactionResult> {
    let wire = TransactionEnvelope::TxFeeBump(envelope.clone());
    operation_support::envelope(&wire)?;
    let Some(fees) = transaction_fees::envelope_fees(&wire)? else {
        return Ok(outer_error(TransactionResultResult::TxMalformed, 0));
    };
    let FeeBumpTransactionInnerTx::Tx(inner) = &envelope.tx.inner_tx;
    let count = inner
        .tx
        .operations
        .len()
        .checked_add(1)
        .ok_or("fee-bump operation count overflow")?;
    let required =
        (i128::from(world.config.base_fee) * count as i128).min(i128::from(i64::MAX)) as i64;
    let nominal = fees.resource.saturating_add(required);
    if fees.inclusion() < required {
        return Ok(outer_error(
            TransactionResultResult::TxInsufficientFee,
            nominal,
        ));
    }
    let inner_required =
        i128::from(world.config.base_fee) * inner.tx.operations.len().max(1) as i128;
    // P23+ permits a Soroban inner inclusion deficit. Compare native inclusion
    // rates only when the inner inclusion bid is nonnegative; resource fee is
    // not part of that rate. Core's ratio-failure quote is the needed inclusion
    // amount itself, without adding its resource allowance.
    if fees.inner_inclusion >= 0 {
        let proportional = i128::from(fees.inner_inclusion) * i128::from(required);
        if i128::from(fees.inclusion()) * inner_required < proportional {
            let needed = ((proportional + inner_required - 1) / inner_required)
                .min(i128::from(i64::MAX)) as i64;
            return Ok(outer_error(
                TransactionResultResult::TxInsufficientFee,
                needed,
            ));
        }
    }
    let fee_source = accounts::from_muxed(&envelope.tx.fee_source);
    if !world.entries.contains_key(&account_key(&fee_source)?) {
        return Ok(outer_error(TransactionResultResult::TxNoAccount, nominal));
    }
    let native = load_account(world, &fee_source)?;
    let network = world
        .config
        .network
        .as_slice()
        .try_into()
        .map_err(|_| "invalid signature network id")?;
    let hash = envelope_auth::envelope_hash(network, &wire)?;
    let mut checker = envelope_auth::SignatureChecker::new(hash, &envelope.signatures);
    if world.config.envelope_auth == EnvelopeAuthPolicy::Enforce
        && !checker.check_account(account(&native)?, envelope_auth::Threshold::Low)
    {
        return Ok(outer_error(TransactionResultResult::TxBadAuth, nominal));
    }
    if accounting::available_balance(&native, info(&world.config)?.base_reserve)? < fees.full {
        return Ok(outer_error(
            TransactionResultResult::TxInsufficientBalance,
            nominal,
        ));
    }
    if network::fee_source_blocked(world, envelope)? {
        return Ok(outer_error(
            TransactionResultResult::TxFrozenKeyAccessed,
            nominal,
        ));
    }
    if world.config.envelope_auth == EnvelopeAuthPolicy::Enforce && !checker.all_signatures_used() {
        return Ok(outer_error(
            TransactionResultResult::TxBadAuthExtra,
            nominal,
        ));
    }
    let inner_result = if fees.soroban {
        transaction::validate_soroban_fee_bump_inner(world, envelope, clock, local_time)?
    } else {
        transaction::validate_fee_bump_inner(world, envelope, clock, local_time)?
    };
    nested(network, inner, inner_result, nominal)
}

/// One selected native wrapper's actual fee-processing ownership. No adapter
/// can manufacture or serialize this value or alter its signed envelope.
pub(super) struct FeePhase {
    wire_hash: [u8; 32],
    charged: i64,
    inner: transaction::FeePhase,
}
impl FeePhase {
    pub(super) fn charged_fee(&self) -> i64 {
        self.charged
    }
    pub(super) fn fee_changes(&self) -> &LedgerEntryChanges {
        self.inner.fee_changes()
    }
}
pub(super) fn prepare_fee(
    world: &mut World,
    envelope: &FeeBumpTransactionEnvelope,
    base_fee: i64,
) -> R<FeePhase> {
    let wire_hash = Sha256::digest(xdr(&TransactionEnvelope::TxFeeBump(envelope.clone()))?).into();
    let inner = transaction::prepare_fee_bump_inner(world, envelope, base_fee)?;
    let charged = inner.charged_fee();
    Ok(FeePhase {
        wire_hash,
        charged,
        inner,
    })
}
pub(super) fn apply_charged(
    world: &mut World,
    envelope: FeeBumpTransactionEnvelope,
    phase: FeePhase,
    local_time: Option<u64>,
    emit_events: bool,
    maximum_sequences: &BTreeMap<AccountId, i64>,
) -> R<transaction::Outcome> {
    let original: [u8; 32] =
        Sha256::digest(xdr(&TransactionEnvelope::TxFeeBump(envelope.clone()))?).into();
    if original != phase.wire_hash {
        return Err("fee-bump fee phase does not match original signed wrapper".into());
    }
    let network = world
        .config
        .network
        .as_slice()
        .try_into()
        .map_err(|_| "invalid signature network id")?;
    let mut candidate = world.clone();
    let before_inner = preapply_outer(&mut candidate, &envelope)?;
    let FeeBumpTransactionInnerTx::Tx(inner) = envelope.tx.inner_tx;
    let mut outcome = transaction::apply_charged_with_set(
        &mut candidate,
        inner.clone(),
        phase.inner,
        local_time,
        emit_events,
        maximum_sequences,
    )?;
    outcome.result = nested(network, &inner, outcome.result, phase.charged)?;
    prepend_inner_metadata(&mut outcome.metadata, before_inner)?;
    *world = candidate;
    Ok(outcome)
}

// Preserve the metadata invariant even if an inner executor regresses.
fn prepend_inner_metadata(
    metadata: &mut Option<TransactionMeta>,
    before_inner: LedgerEntryChanges,
) -> R<()> {
    let Some(TransactionMeta::V4(meta)) = metadata else {
        return Err("missing fee-bump inner native metadata".into());
    };
    meta.tx_changes_before = LedgerEntryChanges(
        before_inner
            .0
            .iter()
            .cloned()
            .chain(meta.tx_changes_before.0.iter().cloned())
            .collect::<Vec<_>>()
            .try_into()
            .map_err(|_| "fee-bump pre-application changes capacity")?,
    );
    Ok(())
}

/// Shared outer-domain phase for selected Classic and Soroban wrappers. The
/// original wrapper owns this hash; current outer proofs are not revalidated.
pub(super) fn preapply_outer(
    world: &mut World,
    envelope: &FeeBumpTransactionEnvelope,
) -> R<LedgerEntryChanges> {
    let outer_hash = envelope_auth::envelope_hash(
        world
            .config
            .network
            .as_slice()
            .try_into()
            .map_err(|_| "invalid signature network id")?,
        &TransactionEnvelope::TxFeeBump(envelope.clone()),
    )?;
    let payer = accounts::from_muxed(&envelope.tx.fee_source);
    let mut candidate = world.clone();
    let mut touched = std::collections::BTreeSet::new();
    // Core removes the matching outer preauth signer before inner pre-apply.
    // It does not revalidate outer authorization after another body changed it.
    if candidate.entries.contains_key(&account_key(&payer)?) {
        // The native mutable load is metadata even when findSignerByKey misses.
        // Fee processing already stamped this entry; preserve State/Updated
        // here rather than discarding an identical final value as a no-op.
        touched.insert(account_key(&payer)?);
        signers::remove(
            &mut candidate,
            &payer,
            &SignerKey::PreAuthTx(Uint256(outer_hash)),
        )?;
    }
    touched.extend(metadata::changed_keys(world, &candidate));
    let before_inner = metadata::changes(world, &candidate, touched)?;
    *world = candidate;
    Ok(before_inner)
}

/// Stable one-wrapper convenience; selected batches must validate their actual
/// earlier ledger context and consume owned fee phases without rechecking outer
/// authorization. No raw bridge dispatch exposes either private entrypoint.
pub(super) fn apply_with_events(
    world: &mut World,
    envelope: FeeBumpTransactionEnvelope,
    local_time: Option<u64>,
    emit_events: bool,
) -> R<transaction::Outcome> {
    let result = validate(
        world,
        &envelope,
        &transaction::LedgerContext::application(world)?,
        local_time,
    )?;
    if !matches!(
        result.result,
        TransactionResultResult::TxFeeBumpInnerSuccess(_)
    ) {
        return Ok(transaction::Outcome {
            included: false,
            result,
            metadata: None,
            fee_changes: LedgerEntryChanges(VecM::default()),
        });
    }
    let FeeBumpTransactionInnerTx::Tx(inner) = &envelope.tx.inner_tx;
    let maximum_sequences = BTreeMap::from([(
        accounts::from_muxed(&inner.tx.source_account),
        inner.tx.seq_num.0,
    )]);
    let mut candidate = world.clone();
    let fee = prepare_fee(&mut candidate, &envelope, i64::from(world.config.base_fee))?;
    let result = apply_charged(
        &mut candidate,
        envelope,
        fee,
        local_time,
        emit_events,
        &maximum_sequences,
    )?;
    *world = candidate;
    Ok(result)
}

#[cfg(test)]
mod inner_metadata_guard_tests {
    use super::*;
    #[test]
    fn inner_metadata_guard_requires_v4_and_preserves_outer_before_inner_changes() {
        let id = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([18; 32])));
        let entry = accounts::initialize(id, 100, 100, None).unwrap();
        let before = LedgerEntryChanges(
            vec![LedgerEntryChange::State(entry.clone())]
                .try_into()
                .unwrap(),
        );
        let inner = LedgerEntryChanges(vec![LedgerEntryChange::Updated(entry)].try_into().unwrap());
        for mut value in [None, Some(TransactionMeta::V0(VecM::default()))] {
            let saved = value.clone();
            assert_eq!(
                prepend_inner_metadata(&mut value, before.clone()).unwrap_err(),
                "missing fee-bump inner native metadata"
            );
            assert_eq!(value, saved);
        }
        let mut value = Some(TransactionMeta::V4(TransactionMetaV4 {
            tx_changes_before: inner.clone(),
            ..Default::default()
        }));
        prepend_inner_metadata(&mut value, before.clone()).unwrap();
        let expected: Vec<_> = before.0.iter().chain(inner.0.iter()).cloned().collect();
        assert_eq!(
            value,
            Some(TransactionMeta::V4(TransactionMetaV4 {
                tx_changes_before: LedgerEntryChanges(expected.try_into().unwrap()),
                ..Default::default()
            }))
        );
    }
}
