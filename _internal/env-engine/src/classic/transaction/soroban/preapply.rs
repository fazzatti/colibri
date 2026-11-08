//! Core a9d72b0 commonPreApply/processSignatures/preParallelApply.
//! Copyright Stellar Development Foundation/contributors; Apache-2.0.
//! Selected fees are already collected. This phase rechecks current state,
//! consumes sequence/one-time signers and records failures without running bodies.
use super::*;

pub(crate) struct Prepared {
    pub(crate) envelope: TransactionEnvelope,
    /// Inner result before host execution. Failure still retains preapply effects.
    pub(crate) result: TransactionResultResult,
    pub(crate) changes: LedgerEntryChanges,
    pub(crate) non_refundable: i64,
    pub(crate) inner_size: u32,
    /// Distinct operation account before this transaction consumes its signer.
    pub(crate) operation_context: Option<Option<Vec<u8>>>,
}

pub(crate) fn prepare(
    world: &mut World,
    envelope: &TransactionEnvelope,
    local_time: Option<u64>,
) -> R<Prepared> {
    let staged = stage_preapply(world, envelope, local_time)?;
    finish_preapply(world, staged)
}

/// Preapply effects remain owned until their metadata and operation checks are
/// complete. A decoding failure must not consume sequence or one-time signers.
struct Staged<'a> {
    envelope: &'a TransactionEnvelope,
    inner: &'a TransactionV1Envelope,
    first: &'a Operation,
    data: &'a SorobanTransactionData,
    cfg: NetworkConfig,
    candidate: World,
    before_inner: World,
    outer_changes: LedgerEntryChanges,
    results: Vec<OperationResult>,
    early_error: Option<TransactionResultResult>,
    non_refundable: i64,
    inner_size: u32,
    operation_context: Option<Option<Vec<u8>>>,
}

fn stage_preapply<'a>(
    world: &World,
    envelope: &'a TransactionEnvelope,
    local_time: Option<u64>,
) -> R<Staged<'a>> {
    operation_support::envelope(envelope)?;
    let (inner, wrapper) = match envelope {
        TransactionEnvelope::Tx(inner) => (inner, None),
        TransactionEnvelope::TxFeeBump(wrapper) => {
            let FeeBumpTransactionInnerTx::Tx(inner) = &wrapper.tx.inner_tx;
            (inner, Some(wrapper))
        }
        TransactionEnvelope::TxV0(_) => {
            return Err("selected Soroban preapply requires canonical ingress".into());
        }
    };
    let tx = &inner.tx;
    let first = tx
        .operations
        .first()
        .ok_or("missing selected Soroban operation")?;
    initial(first)?;
    let TransactionExt::V1(data) = &tx.ext else {
        return Err("missing selected Soroban resources".into());
    };
    if !(0..=(1i64 << 50)).contains(&data.resource_fee) {
        return Err("invalid selected Soroban resource allowance".into());
    }
    let inner_size = u32::try_from(xdr(&TransactionEnvelope::Tx(inner.clone()))?.len())
        .map_err(|_| "native envelope size overflow")?;
    let mut candidate = world.clone();
    let outer_changes = if let Some(wrapper) = wrapper {
        fee_bump::preapply_outer(&mut candidate, wrapper)?
    } else {
        LedgerEntryChanges(VecM::default())
    };
    let cfg = configuration(&candidate)?;
    let (non_refundable, _) = compute_transaction_resource_fee(
        &transactions::fee_resources(first, data, inner_size, 0),
        &cfg.fee_configuration,
    );
    // Core initializes the refund tracker even when apply validation later fails.
    let (format_error, _) = shape(&candidate, inner, data, inner_size, wrapper)?;
    let (hash, mut checker) = signature_context(&candidate, inner)?;
    let fee = transaction_fees::Inclusion {
        bid: i64::from(tx.fee) - data.resource_fee,
        required: i64::from(candidate.config.base_fee) * tx.operations.len().max(1) as i64,
        charged: 0,
    };
    let common = validation::common_with_format(
        &candidate,
        inner,
        &LedgerContext::application(&candidate)?,
        true,
        wrapper.is_none(),
        local_time,
        &fee,
        &mut checker,
        format_error,
        freeze_hash(&candidate, hash, wrapper)?,
    )?;
    let before_inner = candidate.clone();
    let source = accounts::from_muxed(&tx.source_account);
    let actor = transactions::effective_operation_source(tx);
    let operation_context = if actor != source {
        Some(
            candidate
                .entries
                .get(&account_key(&actor)?)
                .map(|(entry, _)| entry.clone()),
        )
    } else {
        None
    };
    if common.update_sequence {
        let original = load_account(&candidate, &source)?;
        let changed = transactions::charged_account(
            &original,
            0,
            Some((tx.seq_num.0, decimal_u64(&candidate.config.timestamp)?)),
            candidate.config.sequence,
        )?;
        candidate
            .entries
            .insert(account_key(&source)?, (xdr(&changed)?, None));
    }
    let mut results = vec![initial(first)?];
    let mut early_error = common.error;
    if early_error.is_none()
        && !validation::operations(&candidate, inner, &mut checker, &mut results, true)?
    {
        early_error = Some(TransactionResultResult::TxFailed(
            results
                .clone()
                .try_into()
                .map_err(|_| "operation results capacity")?,
        ));
    }
    let identities = std::iter::once(source.clone())
        .chain(tx.operations.iter().map(|operation| {
            operation
                .source_account
                .as_ref()
                .map(accounts::from_muxed)
                .unwrap_or_else(|| source.clone())
        }))
        .collect();
    // P13+ removes matching signers even when common validation failed before
    // the sequence-update boundary. Failed bodies must not restore these effects.
    remove_one_time(&mut candidate, &identities, hash)?;
    if early_error.is_none()
        && candidate.config.envelope_auth == EnvelopeAuthPolicy::Enforce
        && !checker.all_signatures_used()
    {
        early_error = Some(TransactionResultResult::TxBadAuthExtra);
    }
    Ok(Staged {
        envelope,
        inner,
        first,
        data,
        cfg,
        candidate,
        before_inner,
        outer_changes,
        results,
        early_error,
        non_refundable,
        inner_size,
        operation_context,
    })
}

