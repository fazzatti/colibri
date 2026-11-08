// Copyright Stellar Development Foundation and contributors; Apache-2.0.
//! Pure ordinary Soroban admission from Core a9d72b0 TransactionFrame /
//! OperationFrame / InvokeHostFunctionOpFrame. Not an application grant or
//! public replacement for the old bounded transaction path.
use super::*;
use soroban_env_host::fees::compute_transaction_resource_fee;
mod preapply;
pub(crate) use preapply::{prepare as preapply_soroban, Prepared as SorobanPreapply};

fn result(code: TransactionResultResult, fee: i64) -> TransactionResult {
    TransactionResult {
        fee_charged: fee,
        result: code,
        ext: TransactionResultExt::V0,
    }
}

fn initial(operation: &Operation) -> R<OperationResult> {
    Ok(OperationResult::OpInner(match &operation.body {
        OperationBody::InvokeHostFunction(_) => {
            OperationResultTr::InvokeHostFunction(InvokeHostFunctionResult::Success(Hash([0; 32])))
        }
        OperationBody::ExtendFootprintTtl(_) => {
            OperationResultTr::ExtendFootprintTtl(ExtendFootprintTtlResult::Success)
        }
        OperationBody::RestoreFootprint(_) => {
            OperationResultTr::RestoreFootprint(RestoreFootprintResult::Success)
        }
        _ => return Err("private Soroban admission requires a Soroban first operation".into()),
    }))
}

/// Complete explicit captured inputs are required in this candidate. Bundled
/// clean Mainnet/Testnet defaults remain task1118; synthetic cost/limit fallback
/// cannot qualify strict native admission. No mutation occurs on missing input.
fn configuration(world: &World) -> R<NetworkConfig> {
    let settings = world
        .captured
        .as_ref()
        .ok_or("MISSING_NATIVE_RESOURCE_CONFIGURATION")?;
    for id in [
        ConfigSettingId::ContractMaxSizeBytes,
        ConfigSettingId::ContractComputeV0,
        ConfigSettingId::ContractLedgerCostV0,
        ConfigSettingId::ContractLedgerCostExtV0,
        ConfigSettingId::ContractHistoricalDataV0,
        ConfigSettingId::ContractEventsV0,
        ConfigSettingId::ContractBandwidthV0,
        ConfigSettingId::StateArchival,
        ConfigSettingId::ContractCostParamsCpuInstructions,
        ConfigSettingId::ContractCostParamsMemoryBytes,
        ConfigSettingId::LiveSorobanStateSizeWindow,
        ConfigSettingId::ContractDataKeySizeBytes,
        ConfigSettingId::ContractDataEntrySizeBytes,
    ] {
        if !settings.settings.contains_key(&id) {
            return Err(format!("MISSING_NATIVE_RESOURCE_CONFIGURATION: {id:?}"));
        }
    }
    network_config(world)
}
pub(in crate::classic) fn queue_configuration(world: &World) -> R<()> {
    configuration(world)?;
    transaction_set::soroban_pool_limits(world)?;
    Ok(())
}
/// Core checks only declared resources at an occupied source, before its
/// ordinary source-slot refusal and replacement fee/signature checks.
pub(in crate::classic) fn queue_resources(
    world: &World,
    envelope: &TransactionEnvelope,
) -> R<bool> {
    let cfg = configuration(world)?;
    let inner = match envelope {
        TransactionEnvelope::Tx(inner) => inner,
        TransactionEnvelope::TxFeeBump(wrapper) => {
            return transactions::valid_fee_bump_resources(
                world,
                wrapper,
                &cfg,
                u32::try_from(
                    xdr(&TransactionEnvelope::Tx(match &wrapper.tx.inner_tx {
                        FeeBumpTransactionInnerTx::Tx(inner) => inner.clone(),
                    }))?
                    .len(),
                )
                .map_err(|_| "Soroban inner resource size overflow")?,
            );
        }
        TransactionEnvelope::TxV0(_) => {
            return Err("Soroban resource check requires canonical input".into())
        }
    };
    let TransactionExt::V1(data) = &inner.tx.ext else {
        return Ok(false);
    };
    transactions::valid_resources(
        world,
        &inner.tx,
        data,
        &cfg,
        u32::try_from(xdr(envelope)?.len()).map_err(|_| "Soroban resource size overflow")?,
    )
}

