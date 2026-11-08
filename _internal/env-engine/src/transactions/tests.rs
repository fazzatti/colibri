use super::*;
use ed25519_dalek::{Signer as _, SigningKey};

fn source() -> AccountId {
    fixture_signing::account_id(&fixture_signing::unit_key())
}
pub(super) fn world(balance: i64) -> World {
    let mut world = World::default();
    // These unit fixtures use small stroop balances; keep their reserve explicit.
    world.config.base_reserve = 1;
    dispatch(
        &mut world,
        json!({"op":"account","balance":balance.to_string(),"sequence":"0"}),
        vec![fixture_signing::unit_key()
            .verifying_key()
            .to_bytes()
            .to_vec()],
    )
    .unwrap();
    world
}
fn account(world: &World) -> AccountEntry {
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: source(),
    }))
    .unwrap();
    let entry: LedgerEntry = read(&world.entries[&key].0).unwrap();
    match entry.data {
        LedgerEntryData::Account(account) => account,
        _ => panic!("fixture account"),
    }
}
fn snapshot(world: &World) -> Vec<u8> {
    let (meta, blobs) = export(world).unwrap();
    packet(meta, blobs)
}
fn restore() -> Operation {
    Operation {
        source_account: None,
        body: OperationBody::RestoreFootprint(RestoreFootprintOp {
            ext: ExtensionPoint::V0,
        }),
    }
}
fn invoke() -> Operation {
    Operation {
        source_account: None,
        body: OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
            host_function: HostFunction::UploadContractWasm(Default::default()),
            auth: VecM::default(),
        }),
    }
}
fn envelope(
    operation: Operation,
    keys: Vec<LedgerKey>,
    allowance: i64,
    fee: u32,
) -> TransactionEnvelope {
    TransactionEnvelope::Tx(TransactionV1Envelope {
        tx: Transaction {
            source_account: MuxedAccount::Ed25519(Uint256(
                fixture_signing::unit_key().verifying_key().to_bytes(),
            )),
            fee,
            seq_num: SequenceNumber(1),
            cond: Preconditions::None,
            memo: Memo::None,
            operations: vec![operation].try_into().unwrap(),
            ext: TransactionExt::V1(SorobanTransactionData {
                ext: SorobanTransactionDataExt::V0,
                resources: SorobanResources {
                    footprint: LedgerFootprint {
                        read_only: VecM::default(),
                        read_write: keys.try_into().unwrap(),
                    },
                    instructions: 0,
                    disk_read_bytes: 1_000_000,
                    write_bytes: 1_000_000,
                },
                resource_fee: allowance,
            }),
        },
        // A signature slot for explicit fixture signing after the test has
        // finished constructing or mutating its transaction body.
        signatures: vec![DecoratedSignature {
            hint: SignatureHint([1; 4]),
            signature: vec![0; 64].try_into().unwrap(),
        }]
        .try_into()
        .unwrap(),
    })
}

fn validate_fixture(
    world: &mut World,
    bytes: &[u8],
    authentic: bool,
    now: Option<u64>,
) -> R<Reply> {
    let signed = fixture_signing::signed_unit(world, bytes, authentic);
    super::validate(world, &signed, now)
}

fn apply_fixture(world: &mut World, bytes: &[u8], authentic: bool, now: Option<u64>) -> R<Reply> {
    let signed = fixture_signing::signed_unit(world, bytes, authentic);
    super::apply(world, &signed, now)
}
fn tx_mut(envelope: &mut TransactionEnvelope) -> &mut Transaction {
    match envelope {
        TransactionEnvelope::Tx(e) => &mut e.tx,
        _ => panic!("v1 fixture"),
    }
}
fn data_mut(envelope: &mut TransactionEnvelope) -> &mut SorobanTransactionData {
    match &mut tx_mut(envelope).ext {
        TransactionExt::V1(data) => data,
        _ => panic!("Soroban fixture"),
    }
}
fn result(reply: &Reply) -> TransactionResult {
    read(&reply.1[index(&reply.0, "transactionResult").unwrap()]).unwrap()
}
fn stored(world: &mut World, durability: ContractDataDurability, ttl: u32) -> LedgerKey {
    let data = ContractDataEntry {
        ext: ExtensionPoint::V0,
        contract: ScAddress::Contract(ContractId(Hash([7; 32]))),
        key: ScVal::U32(7),
        durability,
        val: ScVal::U32(41),
    };
    let entry = LedgerEntry {
        last_modified_ledger_seq: 100,
        data: LedgerEntryData::ContractData(data),
        ext: LedgerEntryExt::V0,
    };
    let key = entry.to_key();
    lifecycle::store(world, xdr(&key).unwrap(), xdr(&entry).unwrap(), Some(ttl)).unwrap();
    key
}

fn weighted_source(world: &mut World) -> Vec<SigningKey> {
    let keys = vec![
        SigningKey::from_bytes(&[51; 32]),
        SigningKey::from_bytes(&[52; 32]),
    ];
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: source(),
    }))
    .unwrap();
    let mut entry: LedgerEntry = read(&world.entries[&key].0).unwrap();
    let LedgerEntryData::Account(account) = &mut entry.data else {
        panic!("account")
    };
    account.thresholds = Thresholds([0, 1, 2, 2]);
    account.num_sub_entries = 2;
    let mut signers: Vec<_> = keys
        .iter()
        .map(|key| Signer {
            key: SignerKey::Ed25519(Uint256(key.verifying_key().to_bytes())),
            weight: 1,
        })
        .collect();
    signers.sort_by(|a, b| a.key.cmp(&b.key));
    account.signers = signers.try_into().unwrap();
    world.entries.insert(key, (xdr(&entry).unwrap(), None));
    keys
}

fn signed_by(world: &World, envelope: &TransactionEnvelope, keys: &[SigningKey]) -> Vec<u8> {
    let mut envelope = envelope.clone();
    let hash = envelope_auth::envelope_hash(
        world.config.network.as_slice().try_into().unwrap(),
        &envelope,
    )
    .unwrap();
    let TransactionEnvelope::Tx(tx) = &mut envelope else {
        panic!("v1")
    };
    tx.signatures = keys
        .iter()
        .map(|key| {
            let public = key.verifying_key().to_bytes();
            DecoratedSignature {
                hint: SignatureHint(public[28..].try_into().unwrap()),
                signature: key.sign(&hash).to_bytes().to_vec().try_into().unwrap(),
            }
        })
        .collect::<Vec<_>>()
        .try_into()
        .unwrap();
    xdr(&envelope).unwrap()
}

fn role_decision(
    world: &World,
    input: &TransactionEnvelope,
    payer: &AccountEntry,
    operation_account: Option<&AccountEntry>,
    keys: &[SigningKey],
    available_balance: Option<i64>,
) -> R<Option<TransactionResultResult>> {
    let envelope: TransactionEnvelope = read(&signed_by(world, input, keys))?;
    let TransactionEnvelope::Tx(envelope) = envelope else {
        panic!("v1 fixture")
    };
    authorization::check_roles(
        world,
        &envelope,
        payer,
        operation_account,
        available_balance,
    )
}

fn current_role_decision(
    world: &World,
    input: &TransactionEnvelope,
    payer: &AccountEntry,
    keys: &[SigningKey],
) -> R<Option<TransactionResultResult>> {
    let envelope: TransactionEnvelope = read(&signed_by(world, input, keys))?;
    let TransactionEnvelope::Tx(envelope) = envelope else {
        panic!("v1 fixture")
    };
    authorization::check(world, &envelope, payer, Some(10_000))
}

