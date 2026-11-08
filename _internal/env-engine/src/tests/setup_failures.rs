use super::*;

#[test]
fn enforcing_setup_failures_settle_once_revert_storage_and_leave_world_reusable() {
    // Mutate valid captured transactions, then explicitly sign each variant
    // using its original public synthetic identity. A stale proof must reject
    // before host setup; only authentic variants can test included failures.
    for memory_failure in [false, true] {
        let (mut world, meta, mut blobs) = super::cache::quoted_world();
        let original: TransactionEnvelope = read(&blobs[0]).unwrap();
        let mut envelope = original.clone();
        let TransactionEnvelope::Tx(tx) = &mut envelope else {
            panic!("v1");
        };
        let MuxedAccount::Ed25519(public) = &tx.tx.source_account else {
            panic!("unmuxed");
        };
        let payer_key = xdr(&LedgerKey::Account(LedgerKeyAccount {
            account_id: AccountId(PublicKey::PublicKeyTypeEd25519(public.clone())),
        }))
        .unwrap();
        let TransactionExt::V1(data) = &mut tx.tx.ext else {
            panic!("soroban");
        };
        let instruction_limit = data.resources.instructions as u64;
        if memory_failure {
            // Explicit synthetic override, not a Core-admissible config upgrade.
            let (mut snapshot, values) = export(&world).unwrap();
            snapshot["networkConfiguration"] = Value::Null;
            snapshot_import(&mut world, snapshot, values).unwrap();
            call(
                &mut world,
                json!({"op":"configure","patch":{"memory_limit":1}}),
                vec![],
            );
            // Empty footprint avoids embedding-time rent sizing; the real host
            // exhausts memory while decoding setup, before any guest execution.
            data.resources.footprint.read_only = VecM::default();
            data.resources.footprint.read_write = VecM::default();
        } else {
            let mut operations = tx.tx.operations.to_vec();
            let OperationBody::InvokeHostFunction(op) = &mut operations[0].body else {
                panic!("invoke");
            };
            let HostFunction::InvokeContract(args) = &op.host_function else {
                panic!("contract call");
            };
            op.auth = vec![SorobanAuthorizationEntry {
                credentials: SorobanCredentials::Address(SorobanAddressCredentials {
                    address: ScAddress::Account(source()),
                    nonce: 7,
                    signature_expiration_ledger: world.config.sequence + 10,
                    // XDR permits a missing Vec body; Host::to_host_val rejects
                    // it while constructing auth state, before invoke_function.
                    signature: ScVal::Vec(None),
                }),
                root_invocation: SorobanAuthorizedInvocation {
                    function: SorobanAuthorizedFunction::ContractFn(args.clone()),
                    sub_invocations: VecM::default(),
                },
            }]
            .try_into()
            .unwrap();
            tx.tx.operations = operations.try_into().unwrap();
        }
        let unchanged = fingerprint(&world);
        let stale = call(
            &mut world,
            json!({"op":"validate_transaction","signatureValid":true}),
            vec![xdr(&envelope).unwrap()],
        );
        assert_eq!(stale.0["accepted"], false);
        let rejected: TransactionResult =
            read(&stale.1[index(&stale.0, "transactionResult").unwrap()]).unwrap();
        assert_eq!(rejected.result, TransactionResultResult::TxBadAuth);
        assert_eq!(rejected.fee_charged, 0);
        assert_eq!(fingerprint(&world), unchanged);
        blobs[0] = fixture_signing::signed_capture_variant(&world, &envelope);
        let before = world.clone();
        let reply = call(&mut world, meta.clone(), blobs);
        assert_eq!(reply.0["phase"], "applied", "{}", reply.0);
        assert_eq!(reply.0["success"], false);
        let result: TransactionResult =
            read(blob(&reply.1, index(&reply.0, "transactionResult").unwrap()).unwrap()).unwrap();
        let TransactionResultResult::TxFailed(operations) = &result.result else {
            panic!("expected included failed transaction: {result:?}");
        };
        let op = operations[0].clone();
        assert_eq!(
            op,
            OperationResult::OpInner(OperationResultTr::InvokeHostFunction(if memory_failure {
                InvokeHostFunctionResult::ResourceLimitExceeded
            } else {
                InvokeHostFunctionResult::Trapped
            }))
        );
        assert!(reply.0["instructions"].as_u64().unwrap() <= instruction_limit);
        if memory_failure {
            assert!(reply.0["memory"].as_u64().unwrap() > 1);
        } else {
            assert!(
                reply.0["memory"].as_u64().unwrap()
                    <= network_config(&before).unwrap().tx_memory_limit as u64
            );
        }
        for field in ["events", "effects", "changes", "operationChanges"] {
            assert!(reply.0[field].as_array().unwrap().is_empty());
        }
        assert_eq!(world.ttl_entries, before.ttl_entries);
        assert_eq!(world.config.counter, before.config.counter);
        assert!(world.archive.is_empty());
        assert_eq!(world.entries.len(), before.entries.len());
        for (key, value) in &before.entries {
            if *key != payer_key {
                assert_eq!(world.entries.get(key), Some(value));
            }
        }
        let charged = reply.0["fees"]["charged"]
            .as_str()
            .unwrap()
            .parse::<i64>()
            .unwrap();
        let non_refundable = reply.0["fees"]["nonRefundable"]
            .as_str()
            .unwrap()
            .parse::<i64>()
            .unwrap();
        let inclusion = reply.0["fees"]["inclusionCharged"]
            .as_str()
            .unwrap()
            .parse::<i64>()
            .unwrap();
        assert_eq!(charged, non_refundable + inclusion);
        assert_eq!(result.fee_charged, charged);
        assert!(charged > 0);
        assert_eq!(reply.0["fees"]["refundableConsumed"], "0");
        let old: LedgerEntry = read(&before.entries[&payer_key].0).unwrap();
        let current: LedgerEntry = read(&world.entries[&payer_key].0).unwrap();
        let (LedgerEntryData::Account(old), LedgerEntryData::Account(current)) =
            (old.data, current.data)
        else {
            panic!("payer");
        };
        assert_eq!(current.balance, old.balance - charged);
        assert_eq!(current.seq_num.0, old.seq_num.0 + 1);
        if memory_failure {
            call(
                &mut world,
                json!({"op":"configure","patch":{"memory_limit":40000000}}),
                vec![],
            );
        }
        let mut recovery = original;
        let TransactionEnvelope::Tx(tx) = &mut recovery else {
            panic!("v1");
        };
        tx.tx.seq_num.0 += 1;
        let recovered_bytes = fixture_signing::signed_capture_variant(&world, &recovery);
        let recovered = call(&mut world, meta, vec![recovered_bytes]);
        assert_eq!(result_value(&recovered), ScVal::U32(7));
    }
}
