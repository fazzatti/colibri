use super::*;
use ed25519_dalek::{Signer as _, SigningKey};

fn settled_result(reply: &(Value, Vec<Vec<u8>>)) -> TransactionResult {
    read(&reply.1[reply.0["transactionResult"].as_u64().unwrap() as usize]).unwrap()
}

fn account_key(key: &SigningKey) -> Vec<u8> {
    xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: fixture_signing::account_id(key),
    }))
    .unwrap()
}

pub(super) fn setup() -> (World, [SigningKey; 4]) {
    let mut world = World::default();
    let keys = [231, 232, 233, 234].map(|byte| SigningKey::from_bytes(&[byte; 32]));
    for key in &keys {
        let entry = accounts::initialize(
            fixture_signing::account_id(key),
            1_000_000_000,
            world.config.sequence,
            None,
        )
        .unwrap();
        world
            .entries
            .insert(xdr(&entry.to_key()).unwrap(), (xdr(&entry).unwrap(), None));
    }
    world.config.sequence += 1;
    world.config.classic_planning_context = Some(classic_selection::Context {
        ledger_sequence: world.config.sequence,
        previous_hash: [9; 32],
        maximum_operations: 20,
        maximum_bytes: 2 * 1024 * 1024,
        comparison_seed: [7; 8],
    });
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../fixtures/mixed-parallel-set-core-reference.json"
    ))
    .unwrap();
    let row = fixture["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["protocol"] == PROFILE.1)
        .unwrap();
    let settings = row["configurationEntries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|value| {
            let bytes: Vec<u8> = serde_json::from_value(value.clone()).unwrap();
            let entry: LedgerEntry = read(&bytes).unwrap();
            let LedgerEntryData::ConfigSetting(setting) = entry.data else {
                panic!("setting")
            };
            xdr(&setting).unwrap()
        })
        .collect();
    world.captured = Some(
        network::capture(
            json!({"label":"signed mixed-planner unit fixture; original Core costs"}),
            settings,
            None,
            world.config.sequence,
        )
        .unwrap(),
    );
    (world, keys)
}
pub(super) fn sign(world: &World, envelope: &mut TransactionEnvelope, key: &SigningKey) {
    let hash = envelope_auth::envelope_hash(
        world.config.network.as_slice().try_into().unwrap(),
        envelope,
    )
    .unwrap();
    let signatures = vec![DecoratedSignature {
        hint: SignatureHint(key.verifying_key().to_bytes()[28..].try_into().unwrap()),
        signature: key.sign(&hash).to_bytes().to_vec().try_into().unwrap(),
    }]
    .try_into()
    .unwrap();
    match envelope {
        TransactionEnvelope::Tx(tx) => tx.signatures = signatures,
        TransactionEnvelope::TxFeeBump(tx) => tx.signatures = signatures,
        _ => panic!("canonical signed input"),
    }
}
pub(super) fn envelope(world: &World, source: &SigningKey, soroban: bool) -> TransactionEnvelope {
    let mut envelope = TransactionEnvelope::Tx(TransactionV1Envelope {
        tx: Transaction {
            source_account: MuxedAccount::Ed25519(Uint256(source.verifying_key().to_bytes())),
            fee: if soroban { 1_000_100 } else { 100 },
            seq_num: SequenceNumber((100i64 << 32) + 1),
            operations: vec![Operation {
                source_account: None,
                body: if soroban {
                    OperationBody::ExtendFootprintTtl(ExtendFootprintTtlOp {
                        ext: ExtensionPoint::V0,
                        extend_to: 1,
                    })
                } else {
                    OperationBody::SetOptions(Default::default())
                },
            }]
            .try_into()
            .unwrap(),
            ext: if soroban {
                TransactionExt::V1(SorobanTransactionData {
                    resource_fee: 1_000_000,
                    resources: SorobanResources {
                        instructions: 0,
                        disk_read_bytes: 0,
                        write_bytes: 0,
                        footprint: LedgerFootprint::default(),
                    },
                    ..Default::default()
                })
            } else {
                TransactionExt::V0
            },
            ..Default::default()
        },
        signatures: VecM::default(),
    });
    sign(world, &mut envelope, source);
    envelope
}
pub(super) fn wrap(
    world: &World,
    inner: TransactionEnvelope,
    payer: &SigningKey,
    bid: i64,
) -> TransactionEnvelope {
    let TransactionEnvelope::Tx(inner) = inner else {
        panic!("inner")
    };
    let mut wrapper = TransactionEnvelope::TxFeeBump(FeeBumpTransactionEnvelope {
        tx: FeeBumpTransaction {
            fee_source: MuxedAccount::Ed25519(Uint256(payer.verifying_key().to_bytes())),
            fee: bid,
            inner_tx: FeeBumpTransactionInnerTx::Tx(inner),
            ext: FeeBumpTransactionExt::V0,
        },
        signatures: VecM::default(),
    });
    sign(world, &mut wrapper, payer);
    wrapper
}
fn preview(world: &World, txs: &[TransactionEnvelope]) -> R<Plan> {
    let before = export(world).unwrap();
    let result = plan(
        world,
        txs,
        1_700_000_005,
        None,
        &parallel_nomination::Policy::core_defaults([3; 16], [7; 8]),
    );
    assert_eq!(
        export(world).unwrap(),
        before,
        "preview must not debit, execute, consume signers or advance ledger"
    );
    result
}

#[test]
fn nominated_components_must_validate_before_becoming_an_executable_plan() {
    for wrapped in [false, true] {
        let (world, keys) = setup();
        let mut inputs = vec![
            envelope(&world, &keys[0], false),
            envelope(&world, &keys[1], true),
        ];
        if wrapped {
            inputs[0] = wrap(&world, inputs[0].clone(), &keys[2], 2000);
            inputs[1] = wrap(&world, inputs[1].clone(), &keys[3], 2_000_000);
        }
        let expected = preview(&world, &inputs).unwrap();
        assert_eq!(expected.classic_indices, vec![0]);
        assert_eq!(expected.soroban_indices, vec![1]);
        let before = export(&world).unwrap();
        let original = inputs.iter().map(xdr).collect::<R<Vec<_>>>().unwrap();
        let nominated = || Nominated {
            envelopes: expected.envelopes.clone(),
            classic_indices: expected.classic_indices.clone(),
            soroban_indices: expected.soroban_indices.clone(),
            deferred: expected.deferred.clone(),
            rejected: expected.rejected.clone(),
            classic: expected.classic.clone(),
            soroban: expected.soroban.clone(),
            // There is one admitted parallel candidate, so its local index is
            // also its selected index. The normal path still remaps all sets.
            stages: expected.soroban.stages.clone(),
        };
        let limits = soroban_parallel::Limits::from_world(&world).unwrap();
        for fault in 0..3 {
            let mut invalid = nominated();
            let error = match fault {
                0 => {
                    invalid.classic.base_fee = -1;
                    "negative selected Classic base fee"
                }
                1 => {
                    invalid.soroban.base_fee = -1;
                    "negative selected Soroban base fee"
                }
                _ => {
                    invalid.stages = vec![vec![]];
                    "invalid native selected Soroban phase: Structure"
                }
            };
            assert_eq!(
                finish_nomination(&world, invalid, [9; 32], &limits, 1_700_000_005, None)
                    .err()
                    .unwrap(),
                error
            );
            assert_eq!(export(&world).unwrap(), before);
            assert_eq!(
                inputs.iter().map(xdr).collect::<R<Vec<_>>>().unwrap(),
                original
            );
        }
        let actual =
            finish_nomination(&world, nominated(), [9; 32], &limits, 1_700_000_005, None).unwrap();
        assert_eq!(actual.state_hash, expected.state_hash);
        assert_eq!(actual.envelopes, expected.envelopes);
        assert_eq!(actual.selected.wire, expected.selected.wire);
        assert_eq!(actual.selected.hash, expected.selected.hash);
        assert_eq!(
            actual.selected.classic_order,
            expected.selected.classic_order
        );
        assert_eq!(
            actual.selected.parallel_order,
            expected.selected.parallel_order
        );
        assert_eq!(
            actual.selected.maximum_sequences,
            expected.selected.maximum_sequences
        );
        assert_eq!(actual.deferred, expected.deferred);
        assert_eq!(actual.rejected, expected.rejected);
        actual.verify_current(&world).unwrap();
        let mut changed = world.clone();
        changed.config.sequence += 1;
        assert_eq!(
            actual.verify_current(&changed).unwrap_err(),
            "native mixed plan is stale"
        );
        assert_eq!(export(&world).unwrap(), before);
    }
}
fn edit_account(world: &mut World, key: &SigningKey, edit: impl FnOnce(&mut AccountEntry)) {
    let wire_key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: fixture_signing::account_id(key),
    }))
    .unwrap();
    let mut entry: LedgerEntry = read(&world.entries[&wire_key].0).unwrap();
    let LedgerEntryData::Account(account) = &mut entry.data else {
        panic!()
    };
    edit(account);
    world.entries.insert(wire_key, (xdr(&entry).unwrap(), None));
}

#[test]
fn real_signed_both_phases_produce_canonical_set_without_settling_or_discarding_wrappers() {
    let (world, keys) = setup();
    let first = envelope(&world, &keys[0], false);
    let second = wrap(
        &world,
        envelope(&world, &keys[1], true),
        &keys[2],
        2_000_000,
    );
    let mut expected = None;
    for txs in [
        vec![first.clone(), second.clone()],
        vec![second.clone(), first.clone()],
    ] {
        let planned = preview(&world, &txs).unwrap();
        assert_eq!(planned.envelopes, txs);
        assert_eq!(
            (planned.classic_indices.len(), planned.soroban_indices.len()),
            (1, 1)
        );
        assert!(planned.deferred.is_empty() && planned.rejected.is_empty());
        assert_eq!(planned.classic.base_fee, 100);
        assert_eq!(planned.soroban.base_fee, 100);
        assert_eq!(
            planned.selected.maximum_sequences.len(),
            2,
            "payer is not another transaction source"
        );
        assert_eq!(planned.closing_time, 1_700_000_005);
        assert_eq!(planned.local_time, None);
        planned.verify_current(&world).unwrap();
        let wire = xdr(&planned.selected.wire).unwrap();
        if let Some(expected) = &expected {
            assert_eq!(&wire, expected)
        } else {
            expected = Some(wire)
        }
    }
}

