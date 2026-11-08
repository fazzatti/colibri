//! Enforcing-host execution and the bounded operation model around it.
use super::*;

use soroban_env_host::e2e_invoke::{
    entry_size_for_rent, extract_rent_changes, invoke_host_function,
    invoke_host_function_with_mock_auth, TtlLedgerEntryMeta,
};
use soroban_env_host::fees::compute_rent_fee;
use soroban_env_host::{storage::Storage, Host, ModuleCache};
use std::collections::BTreeSet;

// Keep embedding failures distinct from guest invocation results, preserving
// the complete upstream diagnostic at each existing boundary.
pub(super) fn budget_error(error: HostError) -> String {
    format!("budget: {error:?}")
}

pub(super) fn compilation_budget_error(error: HostError) -> String {
    format!("compilation budget: {error:?}")
}

pub(super) fn module_cache_error(error: HostError) -> String {
    format!("module cache: {error:?}")
}

pub(super) fn rent_sizing_error(error: HostError) -> String {
    format!("rent sizing: {error:?}")
}

fn validate_mocked_nonce(nonce: Option<i64>) -> R<()> {
    if nonce.is_some() {
        return Err("mocked authorization consumed a nonce".into());
    }
    Ok(())
}

fn validate_mocked_requirements(policy: ContractAuthPolicy, requirements: &[Value]) -> R<()> {
    if policy == ContractAuthPolicy::Enforce && !requirements.is_empty() {
        return Err("strict contract authorization returned mocked requirements".into());
    }
    Ok(())
}

pub(super) struct AppliedOperation {
    pub result: OperationResult,
    pub meta: Value,
    pub blobs: Vec<Vec<u8>>,
    pub rent_fee: i64,
    pub event_bytes: u32,
    pub success: bool,
}

fn failure(
    w: &World,
    result: OperationResult,
    operation: &str,
    error: &str,
    diagnostics: &[DiagnosticEvent],
    budget: Option<&Budget>,
) -> R<AppliedOperation> {
    let mut blobs = vec![];
    let diagnostics = diagnostics
        .iter()
        .map(|e| xdr(e).map(|b| push(&mut blobs, b)))
        .collect::<R<Vec<_>>>()?;
    let result_index = push(&mut blobs, xdr(&result)?);
    Ok(AppliedOperation {
        result,
        meta: json!({"ok":true,"operation":operation,"success":false,
        "error":error,"operationResult":result_index,"auth":[],"events":[],
        "contractAuth":w.config.contract_auth,"mockedAuth":[],
        "diagnostics":diagnostics,"changes":[],"operationChanges":[],"effects":[],"skipped":[],"rentFee":"0",
        "instructions":budget.map(|b| b.get_cpu_insns_consumed().unwrap_or(0)).unwrap_or(0),
        "memory":budget.map(|b| b.get_mem_bytes_consumed().unwrap_or(0)).unwrap_or(0),
        "settlement":{"kind":"none"},"sequence":w.config.sequence,
        "configurationFingerprint":configuration_fingerprint(w)?}),
        blobs,
        rent_fee: 0,
        event_bytes: 0,
        success: false,
    })
}

/// Core admits an absent explicit source with its proof, but application
/// fails before host execution when the operation account is still missing.
pub(super) fn missing_operation_source(w: &World, operation: &str) -> R<AppliedOperation> {
    failure(
        w,
        OperationResult::OpNoAccount,
        operation,
        "operation source account is missing",
        &[],
        None,
    )
}

pub(super) fn storage_failure(w: &World, restore: bool, error: &str) -> R<AppliedOperation> {
    let result = if restore {
        OperationResultTr::RestoreFootprint(RestoreFootprintResult::ResourceLimitExceeded)
    } else {
        OperationResultTr::ExtendFootprintTtl(ExtendFootprintTtlResult::ResourceLimitExceeded)
    };
    failure(
        w,
        OperationResult::OpInner(result),
        if restore {
            "restoreFootprint"
        } else {
            "extendFootprintTtl"
        },
        error,
        &[],
        None,
    )
}