fn finish_preapply(world: &mut World, staged: Staged<'_>) -> R<Prepared> {
    let Staged {
        envelope,
        inner,
        first,
        data,
        cfg,
        candidate,
        before_inner,
        outer_changes,
        results,
        mut early_error,
        non_refundable,
        inner_size,
        operation_context,
    } = staged;
    let tx = &inner.tx;
    let inner_changes = metadata::changes(
        &before_inner,
        &candidate,
        metadata::changed_keys(&before_inner, &candidate),
    )?;
    // Operation check follows committed signature/sequence cleanup, as in
    // preParallelApply. A bypass never invents a missing operation account.
    if early_error.is_none() {
        let actor = transactions::effective_operation_source(tx);
        let error = if !candidate.entries.contains_key(&account_key(&actor)?) {
            Some(OperationResult::OpNoAccount)
        } else {
            operation_shape(&candidate, first, data, &cfg)?
        };
        if let Some(error) = error {
            early_error = Some(TransactionResultResult::TxFailed(
                vec![error]
                    .try_into()
                    .map_err(|_| "operation results capacity")?,
            ));
        }
    }
    let result = match early_error {
        Some(code) => code,
        None => TransactionResultResult::TxSuccess(
            results
                .try_into()
                .map_err(|_| "operation results capacity")?,
        ),
    };
    let changes = LedgerEntryChanges(
        outer_changes
            .0
            .iter()
            .chain(inner_changes.0.iter())
            .cloned()
            .collect::<Vec<_>>()
            .try_into()
            .map_err(|_| "Soroban preapply changes capacity")?,
    );
    *world = candidate;
    Ok(Prepared {
        envelope: envelope.clone(),
        result,
        changes,
        non_refundable,
        inner_size,
        operation_context,
    })
}

#[cfg(test)]
mod publication_tests {
    use super::*;
    use ed25519_dalek::{Signer as _, SigningKey};

