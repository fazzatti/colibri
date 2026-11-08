//! Typed selected-set metadata, Core a9d72b0 TransactionMeta.cpp and
//! LedgerManagerImpl.cpp. Copyright SDF/contributors, Apache-2.0.
//! Parallel post-set refunds belong to ledger postTxApplyFeeProcessing, not
//! TransactionMetaV4.txChangesAfter. Portable direct replies stay compatible.
use super::*;

#[derive(Clone, Copy, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(crate) struct Options {
    pub(crate) fee_events: bool,
    pub(crate) diagnostics: bool,
    pub(crate) soroban_fee_extension: bool,
}

pub(crate) struct Pending {
    settlement: PendingSettlement,
    metadata: TransactionMetaV4,
    payer: AccountId,
    fee_events: bool,
}

pub(crate) struct Outcome {
    pub(crate) reply: Reply,
    pub(crate) result: TransactionResult,
    pub(crate) metadata: TransactionMeta,
    pub(crate) post_fee_changes: LedgerEntryChanges,
    pub(crate) refunded: i64,
}

fn records<T: ReadXdr>(outcome: &SettlementOutcome, field: &str) -> R<Vec<T>> {
    outcome.meta[field]
        .as_array()
        .ok_or_else(|| format!("missing native metadata {field}"))?
        .iter()
        .map(|value| {
            let index = value.as_u64().ok_or("invalid native metadata index")?;
            let index = usize::try_from(index).map_err(|_| "native metadata index overflow")?;
            read(blob(&outcome.blobs, index)?)
        })
        .collect()
}

// A stale return field on a failed execution is never an observable return.
fn return_value(outcome: &SettlementOutcome) -> R<Option<ScVal>> {
    match outcome.meta.get("value").filter(|value| !value.is_null()) {
        Some(value) if outcome.success => {
            let index = value.as_u64().ok_or("invalid Soroban return index")?;
            let index = usize::try_from(index).map_err(|_| "return index overflow")?;
            Ok(Some(read(blob(&outcome.blobs, index)?)?))
        }
        _ => Ok(None),
    }
}

fn metadata(
    pending: &PendingSettlement,
    before: LedgerEntryChanges,
    options: Options,
) -> R<TransactionMetaV4> {
    let outcome = &pending.outcome;
    let operations = if outcome.success {
        vec![OperationMetaV2 {
            ext: ExtensionPoint::V0,
            changes: LedgerEntryChanges(
                records(outcome, "operationChanges")?
                    .try_into()
                    .map_err(|_| "operation metadata capacity")?,
            ),
            events: records(outcome, "events")?
                .try_into()
                .map_err(|_| "event metadata capacity")?,
        }]
        .try_into()
        .map_err(|_| "operation metadata capacity")?
    } else {
        VecM::default()
    };
    // The optional Core fee extension activates Soroban meta even on failure.
    // With the default V0 extension, failed transactions omit Soroban meta.
    let soroban_meta = if outcome.success || options.soroban_fee_extension {
        let return_value = return_value(outcome)?;
        let ext = if options.soroban_fee_extension {
            SorobanTransactionMetaExt::V1(SorobanTransactionMetaExtV1 {
                ext: ExtensionPoint::V0,
                total_non_refundable_resource_fee_charged: pending.admission.non_refundable,
                total_refundable_resource_fee_charged: pending.refundable_consumed,
                rent_fee_charged: pending.rent,
            })
        } else {
            SorobanTransactionMetaExt::V0
        };
        Some(SorobanTransactionMetaV2 { ext, return_value })
    } else {
        None
    };
    let diagnostic_events = if options.diagnostics {
        records(outcome, "diagnostics")?
            .try_into()
            .map_err(|_| "diagnostic metadata capacity")?
    } else {
        VecM::default()
    };
    Ok(TransactionMetaV4 {
        ext: ExtensionPoint::V0,
        tx_changes_before: before,
        operations,
        tx_changes_after: LedgerEntryChanges(VecM::default()),
        soroban_meta,
        events: VecM::default(),
        diagnostic_events,
    })
}

fn payer(key: &[u8]) -> R<AccountId> {
    let LedgerKey::Account(key) = read(key)? else {
        return Err("selected fee payer key is not an account".into());
    };
    Ok(key.account_id)
}