fn invoke_failure(
    w: &World,
    op: &InvokeHostFunctionOp,
    code: InvokeHostFunctionResult,
    error: &str,
    diagnostics: &[DiagnosticEvent],
    budget: &Budget,
) -> R<AppliedOperation> {
    let mut outcome = failure(
        w,
        OperationResult::OpInner(OperationResultTr::InvokeHostFunction(code)),
        "invokeHostFunction",
        error,
        diagnostics,
        Some(budget),
    )?;
    // Failed execution must still expose the original submitted entries. They
    // are input evidence, not a claim that authentication succeeded.
    let auth = op
        .auth
        .iter()
        .map(|entry| xdr(entry).map(|bytes| push(&mut outcome.blobs, bytes)))
        .collect::<R<Vec<_>>>()?;
    outcome.meta["auth"] = json!(auth);
    Ok(outcome)
}

/// Core validates the full encoded LedgerEntry size, including ContractCode's
/// wrapper, rather than just its guest-WASM payload.
pub(super) fn entry_within_limits(
    w: &World,
    key: &LedgerKey,
    _entry: &LedgerEntry,
    size: usize,
) -> R<bool> {
    for setting in configuration_settings(w)? {
        let too_large = match setting {
            ConfigSettingEntry::ContractMaxSizeBytes(limit) => {
                matches!(key, LedgerKey::ContractCode(_)) && size > limit as usize
            }
            ConfigSettingEntry::ContractDataEntrySizeBytes(limit) => {
                matches!(key, LedgerKey::ContractData(_)) && size > limit as usize
            }
            ConfigSettingEntry::ContractDataKeySizeBytes(limit) => xdr(key)?.len() > limit as usize,
            _ => false,
        };
        if too_large {
            return Ok(false);
        }
    }
    Ok(true)
}