fn shape(
    world: &World,
    envelope: &TransactionV1Envelope,
    data: &SorobanTransactionData,
    size: u32,
    wrapper: Option<&FeeBumpTransactionEnvelope>,
) -> R<(Option<TransactionResultResult>, Option<NetworkConfig>)> {
    let tx = &envelope.tx;
    if tx.operations.len() != 1 {
        return Ok((Some(TransactionResultResult::TxMalformed), None));
    }
    let operation = &tx.operations[0];
    if matches!(operation.body, OperationBody::InvokeHostFunction(_))
        && (!matches!(tx.memo, Memo::None)
            || matches!(tx.source_account, MuxedAccount::MuxedEd25519(_))
            || matches!(
                operation.source_account,
                Some(MuxedAccount::MuxedEd25519(_))
            ))
    {
        return Ok((Some(TransactionResultResult::TxSorobanInvalid), None));
    }
    // These format errors do not depend on resource settings. An otherwise
    // supported transaction still requires the complete captured configuration;
    // no synthetic fallback can turn missing resource authority into acceptance.
    let cfg = configuration(world)?;
    let error = resource_shape(world, envelope, data, &cfg, size, wrapper)?;
    Ok((error, Some(cfg)))
}

fn resource_shape(
    world: &World,
    envelope: &TransactionV1Envelope,
    data: &SorobanTransactionData,
    cfg: &NetworkConfig,
    size: u32,
    wrapper: Option<&FeeBumpTransactionEnvelope>,
) -> R<Option<TransactionResultResult>> {
    let tx = &envelope.tx;
    let operation = &tx.operations[0];
    let valid = if let Some(wrapper) = wrapper {
        transactions::valid_fee_bump_resources(world, wrapper, cfg, size)?
    } else {
        transactions::valid_resources(world, tx, data, cfg, size)?
    };
    if !valid {
        return Ok(Some(TransactionResultResult::TxSorobanInvalid));
    }
    let (non_refundable, refundable) = compute_transaction_resource_fee(
        &transactions::fee_resources(operation, data, size, 0),
        &cfg.fee_configuration,
    );
    if non_refundable
        .checked_add(refundable)
        .is_none_or(|fee| data.resource_fee < fee)
    {
        return Ok(Some(TransactionResultResult::TxSorobanInvalid));
    }
    Ok(None)
}
fn operation_shape(
    world: &World,
    operation: &Operation,
    data: &SorobanTransactionData,
    cfg: &NetworkConfig,
) -> R<Option<OperationResult>> {
    if transactions::oversized_upload(world, operation)? {
        // Core leaves its default success arm untouched on this check failure.
        // Outer txFAILED remains authoritative; no host operation is executed.
        return initial(operation).map(Some);
    }
    Ok(transactions::malformed_operation(
        operation,
        data,
        cfg.max_entry_ttl,
    ))
}

/// Initial queue fee phase only, followed by the same direct validator. Full
/// queue identity/replacement/commitment/eviction/ban behavior remains separate.
pub(in crate::classic) fn validate_for_queue(
    world: &World,
    envelope: &TransactionV1Envelope,
    clock: &LedgerContext,
    local_time: Option<u64>,
) -> R<TransactionResult> {
    operation_support::envelope(&TransactionEnvelope::Tx(envelope.clone()))?;
    if let Some(error) =
        transaction_set::incoming_fee_error(&TransactionEnvelope::Tx(envelope.clone()))?
    {
        return Ok(error);
    }
    validate(world, envelope, clock, local_time)
}