#[test]
fn operation_host_source_is_resolved_without_rewriting_the_transaction() {
    let actor = SigningKey::from_bytes(&[53; 32]);
    let actor_id = fixture_signing::account_id(&actor);
    let mut input = envelope(invoke(), vec![], 1000, 3000);
    let TransactionEnvelope::Tx(tx) = &input else {
        panic!("v1 fixture")
    };
    assert_eq!(effective_operation_source(&tx.tx), source());
    for expected in [source(), actor_id] {
        let PublicKey::PublicKeyTypeEd25519(public) = &expected.0;
        let mut operation = invoke();
        operation.source_account = Some(MuxedAccount::Ed25519(public.clone()));
        tx_mut(&mut input).operations = vec![operation].try_into().unwrap();
        let original = xdr(&input).unwrap();
        let TransactionEnvelope::Tx(tx) = &input else {
            panic!("v1 fixture")
        };
        assert_eq!(effective_operation_source(&tx.tx), expected);
        assert_eq!(xdr(&input).unwrap(), original);
    }
}

#[test]
fn separate_operation_and_fee_source_proofs_share_signature_use() {
    let mut world = world(10_000);
    let payer_key = fixture_signing::unit_key();
    let actor_key = SigningKey::from_bytes(&[53; 32]);
    let outsider = SigningKey::from_bytes(&[54; 32]);
    let payer = account(&world);
    let mut actor = payer.clone();
    actor.account_id = fixture_signing::account_id(&actor_key);
    let mut operation = invoke();
    operation.source_account = Some(MuxedAccount::Ed25519(Uint256(
        actor_key.verifying_key().to_bytes(),
    )));
    let input = envelope(operation, vec![], 1000, 3000);
    let bad_operation = Some(TransactionResultResult::TxFailed(
        vec![OperationResult::OpBadAuth].try_into().unwrap(),
    ));
    let before = snapshot(&world);
    assert_eq!(
        role_decision(
            &world,
            &input,
            &payer,
            Some(&actor),
            &[actor_key.clone()],
            None
        )
        .unwrap(),
        Some(TransactionResultResult::TxBadAuth)
    );
    assert_eq!(
        role_decision(
            &world,
            &input,
            &payer,
            Some(&actor),
            &[payer_key.clone()],
            None
        )
        .unwrap(),
        bad_operation
    );
    assert_eq!(
        role_decision(
            &world,
            &input,
            &payer,
            Some(&actor),
            &[payer_key.clone(), actor_key.clone()],
            None,
        )
        .unwrap(),
        None
    );
    assert_eq!(
        role_decision(
            &world,
            &input,
            &payer,
            Some(&actor),
            &[payer_key.clone(), actor_key.clone(), outsider],
            None,
        )
        .unwrap(),
        Some(TransactionResultResult::TxBadAuthExtra)
    );
    assert!(role_decision(
        &world,
        &input,
        &payer,
        Some(&payer),
        &[payer_key.clone()],
        None
    )
    .unwrap_err()
    .contains("OPERATION_AUTHORIZATION_CONTEXT_ACCOUNT_MISMATCH"));

    // A single valid signer may satisfy both account roles without becoming
    // an unused extra signature, while each account keeps its own threshold.
    actor.thresholds = Thresholds([0, 1, 1, 1]);
    actor.num_sub_entries = 1;
    actor.signers = vec![Signer {
        key: SignerKey::Ed25519(Uint256(payer_key.verifying_key().to_bytes())),
        weight: 1,
    }]
    .try_into()
    .unwrap();
    assert_eq!(
        role_decision(
            &world,
            &input,
            &payer,
            Some(&actor),
            &[payer_key.clone()],
            None
        )
        .unwrap(),
        None
    );
    actor.thresholds = Thresholds([0, 1, 2, 2]);
    assert_eq!(
        role_decision(
            &world,
            &input,
            &payer,
            Some(&actor),
            &[payer_key.clone()],
            None
        )
        .unwrap(),
        bad_operation
    );
    let mut restore_operation = restore();
    restore_operation.source_account = Some(MuxedAccount::Ed25519(Uint256(
        actor_key.verifying_key().to_bytes(),
    )));
    let restore_input = envelope(restore_operation, vec![], 1000, 3000);
    assert_eq!(
        role_decision(
            &world,
            &restore_input,
            &payer,
            Some(&actor),
            &[payer_key.clone()],
            None
        )
        .unwrap(),
        None
    );

    world.config.envelope_auth = EnvelopeAuthPolicy::Bypass;
    assert_eq!(
        role_decision(&world, &input, &payer, Some(&actor), &[], None).unwrap(),
        None
    );
    assert_eq!(
        role_decision(&world, &input, &payer, Some(&actor), &[], Some(2999)).unwrap(),
        Some(TransactionResultResult::TxInsufficientBalance)
    );
    world.config.envelope_auth = EnvelopeAuthPolicy::Enforce;
    assert_eq!(snapshot(&world), before);
}

#[test]
fn current_operation_source_proof_and_missing_account_phases_are_distinct() {
    let mut world = world(10_000);
    let payer_key = fixture_signing::unit_key();
    let actor_key = SigningKey::from_bytes(&[55; 32]);
    dispatch(
        &mut world,
        json!({"op":"account","balance":"10000","sequence":"0"}),
        vec![actor_key.verifying_key().to_bytes().to_vec()],
    )
    .unwrap();
    let actor_id = fixture_signing::account_id(&actor_key);
    let actor_key_xdr = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: actor_id,
    }))
    .unwrap();
    let payer = account(&world);
    let mut operation = invoke();
    operation.source_account = Some(MuxedAccount::Ed25519(Uint256(
        actor_key.verifying_key().to_bytes(),
    )));
    let input = envelope(operation, vec![], 1000, 3000);
    let checkpoint = snapshot(&world);
    let bad_operation = Some(TransactionResultResult::TxFailed(
        vec![OperationResult::OpBadAuth].try_into().unwrap(),
    ));
    assert_eq!(
        current_role_decision(&world, &input, &payer, &[actor_key.clone()]).unwrap(),
        Some(TransactionResultResult::TxBadAuth)
    );
    assert_eq!(
        current_role_decision(&world, &input, &payer, &[payer_key.clone()]).unwrap(),
        bad_operation
    );
    assert_eq!(
        current_role_decision(
            &world,
            &input,
            &payer,
            &[payer_key.clone(), actor_key.clone()],
        )
        .unwrap(),
        None
    );
    assert_eq!(snapshot(&world), checkpoint);

    world.entries.remove(&actor_key_xdr).unwrap();
    let missing_checkpoint = snapshot(&world);
    assert_eq!(
        current_role_decision(&world, &input, &payer, &[payer_key.clone()]).unwrap(),
        bad_operation
    );
    assert_eq!(
        current_role_decision(&world, &input, &payer, &[payer_key, actor_key]).unwrap(),
        None
    );
    let failure = execution::missing_operation_source(&world, "invokeHostFunction").unwrap();
    assert_eq!(failure.result, OperationResult::OpNoAccount);
    assert!(!failure.success);
    assert_eq!(failure.rent_fee, 0);
    assert_eq!(failure.event_bytes, 0);
    assert_eq!(snapshot(&world), missing_checkpoint);
}