#[test]
fn cross_phase_affordability_keeps_classic_bids_even_when_capacity_defers_them() {
    for capacity in [0, 20] {
        for reverse in [false, true] {
            let (mut world, keys) = setup();
            world
                .config
                .classic_planning_context
                .as_mut()
                .unwrap()
                .maximum_operations = capacity;
            let first = wrap(
                &world,
                envelope(&world, &keys[0], false),
                &keys[2],
                600_000_000,
            );
            let second = wrap(
                &world,
                envelope(&world, &keys[1], true),
                &keys[2],
                600_000_000,
            );
            let input = if reverse {
                vec![second, first]
            } else {
                vec![first, second]
            };
            let actual = preview(&world, &input).unwrap();
            let (c, s) = if reverse { (1, 0) } else { (0, 1) };
            assert_eq!(actual.rejected, vec![(s, Rejection::SharedPayerBalance)]);
            assert!(actual.soroban_indices.is_empty());
            assert_eq!(
                actual.classic_indices,
                if capacity == 0 { vec![] } else { vec![c] }
            );
            assert_eq!(
                actual.deferred,
                if capacity == 0 { vec![c] } else { vec![] }
            );
            assert_eq!(
                actual.soroban.base_fee, 100,
                "rejection is not a capacity auction"
            );
        }
    }
}

#[test]
fn overcommitted_classic_phase_removes_every_payer_candidate_and_retains_their_bids() {
    let (world, keys) = setup();
    let input = [
        wrap(
            &world,
            envelope(&world, &keys[0], false),
            &keys[3],
            500_000_000,
        ),
        wrap(
            &world,
            envelope(&world, &keys[1], false),
            &keys[3],
            500_000_000,
        ),
        wrap(
            &world,
            envelope(&world, &keys[2], true),
            &keys[3],
            2_000_000,
        ),
    ];
    let actual = preview(&world, &input).unwrap();
    assert_eq!(
        actual.rejected,
        (0..3)
            .map(|id| (id, Rejection::SharedPayerBalance))
            .collect::<Vec<_>>()
    );
    assert!(
        actual.classic_indices.is_empty()
            && actual.soroban_indices.is_empty()
            && actual.deferred.is_empty()
    );
}

#[test]
fn invalid_proof_is_not_charged_to_shared_payer_and_full_bid_is_used_at_reserve_liability_boundary()
{
    let (world, keys) = setup();
    let mut invalid = wrap(
        &world,
        envelope(&world, &keys[0], false),
        &keys[2],
        600_000_000,
    );
    let TransactionEnvelope::TxFeeBump(outer) = &mut invalid else {
        panic!()
    };
    outer.signatures = VecM::default();
    let other = wrap(
        &world,
        envelope(&world, &keys[1], true),
        &keys[2],
        600_000_000,
    );
    let actual = preview(&world, &[invalid, other]).unwrap();
    assert!(
        matches!(actual.rejected.as_slice(),[(0,Rejection::Validation(result))]
        if result.result == TransactionResultResult::TxBadAuth)
    );
    assert_eq!(actual.soroban_indices, vec![1]);
    for selling in [0, 100_000_000] {
        for delta in [-1, 0, 1] {
            let (mut world, keys) = setup();
            edit_account(&mut world, &keys[2], |account| {
                accounts::prepare_v1(account).liabilities.selling = selling
            });
            let available = 1_000_000_000 - 2 * i64::from(world.config.base_reserve) - selling;
            let input = [
                wrap(
                    &world,
                    envelope(&world, &keys[0], false),
                    &keys[2],
                    600_000_000,
                ),
                wrap(
                    &world,
                    envelope(&world, &keys[1], true),
                    &keys[2],
                    available - 600_000_000 + delta,
                ),
            ];
            let actual = preview(&world, &input).unwrap();
            assert_eq!(actual.classic_indices, vec![0]);
            assert_eq!(
                actual.soroban_indices,
                if delta > 0 { vec![] } else { vec![1] }
            );
            assert_eq!(
                actual.rejected,
                if delta > 0 {
                    vec![(1, Rejection::SharedPayerBalance)]
                } else {
                    vec![]
                }
            );
        }
    }
}

#[test]
fn source_uniqueness_is_underlying_inner_identity_and_future_starting_sequence_is_retained() {
    let (mut world, keys) = setup();
    let ordinary = envelope(&world, &keys[0], false);
    let mut soroban = envelope(&world, &keys[0], true);
    let TransactionEnvelope::Tx(inner) = &mut soroban else {
        panic!()
    };
    inner.tx.source_account = MuxedAccount::MuxedEd25519(MuxedAccountMed25519 {
        id: 9,
        ed25519: Uint256(keys[0].verifying_key().to_bytes()),
    });
    sign(&world, &mut soroban, &keys[0]);
    let wrapped = wrap(&world, soroban, &keys[2], 2_000_000);
    assert!(preview(&world, &[ordinary, wrapped])
        .err()
        .unwrap()
        .contains("duplicate underlying sources"));
    let next = accounts::starting_sequence(world.config.sequence + 1).unwrap();
    edit_account(&mut world, &keys[0], |account| {
        account.seq_num = SequenceNumber(next - 1)
    });
    let mut future = envelope(&world, &keys[0], true);
    let TransactionEnvelope::Tx(inner) = &mut future else {
        panic!()
    };
    inner.tx.seq_num = SequenceNumber(next);
    sign(&world, &mut future, &keys[0]);
    let actual = preview(&world, &[future]).unwrap();
    assert_eq!(actual.deferred, vec![0]);
    assert!(actual.rejected.is_empty() && actual.soroban_indices.is_empty());
}

#[test]
fn complete_world_commitment_and_required_context_fail_closed() {
    let (world, keys) = setup();
    let tx = envelope(&world, &keys[0], true);
    let planned = preview(&world, &[tx.clone()]).unwrap();
    for change in 0..4 {
        let mut changed = world.clone();
        match change {
            0 => changed.config.base_fee += 1,
            1 => {
                changed
                    .config
                    .classic_planning_context
                    .as_mut()
                    .unwrap()
                    .previous_hash[0] ^= 1
            }
            2 => edit_account(&mut changed, &keys[0], |account| account.balance -= 1),
            _ => changed.config.envelope_auth = EnvelopeAuthPolicy::Bypass,
        }
        assert!(planned
            .verify_current(&changed)
            .unwrap_err()
            .contains("stale"));
    }
    for change in 0..5 {
        let mut changed = world.clone();
        match change {
            0 => changed.config.classic_planning_context = None,
            1 => {
                changed
                    .config
                    .classic_planning_context
                    .as_mut()
                    .unwrap()
                    .ledger_sequence -= 1
            }
            2 => changed.config.timestamp = "1700000005".into(),
            3 => changed.config.enforce_timeout = true,
            _ => changed.captured = None,
        }
        assert!(
            preview(&changed, &[tx.clone()]).is_err(),
            "context {change}"
        );
    }
    let empty = preview(&world, &[]).unwrap();
    assert!(empty.classic_indices.is_empty() && empty.soroban_indices.is_empty());
    assert!(empty.rejected.is_empty() && empty.deferred.is_empty());
}

#[test]
fn malformed_ingress_strict_clock_and_soroban_deferral_preserve_original_state() {
    let (mut world, keys) = setup();
    let mut malformed = envelope(&world, &keys[0], true);
    let TransactionEnvelope::Tx(inner) = &mut malformed else {
        panic!()
    };
    inner.tx.fee = 0;
    sign(&world, &mut malformed, &keys[0]);
    let rejected = preview(&world, &[malformed]).unwrap();
    assert!(
        matches!(rejected.rejected.as_slice(), [(0, Rejection::Validation(result))]
        if result.result == TransactionResultResult::TxMalformed)
    );

    let mut txs = vec![
        envelope(&world, &keys[0], true),
        envelope(&world, &keys[1], true),
    ];
    let TransactionEnvelope::Tx(first) = &mut txs[0] else {
        panic!()
    };
    first.tx.fee += 100;
    sign(&world, &mut txs[0], &keys[0]);
    // Explicit captured ledger governance, not a caller-selected winner.
    let mut settings = world.captured.as_ref().unwrap().settings.clone();
    settings.insert(
        ConfigSettingId::ContractExecutionLanes,
        xdr(&ConfigSettingEntry::ContractExecutionLanes(
            ConfigSettingContractExecutionLanesV0 {
                ledger_max_tx_count: 1,
            },
        ))
        .unwrap(),
    );
    world.captured = Some(
        network::capture(
            json!({"label":"explicit single-transaction lane"}),
            settings.into_values().collect(),
            None,
            world.config.sequence,
        )
        .unwrap(),
    );
    let planned = preview(&world, &txs).unwrap();
    assert_eq!(planned.soroban_indices, vec![0]);
    assert_eq!(planned.deferred, vec![1]);
    assert_eq!(planned.soroban.base_fee, 200);
    assert!(planned.rejected.is_empty());
    assert_eq!(planned.envelopes, txs);
    world.config.enforce_timeout = true;
    let before = export(&world).unwrap();
    let timed = plan(
        &world,
        &txs,
        1_700_000_005,
        Some(1_700_000_005),
        &parallel_nomination::Policy::core_defaults([3; 16], [7; 8]),
    )
    .unwrap();
    assert_eq!(timed.soroban_indices, vec![0]);
    assert_eq!(timed.local_time, Some(1_700_000_005));
    assert_eq!(export(&world).unwrap(), before);
}