    fn signature(
        world: &World,
        envelope: &TransactionEnvelope,
        key: &SigningKey,
    ) -> DecoratedSignature {
        let hash = envelope_auth::envelope_hash(network(world).unwrap(), envelope).unwrap();
        DecoratedSignature {
            hint: SignatureHint(key.verifying_key().to_bytes()[28..].try_into().unwrap()),
            signature: key.sign(&hash).to_bytes().to_vec().try_into().unwrap(),
        }
    }

    #[test]
    fn preapply_metadata_rejection_keeps_outer_and_inner_effects_private() {
        let source_key = SigningKey::from_bytes(&[81; 32]);
        let payer_key = SigningKey::from_bytes(&[82; 32]);
        let source = fixture_signing::account_id(&source_key);
        let payer = fixture_signing::account_id(&payer_key);
        // Reuse the canonical test settings authority. These are private
        // publication controls, not new Core resource-fee comparisons.
        let settings = crate::tests::captured_settings(&World::default())
            .iter()
            .map(xdr)
            .collect::<R<Vec<_>>>()
            .unwrap();
        for wrapped in [false, true] {
            for auth_failure in [false, true] {
                let mut world = World::default();
                for id in [&source, &payer] {
                    let entry =
                        accounts::initialize(id.clone(), 100_000_000, world.config.sequence, None)
                            .unwrap();
                    world
                        .entries
                        .insert(account_key(id).unwrap(), (xdr(&entry).unwrap(), None));
                }
                world.config.sequence += 1;
                world.captured = Some(network::capture(
                    json!({"label":"private preapply publication regression; canonical test settings"}),
                    settings.clone(), None, world.config.sequence,
                ).unwrap());
                let sequence = account(&load_account(&world, &source).unwrap())
                    .unwrap()
                    .seq_num
                    .0
                    + 1;
                let mut inner = TransactionV1Envelope {
                    tx: Transaction {
                        source_account: MuxedAccount::Ed25519(Uint256(
                            source_key.verifying_key().to_bytes(),
                        )),
                        fee: 1_000_100,
                        seq_num: SequenceNumber(sequence),
                        operations: vec![Operation {
                            source_account: None,
                            body: OperationBody::ExtendFootprintTtl(ExtendFootprintTtlOp {
                                ext: ExtensionPoint::V0,
                                extend_to: 1,
                            }),
                        }]
                        .try_into()
                        .unwrap(),
                        ext: TransactionExt::V1(SorobanTransactionData {
                            resource_fee: 1_000_000,
                            resources: SorobanResources::default(),
                            ..Default::default()
                        }),
                        ..Default::default()
                    },
                    signatures: VecM::default(),
                };
                let inner_hash = envelope_auth::envelope_hash(
                    network(&world).unwrap(),
                    &TransactionEnvelope::Tx(inner.clone()),
                )
                .unwrap();
                if !auth_failure {
                    inner.signatures = vec![signature(
                        &world,
                        &TransactionEnvelope::Tx(inner.clone()),
                        &source_key,
                    )]
                    .try_into()
                    .unwrap();
                }
                let envelope = if wrapped {
                    let mut wrapper = FeeBumpTransactionEnvelope {
                        tx: FeeBumpTransaction {
                            fee_source: MuxedAccount::Ed25519(Uint256(
                                payer_key.verifying_key().to_bytes(),
                            )),
                            fee: 2_000_000,
                            inner_tx: FeeBumpTransactionInnerTx::Tx(inner),
                            ext: FeeBumpTransactionExt::V0,
                        },
                        signatures: VecM::default(),
                    };
                    wrapper.signatures = vec![signature(
                        &world,
                        &TransactionEnvelope::TxFeeBump(wrapper.clone()),
                        &payer_key,
                    )]
                    .try_into()
                    .unwrap();
                    TransactionEnvelope::TxFeeBump(wrapper)
                } else {
                    TransactionEnvelope::Tx(inner)
                };
                let outer_hash =
                    envelope_auth::envelope_hash(network(&world).unwrap(), &envelope).unwrap();
                for (id, hash) in [(&source, inner_hash), (&payer, outer_hash)] {
                    let mut entry = load_account(&world, id).unwrap();
                    let mut a = account(&entry).unwrap().clone();
                    a.signers = vec![Signer {
                        key: SignerKey::PreAuthTx(Uint256(hash)),
                        weight: 1,
                    }]
                    .try_into()
                    .unwrap();
                    a.num_sub_entries = 1;
                    a.thresholds = Thresholds([1, 2, 2, 2]);
                    entry.data = LedgerEntryData::Account(a);
                    world
                        .entries
                        .insert(account_key(id).unwrap(), (xdr(&entry).unwrap(), None));
                }
                // This boundary starts after collection. Use the real debit
                // transform and prove preapply never charges it a second time.
                let charged_id = if wrapped { &payer } else { &source };
                let charge = if wrapped { 1_000_200 } else { 1_000_100 };
                let charged = transactions::charged_account(
                    &load_account(&world, charged_id).unwrap(),
                    -charge,
                    None,
                    world.config.sequence,
                )
                .unwrap();
                world.entries.insert(
                    account_key(charged_id).unwrap(),
                    (xdr(&charged).unwrap(), None),
                );
                let original = xdr(&envelope).unwrap();
                let opening = export(&world).unwrap();
                for corrupt_original in [false, true] {
                    let mut observed = world.clone();
                    let mut staged = stage_preapply(&observed, &envelope, None).unwrap();
                    assert!(account(&load_account(&staged.candidate, &source).unwrap())
                        .unwrap()
                        .signers
                        .is_empty());
                    assert_ne!(
                        export(&staged.before_inner).unwrap(),
                        export(&staged.candidate).unwrap()
                    );
                    let target = if corrupt_original {
                        &mut staged.before_inner
                    } else {
                        &mut staged.candidate
                    };
                    target
                        .entries
                        .insert(account_key(&source).unwrap(), (vec![0, 1, 2], None));
                    let error = finish_preapply(&mut observed, staged)
                        .err()
                        .expect("malformed preapply metadata");
                    assert_eq!(error, read::<LedgerEntry>(&[0, 1, 2]).unwrap_err());
                    assert_eq!(export(&observed).unwrap(), opening);
                    assert_eq!(xdr(&envelope).unwrap(), original);
                    assert_eq!(
                        account(&load_account(&observed, &source).unwrap())
                            .unwrap()
                            .signers
                            .len(),
                        1
                    );
                    assert_eq!(
                        account(&load_account(&observed, &payer).unwrap())
                            .unwrap()
                            .signers
                            .len(),
                        1
                    );
                }
                let staged = stage_preapply(&world, &envelope, None).unwrap();
                let mut actual_world = world.clone();
                let actual = finish_preapply(&mut actual_world, staged).unwrap();
                let mut expected_world = world.clone();
                let expected = prepare(&mut expected_world, &envelope, None).unwrap();
                assert_eq!(actual.envelope, expected.envelope);
                assert_eq!(actual.result, expected.result);
                assert_eq!(actual.changes, expected.changes);
                assert_eq!(actual.non_refundable, expected.non_refundable);
                assert_eq!(actual.inner_size, expected.inner_size);
                assert_eq!(actual.operation_context, expected.operation_context);
                assert_eq!(
                    export(&actual_world).unwrap(),
                    export(&expected_world).unwrap()
                );
                assert_eq!(
                    account(&load_account(&actual_world, charged_id).unwrap())
                        .unwrap()
                        .balance,
                    100_000_000 - charge
                );
                assert!(account(&load_account(&actual_world, &source).unwrap())
                    .unwrap()
                    .signers
                    .is_empty());
                assert_eq!(
                    account(&load_account(&actual_world, &payer).unwrap())
                        .unwrap()
                        .signers
                        .is_empty(),
                    wrapped
                );
                if auth_failure {
                    assert!(matches!(actual.result, TransactionResultResult::TxBadAuth));
                } else {
                    assert!(matches!(
                        actual.result,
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
                assert_eq!(xdr(&envelope).unwrap(), original);
            }
        }
    }
}