impl Pending {
    pub(super) fn new(
        world: &World,
        pending: PendingSettlement,
        before: LedgerEntryChanges,
        options: Options,
    ) -> R<Self> {
        Self::new_with_fee_builder(world, pending, before, options, classic::selected_fee_event)
    }

    fn new_with_fee_builder(
        world: &World,
        pending: PendingSettlement,
        before: LedgerEntryChanges,
        options: Options,
        build_fee_event: impl FnOnce([u8; 32], &AccountId, i64) -> R<Option<TransactionEvent>>,
    ) -> R<Self> {
        let payer = payer(&pending.admission.key)?;
        let mut metadata = metadata(&pending, before, options)?;
        if options.fee_events {
            metadata.events = build_fee_event(
                world
                    .config
                    .network
                    .as_slice()
                    .try_into()
                    .map_err(|_| "invalid network id")?,
                &payer,
                pending.reserved,
            )?
            .into_iter()
            .collect::<Vec<_>>()
            .try_into()
            .map_err(|_| "fee event capacity")?;
        }
        Ok(Self {
            settlement: pending,
            metadata,
            payer,
            fee_events: options.fee_events,
        })
    }

    pub(crate) fn settle(self, world: &mut World) -> R<Outcome> {
        let Self {
            settlement,
            mut metadata,
            payer,
            fee_events,
        } = self;
        // Finish and serialize metadata on a private candidate. An invalid
        // event/metadata result cannot publish even the final refund.
        let mut candidate = world.clone();
        let settled = settlement.finish(&mut candidate)?;
        if fee_events {
            let network = candidate
                .config
                .network
                .as_slice()
                .try_into()
                .map_err(|_| "invalid network id")?;
            if let Some(mut event) =
                classic::selected_fee_event(network, &payer, -settled.refunded)?
            {
                event.stage = TransactionEventStage::AfterAllTxs;
                let mut events = metadata.events.to_vec();
                events.push(event);
                metadata.events = events.try_into().map_err(|_| "fee event capacity")?;
            }
        }
        *world = candidate;
        Ok(Outcome {
            reply: settled.reply,
            result: settled.result,
            metadata: TransactionMeta::V4(metadata),
            post_fee_changes: settled.post_fee_changes,
            refunded: settled.refunded,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event_snapshot(world: &World) -> Vec<u8> {
        let (meta, blobs) = export(world).unwrap();
        packet(meta, blobs)
    }

    fn event_payer_account(world: &World) -> AccountEntry {
        let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
            account_id: fixture_signing::account_id(&fixture_signing::unit_key()),
        }))
        .unwrap();
        let entry: LedgerEntry = read(&world.entries[&key].0).unwrap();
        let LedgerEntryData::Account(account) = entry.data else {
            panic!("authentic fixture payer");
        };
        account
    }

    fn fee_event_fixture() -> (World, Vec<u8>, World, PendingSettlement, LedgerEntryChanges) {
        let opening = super::super::tests::world(10_000);
        assert!(opening.config.envelope_auth == EnvelopeAuthPolicy::Enforce);
        assert!(opening.config.contract_auth == ContractAuthPolicy::Enforce);
        let (signed, candidate, pending) =
            super::super::tests::pending_restore_with_envelope(&opening);
        let envelope = parse_envelope(&signed).unwrap();
        assert_eq!(pending.admission.tx, envelope.tx);
        assert_eq!(pending.admission.data.resource_fee, 1_000);
        assert_eq!(pending.reserved, 1_100);
        assert_eq!(event_payer_account(&candidate).balance, 8_900);
        assert_eq!(event_payer_account(&candidate).seq_num.0, 1);
        let changes = pending
            .account_phases
            .iter()
            .flat_map(|(_, before, after)| {
                [
                    LedgerEntryChange::State(before.clone()),
                    LedgerEntryChange::Updated(after.clone()),
                ]
            })
            .collect::<Vec<_>>();
        assert!(!changes.is_empty());
        let changes = LedgerEntryChanges(changes.try_into().unwrap());
        (opening, signed, candidate, pending, changes)
    }

