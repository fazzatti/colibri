use super::*;
mod network_settings;

fn call(world: &mut World, meta: Value, blobs: Vec<Vec<u8>>) -> (Value, Vec<Vec<u8>>) {
    dispatch(world, meta, blobs).unwrap()
}
fn source() -> AccountId {
    AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([1; 32])))
}
fn invoke(world: &mut World, hf: HostFunction, op: &str) -> (Value, Vec<Vec<u8>>) {
    invoke_as(world, hf, op, &source())
}
fn invoke_as(
    world: &mut World,
    hf: HostFunction,
    op: &str,
    source: &AccountId,
) -> (Value, Vec<Vec<u8>>) {
    call(
        world,
        json!({"op":op,"authMode":"record"}),
        vec![
            xdr(&hf).unwrap(),
            xdr(source).unwrap(),
            xdr(&VecM::<SorobanAuthorizationEntry>::default()).unwrap(),
        ],
    )
}
fn result_value(result: &(Value, Vec<Vec<u8>>)) -> ScVal {
    assert_eq!(result.0["success"], true, "{}", result.0);
    read(&result.1[index(&result.0, "value").unwrap()]).unwrap()
}

#[test]
fn direct_execution_receipts_are_payerless_and_failed_or_simulated_writes_are_atomic() {
    let (mut world, address) = fixture();
    let before = fingerprint(&world);
    let simulated = invoke(
        &mut world,
        contract_call(&address, "put", vec![ScVal::U32(19)]),
        "simulate",
    );
    assert_eq!(simulated.0["success"], true);
    assert_eq!(simulated.0["settlement"], json!({"kind":"none"}));
    assert_eq!(fingerprint(&world), before);

    let failed = invoke(
        &mut world,
        contract_call(&address, "write_fail", vec![ScVal::U32(29)]),
        "invoke",
    );
    assert_eq!(failed.0["success"], false);
    assert_eq!(failed.0["settlement"], json!({"kind":"none"}));
    assert_eq!(fingerprint(&world), before);

    let applied = invoke(
        &mut world,
        contract_call(&address, "put", vec![ScVal::U32(39)]),
        "invoke",
    );
    assert_eq!(applied.0["success"], true);
    assert_eq!(applied.0["settlement"], json!({"kind":"none"}));
    assert_ne!(fingerprint(&world), before);
}
fn fixture_with_code(wasm: &[u8]) -> (World, ScAddress) {
    fixture_with_code_as(wasm, source())
}
fn fixture_with_code_as(wasm: &[u8], fixture_source: AccountId) -> (World, ScAddress) {
    let mut world = World::default();
    let PublicKey::PublicKeyTypeEd25519(public) = &fixture_source.0;
    call(
        &mut world,
        json!({"op":"account","balance":"1000000000","sequence":"0"}),
        vec![public.0.to_vec()],
    );
    let uploaded = invoke_as(
        &mut world,
        HostFunction::UploadContractWasm(wasm.to_vec().try_into().unwrap()),
        "invoke",
        &fixture_source,
    );
    let hash = match result_value(&uploaded) {
        ScVal::Bytes(b) => Hash(b.as_slice().try_into().unwrap()),
        v => panic!("unexpected upload value {v:?}"),
    };
    let deployed = invoke_as(
        &mut world,
        HostFunction::CreateContract(CreateContractArgs {
            contract_id_preimage: ContractIdPreimage::Address(ContractIdPreimageFromAddress {
                address: ScAddress::Account(fixture_source.clone()),
                salt: Uint256([3; 32]),
            }),
            executable: ContractExecutable::Wasm(hash),
        }),
        "invoke",
        &fixture_source,
    );
    let address = match result_value(&deployed) {
        ScVal::Address(a) => a,
        v => panic!("{v:?}"),
    };
    (world, address)
}
fn fixture() -> (World, ScAddress) {
    fixture_with_code(include_bytes!("../fixtures/contract.wasm"))
}
fn contract_call(address: &ScAddress, method: &str, args: Vec<ScVal>) -> HostFunction {
    HostFunction::InvokeContract(InvokeContractArgs {
        contract_address: address.clone(),
        function_name: ScSymbol(method.as_bytes().to_vec().try_into().unwrap()),
        args: args.try_into().unwrap(),
    })
}
fn snapshot_import(
    world: &mut World,
    mut meta: Value,
    blobs: Vec<Vec<u8>>,
) -> R<(Value, Vec<Vec<u8>>)> {
    meta["op"] = json!("import");
    dispatch(world, meta, blobs)
}
fn fingerprint(world: &World) -> Vec<u8> {
    let (m, b) = export(world).unwrap();
    packet(m, b)
}

#[test]
fn versions_are_explicit_and_default_protocol_matches_profile() {
    let mut world = World::default();
    let (meta, _) = call(&mut world, json!({"op":"metadata"}), vec![]);
    assert_eq!(meta["protocol"], PROFILE.1);
    assert_eq!(meta["host"], PROFILE.0);
    assert_eq!(meta["simulation"], PROFILE.0);
    assert_eq!(meta["bridgeVersion"], 9);
    assert_eq!(meta["envelopeAuthorization"], "rust-signatures-v1");
    assert_eq!(meta["authorizationContexts"], "account-prestate-v1");
    assert_eq!(meta["accountInitialization"], "core-initialization-v1");
    assert_eq!(meta["snapshotSchema"], 3);
    assert_eq!(meta["transactionApplication"], false);
    assert_eq!(info(&world.config).unwrap().protocol_version, PROFILE.1);
}