#[test]
fn original_core_shared_payer_nomination_matches_signed_world_and_canonical_set() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../fixtures/mixed-payer-core-reference.json"
    ))
    .unwrap();
    let decode = |v: &Value| serde_json::from_value::<Vec<u8>>(v.clone()).unwrap();
    let mut count = 0;
    for row in fixture["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["protocol"].as_u64() == Some(u64::from(PROFILE.1)))
    {
        let opening: LedgerHeader = read(&decode(&row["openingHeader"])).unwrap();
        let closed: LedgerHeader = read(&decode(&row["closedHeader"])).unwrap();
        assert_eq!(opening.ledger_version, PROFILE.1);
        assert_eq!(closed.ledger_seq, opening.ledger_seq + 1);
        assert_eq!(
            Sha256::digest(decode(&row["openingHeader"])).as_slice(),
            closed.previous_ledger_hash.0
        );
        let mut world = World::default();
        world.config.sequence = opening.ledger_seq;
        world.config.timestamp = opening.scp_value.close_time.0.to_string();
        world.config.base_fee = opening.base_fee;
        world.config.base_reserve = opening.base_reserve;
        world.config.network = Sha256::digest(row["networkPassphrase"].as_str().unwrap()).to_vec();
        assert!(matches!(
            world.config.envelope_auth,
            EnvelopeAuthPolicy::Enforce
        ));
        assert!(matches!(
            world.config.contract_auth,
            ContractAuthPolicy::Enforce
        ));
        world.config.classic_planning_context = Some(classic_selection::Context {
            ledger_sequence: opening.ledger_seq,
            previous_hash: closed.previous_ledger_hash.0,
            maximum_operations: opening.max_tx_set_size,
            maximum_bytes: 2 * 1024 * 1024,
            comparison_seed: [7; 8],
        });
        for value in row["before"].as_array().unwrap() {
            let bytes = decode(value);
            let entry: LedgerEntry = read(&bytes).unwrap();
            world
                .entries
                .insert(xdr(&entry.to_key()).unwrap(), (bytes, None));
        }
        let settings = row["configuration"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| {
                let entry: LedgerEntry = read(&decode(value)).unwrap();
                let LedgerEntryData::ConfigSetting(setting) = entry.data else {
                    panic!("captured configuration entry")
                };
                xdr(&setting).unwrap()
            })
            .collect();
        world.captured = Some(
            network::capture(
                json!({"label":"Actual Core shared-payer nomination; original accounts/settings"}),
                settings,
                None,
                opening.ledger_seq,
            )
            .unwrap(),
        );
        let envelopes = row["candidates"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| read::<TransactionEnvelope>(&decode(value)).unwrap())
            .collect::<Vec<_>>();
        let expected: Vec<usize> = serde_json::from_value(row["selectedIndices"].clone()).unwrap();
        let before = export(&world).unwrap();
        for reverse in [false, true] {
            let mut input = envelopes.clone();
            if reverse {
                input.reverse();
            }
            let actual = plan(
                &world,
                &input,
                closed.scp_value.close_time.0,
                None,
                &parallel_nomination::Policy::core_defaults([3; 16], [7; 8]),
            )
            .unwrap();
            assert_eq!(
                actual.envelopes, input,
                "retain original full signed wrappers"
            );
            let mut indices = actual
                .classic_indices
                .iter()
                .chain(&actual.soroban_indices)
                .map(|&index| if reverse { 1 - index } else { index })
                .collect::<Vec<_>>();
            indices.sort_unstable();
            assert_eq!(indices, expected, "{}", row["name"]);
            assert_eq!(
                xdr(&actual.selected.wire).unwrap(),
                decode(&row["set"]),
                "{}",
                row["name"]
            );
            assert_eq!(actual.selected.hash.to_vec(), decode(&row["hash"]));
            let (classic_index, soroban_index) = if reverse { (1, 0) } else { (0, 1) };
            if row["name"] == "affordable" {
                assert!(actual.deferred.is_empty() && actual.rejected.is_empty());
                assert_eq!(actual.selected.maximum_sequences.len(), 2);
            } else {
                assert_eq!(
                    actual.rejected,
                    vec![(soroban_index, Rejection::SharedPayerBalance)]
                );
                assert_eq!(
                    actual.deferred,
                    if row["name"] == "classic-deferred" {
                        vec![classic_index]
                    } else {
                        vec![]
                    }
                );
            }
            actual.verify_current(&world).unwrap();
            let reserved = actual.reserve_fees(&world).unwrap();
            let LedgerCloseMeta::V2(meta) =
                read::<LedgerCloseMeta>(&decode(&row["metadata"])).unwrap()
            else {
                panic!("P28/P29 full fee-processing metadata")
            };
            assert_eq!(reserved.charges.len(), meta.tx_processing.len());
            let mut expected_entries = world.entries.clone();
            for (charge, captured) in reserved.charges.iter().zip(meta.tx_processing.iter()) {
                let tx = &input[charge.input_index];
                let identity = envelope_auth::envelope_hash(
                    world.config.network.as_slice().try_into().unwrap(),
                    tx,
                )
                .unwrap();
                assert_eq!(identity, captured.result.transaction_hash.0);
                assert_eq!(
                    charge.changes, captured.fee_processing,
                    "exact fee phase, before any body/refund: {}",
                    row["name"]
                );
                let mut delta = 0;
                for change in charge.changes.0.iter() {
                    match change {
                        LedgerEntryChange::State(entry) => {
                            assert_eq!(
                                expected_entries[&xdr(&entry.to_key()).unwrap()].0,
                                xdr(entry).unwrap()
                            );
                            let LedgerEntryData::Account(account) = &entry.data else {
                                panic!("payer account")
                            };
                            delta += account.balance;
                        }
                        LedgerEntryChange::Updated(entry) => {
                            let LedgerEntryData::Account(account) = &entry.data else {
                                panic!("payer account")
                            };
                            delta -= account.balance;
                            expected_entries
                                .insert(xdr(&entry.to_key()).unwrap(), (xdr(entry).unwrap(), None));
                        }
                        _ => panic!("fee processing must not create/remove entries"),
                    }
                }
                assert_eq!(charge.charged, delta);
            }
            assert_eq!(
                reserved.world.entries, expected_entries,
                "all selected debits and no sequence/body/refund effect"
            );
            assert_eq!(reserved.world.config.sequence, closed.ledger_seq);
            assert_eq!(
                reserved.world.config.timestamp,
                closed.scp_value.close_time.0.to_string()
            );
            assert_eq!(reserved.plan.selected.hash.to_vec(), decode(&row["hash"]));
            let applied = reserved.apply_classic(true).unwrap();
            assert_eq!(applied.outcomes.len(), applied.plan.classic_indices.len());
            assert_eq!(
                applied.soroban_charges.len(),
                applied.plan.soroban_indices.len()
            );
            for (index, outcome) in &applied.outcomes {
                assert!(outcome.included);
                let identity = envelope_auth::envelope_hash(
                    world.config.network.as_slice().try_into().unwrap(),
                    &input[*index],
                )
                .unwrap();
                let captured = meta
                    .tx_processing
                    .iter()
                    .find(|item| item.result.transaction_hash.0 == identity)
                    .unwrap();
                assert_eq!(outcome.result, captured.result.result, "{}", row["name"]);
                assert_eq!(outcome.fee_changes, captured.fee_processing);
                assert_eq!(
                    outcome.metadata.as_ref().unwrap(),
                    &captured.tx_apply_processing,
                    "original Core Classic metadata after all fees: {}",
                    row["name"]
                );
                let TransactionMeta::V4(changes) = &captured.tx_apply_processing else {
                    panic!("current Core Classic metadata");
                };
                for change in changes
                    .tx_changes_before
                    .0
                    .iter()
                    .chain(changes.operations.iter().flat_map(|op| op.changes.0.iter()))
                    .chain(changes.tx_changes_after.0.iter())
                {
                    match change {
                        LedgerEntryChange::State(entry) => {
                            assert_eq!(
                                expected_entries[&xdr(&entry.to_key()).unwrap()].0,
                                xdr(entry).unwrap()
                            );
                        }
                        LedgerEntryChange::Created(entry) | LedgerEntryChange::Updated(entry) => {
                            expected_entries
                                .insert(xdr(&entry.to_key()).unwrap(), (xdr(entry).unwrap(), None));
                        }
                        LedgerEntryChange::Removed(key) => {
                            assert!(expected_entries.remove(&xdr(key).unwrap()).is_some());
                        }
                        _ => panic!("unexpected restoration in the original Classic capture"),
                    }
                }
            }
            assert_eq!(
                applied.world.entries, expected_entries,
                "Classic effects retain every prior fee and do not run a Soroban body/refund"
            );
            let prepared = applied.prepare_soroban().unwrap();
            assert_eq!(
                prepared.classic_outcomes.len(),
                prepared.plan.classic_indices.len()
            );
            assert_eq!(prepared.soroban.len(), prepared.plan.soroban_indices.len());
            for (charge, preapply) in &prepared.soroban {
                assert_eq!(preapply.envelope, input[charge.input_index]);
                assert!(matches!(
                    preapply.result,
                    TransactionResultResult::TxSuccess(_)
                ));
                let identity = envelope_auth::envelope_hash(
                    world.config.network.as_slice().try_into().unwrap(),
                    &preapply.envelope,
                )
                .unwrap();
                let captured = meta
                    .tx_processing
                    .iter()
                    .find(|item| item.result.transaction_hash.0 == identity)
                    .unwrap();
                let TransactionMeta::V4(changes) = &captured.tx_apply_processing else {
                    panic!("current Core Soroban metadata");
                };
                assert_eq!(
                    preapply.changes, changes.tx_changes_before,
                    "original Core Soroban preapply after Classic bodies: {}",
                    row["name"]
                );
                for change in preapply.changes.0.iter() {
                    match change {
                        LedgerEntryChange::State(entry) => assert_eq!(
                            expected_entries[&xdr(&entry.to_key()).unwrap()].0,
                            xdr(entry).unwrap()
                        ),
                        LedgerEntryChange::Updated(entry) => {
                            expected_entries
                                .insert(xdr(&entry.to_key()).unwrap(), (xdr(entry).unwrap(), None));
                        }
                        _ => panic!("preapply must not execute a footprint or create accounts"),
                    }
                }
            }
            assert_eq!(
                prepared.world.entries, expected_entries,
                "every preapply and no Soroban body/refund effect"
            );
            assert_eq!(prepared.world.config.counter, world.config.counter);
            let bodies = prepared
                .execute_bodies(transactions::SelectedMetadata {
                    fee_events: true,
                    ..Default::default()
                })
                .unwrap();
            let settled = bodies.settle().unwrap();
            assert_eq!(
                settled.classic_outcomes.len(),
                settled.plan.classic_indices.len()
            );
            for (charge, outcome) in &settled.soroban {
                let reply = &outcome.reply;
                let identity = envelope_auth::envelope_hash(
                    world.config.network.as_slice().try_into().unwrap(),
                    &input[charge.input_index],
                )
                .unwrap();
                let captured = meta
                    .tx_processing
                    .iter()
                    .find(|item| item.result.transaction_hash.0 == identity)
                    .unwrap();
                let result: TransactionResult =
                    read(&reply.1[reply.0["transactionResult"].as_u64().unwrap() as usize])
                        .unwrap();
                assert_eq!(
                    result, captured.result.result,
                    "full original Core nested result and fee: {}",
                    row["name"]
                );
                let TransactionMeta::V4(changes) = &captured.tx_apply_processing else {
                    panic!("Core V4")
                };
                assert_eq!(
                    outcome.metadata, captured.tx_apply_processing,
                    "full original Core Soroban metadata: {}",
                    row["name"]
                );
                assert_eq!(
                    outcome.post_fee_changes,
                    captured.post_tx_apply_fee_processing
                );
                assert_eq!(outcome.result, result);
                let mut refund_changes = Vec::new();
                for phase in reply.0["txChangesAfter"].as_array().unwrap() {
                    refund_changes.push(LedgerEntryChange::State(
                        read(&reply.1[phase["before"].as_u64().unwrap() as usize]).unwrap(),
                    ));
                    refund_changes.push(LedgerEntryChange::Updated(
                        read(&reply.1[phase["after"].as_u64().unwrap() as usize]).unwrap(),
                    ));
                }
                assert_eq!(
                    refund_changes,
                    captured.post_tx_apply_fee_processing.0.to_vec(),
                    "Core post-set refund metadata"
                );
                assert!(
                    changes.tx_changes_after.0.is_empty(),
                    "parallel refunds belong to the ledger post-set phase"
                );
            }
            assert_eq!(
                settled.fee_pool_after(opening.fee_pool).unwrap(),
                closed.fee_pool,
                "original Core fee pool after actual delivered refunds"
            );
            let final_entries = row["after"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| {
                    let bytes = decode(v);
                    let entry: LedgerEntry = read(&bytes).unwrap();
                    (xdr(&entry.to_key()).unwrap(), (bytes, None))
                })
                .collect::<BTreeMap<_, _>>();
            assert_eq!(
                settled.world.entries, final_entries,
                "original Core final account state: {}",
                row["name"]
            );
            assert_eq!(
                export(&world).unwrap(),
                before,
                "planning/reservation must not publish an incomplete ledger"
            );
        }
        count += 1;
    }
    assert_eq!(count, 3);
}

