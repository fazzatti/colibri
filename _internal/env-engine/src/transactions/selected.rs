//! Internal bridge from the owned native preapply result to the shared host
//! body and deferred settlement. It never re-admits, debits or advances sequence.
use super::*;

fn phases(changes: &LedgerEntryChanges) -> R<Vec<signer_cleanup::Phase>> {
    let mut phases = Vec::new();
    let mut changes = changes.0.iter();
    while let Some(before) = changes.next() {
        let (LedgerEntryChange::State(before), Some(LedgerEntryChange::Updated(after))) =
            (before, changes.next())
        else {
            return Err("invalid selected Soroban account phase".into());
        };
        if !matches!(before.data, LedgerEntryData::Account(_))
            || !matches!(after.data, LedgerEntryData::Account(_))
            || before.to_key() != after.to_key()
        {
            return Err("invalid selected Soroban account transition".into());
        }
        phases.push((xdr(&before.to_key())?, before.clone(), after.clone()));
    }
    Ok(phases)
}

fn selected_container(
    envelope: &TransactionEnvelope,
) -> R<(
    &TransactionV1Envelope,
    Option<TransactionV1Envelope>,
    AccountId,
)> {
    match envelope {
        TransactionEnvelope::Tx(inner) => {
            Ok((inner, None, accounts::from_muxed(&inner.tx.source_account)))
        }
        TransactionEnvelope::TxFeeBump(wrapper) => {
            let FeeBumpTransactionInnerTx::Tx(inner) = &wrapper.tx.inner_tx;
            Ok((
                inner,
                Some(inner.clone()),
                accounts::from_muxed(&wrapper.tx.fee_source),
            ))
        }
        TransactionEnvelope::TxV0(_) => Err("selected Soroban requires v1 ingress".into()),
    }
}

fn selected_resources(ext: &TransactionExt) -> R<&SorobanTransactionData> {
    let TransactionExt::V1(data) = ext else {
        return Err("selected Soroban resources absent".into());
    };
    Ok(data)
}