#[test]
fn distinct_historical_proof_requires_both_original_account_contexts() {
    let mut world = world(10_000);
    let payer_key = fixture_signing::unit_key();
    let actor_key = SigningKey::from_bytes(&[56; 32]);
    dispatch(
        &mut world,
        json!({"op":"account","balance":"10000","sequence":"0"}),
        vec![actor_key.verifying_key().to_bytes().to_vec()],
    )
    .unwrap();
    let account_key = |id| xdr(&LedgerKey::Account(LedgerKeyAccount { account_id: id })).unwrap();
    let payer_entry = world.entries[&account_key(source())].0.clone();
    let actor_id = fixture_signing::account_id(&actor_key);
    let actor_key_xdr = account_key(actor_id);
    let actor_entry = world.entries[&actor_key_xdr].0.clone();
    let mut operation = invoke();
    operation.source_account = Some(MuxedAccount::Ed25519(Uint256(
        actor_key.verifying_key().to_bytes(),
    )));
    let input = envelope(operation, vec![], 1000, 3000);
    let signed = signed_by(&world, &input, &[payer_key.clone(), actor_key.clone()]);
    let TransactionEnvelope::Tx(tx) = read::<TransactionEnvelope>(&signed).unwrap() else {
        panic!("v1 fixture")
    };
    let current = authorization::packet_for_envelope(&world, &tx, &[signed.clone()]).unwrap();
    assert_eq!(current.0["proof"], "verified");
    assert_eq!(current.0["context"], "current-account");

    // Change the live operation account after the signed transaction. Replay
    // must use the original operation prestate rather than this later state.
    let mut changed: LedgerEntry = read(&actor_entry).unwrap();
    let LedgerEntryData::Account(account) = &mut changed.data else {
        panic!("account")
    };
    account.thresholds = Thresholds([1, 1, 2, 2]);
    world
        .entries
        .insert(actor_key_xdr.clone(), (xdr(&changed).unwrap(), None));
    let before = snapshot(&world);
    let current = authorization::packet_for_envelope(&world, &tx, &[signed.clone()]).unwrap();
    assert_eq!(current.0["proof"], "rejected");
    assert_eq!(current.0["failure"], "operationBadAuth");
    let historical = authorization::packet_for_envelope(
        &world,
        &tx,
        &[signed.clone(), payer_entry.clone(), actor_entry.clone()],
    )
    .unwrap();
    assert_eq!(historical.0["proof"], "verified");
    assert_eq!(historical.0["context"], "provided-prestates-v2");
    assert!(authorization::packet_for_envelope(
        &world,
        &tx,
        &[signed.clone(), payer_entry.clone()],
    )
    .is_err());
    assert!(authorization::packet_for_envelope(
        &world,
        &tx,
        &[signed.clone(), payer_entry.clone(), payer_entry.clone()],
    )
    .unwrap_err()
    .contains("OPERATION_AUTHORIZATION_CONTEXT_ACCOUNT_MISMATCH"));
    assert!(authorization::packet_for_envelope(
        &world,
        &tx,
        &[signed.clone(), payer_entry.clone(), vec![1]],
    )
    .is_err());
    assert_eq!(snapshot(&world), before);

    // An explicitly absent operation account has its own Core admission
    // proof rule. This witness still does not prove historical provenance.
    world.entries.remove(&actor_key_xdr).unwrap();
    let before = snapshot(&world);
    let missing = authorization::packet_for_envelope(
        &world,
        &tx,
        &[signed.clone(), payer_entry.clone(), vec![]],
    )
    .unwrap();
    assert_eq!(missing.0["proof"], "verified");
    let payer_only = signed_by(&world, &input, &[payer_key]);
    let TransactionEnvelope::Tx(payer_only_tx) = read::<TransactionEnvelope>(&payer_only).unwrap()
    else {
        panic!("v1 fixture")
    };
    let missing_proof = authorization::packet_for_envelope(
        &world,
        &payer_only_tx,
        &[payer_only, payer_entry, vec![]],
    )
    .unwrap();
    assert_eq!(missing_proof.0["proof"], "rejected");
    assert_eq!(missing_proof.0["failure"], "operationBadAuth");
    assert_eq!(snapshot(&world), before);
}

#[test]
fn distinct_application_retains_operation_prestate_and_missing_account_fee_phase() {
    for present in [true, false] {
        let mut world = world(10_000);
        let payer_key = fixture_signing::unit_key();
        let actor_key = SigningKey::from_bytes(&[57; 32]);
        let actor_id = fixture_signing::account_id(&actor_key);
        let actor_key_xdr = xdr(&LedgerKey::Account(LedgerKeyAccount {
            account_id: actor_id,
        }))
        .unwrap();
        if present {
            dispatch(
                &mut world,
                json!({"op":"account","balance":"10000","sequence":"0"}),
                vec![actor_key.verifying_key().to_bytes().to_vec()],
            )
            .unwrap();
        }
        let actor_before = world.entries.get(&actor_key_xdr).map(|x| x.0.clone());
        let payer_before = account(&world);
        let mut operation = restore();
        operation.source_account = Some(MuxedAccount::Ed25519(Uint256(
            actor_key.verifying_key().to_bytes(),
        )));
        let input = envelope(operation, vec![], 1000, 3000);
        let signed = signed_by(&world, &input, &[payer_key, actor_key]);
        let TransactionEnvelope::Tx(tx) = read::<TransactionEnvelope>(&signed).unwrap() else {
            panic!("v1 fixture")
        };
        // Isolate the native application component; public-path/RPC comparisons
        // separately exercise envelope parsing and complete retained history.
        let reply = apply_envelope(&mut world, tx, signed.len() as u32, None).unwrap();
        let actual = result(&reply);
        if present {
            assert!(matches!(
                actual.result,
                TransactionResultResult::TxSuccess(_)
            ));
            let position = reply.0["operationAuthorizationContext"]["prestate"]
                .as_u64()
                .unwrap() as usize;
            assert_eq!(Some(&reply.1[position]), actor_before.as_ref());
            assert_eq!(world.entries[&actor_key_xdr].0, actor_before.unwrap());
        } else {
            assert_eq!(
                actual.result,
                TransactionResultResult::TxFailed(
                    vec![OperationResult::OpNoAccount].try_into().unwrap()
                )
            );
            assert!(reply.0["operationAuthorizationContext"]["prestate"].is_null());
            assert!(!world.entries.contains_key(&actor_key_xdr));
            assert_eq!(reply.0["changes"], json!([]));
            assert_eq!(reply.0["events"], json!([]));
        }
        assert_eq!(reply.0["operationAuthorizationContext"]["version"], 1);
        let payer_after = account(&world);
        assert_eq!(payer_after.seq_num.0, payer_before.seq_num.0 + 1);
        assert_eq!(
            payer_after.balance,
            payer_before.balance - actual.fee_charged
        );
    }
}