#[test]
fn selected_fee_amount_partitions_full_wrapper_once_and_saturates_component_products() {
    let (world, keys) = setup();
    let classic = envelope(&world, &keys[0], false);
    let soroban = envelope(&world, &keys[1], true);
    let wrapped = wrap(&world, soroban.clone(), &keys[2], 2_000_000);
    assert_eq!(fees::amount(&classic, 100).unwrap(), 100);
    assert_eq!(fees::amount(&soroban, 100).unwrap(), 1_000_100);
    assert_eq!(fees::amount(&wrapped, 100).unwrap(), 1_000_200);
    assert_eq!(fees::amount(&wrapped, 0).unwrap(), 1_000_000);
    assert_eq!(fees::amount(&wrapped, i64::MAX).unwrap(), 2_000_000);
    assert!(fees::amount(&wrapped, -1).is_err());
    let mut deficit = wrapped.clone();
    let TransactionEnvelope::TxFeeBump(ref mut outer) = deficit else {
        panic!()
    };
    outer.tx.fee = 999_999;
    assert!(fees::amount(&deficit, 100)
        .unwrap_err()
        .contains("inclusion bid"));
    let TransactionEnvelope::TxFeeBump(ref mut outer) = deficit else {
        panic!()
    };
    outer.tx.fee = -1;
    assert!(fees::amount(&deficit, 100)
        .unwrap_err()
        .contains("fee container"));
    assert!(fees::amount(&TransactionEnvelope::TxV0(Default::default()), 100).is_err());
}

#[test]
fn selected_fee_debit_caps_at_balance_and_rejects_corrupt_account_state_atomically() {
    let (mut world, keys) = setup();
    let tx = envelope(&world, &keys[0], false);
    let account_id = fixture_signing::account_id(&keys[0]);
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount { account_id })).unwrap();
    edit_account(&mut world, &keys[0], |account| account.balance = 50);
    let before: LedgerEntry = read(&world.entries[&key].0).unwrap();
    let charged = fees::charge(&mut world, &tx, 100, 7).unwrap();
    assert_eq!(charged.charged, 50);
    assert_eq!(charged.input_index, 7);
    let mut expected = before.clone();
    let LedgerEntryData::Account(ref mut account) = expected.data else {
        panic!()
    };
    account.balance = 0;
    expected.last_modified_ledger_seq = world.config.sequence;
    assert_eq!(world.entries[&key].0, xdr(&expected).unwrap());
    assert_eq!(
        charged.changes.0.as_slice(),
        &[
            LedgerEntryChange::State(before),
            LedgerEntryChange::Updated(expected),
        ]
    );
    for corruption in [0, 1, 2, 3] {
        let (mut damaged, _) = setup();
        match corruption {
            0 => {
                damaged.entries.remove(&key);
            }
            1 => {
                damaged.entries.insert(
                    key.clone(),
                    (
                        xdr(&LedgerEntry {
                            data: LedgerEntryData::ConfigSetting(
                                ConfigSettingEntry::ContractMaxSizeBytes(1),
                            ),
                            ..Default::default()
                        })
                        .unwrap(),
                        None,
                    ),
                );
            }
            2 => edit_account(&mut damaged, &keys[0], |account| account.balance = -1),
            _ => {
                damaged.entries.insert(key.clone(), (vec![], None));
            }
        }
        let before = export(&damaged).unwrap();
        assert!(fees::charge(&mut damaged, &tx, 100, 0).is_err());
        assert_eq!(
            export(&damaged).unwrap(),
            before,
            "failed fee reservation is atomic"
        );
    }
}

#[test]
fn fee_phase_failure_in_either_lane_never_publishes_partial_reservations() {
    let (world, keys) = setup();
    let inputs = [
        envelope(&world, &keys[0], false),
        envelope(&world, &keys[1], true),
    ];
    let normal = preview(&world, &inputs)
        .unwrap()
        .reserve_fees(&world)
        .unwrap();
    assert_eq!(normal.charges.len(), 2);
    assert_eq!(normal.charges[0].input_index, 0);
    assert_eq!(normal.charges[1].input_index, 1);
    for missing in [0, 1] {
        let selected = preview(&world, &inputs).unwrap();
        let mut damaged = world.clone();
        let identity = fixture_signing::account_id(&keys[missing]);
        let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
            account_id: identity,
        }))
        .unwrap();
        damaged.entries.remove(&key);
        let before = export(&damaged).unwrap();
        // Exercise the private processing boundary, not the public plan fence:
        // the latter rejects this changed world before any reservation starts.
        assert_eq!(
            fees::reserve_selected(selected, &damaged).err().unwrap(),
            if missing == 0 {
                "missing validated Classic account"
            } else {
                "selected fee source is absent"
            }
        );
        assert_eq!(export(&damaged).unwrap(), before);
    }
}

#[test]
fn mixed_fee_reservation_rejects_stale_plan_and_ledger_overflow_without_publication() {
    let (mut world, keys) = setup();
    let tx = envelope(&world, &keys[0], false);
    let selected = preview(&world, &[tx]).unwrap();
    edit_account(&mut world, &keys[0], |account| account.balance -= 1);
    let before = export(&world).unwrap();
    assert!(selected
        .reserve_fees(&world)
        .err()
        .unwrap()
        .contains("stale"));
    assert_eq!(export(&world).unwrap(), before);
    world.config.sequence = u32::MAX;
    world
        .config
        .classic_planning_context
        .as_mut()
        .unwrap()
        .ledger_sequence = u32::MAX;
    let selected = preview(&world, &[]).unwrap();
    let before = export(&world).unwrap();
    assert!(selected
        .reserve_fees(&world)
        .err()
        .unwrap()
        .contains("ledger sequence overflow"));
    assert_eq!(export(&world).unwrap(), before);
}

#[test]
fn selected_classic_tokens_preserve_canonical_ingress_and_closing_ledger_seals() {
    let (world, keys) = setup();
    let before = export(&world).unwrap();
    let ordinary = envelope(&world, &keys[0], false);
    let wrapped = wrap(&world, ordinary.clone(), &keys[2], 1_000);
    for tx in [ordinary, wrapped] {
        let mut candidate = world.clone();
        let token = classic::SelectedFee::prepare(&mut candidate, &tx, 100).unwrap();
        assert!(token.charged() > 0);
        assert_eq!(token.changes().0.len(), 2);
        candidate.config.sequence += 1;
        let after_reservation = export(&candidate).unwrap();
        assert_eq!(
            token
                .apply(&mut candidate, None, true, &BTreeMap::new())
                .err()
                .unwrap(),
            "fee phase does not match original envelope/closing ledger"
        );
        assert_eq!(export(&candidate).unwrap(), after_reservation);
    }
    let mut candidate = world.clone();
    assert_eq!(
        classic::SelectedFee::prepare(
            &mut candidate,
            &TransactionEnvelope::TxV0(Default::default()),
            100,
        )
        .err()
        .unwrap(),
        "selected Classic fee requires canonical ingress"
    );
    let soroban = envelope(&world, &keys[1], true);
    assert!(classic::SelectedFee::prepare(&mut candidate, &soroban, 100).is_err());
    assert_eq!(export(&candidate).unwrap(), before);
    assert_eq!(export(&world).unwrap(), before);
}

#[test]
fn mixed_classic_application_consumes_only_prepared_tokens_and_keeps_outer_world_private() {
    let (world, keys) = setup();
    let inputs = [
        envelope(&world, &keys[0], false),
        envelope(&world, &keys[1], false),
        envelope(&world, &keys[2], true),
    ];
    let before = export(&world).unwrap();
    let reserved = preview(&world, &inputs)
        .unwrap()
        .reserve_fees(&world)
        .unwrap();
    let expected_order = reserved
        .plan
        .selected
        .classic_order
        .iter()
        .map(|&i| reserved.plan.classic_indices[i])
        .collect::<Vec<_>>();
    let applied = reserved.apply_classic(true).unwrap();
    assert_eq!(
        applied.outcomes.iter().map(|(i, _)| *i).collect::<Vec<_>>(),
        expected_order
    );
    assert!(applied.outcomes.iter().all(
        |(_, o)| o.included && matches!(o.result.result, TransactionResultResult::TxSuccess(_))
    ));
    assert_eq!(applied.soroban_charges.len(), 1);
    assert_eq!(applied.soroban_charges[0].input_index, 2);
    for (index, key) in keys.iter().take(3).enumerate() {
        let account_key = xdr(&LedgerKey::Account(LedgerKeyAccount {
            account_id: fixture_signing::account_id(key),
        }))
        .unwrap();
        let entry: LedgerEntry = read(&applied.world.entries[&account_key].0).unwrap();
        let LedgerEntryData::Account(account) = entry.data else {
            panic!("account");
        };
        assert_eq!(account.seq_num.0, (100i64 << 32) + i64::from(index < 2));
        assert_eq!(
            account.balance,
            1_000_000_000 - if index < 2 { 100 } else { 1_000_100 }
        );
    }
    // The closing-ledger seal still applies inside the owned mixed phase.
    let mut reserved = preview(&world, &inputs)
        .unwrap()
        .reserve_fees(&world)
        .unwrap();
    reserved.world.config.timestamp = "1700000006".into();
    assert_eq!(
        reserved.apply_classic(true).err().unwrap(),
        "fee phase does not match original envelope/closing ledger"
    );
    assert_eq!(export(&world).unwrap(), before);
}

