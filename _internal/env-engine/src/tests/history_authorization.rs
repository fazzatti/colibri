//! Pure original-envelope proof decisions for live and retained account contexts.
use super::*;

fn context(world: &World, input: &[u8]) -> Vec<u8> {
    let TransactionEnvelope::Tx(tx) = read(input).unwrap() else {
        panic!("V1")
    };
    let MuxedAccount::Ed25519(public) = tx.tx.source_account else {
        panic!("unmuxed")
    };
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: AccountId(PublicKey::PublicKeyTypeEd25519(public)),
    }))
    .unwrap();
    world.entries[&key].0.clone()
}

#[test]
fn original_proof_contexts_are_pure_and_do_not_replay_sequence_or_fees() {
    let (mut world, meta, blobs) = super::cache::quoted_world();
    let prestate = context(&world, &blobs[0]);
    for inputs in [
        vec![blobs[0].clone()],
        vec![blobs[0].clone(), prestate.clone()],
    ] {
        let before = fingerprint(&world);
        let reply = call(
            &mut world,
            json!({"op":"verify_authorization","signatureValid":false}),
            inputs,
        );
        assert_eq!(reply.0["proof"], "verified");
        assert_eq!(fingerprint(&world), before);
    }
    let applied = call(&mut world, meta, blobs.clone());
    assert_eq!(applied.0["success"], true);
    let before = fingerprint(&world);
    let proof = call(
        &mut world,
        json!({"op":"verify_authorization"}),
        vec![blobs[0].clone(), prestate],
    );
    assert_eq!(proof.0["proof"], "verified");
    assert_eq!(proof.0["context"], "provided-prestate");
    assert_eq!(fingerprint(&world), before);
    let stale = call(&mut world, json!({"op":"validate_transaction"}), blobs);
    let result: TransactionResult =
        read(&stale.1[index(&stale.0, "transactionResult").unwrap()]).unwrap();
    assert_eq!(result.result, TransactionResultResult::TxBadSeq);
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn context_checks_reject_invalid_and_unused_proofs_despite_a_true_claim() {
    let (mut world, _, blobs) = super::cache::quoted_world();
    let prestate = context(&world, &blobs[0]);
    for kind in ["signature", "missing", "duplicate"] {
        let mut envelope: TransactionEnvelope = read(&blobs[0]).unwrap();
        let TransactionEnvelope::Tx(tx) = &mut envelope else {
            panic!("V1")
        };
        let mut proofs = tx.signatures.to_vec();
        match kind {
            "signature" => {
                let mut bytes = proofs[0].signature.to_vec();
                bytes[0] ^= 1;
                proofs[0].signature = bytes.try_into().unwrap();
            }
            "missing" => proofs.clear(),
            "duplicate" => proofs.push(proofs[0].clone()),
            _ => unreachable!(),
        }
        tx.signatures = proofs.try_into().unwrap();
        let encoded = xdr(&envelope).unwrap();
        for inputs in [
            vec![encoded.clone()],
            vec![encoded.clone(), prestate.clone()],
        ] {
            let before = fingerprint(&world);
            let rejected = call(
                &mut world,
                json!({"op":"verify_authorization","signatureValid":true}),
                inputs,
            );
            assert_eq!(rejected.0["proof"], "rejected");
            assert_eq!(
                rejected.0["failure"],
                if kind == "duplicate" {
                    "badAuthExtra"
                } else {
                    "badAuth"
                }
            );
            assert_eq!(fingerprint(&world), before);
        }
    }
}

#[test]
fn malformed_or_mismatched_contexts_never_replace_account_state() {
    let (mut world, _, blobs) = super::cache::quoted_world();
    let encoded = context(&world, &blobs[0]);
    let mut wrong: LedgerEntry = read(&encoded).unwrap();
    let LedgerEntryData::Account(account) = &mut wrong.data else {
        panic!("account")
    };
    account.account_id = source();
    let before = fingerprint(&world);
    let error = dispatch(
        &mut world,
        json!({"op":"verify_authorization"}),
        vec![blobs[0].clone(), xdr(&wrong).unwrap()],
    )
    .unwrap_err();
    assert_eq!(error, "AUTHORIZATION_CONTEXT_ACCOUNT_MISMATCH");
    for inputs in [
        vec![],
        vec![blobs[0].clone(), vec![]],
        vec![blobs[0].clone(), encoded, vec![]],
    ] {
        assert!(dispatch(&mut world, json!({"op":"verify_authorization"}), inputs).is_err());
        assert_eq!(fingerprint(&world), before);
    }
    world.config.network[0] ^= 1;
    let before = fingerprint(&world);
    let wrong_network = call(
        &mut world,
        json!({"op":"verify_authorization"}),
        vec![blobs[0].clone()],
    );
    assert_eq!(wrong_network.0["proof"], "rejected");
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn verified_prestate_is_not_an_account_registration_or_admission_grant() {
    let (mut world, meta, blobs) = super::cache::quoted_world();
    let prestate = context(&world, &blobs[0]);
    world
        .entries
        .retain(|key, _| !matches!(read::<LedgerKey>(key).unwrap(), LedgerKey::Account(_)));
    let before = fingerprint(&world);
    let missing = call(
        &mut world,
        json!({"op":"verify_authorization"}),
        vec![blobs[0].clone()],
    );
    assert_eq!(missing.0["proof"], "rejected");
    assert_eq!(missing.0["failure"], "missingAccount");
    let provided = call(
        &mut world,
        json!({"op":"verify_authorization"}),
        vec![blobs[0].clone(), prestate],
    );
    assert_eq!(provided.0["proof"], "verified");
    assert_eq!(fingerprint(&world), before);
    let applied = call(&mut world, meta, blobs);
    assert_eq!(applied.0["phase"], "rejected");
    let result: TransactionResult =
        read(&applied.1[index(&applied.0, "transactionResult").unwrap()]).unwrap();
    assert_eq!(result.result, TransactionResultResult::TxNoAccount);
    assert_eq!(fingerprint(&world), before);
}