#[test]
fn framing_rejects_truncation_trailing_overflow_and_invalid_lengths() {
    for value in [
        json!(-1),
        json!(0.5),
        json!(4294967296_u64),
        json!(u64::MAX),
        json!("2"),
    ] {
        let header = serde_json::to_vec(&json!({"op":"export","blobLengths":[value]})).unwrap();
        let mut frame = (header.len() as u32).to_le_bytes().to_vec();
        frame.extend(header);
        assert!(parse_packet(&frame).is_err());
    }
    let frame = packet(
        json!({"op":"export"}),
        vec![vec![1, 2, 3], vec![], vec![255]],
    );
    assert_eq!(
        parse_packet(&frame).unwrap().1,
        vec![vec![1, 2, 3], vec![], vec![255]]
    );
    for n in 0..frame.len() {
        assert!(parse_packet(&frame[..n]).is_err());
    }
    let mut trailing = frame;
    trailing.push(0);
    assert!(parse_packet(&trailing).is_err());
    assert!(parse_packet(&[255; 4]).is_err());
    assert!(index(&json!({"key":-1}), "key").is_err());
    assert!(index(&json!({"key":"0"}), "key").is_err());
}

#[test]
fn bounded_arbitrary_frames_do_not_panic_or_mutate_world() {
    request(&packet(json!({"op":"init"}), vec![]));
    let before = request(&packet(json!({"op":"export"}), vec![]));
    let mut seed = 98473591u64;
    for length in 0..1024 {
        let mut bytes = Vec::with_capacity(length);
        for _ in 0..length {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            bytes.push(seed as u8);
        }
        let response = request(&bytes);
        let (meta, _) = parse_packet(&response).unwrap();
        assert_eq!(meta["ok"], false);
    }
    assert_eq!(request(&packet(json!({"op":"export"}), vec![])), before);
}