fn current_account(world: &World, key: &SigningKey) -> AccountEntry {
    let encoded = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: fixture_signing::account_id(key),
    }))
    .unwrap();
    let entry: LedgerEntry = read(&world.entries[&encoded].0).unwrap();
    let LedgerEntryData::Account(account) = entry.data else {
        panic!("account");
    };
    account
}

#[test]
fn post_fee_negative_source_balance_cannot_publish_sequence_or_body_effects() {
    for soroban in [false, true] {
        for wrapped in [false, true] {
            for corrupt in [false, true] {
                let (world, keys) = setup();
                let mut input = envelope(&world, &keys[0], soroban);
                if wrapped {
                    input = wrap(&world, input, &keys[2], 2_000_000);
                }
                let before = export(&world).unwrap();
                let mut reserved = preview(&world, &[input])
                    .unwrap()
                    .reserve_fees(&world)
                    .unwrap();
                let paid_source = current_account(&reserved.world, &keys[0]);
                let paid_payer = current_account(&reserved.world, &keys[2]);
                if corrupt {
                    // Fault at the private post-fee boundary, not an admitted
                    // negative-balance ledger or a Core parity witness.
                    edit_account(&mut reserved.world, &keys[0], |account| {
                        account.balance = -1
                    });
                }
                let result = reserved
                    .apply_classic(true)
                    .and_then(|applied| applied.prepare_soroban());
                if corrupt {
                    assert_eq!(result.err().unwrap(), "fee source balance overflow");
                } else {
                    let prepared = result.unwrap();
                    let source = current_account(&prepared.world, &keys[0]);
                    assert_eq!(source.seq_num.0, paid_source.seq_num.0 + 1);
                    assert_eq!(source.balance, paid_source.balance, "no second debit");
                    assert_eq!(current_account(&prepared.world, &keys[2]), paid_payer);
                    if soroban {
                        assert_eq!(prepared.soroban.len(), 1);
                        assert!(matches!(
                            prepared.soroban[0].1.result,
                            TransactionResultResult::TxSuccess(_)
                        ));
                    } else {
                        assert_eq!(prepared.classic_outcomes.len(), 1);
                        assert!(matches!(
                            prepared.classic_outcomes[0].1.result.result,
                            TransactionResultResult::TxSuccess(_)
                                | TransactionResultResult::TxFeeBumpInnerSuccess(_)
                        ));
                    }
                }
                assert_eq!(
                    export(&world).unwrap(),
                    before,
                    "private fee/body stages never publish a partial ledger"
                );
            }
        }
    }
}

#[test]
fn settlement_rejects_corrupted_result_totals_without_publishing_a_fee_pool() {
    for corrupt in [0, 1, 2] {
        let (world, keys) = setup();
        let inputs = [
            envelope(&world, &keys[0], false),
            envelope(&world, &keys[1], false),
        ];
        let before = export(&world).unwrap();
        let mut bodies = preview(&world, &inputs)
            .unwrap()
            .reserve_fees(&world)
            .unwrap()
            .apply_classic(true)
            .unwrap()
            .prepare_soroban()
            .unwrap()
            .execute_bodies(Default::default())
            .unwrap();
        assert_eq!(bodies.classic_outcomes.len(), 2);
        match corrupt {
            // Corrupt only the private result boundary. These values cannot
            // be submitted as trusted charges through the public planner.
            1 => bodies.classic_outcomes[0].1.result.fee_charged = -1,
            2 => {
                bodies.classic_outcomes[0].1.result.fee_charged = i64::MAX;
                bodies.classic_outcomes[1].1.result.fee_charged = 1;
            }
            _ => {}
        }
        let result = bodies.settle();
        match corrupt {
            1 => assert_eq!(result.err().unwrap(), "negative settled fee"),
            2 => assert_eq!(result.err().unwrap(), "settled fee-pool overflow"),
            _ => {
                let settled = result.unwrap();
                assert_eq!(settled.fee_pool_delta, 200);
                assert_eq!(settled.fee_pool_after(17).unwrap(), 217);
                for key in &keys[..2] {
                    let account = current_account(&settled.world, key);
                    assert_eq!(account.balance, 999_999_900);
                    assert_eq!(account.seq_num.0, (100i64 << 32) + 1);
                }
            }
        }
        assert_eq!(export(&world).unwrap(), before);
    }
}

#[test]
fn selected_soroban_phase_rejects_missing_resources_and_inconsistent_reservations_purely() {
    let (world, keys) = setup();
    let input = envelope(&world, &keys[0], true);
    let mut legacy = world.clone();
    assert_eq!(
        classic::preapply_soroban(
            &mut legacy,
            &TransactionEnvelope::TxV0(Default::default()),
            None
        )
        .err()
        .unwrap(),
        "selected Soroban preapply requires canonical ingress"
    );
    assert_eq!(export(&legacy).unwrap(), export(&world).unwrap());
    for case in 0..3 {
        let mut invalid = input.clone();
        let TransactionEnvelope::Tx(inner) = &mut invalid else {
            panic!("v1")
        };
        if case == 0 {
            inner.tx.ext = TransactionExt::V0;
        } else {
            let TransactionExt::V1(data) = &mut inner.tx.ext else {
                panic!("resources")
            };
            data.resource_fee = if case == 1 { -1 } else { (1i64 << 50) + 1 };
        }
        sign(&world, &mut invalid, &keys[0]);
        let mut candidate = world.clone();
        let before = export(&candidate).unwrap();
        assert_eq!(
            classic::preapply_soroban(&mut candidate, &invalid, None)
                .err()
                .unwrap(),
            if case == 0 {
                "missing selected Soroban resources"
            } else {
                "invalid selected Soroban resource allowance"
            }
        );
        assert_eq!(export(&candidate).unwrap(), before);
    }
    for case in 0..3 {
        let mut prepared = preview(&world, &[input.clone()])
            .unwrap()
            .reserve_fees(&world)
            .unwrap()
            .apply_classic(true)
            .unwrap()
            .prepare_soroban()
            .unwrap();
        let (charge, mut preapply) = prepared.soroban.pop().unwrap();
        let charged = if case == 1 { 999_999 } else { charge.charged };
        if case == 0 {
            let TransactionEnvelope::Tx(inner) = &mut preapply.envelope else {
                panic!("v1")
            };
            inner.tx.ext = TransactionExt::V0;
        }
        let before = export(&prepared.world).unwrap();
        let result = transactions::execute_selected(
            &prepared.world,
            preapply,
            charged,
            [17; 32],
            Default::default(),
        );
        if case < 2 {
            assert_eq!(
                result.err().unwrap(),
                if case == 0 {
                    "invalid selected Soroban fee container"
                } else {
                    "inconsistent selected Soroban reservation"
                }
            );
        } else {
            let (mut candidate, pending) = result.unwrap();
            let settled = pending.settle(&mut candidate).unwrap();
            assert!(matches!(
                settled.result.result,
                TransactionResultResult::TxSuccess(_)
            ));
            assert_eq!(
                settled.result.fee_charged,
                charge.charged - settled.refunded
            );
            assert!(settled.refunded > 0);
        }
        assert_eq!(
            export(&prepared.world).unwrap(),
            before,
            "body preparation never publishes a partial caller world"
        );
    }
}