#[test]
fn explicit_sources_preserve_roles_and_muxed_invocations_reject_before_execution() {
    let mut world = world(10_000);
    let mut operation = restore();
    operation.source_account = Some(MuxedAccount::Ed25519(Uint256(
        fixture_signing::unit_key().verifying_key().to_bytes(),
    )));
    let same = envelope(operation, vec![], 1000, 3000);
    let signed = signed_by(&world, &same, &[fixture_signing::unit_key()]);
    let parsed = super::parse_envelope(&signed).unwrap();
    assert_eq!(
        parsed.tx.operations[0].source_account,
        Some(parsed.tx.source_account.clone())
    );
    let before = account(&world);
    let reply = super::apply(&mut world, &signed, None).unwrap();
    assert!(reply.0.get("operationAuthorizationContext").is_none());
    assert!(matches!(
        result(&reply).result,
        TransactionResultResult::TxSuccess(_)
    ));
    let after = account(&world);
    assert_eq!(after.seq_num.0, before.seq_num.0 + 1);
    assert_eq!(after.balance, before.balance - result(&reply).fee_charged);

    let mut operation = restore();
    operation.source_account = Some(MuxedAccount::Ed25519(Uint256([53; 32])));
    let distinct = envelope(operation, vec![], 1000, 3000);
    let signed = signed_by(&world, &distinct, &[fixture_signing::unit_key()]);
    let checkpoint = snapshot(&world);
    let parsed = super::parse_envelope(&signed).unwrap();
    assert_ne!(
        parsed.tx.operations[0].source_account,
        Some(parsed.tx.source_account.clone())
    );
    assert_eq!(xdr(&TransactionEnvelope::Tx(parsed)).unwrap(), signed);
    let mut operation = invoke();
    operation.source_account = Some(MuxedAccount::MuxedEd25519(MuxedAccountMed25519 {
        id: 1,
        ed25519: Uint256([53; 32]),
    }));
    let muxed = envelope(operation, vec![], 1000, 3000);
    let signed = signed_by(&world, &muxed, &[fixture_signing::unit_key()]);
    assert!(super::parse_envelope(&signed)
        .unwrap_err()
        .starts_with("UNSUPPORTED_TRANSACTION: unmuxed transaction and operation sources"));
    let rejected = super::apply(&mut world, &signed, None).unwrap();
    assert_eq!(rejected.0["phase"], "rejected");
    assert_eq!(
        result(&rejected).result,
        TransactionResultResult::TxSorobanInvalid
    );
    assert_eq!(result(&rejected).fee_charged, 0);
    assert_eq!(snapshot(&world), checkpoint);
}

#[test]
fn muxed_storage_sources_preserve_signed_ids_but_share_native_account_roles() {
    let payer = fixture_signing::unit_key();
    let actor = SigningKey::from_bytes(&[57; 32]);
    let muxed = |key: &SigningKey, id| {
        MuxedAccount::MuxedEd25519(MuxedAccountMed25519 {
            id,
            ed25519: Uint256(key.verifying_key().to_bytes()),
        })
    };
    let plain = |key: &SigningKey| MuxedAccount::Ed25519(Uint256(key.verifying_key().to_bytes()));
    for extend in [false, true] {
        for (muxed_payer, operation_source, distinct) in [
            (false, None, false),
            (true, None, false),
            (false, Some(muxed(&payer, 102)), false),
            (true, Some(muxed(&payer, 102)), false),
            (false, Some(muxed(&actor, 103)), true),
            (true, Some(plain(&actor)), true),
            (true, Some(muxed(&actor, 103)), true),
        ] {
            let mut world = world(10_000);
            dispatch(
                &mut world,
                json!({"op":"account","balance":"10000","sequence":"0"}),
                vec![actor.verifying_key().to_bytes().to_vec()],
            )
            .unwrap();
            let actor_key = xdr(&LedgerKey::Account(LedgerKeyAccount {
                account_id: fixture_signing::account_id(&actor),
            }))
            .unwrap();
            let actor_before = world.entries[&actor_key].clone();
            let payer_before = account(&world);
            let mut operation = if extend {
                Operation {
                    source_account: None,
                    body: OperationBody::ExtendFootprintTtl(ExtendFootprintTtlOp {
                        ext: ExtensionPoint::V0,
                        extend_to: 100,
                    }),
                }
            } else {
                restore()
            };
            operation.source_account = operation_source;
            let mut input = envelope(operation, vec![], 1000, 3000);
            if muxed_payer {
                tx_mut(&mut input).source_account = muxed(&payer, 101);
            }
            let keys = if distinct {
                vec![payer.clone(), actor.clone()]
            } else {
                vec![payer.clone()]
            };
            let signed = signed_by(&world, &input, &keys);
            let parsed = super::parse_envelope(&signed).unwrap();
            assert_eq!(
                xdr(&TransactionEnvelope::Tx(parsed.clone())).unwrap(),
                signed
            );
            assert_eq!(source_account(&parsed.tx), source());
            assert_eq!(
                effective_operation_source(&parsed.tx),
                if distinct {
                    fixture_signing::account_id(&actor)
                } else {
                    source()
                }
            );
            let before = snapshot(&world);
            assert_eq!(
                super::validate(&mut world, &signed, None).unwrap().0["accepted"],
                true
            );
            assert_eq!(snapshot(&world), before);
            let applied = super::apply(&mut world, &signed, None).unwrap();
            assert!(matches!(
                result(&applied).result,
                TransactionResultResult::TxSuccess(_)
            ));
            assert_eq!(account(&world).seq_num.0, payer_before.seq_num.0 + 1);
            assert_eq!(
                account(&world).balance,
                payer_before.balance - result(&applied).fee_charged
            );
            assert_eq!(world.entries[&actor_key], actor_before);
            assert_eq!(
                applied.0.get("operationAuthorizationContext").is_some(),
                distinct
            );
            if distinct {
                let at = applied.0["operationAuthorizationContext"]["prestate"]
                    .as_u64()
                    .unwrap() as usize;
                assert_eq!(applied.1[at], actor_before.0);
            }
        }
    }
}

#[test]
fn muxed_storage_proofs_reject_missing_roles_and_signed_id_tampering_without_mutation() {
    let payer = fixture_signing::unit_key();
    let actor = SigningKey::from_bytes(&[57; 32]);
    for extend in [false, true] {
        let mut world = world(10_000);
        dispatch(
            &mut world,
            json!({"op":"account","balance":"10000","sequence":"0"}),
            vec![actor.verifying_key().to_bytes().to_vec()],
        )
        .unwrap();
        let mut operation = if extend {
            Operation {
                source_account: None,
                body: OperationBody::ExtendFootprintTtl(ExtendFootprintTtlOp {
                    ext: ExtensionPoint::V0,
                    extend_to: 100,
                }),
            }
        } else {
            restore()
        };
        operation.source_account = Some(MuxedAccount::MuxedEd25519(MuxedAccountMed25519 {
            id: 103,
            ed25519: Uint256(actor.verifying_key().to_bytes()),
        }));
        let mut input = envelope(operation, vec![], 1000, 3000);
        tx_mut(&mut input).source_account = MuxedAccount::MuxedEd25519(MuxedAccountMed25519 {
            id: 101,
            ed25519: Uint256(payer.verifying_key().to_bytes()),
        });
        let before = snapshot(&world);
        for (keys, expected) in [
            (vec![actor.clone()], TransactionResultResult::TxBadAuth),
            (
                vec![payer.clone()],
                TransactionResultResult::TxFailed(
                    vec![OperationResult::OpBadAuth].try_into().unwrap(),
                ),
            ),
        ] {
            let signed = signed_by(&world, &input, &keys);
            let rejected = super::apply(&mut world, &signed, None).unwrap();
            assert_eq!(result(&rejected).result, expected);
            assert_eq!(result(&rejected).fee_charged, 0);
            assert_eq!(snapshot(&world), before);
        }
        let signed = signed_by(&world, &input, &[payer.clone(), actor.clone()]);
        for source_is_payer in [true, false] {
            let mut tampered: TransactionEnvelope = read(&signed).unwrap();
            let tx = tx_mut(&mut tampered);
            let mut operation = tx.operations[0].clone();
            let field = if source_is_payer {
                &mut tx.source_account
            } else {
                operation.source_account.as_mut().unwrap()
            };
            let MuxedAccount::MuxedEd25519(source) = field else {
                panic!("muxed fixture")
            };
            source.id += 1;
            if !source_is_payer {
                tx.operations = vec![operation].try_into().unwrap();
            }
            let rejected = super::apply(&mut world, &xdr(&tampered).unwrap(), None).unwrap();
            assert_eq!(result(&rejected).result, TransactionResultResult::TxBadAuth);
            assert_eq!(result(&rejected).fee_charged, 0);
            assert_eq!(snapshot(&world), before);
        }
    }
}