    #[test]
    fn selected_fee_builder_failure_preserves_reservation_and_original_envelope() {
        let (opening, signed, candidate, pending, changes) = fee_event_fixture();
        let original = signed.clone();
        let opening_snapshot = event_snapshot(&opening);
        let reserved_snapshot = event_snapshot(&candidate);
        let expected_network: [u8; 32] = candidate.config.network.as_slice().try_into().unwrap();
        let expected_payer = fixture_signing::account_id(&fixture_signing::unit_key());
        let mut calls = 0;
        let error = Pending::new_with_fee_builder(
            &candidate,
            pending,
            changes,
            Options {
                fee_events: true,
                ..Default::default()
            },
            |network, payer, amount| {
                calls += 1;
                assert_eq!(network, expected_network);
                assert_eq!(payer, &expected_payer);
                assert_eq!(amount, 1_100);
                Err("selected-fee-event-builder-failure".into())
            },
        )
        .err()
        .expect("failed fee metadata must not produce a pending settlement");
        assert_eq!(error, "selected-fee-event-builder-failure");
        assert_eq!(calls, 1);
        assert_eq!(event_snapshot(&candidate), reserved_snapshot);
        assert_eq!(event_payer_account(&candidate).balance, 8_900);
        assert_eq!(event_payer_account(&candidate).seq_num.0, 1);
        assert_eq!(event_snapshot(&opening), opening_snapshot);
        assert_eq!(signed, original);
    }

    #[test]
    fn real_selected_fee_builder_preserves_metadata_and_delivered_refund() {
        let (opening, signed, mut candidate, pending, changes) = fee_event_fixture();
        let original = signed.clone();
        let opening_snapshot = event_snapshot(&opening);
        let reserved_snapshot = event_snapshot(&candidate);
        let before = changes.clone();
        let options = Options {
            fee_events: true,
            soroban_fee_extension: true,
            ..Default::default()
        };
        let actual = Pending::new_with_fee_builder(
            &candidate,
            pending,
            changes,
            options,
            classic::selected_fee_event,
        )
        .unwrap();
        assert_eq!(event_snapshot(&candidate), reserved_snapshot);
        let actual = actual.settle(&mut candidate).unwrap();
        let (_, expected_signed, mut expected_world, pending, changes) = fee_event_fixture();
        let expected = Pending::new(&expected_world, pending, changes, options)
            .unwrap()
            .settle(&mut expected_world)
            .unwrap();
        assert_eq!(signed, expected_signed);
        assert_eq!(actual.result, expected.result);
        assert_eq!(actual.reply, expected.reply);
        assert_eq!(actual.metadata, expected.metadata);
        assert_eq!(actual.post_fee_changes, expected.post_fee_changes);
        assert_eq!(actual.refunded, expected.refunded);
        assert_eq!(event_snapshot(&candidate), event_snapshot(&expected_world));
        assert!(matches!(actual.result.result, TransactionResultResult::TxSuccess(_)));
        assert_eq!(actual.result.fee_charged, 100);
        assert_eq!(actual.refunded, 1_000);
        assert_eq!(event_payer_account(&candidate).balance, 9_900);
        assert_eq!(event_payer_account(&candidate).seq_num.0, 1);
        assert!(!actual.post_fee_changes.0.is_empty());
        let TransactionMeta::V4(meta) = actual.metadata else {
            panic!("selected-set metadata");
        };
        assert_eq!(meta.tx_changes_before, before);
        assert!(meta.tx_changes_after.0.is_empty());
        assert_eq!(meta.events.len(), 2);
        for (event, stage, hi, lo) in [
            (&meta.events[0], TransactionEventStage::BeforeAllTxs, 0, 1_100),
            (
                &meta.events[1],
                TransactionEventStage::AfterAllTxs,
                -1,
                u64::MAX - 999,
            ),
        ] {
            assert_eq!(event.stage, stage);
            let ContractEventBody::V0(body) = &event.event.body;
            assert_eq!(body.data, ScVal::I128(Int128Parts { hi, lo }));
        }
        assert_eq!(event_snapshot(&opening), opening_snapshot);
        assert_eq!(signed, original);
    }