#[test]
fn all_soroban_sources_are_prepared_without_double_fees_bodies_or_refunds() {
    let (world, keys) = setup();
    let inputs = [
        envelope(&world, &keys[0], true),
        wrap(
            &world,
            envelope(&world, &keys[1], true),
            &keys[2],
            2_000_000,
        ),
    ];
    let before = export(&world).unwrap();
    let applied = preview(&world, &inputs)
        .unwrap()
        .reserve_fees(&world)
        .unwrap()
        .apply_classic(true)
        .unwrap();
    let fee_state = applied.world.clone();
    let prepared = applied.prepare_soroban().unwrap();
    assert_eq!(prepared.soroban.len(), 2);
    assert!(prepared.classic_outcomes.is_empty());
    for key in &keys {
        assert_eq!(
            current_account(&prepared.world, key).balance,
            current_account(&fee_state, key).balance,
            "no second debit or early refund"
        );
    }
    for key in &keys[..2] {
        assert_eq!(
            current_account(&prepared.world, key).seq_num.0,
            (100i64 << 32) + 1
        );
    }
    assert_eq!(
        current_account(&prepared.world, &keys[2]).seq_num.0,
        100i64 << 32
    );
    assert_eq!(prepared.world.config.counter, fee_state.config.counter);
    let archive = |world: &World| {
        world
            .archive
            .iter()
            .map(|(key, value)| {
                (
                    key.clone(),
                    value.entry.clone(),
                    value.live_until,
                    value.archived_at,
                )
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(archive(&prepared.world), archive(&fee_state));
    assert_eq!(prepared.world.ttl_entries, fee_state.ttl_entries);
    for (charge, preapply) in &prepared.soroban {
        assert!(matches!(
            preapply.result,
            TransactionResultResult::TxSuccess(_)
        ));
        assert_eq!(preapply.envelope, inputs[charge.input_index]);
        let inner = selected_classic::inner_v1(&preapply.envelope).unwrap();
        assert_eq!(
            preapply.inner_size as usize,
            xdr(&TransactionEnvelope::Tx(inner.clone())).unwrap().len()
        );
        assert!(preapply.non_refundable > 0);
        assert!(!preapply.changes.0.is_empty());
    }
    assert_eq!(export(&world).unwrap(), before);
}

#[test]
fn soroban_preapply_rechecks_inner_authority_but_does_not_revalidate_outer_proof() {
    for invalid_inner in [false, true] {
        let (world, keys) = setup();
        let input = wrap(
            &world,
            envelope(&world, &keys[0], true),
            &keys[1],
            2_000_000,
        );
        let mut applied = preview(&world, &[input])
            .unwrap()
            .reserve_fees(&world)
            .unwrap()
            .apply_classic(true)
            .unwrap();
        edit_account(&mut applied.world, &keys[1], |account| {
            account.thresholds.0[0] = 0
        });
        if invalid_inner {
            edit_account(&mut applied.world, &keys[0], |account| {
                account.thresholds.0[0] = 0
            });
        }
        let paid = current_account(&applied.world, &keys[1]).balance;
        let prepared = applied.prepare_soroban().unwrap();
        let preapply = &prepared.soroban[0].1;
        if invalid_inner {
            assert_eq!(preapply.result, TransactionResultResult::TxBadAuth);
        } else {
            assert!(matches!(
                preapply.result,
                TransactionResultResult::TxSuccess(_)
            ));
        }
        assert_eq!(
            current_account(&prepared.world, &keys[0]).seq_num.0,
            (100i64 << 32) + 1
        );
        assert_eq!(current_account(&prepared.world, &keys[1]).balance, paid);
        assert_eq!(prepared.world.config.counter, world.config.counter);
    }
}

#[test]
fn bad_sequence_preapply_still_consumes_matching_preauth_without_advancing_again() {
    let (mut world, keys) = setup();
    let mut input = envelope(&world, &keys[0], true);
    let hash =
        envelope_auth::envelope_hash(world.config.network.as_slice().try_into().unwrap(), &input)
            .unwrap();
    let TransactionEnvelope::Tx(inner) = &mut input else {
        panic!("ordinary");
    };
    inner.signatures = VecM::default();
    edit_account(&mut world, &keys[0], |account| {
        account.thresholds.0[0] = 0;
        account.num_sub_entries = 1;
        account.signers = vec![Signer {
            key: SignerKey::PreAuthTx(Uint256(hash)),
            weight: 1,
        }]
        .try_into()
        .unwrap();
    });
    let mut applied = preview(&world, &[input])
        .unwrap()
        .reserve_fees(&world)
        .unwrap()
        .apply_classic(true)
        .unwrap();
    edit_account(&mut applied.world, &keys[0], |account| {
        account.seq_num.0 += 1
    });
    let paid = current_account(&applied.world, &keys[0]).balance;
    let prepared = applied.prepare_soroban().unwrap();
    assert_eq!(
        prepared.soroban[0].1.result,
        TransactionResultResult::TxBadSeq
    );
    let actual = current_account(&prepared.world, &keys[0]);
    assert_eq!(actual.seq_num.0, (100i64 << 32) + 1);
    assert!(actual.signers.is_empty());
    assert_eq!(actual.num_sub_entries, 0);
    assert_eq!(actual.balance, paid);
    assert!(!prepared.soroban[0].1.changes.0.is_empty());
    let settled = prepared
        .execute_bodies(transactions::SelectedMetadata::default())
        .unwrap()
        .settle()
        .unwrap();
    assert_eq!(settled.soroban[0].1.reply.0["signerCleanup"], 1);
    assert!(current_account(&settled.world, &keys[0]).signers.is_empty());
    assert_eq!(
        settled.soroban[0].1.result.result,
        TransactionResultResult::TxBadSeq
    );
}

#[test]
fn soroban_preapply_missing_source_and_late_infrastructure_failure_remain_distinct() {
    let (world, keys) = setup();
    let inputs = [
        envelope(&world, &keys[0], true),
        envelope(&world, &keys[1], true),
    ];
    let before = export(&world).unwrap();
    for malformed in [false, true] {
        let mut applied = preview(&world, &inputs)
            .unwrap()
            .reserve_fees(&world)
            .unwrap()
            .apply_classic(true)
            .unwrap();
        let last = applied.soroban_charges.last().unwrap().input_index;
        let source = accounts::from_muxed(
            &selected_classic::inner_v1(&inputs[last])
                .unwrap()
                .tx
                .source_account,
        );
        let key = xdr(&LedgerKey::Account(LedgerKeyAccount { account_id: source })).unwrap();
        if malformed {
            applied.world.entries.insert(key, (vec![1], None));
            assert!(
                applied.prepare_soroban().is_err(),
                "decode failure cannot publish the earlier private preapply"
            );
        } else {
            applied.world.entries.remove(&key);
            let prepared = applied.prepare_soroban().unwrap();
            assert_eq!(
                prepared.soroban.last().unwrap().1.result,
                TransactionResultResult::TxNoAccount
            );
            assert!(matches!(
                prepared.soroban[0].1.result,
                TransactionResultResult::TxSuccess(_)
            ));
        }
        assert_eq!(export(&world).unwrap(), before);
    }
}

#[test]
fn all_selected_bodies_finish_before_shared_payer_refunds() {
    let (world, keys) = setup();
    let inputs = [0, 1].map(|i| {
        wrap(
            &world,
            envelope(&world, &keys[i], true),
            &keys[2],
            2_000_000,
        )
    });
    let original = export(&world).unwrap();
    let prepared = preview(&world, &inputs)
        .unwrap()
        .reserve_fees(&world)
        .unwrap()
        .apply_classic(true)
        .unwrap()
        .prepare_soroban()
        .unwrap();
    let reserved = current_account(&prepared.world, &keys[2]).balance;
    let sources = [
        current_account(&prepared.world, &keys[0]),
        current_account(&prepared.world, &keys[1]),
    ];
    let mut bodies = prepared
        .execute_bodies(transactions::SelectedMetadata {
            fee_events: true,
            ..Default::default()
        })
        .unwrap();
    assert_eq!(
        current_account(&bodies.world, &keys[2]).balance,
        reserved,
        "no refund during either body"
    );
    // A subsequent body debit must survive post-set settlement; the token must
    // never restore the reservation-time copy of the shared fee payer.
    let key = account_key(&keys[2]);
    let before: LedgerEntry = read(&bodies.world.entries[&key].0).unwrap();
    let after =
        transactions::charged_account(&before, -7, None, bodies.world.config.sequence).unwrap();
    bodies
        .world
        .entries
        .insert(key, (xdr(&after).unwrap(), None));
    let settled = bodies.settle().unwrap();
    let refunded: i64 = settled
        .soroban
        .iter()
        .map(|(_, outcome)| {
            let reply = &outcome.reply;
            assert!(matches!(
                settled_result(reply).result,
                TransactionResultResult::TxFeeBumpInnerSuccess(_)
            ));
            assert_eq!(reply.0["fees"]["inclusionCharged"], "200");
            reply.0["fees"]["refunded"]
                .as_str()
                .unwrap()
                .parse::<i64>()
                .unwrap()
        })
        .sum();
    assert!(refunded > 0);
    assert_eq!(
        current_account(&settled.world, &keys[2]).balance,
        reserved - 7 + refunded
    );
    for i in 0..2 {
        assert_eq!(current_account(&settled.world, &keys[i]), sources[i]);
    }
    assert_eq!(
        export(&world).unwrap(),
        original,
        "private result remains unpublished"
    );
}

#[test]
fn selected_preapply_failures_keep_original_codes_and_refund_without_running_bodies() {
    for bad_sequence in [false, true] {
        let (world, keys) = setup();
        let input = wrap(
            &world,
            envelope(&world, &keys[0], true),
            &keys[2],
            2_000_000,
        );
        let mut applied = preview(&world, &[input])
            .unwrap()
            .reserve_fees(&world)
            .unwrap()
            .apply_classic(true)
            .unwrap();
        let key = account_key(&keys[0]);
        let mut entry: LedgerEntry = read(&applied.world.entries[&key].0).unwrap();
        let LedgerEntryData::Account(account) = &mut entry.data else {
            panic!("account")
        };
        if bad_sequence {
            account.seq_num.0 += 1;
        } else {
            account.thresholds.0[0] = 0;
        }
        applied
            .world
            .entries
            .insert(key, (xdr(&entry).unwrap(), None));
        let prepared = applied.prepare_soroban().unwrap();
        let code = if bad_sequence {
            TransactionResultResult::TxBadSeq
        } else {
            TransactionResultResult::TxBadAuth
        };
        assert_eq!(prepared.soroban[0].1.result, code);
        let prestate = export(&prepared.world).unwrap();
        let bodies = prepared
            .execute_bodies(transactions::SelectedMetadata {
                fee_events: true,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(
            export(&bodies.world).unwrap(),
            prestate,
            "preapply rejection never executes host"
        );
        let settled = bodies.settle().unwrap();
        let reply = &settled.soroban[0].1.reply;
        let TransactionResultResult::TxFeeBumpInnerFailed(inner) = settled_result(reply).result
        else {
            panic!("nested failure")
        };
        assert_eq!(
            inner.result.result,
            match code {
                TransactionResultResult::TxBadSeq => InnerTransactionResultResult::TxBadSeq,
                _ => InnerTransactionResultResult::TxBadAuth,
            }
        );
        assert_eq!(reply.0["instructions"], 0);
        assert_eq!(reply.0["operationChanges"], json!([]));
        assert_eq!(reply.0["changes"], json!([]));
        assert_eq!(reply.0["effects"], json!([]));
        assert!(
            reply.0["fees"]["refunded"]
                .as_str()
                .unwrap()
                .parse::<i64>()
                .unwrap()
                > 0
        );
        assert_eq!(
            current_account(&settled.world, &keys[0]).seq_num.0,
            (100i64 << 32) + 1
        );
    }
}

#[test]
fn selected_host_failure_retains_all_preapplications_and_settles_other_transaction() {
    let (world, keys) = setup();
    let mut invalid = envelope(&world, &keys[0], true);
    let TransactionEnvelope::Tx(tx) = &mut invalid else {
        unreachable!()
    };
    let mut operation = tx.tx.operations[0].clone();
    operation.body = OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
        host_function: HostFunction::UploadContractWasm(vec![0u8].try_into().unwrap()),
        auth: VecM::default(),
    });
    tx.tx.operations = vec![operation].try_into().unwrap();
    let TransactionExt::V1(data) = &mut tx.tx.ext else {
        unreachable!()
    };
    data.resources.instructions = 1_000_000;
    data.resources.write_bytes = 1024;
    let hash: [u8; 32] = Sha256::digest([0u8]).into();
    data.resources.footprint.read_write = vec![LedgerKey::ContractCode(LedgerKeyContractCode {
        hash: Hash(hash),
    })]
    .try_into()
    .unwrap();
    sign(&world, &mut invalid, &keys[0]);
    let valid = envelope(&world, &keys[1], true);
    let original = export(&world).unwrap();
    let prepared = preview(&world, &[invalid, valid])
        .unwrap()
        .reserve_fees(&world)
        .unwrap()
        .apply_classic(true)
        .unwrap()
        .prepare_soroban()
        .unwrap();
    assert_eq!(prepared.soroban.len(), 2);
    assert!(prepared
        .soroban
        .iter()
        .all(|(_, p)| matches!(p.result, TransactionResultResult::TxSuccess(_))));
    let before = export(&prepared.world).unwrap();
    let bodies = prepared
        .execute_bodies(transactions::SelectedMetadata {
            fee_events: true,
            ..Default::default()
        })
        .unwrap();
    assert_eq!(
        export(&bodies.world).unwrap(),
        before,
        "failed upload leaves no code; empty TTL body leaves fees unrefunded"
    );
    let settled = bodies.settle().unwrap();
    for (charge, outcome) in &settled.soroban {
        let reply = &outcome.reply;
        let result = settled_result(reply);
        assert_eq!(
            matches!(result.result, TransactionResultResult::TxSuccess(_)),
            charge.input_index == 1
        );
        assert!(result.fee_charged > 0);
        if charge.input_index == 0 {
            assert_eq!(reply.0["operationChanges"], json!([]));
        }
        assert_eq!(reply.0["changes"], json!([]));
        assert_eq!(reply.0["effects"], json!([]));
        assert_eq!(
            current_account(&settled.world, &keys[charge.input_index])
                .seq_num
                .0,
            (100i64 << 32) + 1
        );
    }
    assert_eq!(export(&world).unwrap(), original);
}

#[test]
fn selected_metadata_policies_do_not_change_settlement_or_hide_failure_phases() {
    let (world, keys) = setup();
    let input = wrap(
        &world,
        envelope(&world, &keys[0], true),
        &keys[2],
        2_000_000,
    );
    for reject in [false, true] {
        let mut baseline = None;
        for fee_events in [false, true] {
            for diagnostics in [false, true] {
                for soroban_fee_extension in [false, true] {
                    let mut applied = preview(&world, &[input.clone()])
                        .unwrap()
                        .reserve_fees(&world)
                        .unwrap()
                        .apply_classic(fee_events)
                        .unwrap();
                    if reject {
                        let key = account_key(&keys[0]);
                        let mut entry: LedgerEntry = read(&applied.world.entries[&key].0).unwrap();
                        let LedgerEntryData::Account(account) = &mut entry.data else {
                            panic!("account")
                        };
                        account.seq_num.0 += 1;
                        applied
                            .world
                            .entries
                            .insert(key, (xdr(&entry).unwrap(), None));
                    }
                    let settled = applied
                        .prepare_soroban()
                        .unwrap()
                        .execute_bodies(transactions::SelectedMetadata {
                            fee_events,
                            diagnostics,
                            soroban_fee_extension,
                        })
                        .unwrap()
                        .settle()
                        .unwrap();
                    let (charge, outcome) = &settled.soroban[0];
                    let state = (export(&settled.world).unwrap(), outcome.result.clone());
                    if let Some(expected) = &baseline {
                        assert_eq!(&state, expected);
                    } else {
                        baseline = Some(state);
                    }
                    assert_eq!(
                        outcome.result.fee_charged,
                        charge.charged - outcome.refunded
                    );
                    assert_eq!(settled.fee_pool_delta, outcome.result.fee_charged);
                    assert!(outcome.refunded > 0);
                    assert_eq!(outcome.post_fee_changes.0.len(), 2);
                    let TransactionMeta::V4(meta) = &outcome.metadata else {
                        panic!("V4")
                    };
                    assert_eq!(meta.operations.len(), usize::from(!reject));
                    assert!(meta.tx_changes_after.0.is_empty());
                    assert!(!meta.tx_changes_before.0.is_empty());
                    assert!(meta.diagnostic_events.is_empty());
                    assert_eq!(meta.events.len(), if fee_events { 2 } else { 0 });
                    if fee_events {
                        assert_eq!(meta.events[0].stage, TransactionEventStage::BeforeAllTxs);
                        assert_eq!(meta.events[1].stage, TransactionEventStage::AfterAllTxs);
                        let ContractEventBody::V0(refund) = &meta.events[1].event.body;
                        assert_eq!(
                            refund.data,
                            ScVal::I128(Int128Parts {
                                hi: -1,
                                lo: (-outcome.refunded) as u64
                            })
                        );
                    }
                    assert_eq!(
                        meta.soroban_meta.is_some(),
                        !reject || soroban_fee_extension
                    );
                    if let Some(soroban) = &meta.soroban_meta {
                        assert!(soroban.return_value.is_none());
                        if soroban_fee_extension {
                            let SorobanTransactionMetaExt::V1(ext) = &soroban.ext else {
                                panic!("fee extension")
                            };
                            assert_eq!(ext.total_refundable_resource_fee_charged, 0);
                            assert_eq!(ext.rent_fee_charged, 0);
                            assert_eq!(
                                ext.total_non_refundable_resource_fee_charged,
                                outcome.reply.0["fees"]["nonRefundable"]
                                    .as_str()
                                    .unwrap()
                                    .parse::<i64>()
                                    .unwrap()
                            );
                        } else {
                            assert_eq!(soroban.ext, SorobanTransactionMetaExt::V0);
                        }
                    }
                }
            }
        }
    }
}

#[test]
fn real_core_refund_capacity_preserves_full_host_metadata_and_final_fee_pool() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../fixtures/mixed-set-refund-core-reference.json"
    ))
    .unwrap();
    let decode = |value: &Value| serde_json::from_value::<Vec<u8>>(value.clone()).unwrap();
    let mut count = 0;
    for row in fixture["cases"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["protocol"] == PROFILE.1)
    {
        let header: LedgerHeader = read(&decode(&row["headerBefore"])).unwrap();
        let closed: LedgerHeader = read(&decode(&row["closedHeaderXdr"])).unwrap();
        let mut world = World::default();
        world.config.sequence = header.ledger_seq;
        world.config.timestamp = header.scp_value.close_time.0.to_string();
        world.config.network =
            Sha256::digest(fixture["networkPassphrase"].as_str().unwrap()).to_vec();
        world.config.base_fee = header.base_fee;
        world.config.base_reserve = header.base_reserve;
        world.config.classic_planning_context = Some(classic_selection::Context {
            ledger_sequence: header.ledger_seq,
            previous_hash: Sha256::digest(decode(&row["headerBefore"])).into(),
            maximum_operations: header.max_tx_set_size,
            maximum_bytes: 2 * 1024 * 1024,
            comparison_seed: [7; 8],
        });
        let settings = row["configuration"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| {
                let entry: LedgerEntry = read(&decode(value)).unwrap();
                let LedgerEntryData::ConfigSetting(setting) = entry.data else {
                    panic!("setting")
                };
                xdr(&setting).unwrap()
            })
            .collect();
        world.captured = Some(
            network::capture(
                json!({"label":"original Core real-liability refund capture"}),
                settings,
                None,
                header.ledger_seq,
            )
            .unwrap(),
        );
        let entries = row["accountsBefore"]
            .as_array()
            .unwrap()
            .iter()
            .chain(row["storageBefore"].as_array().unwrap())
            .map(|v| read::<LedgerEntry>(&decode(v)).unwrap())
            .collect::<Vec<_>>();
        for entry in &entries {
            if matches!(entry.data, LedgerEntryData::Ttl(_)) {
                continue;
            }
            let key = xdr(&entry.to_key()).unwrap();
            let hash: [u8; 32] = Sha256::digest(&key).into();
            let ttl = entries
                .iter()
                .find(|e| matches!(&e.data, LedgerEntryData::Ttl(t) if t.key_hash.0 == hash));
            let lifetime = ttl.map(|e| {
                let LedgerEntryData::Ttl(t) = &e.data else {
                    unreachable!()
                };
                t.live_until_ledger_seq
            });
            if let Some(ttl) = ttl {
                world.ttl_entries.insert(key.clone(), xdr(ttl).unwrap());
            }
            world.entries.insert(key, (xdr(entry).unwrap(), lifetime));
        }
        let before = export(&world).unwrap();
        let envelope: TransactionEnvelope = read(&decode(&row["envelopeXdr"])).unwrap();
        assert_eq!(
            format!("{:x}", Sha256::digest(xdr(&envelope).unwrap())),
            row["envelopeSha256"].as_str().unwrap()
        );
        let selected = plan(
            &world,
            &[envelope],
            closed.scp_value.close_time.0,
            None,
            &parallel_nomination::Policy::core_defaults([0; 16], [7; 8]),
        )
        .unwrap();
        assert!(selected.rejected.is_empty());
        assert!(selected.deferred.is_empty());
        assert_eq!(selected.soroban_indices.len(), 1);
        let settled = selected
            .reserve_fees(&world)
            .unwrap()
            .apply_classic(true)
            .unwrap()
            .prepare_soroban()
            .unwrap()
            .execute_bodies(transactions::SelectedMetadata {
                fee_events: true,
                ..Default::default()
            })
            .unwrap()
            .settle()
            .unwrap();
        let outcome = &settled.soroban[0].1;
        let result: TransactionResult = read(&decode(&row["coreResultXdr"])).unwrap();
        assert_eq!(outcome.result, result, "original Core fees/result");
        assert_eq!(
            outcome.refunded,
            row["refunded"].as_str().unwrap().parse::<i64>().unwrap()
        );
        assert_eq!(outcome.post_fee_changes.0.is_empty(), outcome.refunded == 0);
        assert_eq!(
            settled.fee_pool_after(header.fee_pool).unwrap(),
            closed.fee_pool
        );
        let expected: TransactionMeta = read(&decode(&row["coreMetaXdr"])).unwrap();
        // Core iterates distinct ledger keys through an unordered map. Normalize
        // only that unconstrained ordering; retain every record within each key,
        // exact event order, return value, phase and full native entry bytes.
        fn ordered(mut meta: TransactionMeta) -> TransactionMeta {
            fn sort(changes: &mut LedgerEntryChanges) {
                let mut items = changes.0.to_vec();
                items.sort_by_key(|c| match c {
                    LedgerEntryChange::State(e)
                    | LedgerEntryChange::Updated(e)
                    | LedgerEntryChange::Created(e)
                    | LedgerEntryChange::Restored(e) => e.to_key(),
                    LedgerEntryChange::Removed(k) => k.clone(),
                });
                changes.0 = items.try_into().unwrap();
            }
            let TransactionMeta::V4(value) = &mut meta else {
                panic!("V4")
            };
            sort(&mut value.tx_changes_before);
            sort(&mut value.tx_changes_after);
            let mut operations = value.operations.to_vec();
            for op in &mut operations {
                sort(&mut op.changes);
            }
            value.operations = operations.try_into().unwrap();
            meta
        }
        assert_eq!(
            ordered(outcome.metadata.clone()),
            ordered(expected.clone()),
            "original Core full host metadata"
        );
        for value in row["accountsAfter"]
            .as_array()
            .unwrap()
            .iter()
            .chain(row["storageAfter"].as_array().unwrap())
        {
            let entry: LedgerEntry = read(&decode(value)).unwrap();
            if let LedgerEntryData::Ttl(t) = &entry.data {
                let (_, bytes) = settled
                    .world
                    .ttl_entries
                    .iter()
                    .find(|(key, _)| <[u8; 32]>::from(Sha256::digest(key)) == t.key_hash.0)
                    .unwrap();
                assert_eq!(&entry, &read::<LedgerEntry>(bytes).unwrap());
            } else {
                assert_eq!(
                    xdr(&entry).unwrap(),
                    settled.world.entries[&xdr(&entry.to_key()).unwrap()].0
                );
            }
        }
        assert_eq!(export(&world).unwrap(), before);
        // The same actual-Core input now traverses the public native ABI, not
        // only the internal staged kernel. No envelope, actor or fee is altered.
        let mut bridged = world.clone();
        bridged.config.parallel_planning_context =
            Some(parallel_nomination::Policy::core_defaults([0; 16], [7; 8]));
        let bridge_before = export(&bridged).unwrap();
        let (preview, blobs) = bridge::preview(
            &mut bridged,
            &json!({"op":"plan_ledger_batch","closingTime":closed.scp_value.close_time.0.to_string(),
                "metadata":{"fee_events":true}}),
            &[decode(&row["envelopeXdr"])],
        ).unwrap();
        assert_eq!(export(&bridged).unwrap(), bridge_before);
        let (receipt, blobs) = bridge::commit(
            &mut bridged,
            &[blobs[index(&preview, "token").unwrap()].clone()],
        )
        .unwrap();
        let actual = &receipt["rows"][0];
        assert_eq!(
            read::<TransactionResult>(&blobs[index(actual, "transactionResult").unwrap()]).unwrap(),
            result
        );
        assert_eq!(
            ordered(read(&blobs[index(actual, "transactionMeta").unwrap()]).unwrap()),
            ordered(expected)
        );
        assert_eq!(actual["refunded"], row["refunded"]);
        assert_eq!(
            read::<LedgerEntryChanges>(&blobs[index(actual, "postFeeChanges").unwrap()]).unwrap(),
            outcome.post_fee_changes
        );
        assert_eq!(
            header.fee_pool
                + receipt["feePoolDelta"]
                    .as_str()
                    .unwrap()
                    .parse::<i64>()
                    .unwrap(),
            closed.fee_pool
        );
        assert_eq!(bridged.entries, settled.world.entries);
        assert_eq!(bridged.ttl_entries, settled.world.ttl_entries);
        assert_eq!(bridged.config.counter, settled.world.config.counter);
        assert_eq!(bridged.config.sequence, closed.ledger_seq);
        assert_eq!(
            bridged.config.timestamp,
            closed.scp_value.close_time.0.to_string()
        );
        let bytes = bounded_packet(receipt, blobs).unwrap();
        let bridge_after = export(&bridged).unwrap();
        assert_eq!(
            bridge::verify(&bridged, &[bytes.clone()]).unwrap().0["verified"],
            true
        );
        let (mut restored_meta, restored_blobs) = bridge_after.clone();
        restored_meta["op"] = json!("import");
        let mut restored = World::default();
        dispatch(&mut restored, restored_meta, restored_blobs).unwrap();
        assert_eq!(
            bridge::verify(&restored, &[bytes]).unwrap().0["verified"],
            true
        );
        assert_eq!(export(&bridged).unwrap(), bridge_after);
        assert_eq!(export(&restored).unwrap(), bridge_after);
        count += 1;
    }
    assert_eq!(count, 2);
}