/// Original signed ordinary-v1 envelope; shared native LOW/operation thresholds,
/// extra proofs, V2/sequence/age/gap, liabilities/reserves and unused-signature
/// decisions. It neither reserves fees nor consumes sequence/one-time signers.
pub(in crate::classic) fn validate(
    world: &World,
    envelope: &TransactionV1Envelope,
    clock: &LedgerContext,
    local_time: Option<u64>,
) -> R<TransactionResult> {
    validate_inner(world, envelope, None, clock, local_time)
}
/// Core derives its inner fee/resource policy from this actual container. Full
/// original outer proofs remain the fee-bump parent's separate responsibility.
pub(in crate::classic) fn validate_wrapped_inner(
    world: &World,
    wrapper: &FeeBumpTransactionEnvelope,
    clock: &LedgerContext,
    local_time: Option<u64>,
) -> R<TransactionResult> {
    let FeeBumpTransactionInnerTx::Tx(inner) = &wrapper.tx.inner_tx;
    validate_inner(world, inner, Some(wrapper), clock, local_time)
}
/// Admission and selected-set preapply share the original inner signing domain.
/// Keep bounded serialization here so its failures can be checked independently
/// of earlier size validation, without introducing alternate signature rules.
fn signature_context<'a>(
    world: &World,
    envelope: &'a TransactionV1Envelope,
) -> R<([u8; 32], envelope_auth::SignatureChecker<'a>)> {
    let hash =
        envelope_auth::envelope_hash(network(world)?, &TransactionEnvelope::Tx(envelope.clone()))?;
    Ok((
        hash,
        envelope_auth::SignatureChecker::new(hash, &envelope.signatures),
    ))
}

fn validate_inner(
    world: &World,
    envelope: &TransactionV1Envelope,
    wrapper: Option<&FeeBumpTransactionEnvelope>,
    clock: &LedgerContext,
    local_time: Option<u64>,
) -> R<TransactionResult> {
    operation_support::envelope(&TransactionEnvelope::Tx(envelope.clone()))?;
    let tx = &envelope.tx;
    let Some(first) = tx.operations.first() else {
        return Ok(result(
            TransactionResultResult::TxMissingOperation,
            i64::from(world.config.base_fee),
        ));
    };
    initial(first)?;
    let TransactionExt::V1(data) = &tx.ext else {
        return Ok(result(TransactionResultResult::TxMalformed, 0));
    };
    if !(0..=(1i64 << 50)).contains(&data.resource_fee) {
        return Ok(result(TransactionResultResult::TxMalformed, 0));
    }
    let size = u32::try_from(xdr(&TransactionEnvelope::Tx(envelope.clone()))?.len())
        .map_err(|_| "native envelope size overflow")?;
    // Native FeeBumpTransactionFrame delegates resource checking/fee byte size
    // to this actual signed inner envelope (not the outer wire byte length).
    let (format_error, cfg) = shape(world, envelope, data, size, wrapper)?;
    let nominal = if wrapper.is_some() {
        0
    } else {
        data.resource_fee + i64::from(world.config.base_fee) * tx.operations.len().max(1) as i64
    };
    // A resource allowance above full fee is a protocol result, not an invalid
    // helper argument. Preserve that decision before fee/sequence/proof checks.
    let fee = transaction_fees::Inclusion {
        bid: i64::from(tx.fee) - data.resource_fee,
        required: i64::from(world.config.base_fee) * tx.operations.len().max(1) as i64,
        charged: 0,
    };
    let (hash, mut checker) = signature_context(world, envelope)?;
    let freeze_hash = freeze_hash(world, hash, wrapper)?;
    let common = validation::common_with_format(
        world,
        envelope,
        clock,
        false,
        wrapper.is_none(),
        local_time,
        &fee,
        &mut checker,
        format_error,
        freeze_hash,
    )?;
    if let Some(error) = common.error {
        return Ok(result(error, nominal));
    }
    let mut results = vec![initial(first)?];
    // Source/operation proof checks precede each operation's shape checks.
    if !validation::operations(world, envelope, &mut checker, &mut results, false)? {
        return Ok(result(
            TransactionResultResult::TxFailed(
                results
                    .try_into()
                    .map_err(|_| "operation results capacity")?,
            ),
            nominal,
        ));
    }
    let cfg = cfg
        .as_ref()
        .ok_or("missing accepted native resource configuration")?;
    if let Some(error) = operation_shape(world, first, data, cfg)? {
        return Ok(result(
            TransactionResultResult::TxFailed(
                vec![error]
                    .try_into()
                    .map_err(|_| "operation results capacity")?,
            ),
            nominal,
        ));
    }
    if world.config.envelope_auth == EnvelopeAuthPolicy::Enforce && !checker.all_signatures_used() {
        return Ok(result(TransactionResultResult::TxBadAuthExtra, nominal));
    }
    Ok(result(
        TransactionResultResult::TxSuccess(
            results
                .try_into()
                .map_err(|_| "operation results capacity")?,
        ),
        nominal,
    ))
}