#[test]
fn snapshot_identity_is_checked_and_failed_import_is_atomic() {
    let mut world = World::default();
    call(
        &mut world,
        json!({"op":"account","balance":"9007199254740993"}),
        vec![vec![1; 32]],
    );
    let before = fingerprint(&world);
    let (meta, mut blobs) = export(&world).unwrap();
    let other = LedgerKey::Account(LedgerKeyAccount {
        account_id: AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([2; 32]))),
    });
    blobs[0] = xdr(&other).unwrap();
    assert_eq!(
        snapshot_import(&mut world, meta, blobs).unwrap_err(),
        "SNAPSHOT_KEY_MISMATCH"
    );
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn snapshot_duplicate_keys_and_foreign_profile_reject_without_mutation() {
    let mut world = World::default();
    call(
        &mut world,
        json!({"op":"account","balance":"1"}),
        vec![vec![1; 32]],
    );
    let before = fingerprint(&world);
    let (mut meta, blobs) = export(&world).unwrap();
    let duplicate = meta["entries"][0].clone();
    meta["entries"].as_array_mut().unwrap().push(duplicate);
    assert!(snapshot_import(&mut world, meta, blobs)
        .unwrap_err()
        .contains("duplicate"));
    assert_eq!(fingerprint(&world), before);
    let (mut meta, blobs) = export(&world).unwrap();
    meta["engine"] = json!("different");
    assert_eq!(
        snapshot_import(&mut world, meta, blobs).unwrap_err(),
        "INCOMPATIBLE_SNAPSHOT"
    );
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn snapshot_ttl_presence_and_entry_age_are_validated() {
    let (mut world, _) = fixture();
    let before = fingerprint(&world);
    for mutation in 0..4 {
        let (mut meta, blobs) = export(&world).unwrap();
        let entry = meta["entries"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|e| {
                if mutation == 0 {
                    e["ttl"].is_null()
                } else {
                    !e["ttl"].is_null()
                }
            })
            .unwrap();
        entry["ttl"] = match mutation {
            0 => json!(100),
            1 => Value::Null,
            2 => json!(0),
            _ => json!(99),
        };
        assert_eq!(
            snapshot_import(&mut world, meta, blobs).unwrap_err(),
            "SNAPSHOT_TTL_MISMATCH"
        );
        assert_eq!(fingerprint(&world), before);
    }
    let (meta, blobs) = export(&world).unwrap();
    snapshot_import(&mut world, meta, blobs).unwrap();
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn snapshot_wasm_hash_matches_its_code() {
    let (mut world, _) = fixture();
    let before = fingerprint(&world);
    let (meta, mut blobs) = export(&world).unwrap();
    for entry in meta["entries"].as_array().unwrap() {
        let i = index(entry, "value").unwrap();
        let mut value: LedgerEntry = read(&blobs[i]).unwrap();
        if let LedgerEntryData::ContractCode(code) = &mut value.data {
            code.code = vec![0, 97, 115, 109].try_into().unwrap();
            blobs[i] = xdr(&value).unwrap();
            break;
        }
    }
    assert_eq!(
        snapshot_import(&mut world, meta, blobs).unwrap_err(),
        "SNAPSHOT_CODE_HASH_MISMATCH"
    );
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn exact_i64_balances_and_u64_time_counter_round_trip() {
    let mut world = World::default();
    world.config.timestamp = u64::MAX.to_string();
    world.config.counter = u64::MAX;
    call(
        &mut world,
        json!({"op":"account","balance":i64::MAX.to_string(),"sequence":i64::MAX.to_string()}),
        vec![vec![1; 32]],
    );
    let (meta, blobs) = export(&world).unwrap();
    assert_eq!(meta["config"]["counter"], u64::MAX.to_string());
    assert_eq!(meta["config"]["timestamp"], u64::MAX.to_string());
    let entry: LedgerEntry = read(&blobs[1]).unwrap();
    match entry.data {
        LedgerEntryData::Account(a) => {
            assert_eq!(a.balance, i64::MAX);
            assert_eq!(a.seq_num.0, i64::MAX);
        }
        _ => unreachable!(),
    }
    let mut restored = World::default();
    snapshot_import(&mut restored, meta, blobs).unwrap();
    assert_eq!(fingerprint(&restored), fingerprint(&world));
}

#[test]
fn unsafe_numbers_and_noncanonical_decimal_fields_are_rejected_atomically() {
    let mut world = World::default();
    let before = fingerprint(&world);
    for patch in [
        json!({"counter":9007199254740992u64}),
        json!({"counter":"01"}),
        json!({"counter":-1}),
        json!({"timestamp":"+1"}),
        json!({"timestamp":"01"}),
        json!({"cpu_limit":9007199254740992u64}),
        json!({"instruction_price":9007199254740992u64}),
        json!({"min_ttl":0}),
        json!({"protocol":PROFILE.1+1}),
    ] {
        assert!(dispatch(&mut world, json!({"op":"configure","patch":patch}), vec![]).is_err());
        assert_eq!(fingerprint(&world), before);
    }
    for value in [
        json!(1),
        json!("-1"),
        json!("+1"),
        json!("01"),
        json!(u64::MAX.to_string()),
    ] {
        assert!(dispatch(
            &mut world,
            json!({"op":"account","balance":value}),
            vec![vec![1; 32]]
        )
        .is_err());
        assert_eq!(fingerprint(&world), before);
    }
    assert!(dispatch(
        &mut world,
        json!({"op":"account","balance":"1","sequence":1}),
        vec![vec![1; 32]]
    )
    .is_err());
    let mut config_json = serde_json::to_value(&world.config).unwrap();
    config_json["extra"] = json!(1);
    assert!(dispatch(
        &mut world,
        json!({"op":"init","config":config_json}),
        vec![]
    )
    .is_err());
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn actual_guest_success_failure_simulation_and_snapshot_replay() {
    let (mut world, address) = fixture();
    let put = invoke(
        &mut world,
        contract_call(&address, "put", vec![ScVal::U32(7)]),
        "invoke",
    );
    assert_eq!(result_value(&put), ScVal::U32(7));
    assert_eq!(put.0["events"].as_array().unwrap().len(), 1);
    let snapshot = export(&world).unwrap();
    let before = fingerprint(&world);
    let failed = invoke(
        &mut world,
        contract_call(&address, "write_fail", vec![ScVal::U32(99)]),
        "invoke",
    );
    assert_eq!(failed.0["success"], false);
    assert_eq!(failed.0["events"], json!([]));
    assert_eq!(fingerprint(&world), before);
    let simulated = invoke(
        &mut world,
        contract_call(&address, "put", vec![ScVal::U32(80)]),
        "simulate",
    );
    assert_eq!(result_value(&simulated), ScVal::U32(80));
    assert!(
        simulated.0["resourceFee"]
            .as_str()
            .unwrap()
            .parse::<i64>()
            .unwrap()
            > 0
    );
    assert_eq!(fingerprint(&world), before);
    let random1 = result_value(&invoke(
        &mut world,
        contract_call(&address, "random", vec![]),
        "invoke",
    ));
    snapshot_import(&mut world, snapshot.0, snapshot.1).unwrap();
    let random2 = result_value(&invoke(
        &mut world,
        contract_call(&address, "random", vec![]),
        "invoke",
    ));
    assert_eq!(random1, random2);
    assert_eq!(
        result_value(&invoke(
            &mut world,
            contract_call(&address, "get", vec![]),
            "invoke"
        )),
        ScVal::U32(7)
    );
}

#[test]
fn counter_overflow_and_resource_failure_preserve_world() {
    let (mut world, address) = fixture();
    world.config.counter = u64::MAX;
    let before = fingerprint(&world);
    let hf = contract_call(&address, "put", vec![ScVal::U32(4)]);
    assert_eq!(
        dispatch(
            &mut world,
            json!({"op":"invoke"}),
            vec![
                xdr(&hf).unwrap(),
                xdr(&source()).unwrap(),
                xdr(&VecM::<SorobanAuthorizationEntry>::default()).unwrap()
            ]
        )
        .unwrap_err(),
        "counter overflow"
    );
    assert_eq!(fingerprint(&world), before);
    world.config.counter = 3;
    world.config.cpu_limit = 10;
    let before = fingerprint(&world);
    let result = invoke(
        &mut world,
        contract_call(&address, "put", vec![ScVal::U32(4)]),
        "invoke",
    );
    assert_eq!(result.0["success"], false);
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn snapshot_validation_accepts_consistent_candidate_without_committing_it() {
    let mut world = World::default();
    let before = fingerprint(&world);
    let (fixture_world, _) = fixture();
    let (mut meta, blobs) = export(&fixture_world).unwrap();
    meta["op"] = json!("validate");
    assert_eq!(dispatch(&mut world, meta, blobs).unwrap().0["ok"], true);
    assert_eq!(fingerprint(&world), before);
}

#[test]
fn generated_responses_obey_the_same_wire_limits_as_requests() {
    assert_eq!(
        bounded_packet(json!({"ok":true}), vec![vec![]; MAX_BLOBS + 1]).unwrap_err(),
        "response exceeds blob limit"
    );
    assert_eq!(
        bounded_packet(
            json!({"ok":true,"padding":"a".repeat(MAX_METADATA_BYTES)}),
            vec![]
        )
        .unwrap_err(),
        "response exceeds metadata limit"
    );
    assert_eq!(
        bounded_packet(json!({"ok":true}), vec![vec![0; MAX_FRAME_BYTES]]).unwrap_err(),
        "response exceeds frame limit"
    );
    let response = bounded_packet(json!({"ok":true}), vec![vec![0; 1024]]).unwrap();
    assert_eq!(parse_packet(&response).unwrap().0["ok"], true);
}

#[test]
fn public_request_reports_unrepresentable_snapshot_without_changing_world() {
    let mut world = World::default();
    for n in 0..=(MAX_BLOBS / 2) as u32 {
        let mut id = [0u8; 32];
        id[..4].copy_from_slice(&n.to_le_bytes());
        call(
            &mut world,
            json!({"op":"account","balance":"1"}),
            vec![id.to_vec()],
        );
    }
    let entry_count = world.entries.len();
    WORLD.with(|cell| *cell.borrow_mut() = Some(world));
    let response = request(&packet(json!({"op":"export"}), vec![]));
    let result = parse_packet(&response).unwrap().0;
    assert_eq!(result["ok"], false);
    assert_eq!(result["error"], "response exceeds blob limit");
    WORLD.with(|cell| assert_eq!(cell.borrow().as_ref().unwrap().entries.len(), entry_count));
    request(&packet(json!({"op":"init"}), vec![]));
}

fn padded_code_entry(world: &World, padding: usize) -> LedgerEntry {
    let mut entry = world
        .entries
        .values()
        .map(|(bytes, _)| read::<LedgerEntry>(bytes).unwrap())
        .find(|entry| matches!(entry.data, LedgerEntryData::ContractCode(_)))
        .unwrap();
    let mut code = include_bytes!("../fixtures/contract.wasm").to_vec();
    code.push(0); // A valid, unnamed custom section does not alter guest execution.
    let mut size = padding + 1;
    loop {
        let byte = (size & 127) as u8;
        size >>= 7;
        code.push(byte | if size == 0 { 0 } else { 128 });
        if size == 0 {
            break;
        }
    }
    code.push(0);
    code.resize(code.len() + padding, 0);
    if let LedgerEntryData::ContractCode(data) = &mut entry.data {
        data.hash = Hash(Sha256::digest(&code).into());
        data.code = code.try_into().unwrap();
    }
    entry
}

// Fill a valid logical snapshot to an exact byte size. The extra code is a
// valid padded guest; it is never executed and does not change host semantics.
// Timestamp width fills XDR's at-most-three-byte alignment remainder.
fn world_with_snapshot_size(mut world: World, target: usize) -> World {
    let original_size = fingerprint(&world).len();
    let mut padding = target - original_size - 1024;
    for _ in 0..4 {
        let entry = padded_code_entry(&world, padding);
        let key = xdr(&entry.to_key()).unwrap();
        lifecycle::store(&mut world, key.clone(), xdr(&entry).unwrap(), Some(4195)).unwrap();
        let size = fingerprint(&world).len();
        if size <= target && target - size <= 3 {
            let width = world.config.timestamp.len() + target - size;
            world.config.timestamp = "1".repeat(width);
            assert_eq!(fingerprint(&world).len(), target);
            return world;
        }
        world.entries.remove(&key);
        world.ttl_entries.remove(&key);
        // ContractCode's opaque bytes have four-byte XDR alignment. A one-byte
        // overshoot can survive three successive one-byte padding decrements,
        // exhausting this fixture's fixed attempts after its initial estimate.
        // Move whole XDR units toward/below the target; timestamp width still
        // fills only the original at-most-three-byte remainder above.
        let difference = target as isize - size as isize;
        padding = padding
            .checked_add_signed(difference - difference.rem_euclid(4))
            .expect("snapshot fixture padding must remain representable");
    }
    panic!("unable to construct exact boundary fixture");
}

fn assert_request_rejected_atomically(meta: Value, blobs: Vec<Vec<u8>>) {
    let before = request(&packet(json!({"op":"export"}), vec![]));
    assert_eq!(parse_packet(&before).unwrap().0["ok"], true);
    let response = parse_packet(&request(&packet(meta, blobs))).unwrap().0;
    assert_eq!(response["ok"], false, "{response}");
    assert!(response["error"]
        .as_str()
        .unwrap()
        .contains("SNAPSHOT_CAPACITY"));
    assert_eq!(request(&packet(json!({"op":"export"}), vec![])), before);
    assert_eq!(
        parse_packet(&request(&packet(json!({"op":"init"}), vec![])))
            .unwrap()
            .0["ok"],
        true
    );
}

#[test]
fn account_growth_cannot_strand_world_beyond_snapshot_blob_limit() {
    let mut world = World::default();
    for n in 0..(MAX_BLOBS / 2) as u32 {
        let mut key = [0; 32];
        key[..4].copy_from_slice(&n.to_le_bytes());
        call(
            &mut world,
            json!({"op":"account","balance":"1"}),
            vec![key.to_vec()],
        );
    }
    let (meta, blobs) = export(&world).unwrap();
    bounded_packet(meta, blobs).unwrap();
    WORLD.with(|cell| *cell.borrow_mut() = Some(world));
    assert_request_rejected_atomically(json!({"op":"account","balance":"1"}), vec![vec![255; 32]]);
}

#[test]
fn configuration_growth_cannot_strand_world_beyond_snapshot_frame_limit() {
    let (world, _) = fixture();
    let world = world_with_snapshot_size(world, MAX_FRAME_BYTES);
    WORLD.with(|cell| *cell.borrow_mut() = Some(world));
    assert_request_rejected_atomically(
        json!({"op":"configure","patch":{"timestamp":"18446744073709551615"}}),
        vec![],
    );
}

#[test]
fn invoke_counter_growth_cannot_strand_world_beyond_snapshot_frame_limit() {
    let (mut world, address) = fixture();
    world.config.counter = 9;
    let world = world_with_snapshot_size(world, MAX_FRAME_BYTES);
    WORLD.with(|cell| *cell.borrow_mut() = Some(world));
    assert_request_rejected_atomically(
        json!({"op":"invoke"}),
        vec![
            xdr(&contract_call(&address, "get", vec![])).unwrap(),
            xdr(&source()).unwrap(),
            xdr(&VecM::<SorobanAuthorizationEntry>::default()).unwrap(),
        ],
    );
}

#[test]
fn import_canonical_expansion_cannot_strand_world_beyond_snapshot_frame_limit() {
    let (mut candidate, _) = fixture();
    // Reach the capacity boundary with the complete configuration required by
    // native wire imports. A synthetic snapshot now fails earlier by design.
    candidate.captured = network::default_world(candidate.config.clone())
        .unwrap()
        .captured;
    for byte in [4, 5, 6] {
        call(
            &mut candidate,
            json!({"op":"account","balance":"1"}),
            vec![vec![byte; 32]],
        );
    }
    let candidate = world_with_snapshot_size(candidate, MAX_FRAME_BYTES + 1);
    let (mut meta, blobs) = export(&candidate).unwrap();
    meta["op"] = json!("import");
    meta.as_object_mut().unwrap().remove("ok");
    for entry in meta["entries"].as_array_mut().unwrap() {
        if entry["ttl"].is_null() {
            entry.as_object_mut().unwrap().remove("ttl");
        }
    }
    assert!(packet(meta.clone(), blobs.clone()).len() <= MAX_FRAME_BYTES);
    let (initial, _) = fixture();
    WORLD.with(|cell| *cell.borrow_mut() = Some(initial));
    meta["op"] = json!("validate");
    assert_request_rejected_atomically(meta.clone(), blobs.clone());
    let (initial, _) = fixture();
    WORLD.with(|cell| *cell.borrow_mut() = Some(initial));
    meta["op"] = json!("import");
    assert_request_rejected_atomically(meta, blobs);
}

#[test]
fn storage_deletion_commits_but_failed_deletion_rolls_back_and_snapshots_replay() {
    let (mut world, address) =
        fixture_with_code(include_bytes!("../fixtures/storage-delete/contract.wasm"));
    invoke(
        &mut world,
        contract_call(&address, "put", vec![ScVal::U32(41)]),
        "invoke",
    );
    let before = fingerprint(&world);
    let snapshot = export(&world).unwrap();
    let failure = invoke(
        &mut world,
        contract_call(&address, "write_remove_fail", vec![ScVal::U32(99)]),
        "invoke",
    );
    assert_eq!(failure.0["success"], false);
    assert_eq!(failure.0["events"], json!([]));
    assert_eq!(fingerprint(&world), before);

    let mut fork = world.clone();
    let count = world.entries.len();
    let removed = invoke(
        &mut world,
        contract_call(&address, "remove", vec![]),
        "invoke",
    );
    assert_eq!(result_value(&removed), ScVal::Bool(true));
    assert_eq!(world.entries.len(), count - 1);
    assert!(removed.0["changes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|change| !change["before"].is_null() && change["after"].is_null()));
    assert_eq!(
        result_value(&invoke(
            &mut world,
            contract_call(&address, "get", vec![]),
            "invoke"
        )),
        ScVal::Void
    );
    assert_eq!(
        result_value(&invoke(
            &mut world,
            contract_call(&address, "remove", vec![]),
            "invoke"
        )),
        ScVal::Bool(false)
    );
    assert_eq!(
        result_value(&invoke(
            &mut fork,
            contract_call(&address, "get", vec![]),
            "invoke"
        )),
        ScVal::U32(41)
    );
    snapshot_import(&mut world, snapshot.0, snapshot.1).unwrap();
    assert_eq!(fingerprint(&world), before);
}

fn data_key(address: &ScAddress, name: &str, durability: ContractDataDurability) -> LedgerKey {
    LedgerKey::ContractData(LedgerKeyContractData {
        contract: address.clone(),
        key: ScVal::Symbol(ScSymbol(name.as_bytes().to_vec().try_into().unwrap())),
        durability,
    })
}
fn lifecycle_call(
    world: &mut World,
    op: &str,
    keys: &[LedgerKey],
    extend: u32,
) -> (Value, Vec<Vec<u8>>) {
    call(
        world,
        json!({"op":op,"extendTo":extend}),
        keys.iter().map(|k| xdr(k).unwrap()).collect(),
    )
}
pub(super) fn captured_settings(world: &World) -> Vec<ConfigSettingEntry> {
    let cfg = network_config(world).unwrap();
    vec![
        ConfigSettingEntry::ContractMaxSizeBytes(100_000),
        ConfigSettingEntry::ContractDataKeySizeBytes(10_000),
        ConfigSettingEntry::ContractDataEntrySizeBytes(100_000),
        ConfigSettingEntry::ContractComputeV0(ConfigSettingContractComputeV0 {
            ledger_max_instructions: cfg.tx_max_instructions,
            tx_max_instructions: cfg.tx_max_instructions,
            fee_rate_per_instructions_increment: 100,
            tx_memory_limit: cfg.tx_memory_limit,
        }),
        ConfigSettingEntry::ContractLedgerCostV0(ConfigSettingContractLedgerCostV0 {
            tx_max_disk_read_entries: 100,
            tx_max_disk_read_bytes: 100_000,
            tx_max_write_ledger_entries: 100,
            tx_max_write_bytes: 100_000,
            fee_disk_read_ledger_entry: 100,
            fee_write_ledger_entry: 10,
            fee_disk_read1_kb: 20,
            soroban_state_target_size_bytes: 1_000_000,
            rent_fee1_kb_soroban_state_size_low: 1000,
            rent_fee1_kb_soroban_state_size_high: 1000,
            soroban_state_rent_fee_growth_factor: 1,
            ..Default::default()
        }),
        ConfigSettingEntry::ContractLedgerCostExtV0(ConfigSettingContractLedgerCostExtV0 {
            tx_max_footprint_entries: 100,
            fee_write1_kb: 30,
        }),
        ConfigSettingEntry::ContractHistoricalDataV0(ConfigSettingContractHistoricalDataV0 {
            fee_historical1_kb: 40,
        }),
        ConfigSettingEntry::ContractEventsV0(ConfigSettingContractEventsV0 {
            tx_max_contract_events_size_bytes: 100_000,
            fee_contract_events1_kb: 50,
        }),
        ConfigSettingEntry::ContractBandwidthV0(ConfigSettingContractBandwidthV0 {
            ledger_max_txs_size_bytes: 1_000_000,
            tx_max_size_bytes: 100_000,
            fee_tx_size1_kb: 60,
        }),
        ConfigSettingEntry::StateArchival(StateArchivalSettings {
            max_entry_ttl: 10000,
            min_temporary_ttl: 16,
            min_persistent_ttl: 10,
            persistent_rent_rate_denominator: 100,
            temp_rent_rate_denominator: 1000,
            ..Default::default()
        }),
        ConfigSettingEntry::ContractCostParamsCpuInstructions(cfg.cpu_cost_params),
        ConfigSettingEntry::ContractCostParamsMemoryBytes(cfg.memory_cost_params),
        ConfigSettingEntry::LiveSorobanStateSizeWindow(vec![100u64, 200u64].try_into().unwrap()),
    ]
}

#[test]
fn ttl_is_inclusive_and_sweep_archives_persistent_but_discards_temporary() {
    let (mut w, address) = fixture();
    invoke(
        &mut w,
        contract_call(&address, "put", vec![ScVal::U32(7)]),
        "invoke",
    );
    invoke(
        &mut w,
        contract_call(&address, "temp_put", vec![ScVal::U32(8)]),
        "invoke",
    );
    let persistent = data_key(&address, "n", ContractDataDurability::Persistent);
    let temporary = data_key(&address, "temp", ContractDataDurability::Temporary);
    let ttl = w.entries[&xdr(&temporary).unwrap()].1.unwrap();
    w.config.sequence = ttl;
    assert_eq!(
        lifecycle_call(&mut w, "inspect", &[temporary.clone()], 0).0["entries"][0]["state"],
        "live"
    );
    w.config.sequence += 1;
    assert_eq!(
        lifecycle_call(&mut w, "inspect", &[temporary.clone()], 0).0["entries"][0]["state"],
        "expired"
    );
    let swept = call(
        &mut w,
        json!({"op":"sweep","keysOnly":true,"maxEntries":1}),
        vec![xdr(&temporary).unwrap()],
    );
    assert_eq!(swept.0["effects"][0]["kind"], "discarded");
    assert!(!w.entries.contains_key(&xdr(&temporary).unwrap()));
    assert!(w.archive.is_empty());
    let ttl = w.entries[&xdr(&persistent).unwrap()].1.unwrap();
    w.config.sequence = ttl + 1;
    let swept = call(&mut w, json!({"op":"sweep","maxEntries":1}), vec![]);
    assert_eq!(swept.0["effects"].as_array().unwrap().len(), 1);
    assert!(swept.0["remainingEligible"].as_u64().unwrap() > 0);
    assert_eq!(w.archive.len(), 1);
    let before = fingerprint(&w);
    assert!(dispatch(
        &mut w,
        json!({"op":"configure","patch":{"sequence":ttl}}),
        vec![]
    )
    .unwrap_err()
    .contains("ARCHIVED_ENTRY_WOULD_BE_LIVE"));
    assert_eq!(before, fingerprint(&w));
    let (meta, blobs) = export(&w).unwrap();
    let mut restored = World::default();
    snapshot_import(&mut restored, meta, blobs).unwrap();
    assert_eq!(fingerprint(&w), fingerprint(&restored));
}

#[test]
fn restore_skips_live_and_missing_but_restores_resident_and_archive_exactly() {
    let (mut w, address) = fixture();
    invoke(
        &mut w,
        contract_call(&address, "put", vec![ScVal::U32(7)]),
        "invoke",
    );
    let key = data_key(&address, "n", ContractDataDurability::Persistent);
    let encoded = xdr(&key).unwrap();
    let original: LedgerEntry = read(&w.entries[&encoded].0).unwrap();
    w.config.sequence = w.entries[&encoded].1.unwrap() + 1;
    w.config.rent_price = 1000;
    w.config.persistent_rent_denominator = 100;
    let mut archive = w.clone();
    call(
        &mut archive,
        json!({"op":"sweep","keysOnly":true}),
        vec![encoded.clone()],
    );
    let direct = lifecycle_call(&mut w, "restore", &[key.clone()], 0);
    assert_eq!(direct.0["success"], true);
    assert!(
        direct.0["rentFee"]
            .as_str()
            .unwrap()
            .parse::<i64>()
            .unwrap()
            > 0
    );
    assert_eq!(
        read::<LedgerEntry>(&w.entries[&encoded].0)
            .unwrap()
            .last_modified_ledger_seq,
        original.last_modified_ledger_seq
    );
    let physical = lifecycle_call(&mut archive, "restore", &[key.clone()], 0);
    assert_eq!(physical.0["effects"][0]["kind"], "restored");
    assert_eq!(
        read::<LedgerEntry>(&archive.entries[&encoded].0)
            .unwrap()
            .last_modified_ledger_seq,
        archive.config.sequence
    );
    assert!(archive.archive.is_empty());
    for (reply, state) in [(&direct, &w), (&physical, &archive)] {
        let changes = reply.0["operationChanges"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| read::<LedgerEntryChange>(&reply.1[v.as_u64().unwrap() as usize]).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(changes.len(), 2, "one restored entry and its TTL record");
        for change in changes {
            let LedgerEntryChange::Restored(entry) = change else {
                panic!("canonical restoration metadata")
            };
            let expected = if entry.to_key() == key {
                read::<LedgerEntry>(&state.entries[&encoded].0).unwrap()
            } else {
                read::<LedgerEntry>(&state.ttl_entries[&encoded]).unwrap()
            };
            assert_eq!(entry, expected);
        }
    }
    assert_eq!(
        lifecycle_call(&mut archive, "restore", &[key.clone()], 0).0["skipped"][0]["reason"],
        "live"
    );
    let missing = data_key(&address, "absent", ContractDataDurability::Persistent);
    assert_eq!(
        lifecycle_call(&mut archive, "restore", &[missing.clone()], 0).0["skipped"][0]["reason"],
        "missing"
    );
    let before = fingerprint(&archive);
    let failure = dispatch(
        &mut archive,
        json!({"op":"simulate_restore"}),
        vec![xdr(&missing).unwrap()],
    )
    .unwrap();
    assert_eq!(failure.0["ok"], true);
    assert_eq!(failure.0["success"], false);
    assert_eq!(failure.0["operation"], "restoreFootprint");
    assert!(!failure.0["error"].as_str().unwrap().is_empty());
    assert_eq!(failure.0["diagnostics"], json!([]));
    for field in ["transactionData", "quote", "effects", "value"] {
        assert!(failure.0.get(field).is_none(), "unexpected {field}");
    }
    assert!(failure.1.is_empty());
    assert_eq!(before, fingerprint(&archive));
    let invalid = data_key(&address, "temporary", ContractDataDurability::Temporary);
    assert!(dispatch(
        &mut archive,
        json!({"op":"simulate_restore"}),
        vec![xdr(&invalid).unwrap()]
    )
    .is_err());
    assert_eq!(before, fingerprint(&archive));
}

#[test]
fn extension_validates_keys_and_targets_and_preserves_bytes() {
    let (mut w, address) = fixture();
    invoke(
        &mut w,
        contract_call(&address, "put", vec![ScVal::U32(7)]),
        "invoke",
    );
    let key = data_key(&address, "n", ContractDataDurability::Persistent);
    let encoded = xdr(&key).unwrap();
    let entry = w.entries[&encoded].0.clone();
    let result = lifecycle_call(&mut w, "extend_ttl", &[key.clone()], 5000);
    assert_eq!(result.0["effects"][0]["kind"], "extended");
    assert_eq!(w.entries[&encoded].0, entry);
    assert_eq!(w.entries[&encoded].1, Some(w.config.sequence + 5000));
    assert_eq!(
        lifecycle_call(&mut w, "extend_ttl", &[key.clone()], 5000).0["skipped"][0]["reason"],
        "alreadyExtended"
    );
    let before = fingerprint(&w);
    for blobs in [
        vec![encoded.clone(), encoded.clone()],
        vec![xdr(&LedgerKey::Account(LedgerKeyAccount {
            account_id: source(),
        }))
        .unwrap()],
    ] {
        assert!(dispatch(&mut w, json!({"op":"extend_ttl","extendTo":5001}), blobs).is_err());
        assert_eq!(before, fingerprint(&w));
    }
    let too_far = w.config.max_ttl;
    assert!(dispatch(
        &mut w,
        json!({"op":"extend_ttl","extendTo":too_far}),
        vec![encoded.clone()]
    )
    .is_err());
    assert_eq!(before, fingerprint(&w));
    w.config.sequence += 5001;
    assert_eq!(
        lifecycle_call(&mut w, "extend_ttl", &[key], 100).0["skipped"][0]["reason"],
        "expired"
    );
}

#[test]
fn archived_invocation_simulation_failure_and_success_preserve_atomicity() {
    let (mut w, address) = fixture();
    invoke(
        &mut w,
        contract_call(&address, "put", vec![ScVal::U32(7)]),
        "invoke",
    );
    w.config.sequence += w.config.min_ttl;
    w.config.rent_price = 1000;
    w.config.persistent_rent_denominator = 100;
    call(&mut w, json!({"op":"sweep"}), vec![]);
    assert!(!w.archive.is_empty());
    let before = fingerprint(&w);
    let simulation = invoke(&mut w, contract_call(&address, "get", vec![]), "simulate");
    assert_eq!(result_value(&simulation), ScVal::U32(7));
    assert!(simulation.0["effects"]
        .as_array()
        .unwrap()
        .iter()
        .all(|e| e["kind"] == "restored"));
    assert_eq!(before, fingerprint(&w));
    let failed = invoke(
        &mut w,
        contract_call(&address, "write_fail", vec![ScVal::U32(99)]),
        "invoke",
    );
    assert_eq!(failed.0["success"], false);
    assert_eq!(before, fingerprint(&w));
    let success = invoke(&mut w, contract_call(&address, "get", vec![]), "invoke");
    assert_eq!(result_value(&success), ScVal::U32(7));
    assert!(w.archive.is_empty());
    assert!(
        success.0["rentFee"]
            .as_str()
            .unwrap()
            .parse::<i64>()
            .unwrap()
            > 0
    );
}

#[test]
fn enforcing_invoke_honors_archive_indices_and_declared_write_resources() {
    let (mut w, address) = fixture();
    invoke(
        &mut w,
        contract_call(&address, "put", vec![ScVal::U32(7)]),
        "invoke",
    );
    w.config.sequence += w.config.min_ttl;
    call(&mut w, json!({"op":"sweep"}), vec![]);
    let hf = contract_call(&address, "put", vec![ScVal::U32(8)]);
    let simulation = invoke(&mut w, hf.clone(), "simulate");
    let data: SorobanTransactionData =
        read(&simulation.1[index(&simulation.0, "transactionData").unwrap()]).unwrap();
    let before = fingerprint(&w);
    let op = Operation {
        source_account: None,
        body: OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
            host_function: hf,
            auth: Default::default(),
        }),
    };
    let mut absent = data.clone();
    absent.ext = SorobanTransactionDataExt::V0;
    let fail = apply_operation(&mut w, &op, &source(), &absent).unwrap();
    assert!(!fail.success);
    assert!(matches!(
        fail.result,
        OperationResult::OpInner(OperationResultTr::InvokeHostFunction(
            InvokeHostFunctionResult::EntryArchived
        ))
    ));
    assert_eq!(before, fingerprint(&w));
    let mut tiny = data.clone();
    tiny.resources.write_bytes = 0;
    assert!(
        !apply_operation(&mut w, &op, &source(), &tiny)
            .unwrap()
            .success
    );
    assert_eq!(before, fingerprint(&w));
    // Execute the pinned-default public quote without caller-added CPU padding.
    let applied = apply_operation(&mut w, &op, &source(), &data).unwrap();
    assert!(applied.success, "{}", applied.meta);
    assert!(w.archive.is_empty());
    assert!(applied.event_bytes > 0);
    assert_eq!(
        result_value(&invoke(
            &mut w,
            contract_call(&address, "get", vec![]),
            "invoke"
        )),
        ScVal::U32(8)
    );
}

#[test]
fn captured_configuration_roundtrips_and_restore_quote_retains_measured_adjustment() {
    let (mut w, address) = fixture();
    invoke(
        &mut w,
        contract_call(&address, "put", vec![ScVal::U32(7)]),
        "invoke",
    );
    let settings = captured_settings(&w);
    let blobs = settings.iter().map(|s| xdr(s).unwrap()).collect::<Vec<_>>();
    let captured = call(
        &mut w,
        json!({"op":"network_config_load","provenance":{"label":"native-test","ledger":100}}),
        blobs.clone(),
    );
    let fp = captured.0["configuration"]["fingerprint"].clone();
    assert_eq!(captured.0["configuration"]["kind"], "captured");
    assert_eq!(ledger_info(&w).unwrap().min_persistent_entry_ttl, 10);
    let before = fingerprint(&w);
    assert!(dispatch(
        &mut w,
        json!({"op":"configure","patch":{"rent_price":1}}),
        vec![]
    )
    .is_err());
    assert_eq!(before, fingerprint(&w));
    let (meta, bytes) = export(&w).unwrap();
    let mut restored = World::default();
    snapshot_import(&mut restored, meta, bytes).unwrap();
    assert_eq!(fp, json!(configuration_fingerprint(&restored).unwrap()));
    let key = data_key(&address, "n", ContractDataDurability::Persistent);
    w.config.sequence = w.entries[&xdr(&key).unwrap()].1.unwrap() + 1;
    let before = fingerprint(&w);
    let quote = lifecycle_call(&mut w, "simulate_restore", &[key], 0);
    assert_eq!(before, fingerprint(&w));
    let q = &quote.0["quote"];
    assert_eq!(q["adjustments"][0]["kind"], "restore-disk-read-entry-fee");
    assert_eq!(
        q["minimumResourceFee"]
            .as_str()
            .unwrap()
            .parse::<i64>()
            .unwrap()
            - q["rawMinimumResourceFee"]
                .as_str()
                .unwrap()
                .parse::<i64>()
                .unwrap(),
        100
    );
    let malformed_frozen_key = ConfigSettingEntry::FrozenLedgerKeys(FrozenLedgerKeys {
        keys: vec![EncodedLedgerKey(vec![0].try_into().unwrap())]
            .try_into()
            .unwrap(),
    });
    {
        let mut invalid = blobs.clone();
        invalid.push(xdr(&malformed_frozen_key).unwrap());
        let before = fingerprint(&w);
        assert!(dispatch(
            &mut w,
            json!({"op":"network_config_load","provenance":{"label":"unsupported"}}),
            invalid
        )
        .unwrap_err()
        .contains("INVALID_FROZEN_LEDGER_KEY"));
        assert_eq!(before, fingerprint(&w));
    }
    // A valid protocol bypass list is configuration, not an auth mock. Native
    // transaction tests separately prove its exact hash/proof/role boundaries.
    let bypass = ConfigSettingEntry::FreezeBypassTxs(FreezeBypassTxs {
        tx_hashes: vec![Hash([1; 32])].try_into().unwrap(),
    });
    let mut valid = blobs;
    valid.push(xdr(&bypass).unwrap());
    call(
        &mut w,
        json!({"op":"network_config_load","provenance":{"label":"exact protocol bypass input"}}),
        valid,
    );
    assert_eq!(
        w.captured.as_ref().unwrap().settings[&ConfigSettingId::FreezeBypassTxs],
        xdr(&bypass).unwrap()
    );
}

#[test]
fn guest_ttl_extension_has_real_rent_and_reverts_every_effect_on_failure() {
    let (mut w, address) = fixture_with_code(include_bytes!("../fixtures/lifecycle/contract.wasm"));
    w.config.rent_price = 1000;
    w.config.persistent_rent_denominator = 100;
    w.config.temporary_rent_denominator = 1000;
    for temporary in [false, true] {
        let put = contract_call(
            &address,
            "put",
            vec![ScVal::U32(31), ScVal::Bool(temporary)],
        );
        assert_eq!(invoke(&mut w, put, "invoke").0["success"], true);
        let args = vec![ScVal::Bool(temporary), ScVal::U32(6000), ScVal::U32(6000)];
        let before = fingerprint(&w);
        let predicted = invoke(
            &mut w,
            contract_call(&address, "extend", args.clone()),
            "simulate",
        );
        assert_eq!(predicted.0["success"], true);
        assert!(predicted.0["effects"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "extended"));
        assert_eq!(before, fingerprint(&w));
        let failed = invoke(
            &mut w,
            contract_call(&address, "extend_fail", args.clone()),
            "invoke",
        );
        assert_eq!(failed.0["success"], false);
        assert_eq!(before, fingerprint(&w));
        let applied = invoke(&mut w, contract_call(&address, "extend", args), "invoke");
        assert_eq!(applied.0["success"], true);
        assert!(
            applied.0["rentFee"]
                .as_str()
                .unwrap()
                .parse::<i64>()
                .unwrap()
                > 0
        );
        let key = data_key(
            &address,
            "value",
            if temporary {
                ContractDataDurability::Temporary
            } else {
                ContractDataDurability::Persistent
            },
        );
        assert_eq!(
            w.entries[&xdr(&key).unwrap()].1,
            Some(w.config.sequence + 6000)
        );
    }
    let instance = invoke(
        &mut w,
        contract_call(
            &address,
            "instance_ttl",
            vec![ScVal::U32(7000), ScVal::U32(7000)],
        ),
        "invoke",
    );
    assert_eq!(instance.0["success"], true);
    assert!(
        instance.0["effects"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e["kind"] == "extended")
            .count()
            >= 2
    );
}

mod cache;
mod envelope_proof;
mod history_authorization;
mod invocation_metadata;
mod metadata;
mod request_boundaries;
mod resource_boundaries;
mod setup_failures;

mod coverage_boundaries;