pub(super) fn events_within_limits(w: &World, bytes: u32) -> R<bool> {
    for setting in configuration_settings(w)? {
        if let ConfigSettingEntry::ContractEventsV0(limits) = setting {
            if bytes > limits.tx_max_contract_events_size_bytes {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

fn seed(w: &World) -> Vec<u8> {
    let mut hash = Sha256::new();
    hash.update(&w.config.seed);
    hash.update(w.config.counter.to_le_bytes());
    hash.finalize().to_vec()
}

// Compilation is embedding work. Keep the configured VM cost model while
// excluding precompilation from the transaction's execution budget, as the
// upstream e2e fixture does. Never share this cache across mutable worlds.
fn module_cache(cfg: &NetworkConfig) -> R<(Host, ModuleCache)> {
    let compilation = Budget::try_from_configs(
        u64::MAX,
        u64::MAX,
        cfg.cpu_cost_params.clone(),
        cfg.memory_cost_params.clone(),
    )
    .map_err(compilation_budget_error)?;
    let context = Host::with_storage_and_budget(Storage::default(), compilation);
    let cache = ModuleCache::new(&context).map_err(module_cache_error)?;
    Ok((context, cache))
}

fn invoke(
    w: &mut World,
    op: &InvokeHostFunctionOp,
    source: &AccountId,
    data: &SorobanTransactionData,
    transaction_seed: Option<[u8; 32]>,
) -> R<AppliedOperation> {
    let cfg = execution_budget::config(w)?;
    let budget = Budget::try_from_configs(
        (data.resources.instructions as u64).min(cfg.tx_max_instructions as u64),
        cfg.tx_memory_limit as u64,
        cfg.cpu_cost_params.clone(),
        cfg.memory_cost_params.clone(),
    )
    .map_err(budget_error)?;
    // Sizing entries is embedding work, not guest CPU consumption. The pinned
    // helper still uses exactly the configured code-memory model.
    let canonical = network_config(w)?;
    let sizing = Budget::try_from_configs(
        canonical.tx_max_instructions as u64,
        canonical.tx_memory_limit as u64,
        canonical.cpu_cost_params.clone(),
        canonical.memory_cost_params.clone(),
    )
    .map_err(budget_error)?;
    let indices: BTreeSet<u32> = match &data.ext {
        SorobanTransactionDataExt::V0 => BTreeSet::new(),
        SorobanTransactionDataExt::V1(e) => e.archived_soroban_entries.iter().copied().collect(),
    };
    let footprint = &data.resources.footprint;
    let (compilation, module_cache) = module_cache(&cfg)?;
    let mut entries = vec![];
    let mut restored = vec![];
    let mut restored_records = operation_metadata::Restored::new();
    let mut next = w.clone();
    let mut disk_read_bytes = 0u64;
    for (position, key) in footprint
        .read_only
        .iter()
        .chain(footprint.read_write.iter())
        .enumerate()
    {
        let encoded = xdr(key)?;
        let Some((mut bytes, mut ttl)) = lifecycle::retained(w, &encoded) else {
            entries.push((None, None));
            continue;
        };
        let mut entry: LedgerEntry = read(&bytes)?;
        let expired = ttl.is_some_and(|t| t < w.config.sequence);
        let mut restored_entry = false;
        if expired {
            if !lifecycle::persistent(key) {
                entries.push((None, None));
                continue;
            }
            let rw_index = position.checked_sub(footprint.read_only.len());
            if rw_index.is_none_or(|i| !indices.contains(&(i as u32))) {
                return invoke_failure(
                    w,
                    op,
                    InvokeHostFunctionResult::EntryArchived,
                    "persistent footprint entry is archived",
                    &[],
                    &budget,
                );
            }
            let target = w
                .config
                .sequence
                .checked_add(cfg.min_persistent_entry_ttl - 1)
                .ok_or("TTL_OVERFLOW")?;
            ttl = Some(target);
            restored.push(rw_index.unwrap() as u32);
            restored_entry = true;
            if w.archive.contains_key(&encoded) {
                entry.last_modified_ledger_seq = w.config.sequence;
                bytes = xdr(&entry)?;
            }
            lifecycle::store(&mut next, encoded.clone(), bytes.clone(), ttl)?;
            operation_metadata::retain_restored(&mut restored_records, &next, &encoded)?;
        }
        if !entry_within_limits(w, key, &entry, bytes.len())? {
            return invoke_failure(
                w,
                op,
                InvokeHostFunctionResult::ResourceLimitExceeded,
                "entry exceeds configured size limit",
                &[],
                &budget,
            );
        }
        // Recording mode simulates a cache hit only for code already live in
        // its input snapshot. Restored code and code uploaded by this invocation
        // must retain their metered cache-miss path.
        if !expired {
            if let LedgerEntryData::ContractCode(code) = &entry.data {
                // Optional preprocessing must not reject an unused footprint
                // entry or replace the host's metered validation of bad code.
                // A failed parse leaves that module absent from the cache.
                let _ =
                    module_cache.parse_and_cache_module_simple(&compilation, PROFILE.1, &code.code);
            }
        }
        if restored_entry || !lifecycle::soroban(key) {
            disk_read_bytes += bytes.len() as u64;
        }
        if disk_read_bytes > data.resources.disk_read_bytes as u64 {
            return invoke_failure(
                w,
                op,
                InvokeHostFunctionResult::ResourceLimitExceeded,
                "declared disk-read bytes exceeded",
                &[],
                &budget,
            );
        }
        let ttl = ttl
            .map(|live_until_ledger| {
                entry_size_for_rent(&sizing, &entry, bytes.len() as u32).map(
                    |entry_size_for_rent| TtlLedgerEntryMeta {
                        live_until_ledger,
                        entry_size_for_rent,
                    },
                )
            })
            .transpose()
            .map_err(rent_sizing_error)?;
        entries.push((Some(bytes), ttl));
    }
    let mut diagnostics = vec![];
    let host_function = xdr(&op.host_function)?;
    let resources = xdr(&data.resources)?;
    let source_account = xdr(source)?;
    let auth = op.auth.iter().map(xdr).collect::<R<Vec<_>>>()?;
    let ledger = ledger_info(w)?;
    let seed = transaction_seed
        .map(|seed| seed.to_vec())
        .unwrap_or_else(|| seed(w));
    let outcome = if w.config.contract_auth == ContractAuthPolicy::Bypass {
        invoke_host_function_with_mock_auth(
            &budget,
            true,
            host_function,
            resources,
            &restored,
            source_account,
            auth.into_iter(),
            ledger,
            entries.into_iter(),
            seed,
            &mut diagnostics,
            None,
            Some(module_cache),
        )
    } else {
        invoke_host_function(
            &budget,
            true,
            host_function,
            resources,
            &restored,
            source_account,
            auth.into_iter(),
            ledger,
            entries.into_iter(),
            seed,
            &mut diagnostics,
            None,
            Some(module_cache),
        )
    };
    let result = match outcome {
        Ok(result) => result,
        Err(error) => {
            let code = if budget.get_cpu_insns_consumed().unwrap_or(0)
                > data.resources.instructions as u64
                || budget.get_mem_bytes_consumed().unwrap_or(0) > cfg.tx_memory_limit as u64
            {
                InvokeHostFunctionResult::ResourceLimitExceeded
            } else {
                InvokeHostFunctionResult::Trapped
            };
            return invoke_failure(w, op, code, &format!("{error:?}"), &diagnostics, &budget);
        }
    };
    let value = match &result.encoded_invoke_result {
        Ok(value) => value.clone(),
        Err(error) => {
            let code = if budget.get_cpu_insns_consumed().unwrap_or(0)
                > data.resources.instructions as u64
                || budget.get_mem_bytes_consumed().unwrap_or(0) > cfg.tx_memory_limit as u64
            {
                InvokeHostFunctionResult::ResourceLimitExceeded
            } else {
                InvokeHostFunctionResult::Trapped
            };
            return invoke_failure(w, op, code, &format!("{error:?}"), &diagnostics, &budget);
        }
    };
    let event_bytes = checked_event_bytes(value.len(), &result.encoded_contract_events)?;
    if !events_within_limits(w, event_bytes)? {
        return invoke_failure(
            w,
            op,
            InvokeHostFunctionResult::ResourceLimitExceeded,
            "configured event and return-value byte limit exceeded",
            &diagnostics,
            &budget,
        );
    }
    let rent = compute_rent_fee(
        &extract_rent_changes(&result.ledger_changes),
        &cfg.rent_fee_configuration,
        w.config.sequence,
    );
    lifecycle::validate_calculated_rent(rent)?;
    let mut write_bytes = 0u64;
    for change in &result.ledger_changes {
        // Match Core's extract_ledger_effects: a read-only entry only has a
        // ledger effect when its TTL increases, never for absent old=0,new=0.
        if change.read_only
            && !change
                .ttl_change
                .as_ref()
                .is_some_and(|t| t.new_live_until_ledger > t.old_live_until_ledger)
        {
            continue;
        }
        let key: LedgerKey = read(&change.encoded_key)?;
        let ttl = change
            .ttl_change
            .as_ref()
            .map(|t| t.new_live_until_ledger)
            .or_else(|| lifecycle::retained(&next, &change.encoded_key).and_then(|e| e.1));
        if change.read_only {
            lifecycle::refresh_resident_ttl(&mut next, &change.encoded_key, ttl)?;
            continue;
        }
        if let Some(bytes) = &change.encoded_new_value {
            let mut entry: LedgerEntry = read(bytes)?;
            if !entry_within_limits(w, &key, &entry, bytes.len())? {
                return invoke_failure(
                    w,
                    op,
                    InvokeHostFunctionResult::ResourceLimitExceeded,
                    "modified entry exceeds configured size limit",
                    &diagnostics,
                    &budget,
                );
            }
            write_bytes += bytes.len() as u64;
            if write_bytes > data.resources.write_bytes as u64 {
                return invoke_failure(
                    w,
                    op,
                    InvokeHostFunctionResult::ResourceLimitExceeded,
                    "declared write bytes exceeded",
                    &diagnostics,
                    &budget,
                );
            }
            entry.last_modified_ledger_seq = w.config.sequence;
            validate_entry(&key, &entry, ttl)?;
            lifecycle::store(&mut next, change.encoded_key.clone(), xdr(&entry)?, ttl)?;
        } else {
            next.entries.remove(&change.encoded_key);
            next.archive.remove(&change.encoded_key);
            next.ttl_entries.remove(&change.encoded_key);
        }
    }
    let events = result
        .encoded_contract_events
        .iter()
        .map(|e| read::<ContractEvent>(e))
        .collect::<R<Vec<_>>>()?;
    let preimage = InvokeHostFunctionSuccessPreImage {
        return_value: read(&value)?,
        events: events.try_into().map_err(|_| "event count overflow")?,
    };
    let success_hash = Hash(Sha256::digest(xdr(&preimage)?).into());
    let operation_result = OperationResult::OpInner(OperationResultTr::InvokeHostFunction(
        InvokeHostFunctionResult::Success(success_hash),
    ));
    let mut blobs = vec![];
    let value = push(&mut blobs, value);
    let operation_result_index = push(&mut blobs, xdr(&operation_result)?);
    let auth = op
        .auth
        .iter()
        .map(|a| xdr(a).map(|b| push(&mut blobs, b)))
        .collect::<R<Vec<_>>>()?;
    let mocked_auth = result
        .mocked_authorizations
        .iter()
        .map(|requirement| {
            validate_mocked_nonce(requirement.nonce)?;
            let address = requirement
                .address
                .clone()
                .unwrap_or_else(|| ScAddress::Account(source.clone()));
            Ok(json!({"address":push(&mut blobs,xdr(&address)?),
                "invocation":push(&mut blobs,xdr(&requirement.invocation)?),"verified":false}))
        })
        .collect::<R<Vec<_>>>()?;
    validate_mocked_requirements(w.config.contract_auth, &mocked_auth)?;
    let events = preimage
        .events
        .iter()
        .map(|a| xdr(a).map(|b| push(&mut blobs, b)))
        .collect::<R<Vec<_>>>()?;
    let diagnostics = diagnostics
        .iter()
        .map(|a| xdr(a).map(|b| push(&mut blobs, b)))
        .collect::<R<Vec<_>>>()?;
    let effects = lifecycle::effects(w, &next, &mut blobs)?;
    let changes = lifecycle::entry_changes(&effects);
    let operation_changes =
        operation_metadata::invocation(w, &next, &restored_records, &mut blobs)?;
    next.config.counter = next
        .config
        .counter
        .checked_add(1)
        .ok_or("counter overflow")?;
    let meta = json!({"ok":true,"operation":"invokeHostFunction","success":true,"operationResult":operation_result_index,
        "value":value,"auth":auth,"contractAuth":w.config.contract_auth,"mockedAuth":mocked_auth,
        "events":events,"diagnostics":diagnostics,"effects":effects,"changes":changes,"operationChanges":operation_changes,
        "rentFee":rent.to_string(),"settlement":{"kind":"none"},"sequence":w.config.sequence,
        "instructions":budget.get_cpu_insns_consumed().unwrap_or(0),"memory":budget.get_mem_bytes_consumed().unwrap_or(0),
        "configurationFingerprint":configuration_fingerprint(w)?});
    *w = next;
    Ok(AppliedOperation {
        result: operation_result,
        meta,
        blobs,
        rent_fee: rent,
        event_bytes,
        success: true,
    })
}

pub(super) fn apply_operation(
    w: &mut World,
    op: &Operation,
    source: &AccountId,
    data: &SorobanTransactionData,
) -> R<AppliedOperation> {
    apply_operation_with_seed(w, op, source, data, None)
}

/// Selected-ledger execution supplies Core's set-derived transaction seed.
/// Direct operations retain their existing local deterministic cursor.
pub(super) fn apply_operation_with_seed(
    w: &mut World,
    op: &Operation,
    source: &AccountId,
    data: &SorobanTransactionData,
    transaction_seed: Option<[u8; 32]>,
) -> R<AppliedOperation> {
    match &op.body {
        OperationBody::InvokeHostFunction(op) => invoke(w, op, source, data, transaction_seed),
        OperationBody::RestoreFootprint(_) => {
            if !data.resources.footprint.read_only.is_empty() {
                return Err("restore read-only footprint must be empty".into());
            }
            lifecycle::apply(
                w,
                true,
                &data.resources.footprint.read_write,
                0,
                Some(&data.resources),
            )
        }
        OperationBody::ExtendFootprintTtl(op) => {
            if !data.resources.footprint.read_write.is_empty() {
                return Err("extension read-write footprint must be empty".into());
            }
            lifecycle::apply(
                w,
                false,
                &data.resources.footprint.read_only,
                op.extend_to,
                Some(&data.resources),
            )
        }
        _ => Err("unsupported operation".into()),
    }
}

pub(super) fn simulate_transaction(
    w: &mut World,
    bytes: &[u8],
    req: &Value,
) -> R<(Value, Vec<Vec<u8>>)> {
    let envelope = transactions::parse_envelope(bytes)?;
    let source = transactions::effective_operation_source(&envelope.tx);
    let op = &envelope.tx.operations[0];
    simulate_operation(w, op, &source, &envelope.tx.ext, req)
}

// Keep the operation boundary independently defensive. Envelope parsing owns
// shape/source admission; this adapter owns dispatch and storage-data presence.
pub(super) fn simulate_operation(
    w: &mut World,
    op: &Operation,
    source: &AccountId,
    ext: &TransactionExt,
    req: &Value,
) -> R<(Value, Vec<Vec<u8>>)> {
    match &op.body {
        OperationBody::InvokeHostFunction(invoke) => {
            let mut request = req.clone();
            request["op"] = json!("simulate");
            if request.get("authMode").is_none() {
                request["authMode"] = json!("record")
            }
            let (mut meta, blobs) = dispatch(
                w,
                request,
                vec![
                    xdr(&invoke.host_function)?,
                    xdr(source)?,
                    xdr(&invoke.auth)?,
                ],
            )?;
            meta["operation"] = json!("invokeHostFunction");
            meta["quote"] = if let Some(fee) = meta["resourceFee"].as_str() {
                json!({"basis":"pinned-simulation","minimumResourceFee":fee,"rawMinimumResourceFee":fee,"adjustments":[]})
            } else {
                Value::Null
            };
            Ok((meta, blobs))
        }
        OperationBody::RestoreFootprint(_) => {
            let TransactionExt::V1(data) = ext else {
                return Err("storage operation requires Soroban transaction data".into());
            };
            lifecycle::simulate_preflight(w, true, &data.resources.footprint.read_write, 0)
        }
        OperationBody::ExtendFootprintTtl(op) => {
            let TransactionExt::V1(data) = ext else {
                return Err("storage operation requires Soroban transaction data".into());
            };
            lifecycle::simulate_preflight(
                w,
                false,
                &data.resources.footprint.read_only,
                op.extend_to,
            )
        }
        _ => Err("unsupported operation".into()),
    }
}

/// Sum encoded output lengths before narrowing to the protocol byte counter.
/// Keeping length arithmetic separate permits boundary tests without allocating
/// an impossible host output, while callers still use actual encoded lengths.
fn checked_event_bytes(value_len: usize, events: &[Vec<u8>]) -> R<u32> {
    let total = events.iter().try_fold(value_len, |sum, event| {
        sum.checked_add(event.len()).ok_or("event size overflow")
    })?;
    u32::try_from(total).map_err(|_| "event size overflow".into())
}

#[cfg(test)]
mod authorization_result_tests {
    use super::*;

    #[test]
    fn encoded_event_lengths_preserve_empty_and_exact_protocol_boundaries() {
        assert_eq!(checked_event_bytes(0, &[]).unwrap(), 0);
        assert_eq!(checked_event_bytes(4, &[vec![1, 2], vec![3]]).unwrap(), 7);
        assert_eq!(
            checked_event_bytes(u32::MAX as usize, &[]).unwrap(),
            u32::MAX
        );
        assert_eq!(
            checked_event_bytes(u32::MAX as usize - 1, &[vec![7]]).unwrap(),
            u32::MAX
        );
    }

    #[test]
    fn encoded_event_lengths_reject_accumulator_and_protocol_overflow() {
        let events = vec![vec![7]];
        for initial in [usize::MAX, u32::MAX as usize] {
            assert_eq!(
                checked_event_bytes(initial, &events).unwrap_err(),
                "event size overflow"
            );
        }
        assert_eq!(events, vec![vec![7]]);
    }

    #[test]
    fn resource_private_failure_receipt_rejects_corrupt_configuration() {
        let mut world = network::default_world(Config::default()).unwrap();
        let op = InvokeHostFunctionOp {
            host_function: HostFunction::UploadContractWasm(vec![0].try_into().unwrap()),
            auth: vec![].try_into().unwrap(),
        };
        let budget = Budget::default();
        let control = invoke_failure(
            &world,
            &op,
            InvokeHostFunctionResult::Trapped,
            "guest failure",
            &[],
            &budget,
        )
        .unwrap();
        assert!(!control.success);
        assert_eq!(control.meta["error"], "guest failure");
        assert_eq!(
            control.meta["configurationFingerprint"],
            configuration_fingerprint(&world).unwrap()
        );
        world.config.network.pop();
        let expected = configuration_fingerprint(&world).unwrap_err();
        assert_eq!(expected, "invalid network identity");
        assert_eq!(
            invoke_failure(
                &world,
                &op,
                InvokeHostFunctionResult::Trapped,
                "guest failure",
                &[],
                &budget
            )
            .err()
            .unwrap(),
            expected
        );
        assert_eq!(world.config.network.len(), 31);
        assert!(world.entries.is_empty());
    }

    #[test]
    fn mocked_result_nonce_validation_accepts_absence_and_rejects_every_nonce_kind() {
        validate_mocked_nonce(None).unwrap();
        for nonce in [i64::MIN, -1, 0, 1, i64::MAX] {
            assert_eq!(
                validate_mocked_nonce(Some(nonce)).unwrap_err(),
                "mocked authorization consumed a nonce"
            );
        }
    }

    #[test]
    fn mocked_result_policy_validation_preserves_strict_and_explicit_mock_modes() {
        let requirements = [json!({"verified":false})];
        validate_mocked_requirements(ContractAuthPolicy::Enforce, &[]).unwrap();
        assert_eq!(
            validate_mocked_requirements(ContractAuthPolicy::Enforce, &requirements).unwrap_err(),
            "strict contract authorization returned mocked requirements"
        );
        validate_mocked_requirements(ContractAuthPolicy::Bypass, &[]).unwrap();
        validate_mocked_requirements(ContractAuthPolicy::Bypass, &requirements).unwrap();
    }
}