#[cfg(test)]
mod signature_context_tests {
    use super::*;
    use ed25519_dalek::{Signer as _, SigningKey};

    #[test]
    fn original_inner_proof_domain_and_real_encoding_failures_are_preserved() {
        let mut world = World::default();
        let key = SigningKey::from_bytes(&[83; 32]);
        let id = fixture_signing::account_id(&key);
        let entry = accounts::initialize(id, 100_000_000, world.config.sequence, None).unwrap();
        let mut authority = account(&entry).unwrap().clone();
        authority.thresholds = Thresholds([1, 1, 1, 1]);
        let mut inner = TransactionV1Envelope {
            tx: Transaction {
                source_account: MuxedAccount::Ed25519(Uint256(key.verifying_key().to_bytes())),
                fee: 1_000_100,
                seq_num: SequenceNumber((100i64 << 32) + 1),
                operations: vec![Operation {
                    source_account: None,
                    body: OperationBody::RestoreFootprint(RestoreFootprintOp {
                        ext: ExtensionPoint::V0,
                    }),
                }]
                .try_into()
                .unwrap(),
                ext: TransactionExt::V1(SorobanTransactionData::default()),
                ..Default::default()
            },
            signatures: VecM::default(),
        };
        let expected = envelope_auth::envelope_hash(
            network(&world).unwrap(),
            &TransactionEnvelope::Tx(inner.clone()),
        )
        .unwrap();
        inner.signatures = vec![DecoratedSignature {
            hint: SignatureHint(key.verifying_key().to_bytes()[28..].try_into().unwrap()),
            signature: key.sign(&expected).to_bytes().to_vec().try_into().unwrap(),
        }]
        .try_into()
        .unwrap();
        let original = xdr(&inner).unwrap();
        let before = export(&world).unwrap();
        let (hash, mut checker) = signature_context(&world, &inner).unwrap();
        assert_eq!(hash, expected);
        assert!(checker.check_account(&authority, envelope_auth::Threshold::Low));
        assert!(checker.all_signatures_used());
        assert_eq!(xdr(&inner).unwrap(), original);
        assert_eq!(export(&world).unwrap(), before);

        // The same proof cannot authorize a different network or transaction.
        world.config.network[0] ^= 1;
        let (hash, mut checker) = signature_context(&world, &inner).unwrap();
        assert_ne!(hash, expected);
        assert!(!checker.check_account(&authority, envelope_auth::Threshold::Low));
        world.config.network[0] ^= 1;
        let mut changed = inner.clone();
        changed.tx.fee += 1;
        let (hash, mut checker) = signature_context(&world, &changed).unwrap();
        assert_ne!(hash, expected);
        assert!(!checker.check_account(&authority, envelope_auth::Threshold::Low));

        world.config.network.pop();
        let malformed_network = export(&world).unwrap();
        assert_eq!(
            signature_context(&world, &inner).err().unwrap(),
            "invalid signature network id"
        );
        assert_eq!(export(&world).unwrap(), malformed_network);
        // Restore the exact network rather than relying on its final byte.
        world.config.network = World::default().config.network;

        // A real XDR depth error at this private boundary, not an injected
        // failure or a relaxed encoder limit. Public admission rejects it earlier.
        let mut nested = ScVal::Void;
        for _ in 0..256 {
            nested = ScVal::Vec(Some(ScVec(vec![nested].try_into().unwrap())));
        }
        changed = inner.clone();
        changed.tx.operations = vec![Operation {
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
            signature_context(&world, &changed).err().unwrap(),
            soroban_env_host::xdr::Error::DepthLimitExceeded.to_string()
        );
        assert_eq!(export(&world).unwrap(), before);
        assert_eq!(xdr(&inner).unwrap(), original);
        let (_, mut checker) = signature_context(&world, &inner).unwrap();
        assert!(checker.check_account(&authority, envelope_auth::Threshold::Low));
        assert!(checker.all_signatures_used());
    }
}