#[test]
fn weighted_ed25519_source_obeys_low_and_operation_thresholds_and_preserves_signers() {
    let mut world = world(10_000);
    let keys = weighted_source(&mut world);
    // Invoke requires MEDIUM; restore below requires only LOW.
    let input = envelope(invoke(), vec![], 1000, 3000);
    let before = snapshot(&world);
    for (selected, expected) in [
        (&[][..], TransactionResultResult::TxBadAuth),
        (
            &keys[..1],
            TransactionResultResult::TxFailed(vec![OperationResult::OpBadAuth].try_into().unwrap()),
        ),
    ] {
        let signed = signed_by(&world, &input, selected);
        let reply = super::validate(&mut world, &signed, None).unwrap();
        assert_eq!(result(&reply).result, expected);
        assert_eq!(snapshot(&world), before);
    }
    let signed = signed_by(&world, &input, &keys);
    assert_eq!(
        super::validate(&mut world, &signed, None).unwrap().0["accepted"],
        true
    );
    assert_eq!(snapshot(&world), before);

    let input = envelope(restore(), vec![], 1000, 3000);
    let original_signers = account(&world).signers;
    let first = signed_by(&world, &input, &keys[..1]);
    assert!(matches!(
        result(&super::apply(&mut world, &first, None).unwrap()).result,
        TransactionResultResult::TxSuccess(_)
    ));
    let after = account(&world);
    assert_eq!(after.signers, original_signers);
    assert_eq!(after.seq_num.0, 1);
    let AccountEntryExt::V1(v1) = after.ext else {
        panic!("v1")
    };
    let AccountEntryExtensionV1Ext::V2(v2) = v1.ext else {
        panic!("v2")
    };
    assert_eq!(v2.signer_sponsoring_i_ds.len(), 2);
    assert!(v2
        .signer_sponsoring_i_ds
        .iter()
        .all(|sponsor| sponsor.0.is_none()));
    let mut second = input.clone();
    tx_mut(&mut second).seq_num = SequenceNumber(2);
    let signed = signed_by(&world, &second, &keys[..1]);
    assert!(matches!(
        result(&super::apply(&mut world, &signed, None).unwrap()).result,
        TransactionResultResult::TxSuccess(_)
    ));
    assert_eq!(account(&world).signers, original_signers);
    assert_eq!(account(&world).seq_num.0, 2);
}

#[test]
fn weighted_source_reserve_and_explicit_envelope_bypass_match_admission_order() {
    for (balance, succeeds) in [(3003, false), (3004, true)] {
        let mut world = world(balance);
        let keys = weighted_source(&mut world);
        let input = envelope(restore(), vec![], 1000, 3000);
        let before = snapshot(&world);
        let signed = signed_by(&world, &input, &keys[..1]);
        let reply = super::apply(&mut world, &signed, None).unwrap();
        if succeeds {
            assert!(matches!(
                result(&reply).result,
                TransactionResultResult::TxSuccess(_)
            ));
            assert_eq!(account(&world).seq_num.0, 1);
        } else {
            assert_eq!(
                result(&reply).result,
                TransactionResultResult::TxInsufficientBalance
            );
            assert_eq!(snapshot(&world), before);
            let medium_input = envelope(invoke(), vec![], 1000, 3000);
            let low_only = signed_by(&world, &medium_input, &keys[..1]);
            assert_eq!(
                result(&super::validate(&mut world, &low_only, None).unwrap()).result,
                TransactionResultResult::TxInsufficientBalance
            );
            assert_eq!(snapshot(&world), before);
            world.config.envelope_auth = EnvelopeAuthPolicy::Bypass;
            let bypassed = signed_by(&world, &input, &[]);
            assert_eq!(
                result(&super::apply(&mut world, &bypassed, None).unwrap()).result,
                TransactionResultResult::TxInsufficientBalance
            );
        }
    }
    let mut world = world(10_000);
    let keys = weighted_source(&mut world);
    world.config.envelope_auth = EnvelopeAuthPolicy::Bypass;
    let input = envelope(restore(), vec![], 1000, 3000);
    let signed = signed_by(&world, &input, &[]);
    assert!(matches!(
        result(&super::apply(&mut world, &signed, None).unwrap()).result,
        TransactionResultResult::TxSuccess(_)
    ));
    assert_eq!(account(&world).signers.len(), keys.len());
}

#[test]
fn inconsistent_signer_counters_remain_fail_closed() {
    for signer in [
        SignerKey::PreAuthTx(Uint256([11; 32])),
        SignerKey::HashX(Uint256([12; 32])),
        SignerKey::Ed25519(Uint256([13; 32])),
    ] {
        let mut world = world(10_000);
        let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
            account_id: source(),
        }))
        .unwrap();
        let mut entry: LedgerEntry = read(&world.entries[&key].0).unwrap();
        let LedgerEntryData::Account(account) = &mut entry.data else {
            panic!("account")
        };
        // Every fixture intentionally omits the required signer subentry counter.
        account.num_sub_entries = 0;
        account.signers = vec![Signer {
            key: signer,
            weight: 1,
        }]
        .try_into()
        .unwrap();
        world.entries.insert(key, (xdr(&entry).unwrap(), None));
        let input = envelope(restore(), vec![], 1000, 3000);
        let signed = signed_by(&world, &input, &[fixture_signing::unit_key()]);
        let before = snapshot(&world);
        let error = super::apply(&mut world, &signed, None).unwrap_err();
        assert!(error.starts_with("UNSUPPORTED_TRANSACTION: fee source must be"));
        assert_eq!(snapshot(&world), before);
    }
}