pub(crate) fn execute(
    world: &World,
    prepared: classic::SorobanPreapply,
    charged: i64,
    seed: [u8; 32],
    options: SelectedMetadata,
) -> R<(World, SelectedPending)> {
    let changes = prepared.changes.clone();
    let partition = transaction_fees::envelope_fees(&prepared.envelope)?
        .ok_or("invalid selected Soroban fee container")?;
    let (inner, fee_bump_inner, payer) = selected_container(&prepared.envelope)?;
    let data = selected_resources(&inner.tx.ext)?;
    let inclusion = charged
        .checked_sub(data.resource_fee)
        .filter(|fee| *fee >= 0 && *fee <= partition.inclusion())
        .ok_or("inconsistent selected Soroban reservation")?;
    let admission = BodyAdmission {
        tx: inner.tx.clone(),
        data: data.clone(),
        operation_source: effective_operation_source(&inner.tx),
        key: xdr(&LedgerKey::Account(LedgerKeyAccount { account_id: payer }))?,
        fee_bump_inner,
        non_refundable: prepared.non_refundable,
        inclusion_bid: partition.inclusion(),
        inclusion_charged: inclusion,
    };
    let account_phases = phases(&prepared.changes)?;
    let signer_cleanup = account_phases.iter().any(|(_, before, after)| {
        matches!((&before.data, &after.data),
            (LedgerEntryData::Account(before), LedgerEntryData::Account(after))
            if before.signers != after.signers)
    });
    let context = BodyContext {
        account_phases,
        signer_cleanup,
        operation_context: prepared.operation_context,
        seed: Some(seed),
    };
    if matches!(prepared.result, TransactionResultResult::TxSuccess(_)) {
        let (next, pending) = execute_body(world, admission, prepared.inner_size, context)?;
        let selected = SelectedPending::new(world, pending, changes, options)?;
        return Ok((next, selected));
    }
    // Validation failed after fee collection. Retain its exact transaction code
    // and preapply effects. No host/operation result or resource use is invented.
    let operation = operation_name(&admission.tx.operations[0])?;
    let pending = PendingSettlement {
        operation,
        inclusion,
        reserved: charged,
        requested_refund: admission.data.resource_fee - admission.non_refundable,
        refundable_consumed: 0,
        rent: 0,
        account_phases: context.account_phases,
        signer_cleanup,
        operation_context: context.operation_context,
        outcome: SettlementOutcome {
            result: prepared.result,
            success: false,
            blobs: vec![],
            meta: json!({"contractAuth":world.config.contract_auth,
                "auth":[],"mockedAuth":[],"events":[],"diagnostics":[],
                "changes":[],"operationChanges":[],"effects":[],"skipped":[],
                "instructions":0,"memory":0}),
        },
        admission,
        configuration: settlement_configuration(&world.config)?,
        fingerprint: configuration_fingerprint(world)?,
    };
    Ok((
        world.clone(),
        SelectedPending::new(world, pending, changes, options)?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn selected_container_and_resources_keep_legacy_and_missing_data_rejections() {
        assert_eq!(
            selected_container(&TransactionEnvelope::TxV0(Default::default())).unwrap_err(),
            "selected Soroban requires v1 ingress"
        );
        assert_eq!(
            selected_resources(&TransactionExt::V0).unwrap_err(),
            "selected Soroban resources absent"
        );
        let data = SorobanTransactionData {
            resource_fee: 123,
            ..Default::default()
        };
        let ext = TransactionExt::V1(data.clone());
        assert_eq!(selected_resources(&ext).unwrap(), &data);
        let ordinary = TransactionV1Envelope {
            tx: Transaction {
                ext,
                ..Default::default()
            },
            ..Default::default()
        };
        let wire = TransactionEnvelope::Tx(ordinary.clone());
        let (inner, wrapped, payer) = selected_container(&wire).unwrap();
        assert_eq!(inner, &ordinary);
        assert!(wrapped.is_none());
        assert_eq!(payer, accounts::from_muxed(&ordinary.tx.source_account));
        let outer = TransactionEnvelope::TxFeeBump(FeeBumpTransactionEnvelope {
            tx: FeeBumpTransaction {
                fee_source: MuxedAccount::Ed25519(Uint256([19; 32])),
                inner_tx: FeeBumpTransactionInnerTx::Tx(ordinary.clone()),
                ..Default::default()
            },
            ..Default::default()
        });
        let (inner, wrapped, payer) = selected_container(&outer).unwrap();
        assert_eq!(inner, &ordinary);
        assert_eq!(wrapped, Some(ordinary));
        assert_eq!(
            payer,
            AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([19; 32])))
        );
    }
    #[test]
    fn preapply_metadata_requires_complete_matching_account_pairs() {
        let source = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([1; 32])));
        let before = accounts::initialize(source, 100, 20, None).unwrap();
        let after = charged_account(&before, -1, None, 21).unwrap();
        let changes = |items: Vec<LedgerEntryChange>| LedgerEntryChanges(items.try_into().unwrap());
        let valid = vec![
            LedgerEntryChange::State(before.clone()),
            LedgerEntryChange::Updated(after.clone()),
        ];
        assert_eq!(
            phases(&changes(valid)).unwrap(),
            vec![(xdr(&before.to_key()).unwrap(), before.clone(), after)]
        );
        for items in [
            vec![LedgerEntryChange::State(before.clone())],
            vec![
                LedgerEntryChange::Updated(before.clone()),
                LedgerEntryChange::State(before.clone()),
            ],
            vec![
                LedgerEntryChange::State(before.clone()),
                LedgerEntryChange::Removed(before.to_key()),
            ],
        ] {
            assert!(phases(&changes(items)).is_err());
        }
        let other = accounts::initialize(
            AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([2; 32]))),
            100,
            21,
            None,
        )
        .unwrap();
        assert!(phases(&changes(vec![
            LedgerEntryChange::State(before),
            LedgerEntryChange::Updated(other)
        ]))
        .is_err());
        let account = accounts::initialize(
            AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([3; 32]))),
            100,
            20,
            None,
        )
        .unwrap();
        let mut nonaccount = account.clone();
        nonaccount.data = LedgerEntryData::Ttl(TtlEntry {
            key_hash: Hash([9; 32]),
            live_until_ledger_seq: 30,
        });
        for (before, after) in [(nonaccount.clone(), account.clone()), (account, nonaccount)] {
            assert!(phases(&changes(vec![
                LedgerEntryChange::State(before),
                LedgerEntryChange::Updated(after)
            ]))
            .unwrap_err()
            .contains("account transition"));
        }
        assert!(phases(&changes(vec![])).unwrap().is_empty());
    }
}