fn append_signature(world: &World, input: &mut TransactionEnvelope, signer: &SigningKey) {
    let hash =
        envelope_auth::envelope_hash(world.config.network.as_slice().try_into().unwrap(), input)
            .unwrap();
    let TransactionEnvelope::Tx(inner) = input else {
        panic!("ordinary fixture")
    };
    let mut signatures = inner.signatures.to_vec();
    signatures.push(DecoratedSignature {
        hint: SignatureHint(signer.verifying_key().to_bytes()[28..].try_into().unwrap()),
        signature: signer.sign(&hash).to_bytes().to_vec().try_into().unwrap(),
    });
    inner.signatures = signatures.try_into().unwrap();
}

#[test]
fn selected_phase_rechecks_distinct_operation_authority_and_missing_account() {
    for missing in [false, true] {
        let (world, keys) = setup();
        let mut input = envelope(&world, &keys[0], true);
        let TransactionEnvelope::Tx(inner) = &mut input else {
            panic!("ordinary")
        };
        let mut operations = inner.tx.operations.to_vec();
        operations[0].source_account = Some(MuxedAccount::Ed25519(Uint256(
            keys[1].verifying_key().to_bytes(),
        )));
        inner.tx.operations = operations.try_into().unwrap();
        sign(&world, &mut input, &keys[0]);
        append_signature(&world, &mut input, &keys[1]);
        let original = export(&world).unwrap();
        let mut applied = preview(&world, &[input])
            .unwrap()
            .reserve_fees(&world)
            .unwrap()
            .apply_classic(true)
            .unwrap();
        let paid = current_account(&applied.world, &keys[0]).balance;
        if missing {
            applied.world.entries.remove(&account_key(&keys[1]));
        } else {
            edit_account(&mut applied.world, &keys[1], |account| {
                // Core ExtendFootprintTTLOpFrame::getThresholdLevel is LOW.
                account.thresholds.0[1] = 2;
            });
        }
        let prepared = applied.prepare_soroban().unwrap();
        let TransactionResultResult::TxFailed(results) = &prepared.soroban[0].1.result else {
            panic!(
                "operation revalidation failure: {:?}",
                prepared.soroban[0].1.result
            )
        };
        assert_eq!(
            results.as_slice(),
            &[if missing {
                OperationResult::OpNoAccount
            } else {
                OperationResult::OpBadAuth
            }]
        );
        assert_eq!(current_account(&prepared.world, &keys[0]).balance, paid);
        assert_eq!(
            current_account(&prepared.world, &keys[0]).seq_num.0,
            (100i64 << 32) + 1
        );
        let before_body = export(&prepared.world).unwrap();
        let bodies = prepared
            .execute_bodies(transactions::SelectedMetadata {
                fee_events: true,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(export(&bodies.world).unwrap(), before_body);
        let settled = bodies.settle().unwrap();
        let result = &settled.soroban[0].1;
        assert!(matches!(
            result.result.result,
            TransactionResultResult::TxFailed(_)
        ));
        assert_eq!(result.reply.0["instructions"], 0);
        assert_eq!(result.reply.0["operationChanges"], json!([]));
        assert_eq!(
            settled.world.entries.contains_key(&account_key(&keys[1])),
            !missing
        );
        assert_eq!(export(&world).unwrap(), original);
    }
}

#[test]
fn selected_phase_preserves_unused_signature_rejection_and_explicit_policy_isolation() {
    for bypass in [false, true] {
        let (mut world, keys) = setup();
        edit_account(&mut world, &keys[0], |account| {
            account.thresholds.0[1] = 2;
            account.thresholds.0[2] = 2;
            account.num_sub_entries = 1;
            account.signers = vec![Signer {
                key: SignerKey::Ed25519(Uint256(keys[1].verifying_key().to_bytes())),
                weight: 1,
            }]
            .try_into()
            .unwrap();
        });
        if bypass {
            world.config.envelope_auth = EnvelopeAuthPolicy::Bypass;
        }
        let mut input = envelope(&world, &keys[0], true);
        if bypass {
            let TransactionEnvelope::Tx(inner) = &mut input else {
                panic!("ordinary")
            };
            inner.signatures = VecM::default();
        } else {
            append_signature(&world, &mut input, &keys[1]);
        }
        let mut applied = preview(&world, &[input])
            .unwrap()
            .reserve_fees(&world)
            .unwrap()
            .apply_classic(true)
            .unwrap();
        // Equivalent to a prior Classic threshold change: signatures are
        // reevaluated against current authority, never the admission result.
        edit_account(&mut applied.world, &keys[0], |account| {
            account.thresholds.0[1] = 1;
            account.thresholds.0[2] = 1;
        });
        let prepared = applied.prepare_soroban().unwrap();
        if bypass {
            assert!(matches!(
                prepared.soroban[0].1.result,
                TransactionResultResult::TxSuccess(_)
            ));
        } else {
            assert_eq!(
                prepared.soroban[0].1.result,
                TransactionResultResult::TxBadAuthExtra
            );
        }
        assert_eq!(
            current_account(&prepared.world, &keys[0]).seq_num.0,
            (100i64 << 32) + 1
        );
        let settled = prepared
            .execute_bodies(transactions::SelectedMetadata::default())
            .unwrap()
            .settle()
            .unwrap();
        assert_eq!(
            matches!(
                settled.soroban[0].1.result.result,
                TransactionResultResult::TxSuccess(_)
            ),
            bypass
        );
        assert_eq!(
            matches!(
                settled.world.config.envelope_auth,
                EnvelopeAuthPolicy::Bypass
            ),
            bypass
        );
        assert!(matches!(
            settled.world.config.contract_auth,
            ContractAuthPolicy::Enforce
        ));
    }
}