#[test]
fn successful_noop_restore_reserves_allowance_refunds_unused_and_consumes_sequence() {
    let mut world = world(10_000);
    let envelope = xdr(&envelope(restore(), vec![], 1000, 3000)).unwrap();
    let before = snapshot(&world);
    assert_eq!(
        validate_fixture(&mut world, &envelope, true, None)
            .unwrap()
            .0["accepted"],
        true
    );
    assert_eq!(snapshot(&world), before);
    let reply = apply_fixture(&mut world, &envelope, true, None).unwrap();
    assert!(matches!(
        result(&reply).result,
        TransactionResultResult::TxSuccess(_)
    ));
    assert_eq!(result(&reply).fee_charged, 100);
    assert_eq!(reply.0["fees"]["inclusionBid"], "2000");
    assert_eq!(reply.0["fees"]["inclusionCharged"], "100");
    assert_eq!(reply.0["fees"]["refunded"], "1000");
    assert_eq!(account(&world).balance, 9900);
    assert_eq!(account(&world).seq_num.0, 1);
    assert_eq!(reply.0["txChangesBefore"].as_array().unwrap().len(), 1);
    assert_eq!(reply.0["txChangesAfter"].as_array().unwrap().len(), 1);
    let rejected = apply_fixture(&mut world, &envelope, true, None).unwrap();
    assert_eq!(result(&rejected).result, TransactionResultResult::TxBadSeq);
    assert_eq!(account(&world).balance, 9900);
}

fn pending_restore(world: &World) -> (World, PendingSettlement) {
    let (_, candidate, pending) = pending_restore_with_envelope(world);
    (candidate, pending)
}

// Shared only with sibling unit tests that must retain the authentic signed input.
pub(super) fn pending_restore_with_envelope(
    world: &World,
) -> (Vec<u8>, World, PendingSettlement) {
    let bytes = xdr(&envelope(restore(), vec![], 1000, 3000)).unwrap();
    let signed = fixture_signing::signed_unit(world, &bytes, true);
    let tx = parse_envelope(&signed).unwrap();
    let Checked::Accepted(admission) =
        check(world, tx, signed.len() as u32, None, world.config.sequence).unwrap()
    else {
        panic!("authentic admitted restore");
    };
    let (candidate, pending) = execute_admitted(world, admission, signed.len() as u32).unwrap();
    (signed, candidate, pending)
}

#[test]
fn deferred_settlement_cannot_fund_bodies_and_preserves_later_payer_writes() {
    let original = world(10_000);
    let before = snapshot(&original);
    let (mut candidate, pending) = pending_restore(&original);
    assert_eq!(
        account(&candidate).balance,
        8_900,
        "full allowance is still reserved"
    );
    assert_eq!(account(&candidate).seq_num.0, 1);
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: source(),
    }))
    .unwrap();
    let mut current: LedgerEntry = read(&candidate.entries[&key].0).unwrap();
    let reserved = current.clone();
    assert!(
        !accounting::add_balance(&mut current, -9_000, 1).unwrap(),
        "the pending 1,000 refund must not fund a body"
    );
    assert_eq!(current, reserved);
    assert!(accounting::add_balance(&mut current, -500, 1).unwrap());
    candidate
        .entries
        .insert(key.clone(), (xdr(&current).unwrap(), None));
    let reply = pending.settle(&mut candidate).unwrap();
    assert_eq!(
        account(&candidate).balance,
        9_400,
        "later debit survives refund"
    );
    assert_eq!(account(&candidate).seq_num.0, 1);
    assert_eq!(result(&reply).fee_charged, 100);
    assert_eq!(reply.0["fees"]["refunded"], "1000");
    let changes = reply.0["txChangesAfter"].as_array().unwrap();
    assert_eq!(changes.len(), 1);
    assert_eq!(
        snapshot(&original),
        before,
        "no incomplete ledger publication"
    );
}

#[test]
fn pending_settlement_preserves_the_advanced_invocation_cursor() {
    let mut original = world(10_000);
    original.config.counter = 4;
    let (mut candidate, pending) = pending_restore(&original);
    candidate.config.counter = 7;
    let fingerprint = configuration_fingerprint(&candidate).unwrap();
    let reply = pending.settle(&mut candidate).unwrap();
    assert_eq!(candidate.config.counter, 7);
    assert_eq!(account(&candidate).balance, 9_900);
    assert_eq!(account(&candidate).seq_num.0, 1);
    assert_eq!(result(&reply).fee_charged, 100);
    assert_eq!(reply.0["configurationFingerprint"], fingerprint);
    assert!(candidate.config.envelope_auth == EnvelopeAuthPolicy::Enforce);
    assert!(candidate.config.contract_auth == ContractAuthPolicy::Enforce);
}

#[test]
fn pending_settlement_rejects_changed_ledger_policy_seed_and_budget_atomically() {
    let original = world(10_000);
    let changes: [fn(&mut World); 10] = [
        |w| w.config.sequence += 1,
        |w| w.config.timestamp = "1700000001".into(),
        |w| w.config.protocol += 1,
        |w| w.config.network[0] ^= 1,
        |w| w.config.seed[0] ^= 1,
        |w| w.config.envelope_auth = EnvelopeAuthPolicy::Bypass,
        |w| w.config.contract_auth = ContractAuthPolicy::Bypass,
        |w| w.config.enforce_timeout = true,
        |w| w.config.base_fee += 1,
        |w| {
            w.execution_budget_override = Some(execution_budget::Limits {
                cpu_instructions: 1,
                memory_bytes: 1,
            });
        },
    ];
    for change in changes {
        let (mut candidate, pending) = pending_restore(&original);
        change(&mut candidate);
        let before = snapshot(&candidate);
        assert_eq!(
            pending.settle(&mut candidate).unwrap_err(),
            "pending settlement does not match closing ledger/policy/configuration"
        );
        assert_eq!(snapshot(&candidate), before);
    }
}

#[test]
fn later_receive_capacity_failure_keeps_the_body_and_reserved_fee_without_refund_metadata() {
    let original = world(10_000);
    let (mut candidate, pending) = pending_restore(&original);
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: source(),
    }))
    .unwrap();
    let mut current: LedgerEntry = read(&candidate.entries[&key].0).unwrap();
    let LedgerEntryData::Account(ref mut payer) = current.data else {
        panic!("payer");
    };
    payer.balance = i64::MAX;
    candidate
        .entries
        .insert(key, (xdr(&current).unwrap(), None));
    let before = snapshot(&candidate);
    let reply = pending.settle(&mut candidate).unwrap();
    assert!(matches!(
        result(&reply).result,
        TransactionResultResult::TxSuccess(_)
    ));
    assert_eq!(result(&reply).fee_charged, 1100);
    assert_eq!(reply.0["fees"]["refunded"], "0");
    assert_eq!(reply.0["txChangesAfter"], json!([]));
    assert_eq!(
        snapshot(&candidate),
        before,
        "refund refusal preserves the completed body"
    );
}

#[test]
fn full_bid_balance_and_signature_order_match_the_selected_core_subset() {
    let mut world = world(2000);
    let bytes = xdr(&envelope(restore(), vec![], 1000, 3000)).unwrap();
    let before = snapshot(&world);
    assert_eq!(
        result(&validate_fixture(&mut world, &bytes, false, None).unwrap()).result,
        TransactionResultResult::TxBadAuth
    );
    assert_eq!(
        result(&apply_fixture(&mut world, &bytes, true, None).unwrap()).result,
        TransactionResultResult::TxInsufficientBalance
    );
    assert_eq!(snapshot(&world), before);
}

