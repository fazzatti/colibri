//! Exercise the public packet boundary with original SDK-signed captures.
//! No test signing helper participates in these acceptance/rejection checks.
use super::*;

fn outcome(reply: &(Value, Vec<Vec<u8>>)) -> TransactionResult {
    read(&reply.1[index(&reply.0, "transactionResult").unwrap()]).unwrap()
}

#[test]
fn original_sdk_proofs_are_verified_without_a_trusted_adapter_claim() {
    let (initial, original, blobs) = super::cache::quoted_world();
    for claim in [
        None,
        Some(json!(false)),
        Some(json!(true)),
        Some(json!("true")),
        Some(json!({})),
    ] {
        let mut world = initial.clone();
        let mut meta = original.clone();
        meta.as_object_mut().unwrap().remove("signatureValid");
        if let Some(claim) = claim {
            meta["signatureValid"] = claim;
        }
        meta["op"] = json!("validate_transaction");
        let before = fingerprint(&world);
        let validation = dispatch(&mut world, meta.clone(), blobs.clone()).unwrap();
        assert_eq!(validation.0["accepted"], true, "{}", validation.0);
        assert_eq!(fingerprint(&world), before);
        meta["op"] = json!("apply_transaction");
        let applied = dispatch(&mut world, meta, blobs.clone()).unwrap();
        assert_eq!(applied.0["phase"], "applied", "{}", applied.0);
        assert_eq!(result_value(&applied), ScVal::U32(7));
        assert_ne!(fingerprint(&world), before);
    }
}

#[test]
fn adapter_claim_cannot_admit_corrupt_missing_or_unused_envelope_proofs() {
    let (initial, original, blobs) = super::cache::quoted_world();
    for kind in ["signature", "hint", "missing", "duplicate"] {
        let mut envelope: TransactionEnvelope = read(&blobs[0]).unwrap();
        let TransactionEnvelope::Tx(tx) = &mut envelope else {
            panic!("captured V1")
        };
        let mut signatures = tx.signatures.to_vec();
        match kind {
            "signature" => {
                let mut bytes = signatures[0].signature.to_vec();
                bytes[0] ^= 1;
                signatures[0].signature = bytes.try_into().unwrap();
            }
            "hint" => signatures[0].hint.0[0] ^= 1,
            "missing" => signatures.clear(),
            "duplicate" => signatures.push(signatures[0].clone()),
            _ => unreachable!(),
        }
        tx.signatures = signatures.try_into().unwrap();
        let mut tampered = blobs.clone();
        tampered[0] = xdr(&envelope).unwrap();
        for operation in ["validate_transaction", "apply_transaction"] {
            let mut world = initial.clone();
            let before = fingerprint(&world);
            let mut meta = original.clone();
            meta["op"] = json!(operation);
            meta["signatureValid"] = json!(true);
            let rejected = dispatch(&mut world, meta, tampered.clone()).unwrap();
            assert_eq!(rejected.0["accepted"], false, "{kind}: {}", rejected.0);
            assert_eq!(
                outcome(&rejected).result,
                if kind == "duplicate" {
                    TransactionResultResult::TxBadAuthExtra
                } else {
                    TransactionResultResult::TxBadAuth
                },
                "{kind}"
            );
            assert_eq!(outcome(&rejected).fee_charged, 0);
            assert_eq!(fingerprint(&world), before, "{kind}/{operation}");
        }
    }
}

#[test]
fn signed_network_fee_and_operation_body_are_bound_before_any_mutation() {
    let (initial, original, blobs) = super::cache::quoted_world();
    for kind in ["network", "fee", "operation"] {
        let mut world = initial.clone();
        let mut envelope: TransactionEnvelope = read(&blobs[0]).unwrap();
        let TransactionEnvelope::Tx(tx) = &mut envelope else {
            panic!("captured V1")
        };
        match kind {
            "network" => world.config.network[0] ^= 1,
            "fee" => tx.tx.fee = tx.tx.fee.checked_add(1).unwrap(),
            "operation" => {
                let mut operations = tx.tx.operations.to_vec();
                let OperationBody::InvokeHostFunction(op) = &mut operations[0].body else {
                    panic!("invoke")
                };
                let HostFunction::InvokeContract(call) = &mut op.host_function else {
                    panic!("contract")
                };
                call.function_name = ScSymbol(b"put".to_vec().try_into().unwrap());
                tx.tx.operations = operations.try_into().unwrap();
            }
            _ => unreachable!(),
        }
        let before = fingerprint(&world);
        let mut tampered = blobs.clone();
        tampered[0] = xdr(&envelope).unwrap();
        for operation in ["validate_transaction", "apply_transaction"] {
            let mut meta = original.clone();
            meta["op"] = json!(operation);
            meta["signatureValid"] = json!(true);
            let rejected = dispatch(&mut world, meta, tampered.clone()).unwrap();
            assert_eq!(rejected.0["accepted"], false, "{kind}: {}", rejected.0);
            assert_eq!(
                outcome(&rejected).result,
                TransactionResultResult::TxBadAuth,
                "{kind}"
            );
            assert_eq!(outcome(&rejected).fee_charged, 0);
            assert_eq!(fingerprint(&world), before, "{kind}/{operation}");
        }
    }
}