    #[test]
    fn selected_fee_event_policy_controls_builder_calls_without_changing_refund() {
        for fee_events in [false, true] {
            let (opening, signed, mut candidate, pending, changes) = fee_event_fixture();
            let original = signed.clone();
            let opening_snapshot = event_snapshot(&opening);
            let reserved_snapshot = event_snapshot(&candidate);
            let options = Options {
                fee_events,
                ..Default::default()
            };
            let mut calls = 0;
            let actual = Pending::new_with_fee_builder(
                &candidate,
                pending,
                changes,
                options,
                |network, payer, amount| {
                    calls += 1;
                    classic::selected_fee_event(network, payer, amount)
                },
            )
            .unwrap();
            assert_eq!(calls, usize::from(fee_events));
            assert_eq!(event_snapshot(&candidate), reserved_snapshot);
            let actual = actual.settle(&mut candidate).unwrap();
            let (_, expected_signed, mut expected_world, pending, changes) = fee_event_fixture();
            let expected = Pending::new(&expected_world, pending, changes, options)
                .unwrap()
                .settle(&mut expected_world)
                .unwrap();
            assert_eq!(signed, expected_signed);
            assert_eq!(actual.result, expected.result);
            assert_eq!(actual.reply, expected.reply);
            assert_eq!(actual.metadata, expected.metadata);
            assert_eq!(actual.post_fee_changes, expected.post_fee_changes);
            assert_eq!(event_snapshot(&candidate), event_snapshot(&expected_world));
            assert!(matches!(
                actual.result.result,
                TransactionResultResult::TxSuccess(_)
            ));
            assert_eq!(actual.result.fee_charged, 100);
            assert_eq!(actual.refunded, 1_000);
            assert_eq!(event_payer_account(&candidate).balance, 9_900);
            assert_eq!(event_payer_account(&candidate).seq_num.0, 1);
            let TransactionMeta::V4(meta) = actual.metadata else {
                panic!("selected-set metadata");
            };
            assert_eq!(meta.events.len(), if fee_events { 2 } else { 0 });
            assert!(meta.tx_changes_after.0.is_empty());
            assert!(!actual.post_fee_changes.0.is_empty());
            assert_eq!(event_snapshot(&opening), opening_snapshot);
            assert_eq!(signed, original);
        }
    }

    #[test]
    fn failed_execution_never_publishes_a_stale_return_and_success_decodes_exact_xdr() {
        let mut outcome = SettlementOutcome {
            result: TransactionResultResult::TxFailed(VecM::default()),
            meta: json!({"value":0}),
            blobs: vec![xdr(&ScVal::U32(7)).unwrap()],
            success: false,
        };
        assert_eq!(return_value(&outcome).unwrap(), None);
        outcome.meta["value"] = json!("malformed-stale-value");
        assert_eq!(return_value(&outcome).unwrap(), None);
        outcome.success = true;
        assert_eq!(
            return_value(&outcome).unwrap_err(),
            "invalid Soroban return index"
        );
        outcome.meta["value"] = json!(0);
        assert_eq!(return_value(&outcome).unwrap(), Some(ScVal::U32(7)));
        outcome.meta["value"] = json!(1);
        assert!(return_value(&outcome).is_err());
        outcome.meta["value"] = Value::Null;
        assert_eq!(return_value(&outcome).unwrap(), None);
    }
    #[test]
    fn selected_metadata_payer_rejects_wrong_key_type_and_corrupt_xdr() {
        let account_id = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([4; 32])));
        let key = LedgerKey::Account(LedgerKeyAccount {
            account_id: account_id.clone(),
        });
        assert_eq!(payer(&xdr(&key).unwrap()).unwrap(), account_id);
        assert!(payer(
            &xdr(&LedgerKey::ContractCode(LedgerKeyContractCode {
                hash: Hash([0; 32])
            }))
            .unwrap()
        )
        .unwrap_err()
        .contains("not an account"));
        assert!(payer(&[0]).is_err());
    }

    #[test]
    fn native_record_conversion_rejects_missing_malformed_and_out_of_bounds_blobs() {
        let mut outcome = SettlementOutcome {
            result: TransactionResultResult::TxSuccess(VecM::default()),
            meta: json!({"events":[0]}),
            blobs: vec![xdr(&ScVal::U32(7)).unwrap()],
            success: true,
        };
        assert_eq!(
            records::<ScVal>(&outcome, "events").unwrap(),
            vec![ScVal::U32(7)]
        );
        assert!(records::<ScVal>(&outcome, "missing")
            .unwrap_err()
            .contains("missing"));
        for value in [
            json!(null),
            json!(["0"]),
            json!([-1]),
            json!([1]),
            json!([u64::MAX]),
        ] {
            outcome.meta["events"] = value;
            assert!(records::<ScVal>(&outcome, "events").is_err());
        }
        outcome.meta["events"] = json!([0]);
        outcome.blobs[0] = vec![0];
        assert!(records::<ScVal>(&outcome, "events").is_err());
        outcome.meta["events"] = json!([]);
        assert!(records::<ScVal>(&outcome, "events").unwrap().is_empty());
    }
}