#[test]
fn oversized_upload_returns_core_rejection_before_any_fee_effect() {
    let mut world = world(10_000_000);
    let wasm = include_bytes!("../../fixtures/contract.wasm");
    let operation = Operation {
        source_account: None,
        body: OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
            host_function: HostFunction::UploadContractWasm(wasm.to_vec().try_into().unwrap()),
            auth: VecM::default(),
        }),
    };
    let mut envelope = envelope(operation, vec![], 1_000_000, 1_000_100);
    data_mut(&mut envelope).resources.disk_read_bytes = 0;
    data_mut(&mut envelope).resources.write_bytes = 0;
    let bytes = xdr(&envelope).unwrap();
    let mut settings = super::super::tests::captured_settings(&world);
    for limit in [wasm.len(), wasm.len() - 1] {
        settings[0] = ConfigSettingEntry::ContractMaxSizeBytes(limit as u32);
        dispatch(
            &mut world,
            json!({"op":"network_config_load","provenance":{"label":"upload-boundary"}}),
            settings.iter().map(|s| xdr(s).unwrap()).collect(),
        )
        .unwrap();
        let before = snapshot(&world);
        if limit == wasm.len() {
            assert_eq!(
                validate_fixture(&mut world, &bytes, true, None).unwrap().0["accepted"],
                true
            );
        } else {
            for reply in [
                validate_fixture(&mut world, &bytes, true, None),
                apply_fixture(&mut world, &bytes, true, None),
            ] {
                let reply = reply.unwrap();
                assert_eq!(reply.0["accepted"], false);
                assert_eq!(result(&reply).fee_charged, 0);
                assert_eq!(result(&reply).result, oversized_upload_rejection());
            }
        }
        assert_eq!(snapshot(&world), before);
    }
}

#[test]
fn native_asset_preimage_admission_is_read_only_for_both_host_function_versions() {
    let mut world = world(10_000);
    let before = snapshot(&world);
    for host_function in [
        HostFunction::CreateContract(CreateContractArgs {
            contract_id_preimage: ContractIdPreimage::Asset(Asset::Native),
            executable: ContractExecutable::StellarAsset,
        }),
        HostFunction::CreateContractV2(CreateContractArgsV2 {
            contract_id_preimage: ContractIdPreimage::Asset(Asset::Native),
            executable: ContractExecutable::StellarAsset,
            constructor_args: VecM::default(),
        }),
    ] {
        let operation = Operation {
            source_account: None,
            body: OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
                host_function,
                auth: VecM::default(),
            }),
        };
        let bytes = xdr(&envelope(operation, vec![], 1000, 1100)).unwrap();
        assert_eq!(
            validate_fixture(&mut world, &bytes, true, None).unwrap().0["accepted"],
            true
        );
        assert_eq!(snapshot(&world), before);
    }
}

#[test]
fn admission_rejections_never_debit_mutate_or_consume_sequence() {
    let mut world = world(10000);
    let mut envelope = envelope(restore(), vec![], 1000, 1100);
    let before = snapshot(&world);
    data_mut(&mut envelope).resource_fee = -1;
    assert_eq!(
        result(&apply_fixture(&mut world, &xdr(&envelope).unwrap(), true, None).unwrap()).result,
        TransactionResultResult::TxSorobanInvalid
    );
    data_mut(&mut envelope).resource_fee = 1200;
    assert_eq!(
        result(&validate_fixture(&mut world, &xdr(&envelope).unwrap(), true, None).unwrap()).result,
        TransactionResultResult::TxSorobanInvalid
    );
    data_mut(&mut envelope).resource_fee = 1001;
    assert_eq!(
        result(&apply_fixture(&mut world, &xdr(&envelope).unwrap(), true, None).unwrap()).result,
        TransactionResultResult::TxInsufficientFee
    );
    data_mut(&mut envelope).resource_fee = 0;
    data_mut(&mut envelope).resources.instructions = 1;
    assert_eq!(
        result(&apply_fixture(&mut world, &xdr(&envelope).unwrap(), true, None).unwrap()).result,
        TransactionResultResult::TxSorobanInvalid
    );
    assert_eq!(snapshot(&world), before);
    tx_mut(&mut envelope).ext = TransactionExt::V0;
    assert_eq!(
        result(&validate_fixture(&mut world, &xdr(&envelope).unwrap(), true, None).unwrap()).result,
        TransactionResultResult::TxSorobanInvalid
    );
}

#[test]
fn malformed_restore_and_extension_are_rejected_before_fee_processing() {
    let mut world = world(10000);
    let temporary = stored(&mut world, ContractDataDurability::Temporary, 115);
    let before = snapshot(&world);
    let bytes = xdr(&envelope(restore(), vec![temporary], 1000, 1100)).unwrap();
    let reply = apply_fixture(&mut world, &bytes, true, None).unwrap();
    assert_eq!(reply.0["phase"], "rejected");
    assert_eq!(result(&reply).fee_charged, 0);
    assert!(
        matches!(result(&reply).result, TransactionResultResult::TxFailed(ops)
        if ops[0] == OperationResult::OpInner(OperationResultTr::RestoreFootprint(RestoreFootprintResult::Malformed)))
    );
    let extension = Operation {
        source_account: None,
        body: OperationBody::ExtendFootprintTtl(ExtendFootprintTtlOp {
            ext: ExtensionPoint::V0,
            extend_to: world.config.max_ttl,
        }),
    };
    let reply = apply_fixture(
        &mut world,
        &xdr(&envelope(extension, vec![], 1000, 1100)).unwrap(),
        true,
        None,
    )
    .unwrap();
    assert_eq!(reply.0["phase"], "rejected");
    assert_eq!(result(&reply).fee_charged, 0);
    assert_eq!(snapshot(&world), before);
}

#[test]
fn restore_rent_is_charged_and_insufficient_allowance_rolls_back_only_operation() {
    let mut initial = world(10_000_000);
    initial.config.sequence = 116;
    initial.config.min_ttl = 16;
    initial.config.rent_price = 1000;
    let key = stored(&mut initial, ContractDataDurability::Persistent, 115);
    let key_bytes = xdr(&key).unwrap();
    let mut successful = initial.clone();
    let reply = apply_fixture(
        &mut successful,
        &xdr(&envelope(
            restore(),
            vec![key.clone()],
            1_000_000,
            1_000_100,
        ))
        .unwrap(),
        true,
        None,
    )
    .unwrap();
    assert_eq!(reply.0["success"], true);
    let rent: i64 = reply.0["fees"]["rent"].as_str().unwrap().parse().unwrap();
    assert!(rent > 0);
    assert_eq!(successful.entries[&key_bytes].1, Some(131));
    assert_eq!(result(&reply).fee_charged, 100 + rent);
    assert_eq!(account(&successful).balance, 10_000_000 - 100 - rent);
    assert_eq!(reply.0["fees"]["refundableConsumed"], rent.to_string());
    let mut failed = initial.clone();
    let reply = apply_fixture(
        &mut failed,
        &xdr(&envelope(restore(), vec![key], 0, 100)).unwrap(),
        true,
        None,
    )
    .unwrap();
    assert_eq!(reply.0["phase"], "applied");
    assert_eq!(reply.0["success"], false);
    assert!(
        matches!(result(&reply).result, TransactionResultResult::TxFailed(ops)
        if ops[0] == OperationResult::OpInner(OperationResultTr::RestoreFootprint(RestoreFootprintResult::InsufficientRefundableFee)))
    );
    assert_eq!(failed.entries[&key_bytes], initial.entries[&key_bytes]);
    assert_eq!(account(&failed).seq_num.0, 1);
    assert_eq!(account(&failed).balance, 9_999_900);
    assert_eq!(reply.0["fees"]["rent"], "0");
    assert_eq!(reply.0["events"], json!([]));
    assert_eq!(reply.0["changes"], json!([]));
}

#[test]
fn footprint_indices_duplicates_and_payer_mutation_fail_without_state_changes() {
    let mut world = world(10000);
    let key = stored(&mut world, ContractDataDurability::Persistent, 115);
    let before = snapshot(&world);
    let mut input = envelope(restore(), vec![key.clone(), key.clone()], 1000, 1100);
    assert_eq!(
        result(&validate_fixture(&mut world, &xdr(&input).unwrap(), true, None).unwrap()).result,
        TransactionResultResult::TxSorobanInvalid
    );
    data_mut(&mut input).resources.footprint.read_write = vec![key].try_into().unwrap();
    for indices in [vec![1], vec![0, 0]] {
        data_mut(&mut input).ext = SorobanTransactionDataExt::V1(SorobanResourcesExtV0 {
            archived_soroban_entries: indices.try_into().unwrap(),
        });
        assert_eq!(
            result(&validate_fixture(&mut world, &xdr(&input).unwrap(), true, None).unwrap())
                .result,
            TransactionResultResult::TxSorobanInvalid
        );
    }
    data_mut(&mut input).ext = SorobanTransactionDataExt::V0;
    tx_mut(&mut input).operations = vec![Operation {
        source_account: None,
        body: OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
            host_function: HostFunction::UploadContractWasm(Vec::<u8>::new().try_into().unwrap()),
            auth: VecM::default(),
        }),
    }]
    .try_into()
    .unwrap();
    data_mut(&mut input).resources.footprint.read_write =
        vec![LedgerKey::Account(LedgerKeyAccount {
            account_id: source(),
        })]
        .try_into()
        .unwrap();
    assert_eq!(
        validate_fixture(&mut world, &xdr(&input).unwrap(), true, None)
            .unwrap()
            .0["accepted"],
        true
    );
    assert_eq!(snapshot(&world), before);
}

mod sac;
mod v3;

mod coverage_boundaries;

mod fee_bump;
mod v2_core;

mod fee_bump_application;
mod fee_bump_history;

mod signer_lifecycle;

mod persistent_liabilities;
mod persistent_sponsorship;

mod sponsored_preauth;

mod sponsored_account_entry;

mod role_sponsor_proof;

#[test]
fn oversized_upload_preserves_envelope_and_operation_authorization_priority() {
    let mut world = world(10_000_000);
    let wasm = include_bytes!("../../fixtures/contract.wasm");
    let operation = Operation {
        source_account: None,
        body: OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
            host_function: HostFunction::UploadContractWasm(wasm.to_vec().try_into().unwrap()),
            auth: VecM::default(),
        }),
    };
    let mut envelope = envelope(operation, vec![], 1_000_000, 1_000_100);
    data_mut(&mut envelope).resources.disk_read_bytes = 0;
    data_mut(&mut envelope).resources.write_bytes = 0;
    let bytes = xdr(&envelope).unwrap();
    let mut settings = super::super::tests::captured_settings(&world);
    settings[0] = ConfigSettingEntry::ContractMaxSizeBytes(wasm.len() as u32 - 1);
    dispatch(
        &mut world,
        json!({"op":"network_config_load","provenance":{"label":"auth-before-upload-guard"}}),
        settings
            .iter()
            .map(|setting| xdr(setting).unwrap())
            .collect(),
    )
    .unwrap();
    let before = snapshot(&world);
    for reply in [
        validate_fixture(&mut world, &bytes, false, None),
        apply_fixture(&mut world, &bytes, false, None),
    ] {
        assert_eq!(
            result(&reply.unwrap()).result,
            TransactionResultResult::TxBadAuth
        );
        assert_eq!(snapshot(&world), before);
    }
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: source(),
    }))
    .unwrap();
    let mut entry: LedgerEntry = read(&world.entries[&key].0).unwrap();
    let LedgerEntryData::Account(account) = &mut entry.data else {
        panic!("account")
    };
    account.thresholds = Thresholds([1, 1, 2, 2]);
    world.entries.insert(key, (xdr(&entry).unwrap(), None));
    let before = snapshot(&world);
    for reply in [
        validate_fixture(&mut world, &bytes, true, None),
        apply_fixture(&mut world, &bytes, true, None),
    ] {
        assert_eq!(
            result(&reply.unwrap()).result,
            TransactionResultResult::TxFailed(vec![OperationResult::OpBadAuth].try_into().unwrap())
        );
        assert_eq!(snapshot(&world), before);
    }
    world.config.envelope_auth = EnvelopeAuthPolicy::Bypass;
    let before = snapshot(&world);
    for reply in [
        validate_fixture(&mut world, &bytes, true, None),
        apply_fixture(&mut world, &bytes, true, None),
    ] {
        let reply = reply.unwrap();
        assert_eq!(reply.0["accepted"], false);
        assert_eq!(result(&reply).fee_charged, 0);
        assert_eq!(result(&reply).result, oversized_upload_rejection());
        assert_eq!(snapshot(&world), before);
    }
}

mod shape_core;

fn oversized_upload_rejection() -> TransactionResultResult {
    // Core's authoritative outer failure leaves the operation's default
    // success arm untouched; this is rejection, never successful execution.
    TransactionResultResult::TxFailed(
        vec![OperationResult::OpInner(
            OperationResultTr::InvokeHostFunction(InvokeHostFunctionResult::Success(Hash([0; 32]))),
        )]
        .try_into()
        .unwrap(),
    )
}

mod resource_core;

#[test]
fn deferred_refund_never_recreates_a_removed_fee_payer() {
    let original = world(10_000);
    let (mut candidate, pending) = pending_restore(&original);
    let payer = pending.admission.key.clone();
    candidate.entries.remove(&payer).unwrap();
    let reply = pending.settle(&mut candidate).unwrap();
    assert!(!candidate.entries.contains_key(&payer));
    assert_eq!(reply.0["fees"]["refunded"], "0");
    assert_eq!(reply.0["fees"]["charged"], "1100");
    assert_eq!(reply.0["txChangesAfter"], json!([]));
    assert!(matches!(
        result(&reply).result,
        TransactionResultResult::TxSuccess(_)
    ));
}

#[test]
fn absent_refund_payer_does_not_hide_negative_amount_or_malformed_account() {
    let mut state = world(10_000);
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: account(&state).account_id.clone(),
    }))
    .unwrap();
    state.entries.remove(&key).unwrap();
    assert_eq!(
        refund_payer(&state, &key, -1).err().unwrap(),
        "negative fee refund"
    );
    let absent = refund_payer(&state, &key, 0).unwrap();
    assert_eq!(absent.amount, 0);
    assert!(absent.transition.is_none());
    state.entries.insert(key.clone(), (vec![0], None));
    assert!(refund_payer(&state, &key, 1).is_err());
}

#[test]
fn absent_refund_transition_never_fabricates_account_metadata() {
    for amount in [0, 100] {
        let refund = PayerRefund {
            transition: None,
            amount,
        };
        let mut blobs = vec![vec![7]];
        assert_eq!(refund.changes(&mut blobs, &[1]).unwrap(), json!([]));
        assert_eq!(blobs, vec![vec![7]]);
    }
}
