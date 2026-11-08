//! Deterministic storage lifecycle and pinned restore/extension simulations.
use super::*;
use soroban_env_host::{
    e2e_invoke::entry_size_for_rent,
    fees::{
        compute_rent_fee, compute_transaction_resource_fee, LedgerEntryRentChange,
        TransactionResources,
    },
};
use soroban_simulation::{
    simulation::{simulate_extend_ttl_op, simulate_restore_op},
    AutoRestoringSnapshotSource,
};
use std::collections::BTreeSet;

pub(super) fn persistent(key: &LedgerKey) -> bool {
    matches!(
        key,
        LedgerKey::ContractCode(_)
            | LedgerKey::ContractData(LedgerKeyContractData {
                durability: ContractDataDurability::Persistent,
                ..
            })
    )
}
pub(super) fn soroban(key: &LedgerKey) -> bool {
    matches!(key, LedgerKey::ContractCode(_) | LedgerKey::ContractData(_))
}
pub(super) fn retained(w: &World, key: &[u8]) -> Option<(Vec<u8>, Option<u32>)> {
    w.entries.get(key).cloned().or_else(|| {
        w.archive
            .get(key)
            .map(|e| (e.entry.clone(), Some(e.live_until)))
    })
}

/// Reject an inconsistent upstream rent result before committing any effects.
pub(super) fn validate_calculated_rent(rent: i64) -> R<()> {
    if rent < 0 {
        return Err("negative rent calculation".into());
    }
    Ok(())
}

/// A read-only TTL effect can update resident state, but cannot restore an
/// archived entry or create a missing one. The caller checks that TTL increased.
pub(super) fn refresh_resident_ttl(w: &mut World, key: &[u8], ttl: Option<u32>) -> R<()> {
    if let Some((bytes, _)) = w.entries.get(key).cloned() {
        store(w, key.to_vec(), bytes, ttl)?;
    }
    Ok(())
}

/// Retain the independent TTL record, including its last-modified ledger/ext.
/// Hot-archive restoration and expired temporary recreation create fresh TTL
/// records. Resident persistent restoration preserves the prior extension.
/// An ordinary body write does not change metadata for an unchanged lifetime.
pub(super) fn store(w: &mut World, key: Vec<u8>, value: Vec<u8>, ttl: Option<u32>) -> R<()> {
    if let Some(live_until) = ttl {
        let previous = retained(w, &key).and_then(|e| e.1);
        let expired = previous.is_some_and(|t| t < w.config.sequence);
        let recreate = w.archive.contains_key(&key) || expired && !persistent(&read(&key)?);
        let mut entry = match w.ttl_entries.get(&key).filter(|_| !recreate) {
            Some(bytes) => read::<LedgerEntry>(bytes)?,
            None => LedgerEntry {
                last_modified_ledger_seq: w.config.sequence,
                data: LedgerEntryData::Ttl(TtlEntry {
                    key_hash: Hash(Sha256::digest(&key).into()),
                    live_until_ledger_seq: live_until,
                }),
                ext: LedgerEntryExt::V0,
            },
        };
        if previous != Some(live_until) || expired {
            entry.last_modified_ledger_seq = w.config.sequence;
            entry.data = LedgerEntryData::Ttl(TtlEntry {
                key_hash: Hash(Sha256::digest(&key).into()),
                live_until_ledger_seq: live_until,
            });
        }
        w.ttl_entries.insert(key.clone(), xdr(&entry)?);
    } else {
        w.ttl_entries.remove(&key);
    }
    w.archive.remove(&key);
    w.entries.insert(key, (value, ttl));
    Ok(())
}

/// Schema3 never infers a prior TTL record from the contract entry timestamp.
pub(super) fn import_ttl(
    w: &mut World,
    key: &[u8],
    ttl: Option<u32>,
    row: &Value,
    blobs: &[Vec<u8>],
) -> R<()> {
    if let Some(live_until) = ttl {
        row.get("ttlEntry").ok_or("SNAPSHOT_TTL_ENTRY_REQUIRED")?;
        let bytes = blob(blobs, index(row, "ttlEntry")?)?.to_vec();
        let entry: LedgerEntry = read(&bytes)?;
        let expected = LedgerEntryData::Ttl(TtlEntry {
            key_hash: Hash(Sha256::digest(key).into()),
            live_until_ledger_seq: live_until,
        });
        if entry.data != expected || entry.last_modified_ledger_seq > live_until {
            return Err("SNAPSHOT_TTL_ENTRY_MISMATCH".into());
        }
        if w.ttl_entries.insert(key.to_vec(), bytes).is_some() {
            return Err("duplicate snapshot TTL owner".into());
        }
    } else if row.get("ttlEntry").is_some_and(|v| !v.is_null()) {
        return Err("SNAPSHOT_UNEXPECTED_TTL_ENTRY".into());
    }
    Ok(())
}
fn location(w: &World, key: &[u8]) -> &'static str {
    if w.entries.contains_key(key) {
        "resident"
    } else if w.archive.contains_key(key) {
        "archive"
    } else {
        "missing"
    }
}
pub(super) fn effects(before: &World, after: &World, out: &mut Vec<Vec<u8>>) -> R<Vec<Value>> {
    let keys: BTreeSet<_> = before
        .entries
        .keys()
        .chain(before.archive.keys())
        .chain(after.entries.keys())
        .chain(after.archive.keys())
        .cloned()
        .collect();
    let mut effects = vec![];
    for key in keys {
        let b = retained(before, &key);
        let a = retained(after, &key);
        let bl = location(before, &key);
        let al = location(after, &key);
        if b == a && bl == al {
            continue;
        }
        let kind = if al == "archive" {
            "archived"
        } else if a.is_none() {
            "deleted"
        } else if bl == "archive"
            || b.as_ref()
                .is_some_and(|(_, ttl)| ttl.is_some_and(|t| t < before.config.sequence))
                && persistent(&read(&key)?)
        {
            "restored"
        } else if b.is_none() {
            "created"
        } else if b.as_ref().map(|x| &x.0) == a.as_ref().map(|x| &x.0) {
            "extended"
        } else {
            "updated"
        };
        let mut e =
            json!({"key":push(out,key.clone()),"kind":kind,"beforeLocation":bl,"afterLocation":al});
        if let Some((bytes, ttl)) = b {
            e["before"] = json!(push(out, bytes));
            if let Some(t) = ttl {
                e["beforeLiveUntilLedger"] = json!(t)
            }
        }
        if let Some((bytes, ttl)) = a {
            e["after"] = json!(push(out, bytes));
            if let Some(t) = ttl {
                e["afterLiveUntilLedger"] = json!(t)
            }
        }
        if let Some(bytes) = before.ttl_entries.get(&key) {
            e["beforeTtlEntry"] = json!(push(out, bytes.clone()));
        }
        if let Some(bytes) = after.ttl_entries.get(&key) {
            e["afterTtlEntry"] = json!(push(out, bytes.clone()));
        }
        effects.push(e);
    }
    Ok(effects)
}
pub(super) fn entry_changes(effects: &[Value]) -> Vec<Value> {
    effects.iter().map(|e|json!({"key":e["key"],"before":e.get("before").cloned().unwrap_or(Value::Null),"after":e.get("after").cloned().unwrap_or(Value::Null),"ttl":e.get("afterLiveUntilLedger").cloned().unwrap_or(Value::Null)})).collect()
}
fn keys(blobs: &[Vec<u8>], restore: bool) -> R<Vec<LedgerKey>> {
    let mut seen = BTreeSet::new();
    blobs
        .iter()
        .map(|b| {
            let key: LedgerKey = read(b)?;
            if !soroban(&key) || restore && !persistent(&key) {
                return Err("INVALID_STORAGE_KEY".into());
            }
            if !seen.insert(b.clone()) {
                return Err("duplicate storage key".into());
            }
            Ok(key)
        })
        .collect()
}
pub(super) fn validate_keys(keys: &[LedgerKey], restore: bool) -> R<()> {
    let encoded = keys.iter().map(xdr).collect::<R<Vec<_>>>()?;
    self::keys(&encoded, restore).map(|_| ())
}
fn checked_target(w: &World, restore: bool, extend: u32) -> R<u32> {
    let c = network_config(w)?;
    let delta = if restore {
        c.min_persistent_entry_ttl - 1
    } else {
        if extend > c.max_entry_ttl - 1 {
            return Err("EXTEND_TTL_EXCEEDS_MAXIMUM".into());
        }
        extend
    };
    w.config
        .sequence
        .checked_add(delta)
        .ok_or("TTL_OVERFLOW".into())
}
pub(super) fn inspect(w: &World, blobs: Vec<Vec<u8>>) -> R<(Value, Vec<Vec<u8>>)> {
    let mut out = vec![];
    let mut entries = vec![];
    for key in blobs {
        let ledger_key: LedgerKey = read(&key)?;
        let mut e = json!({"key":push(&mut out,key.clone()),"state":"missing"});
        if let Some(value) = network::ledger_entry(w, &ledger_key) {
            e["state"] = json!("live");
            e["entry"] = json!(push(&mut out, value));
        } else if let Some(a) = w.archive.get(&key) {
            e["state"] = json!("archived");
            e["entry"] = json!(push(&mut out, a.entry.clone()));
            e["liveUntilLedger"] = json!(a.live_until);
            e["archivedAtLedger"] = json!(a.archived_at);
        } else if let Some((value, ttl)) = w.entries.get(&key) {
            e["state"] = json!(if ttl.is_some_and(|t| t < w.config.sequence) {
                "expired"
            } else {
                "live"
            });
            e["entry"] = json!(push(&mut out, value.clone()));
            if let Some(ttl) = ttl {
                e["liveUntilLedger"] = json!(ttl)
            }
        }
        if let Some(bytes) = w.ttl_entries.get(&key) {
            e["ttlEntry"] = json!(push(&mut out, bytes.clone()));
        }
        entries.push(e)
    }
    Ok((
        json!({"ok":true,"entries":entries,"sequence":w.config.sequence}),
        out,
    ))
}
fn sweep(w: &mut World, req: Value, blobs: Vec<Vec<u8>>) -> R<(Value, Vec<Vec<u8>>)> {
    let limit = match req.get("maxEntries") {
        None => 100,
        Some(n) => n
            .as_u64()
            .filter(|n| *n > 0 && *n <= MAX_BLOBS as u64)
            .ok_or("invalid sweep bound")? as usize,
    };
    let selected: Option<BTreeSet<Vec<u8>>> = if req["keysOnly"].as_bool().unwrap_or(false) {
        for key in &blobs {
            let _: LedgerKey = read(key)?;
        }
        Some(blobs.into_iter().collect())
    } else {
        if !blobs.is_empty() {
            return Err("sweep keys require keysOnly".into());
        }
        None
    };
    let eligible = w
        .entries
        .iter()
        .filter(|(k, (_, ttl))| {
            ttl.is_some_and(|t| t < w.config.sequence)
                && selected.as_ref().is_none_or(|s| s.contains(*k))
        })
        .map(|(k, _)| k.clone())
        .collect::<Vec<_>>();
    let before = w.clone();
    for key in eligible.iter().take(limit) {
        let (entry, ttl) = w.entries.remove(key).ok_or("sweep entry disappeared")?;
        let ttl = ttl.ok_or("sweep missing ttl")?;
        if persistent(&read(key)?) {
            w.archive.insert(
                key.clone(),
                ArchivedEntry {
                    entry,
                    live_until: ttl,
                    archived_at: w.config.sequence,
                },
            );
        } else {
            w.ttl_entries.remove(key);
        }
    }
    let mut out = vec![];
    let mut effects = effects(&before, w, &mut out)?;
    for e in &mut effects {
        if e["kind"] == "deleted" {
            e["kind"] = json!("discarded")
        }
    }
    Ok((
        json!({"ok":true,"effects":effects,"remainingEligible":eligible.len().saturating_sub(limit),"sequence":w.config.sequence,"configurationFingerprint":configuration_fingerprint(w)?}),
        out,
    ))
}
pub(super) fn simulate(
    w: &World,
    restore: bool,
    keys: &[LedgerKey],
    extend: u32,
) -> R<(Value, Vec<Vec<u8>>)> {
    validate_keys(keys, restore)?;
    checked_target(w, restore, extend)?;
    simulate_storage(w, restore, keys, extend, true)
}

/// Transaction preflight mirrors RPC's selected footprint lane and upstream
/// estimation. Direct storage controls and application retain their own checks.
pub(super) fn simulate_preflight(
    w: &World,
    restore: bool,
    keys: &[LedgerKey],
    extend: u32,
) -> R<(Value, Vec<Vec<u8>>)> {
    // Keep the existing representable-target guard before upstream arithmetic;
    // a quote above the configured submission ceiling is a separate decision.
    if !restore {
        w.config
            .sequence
            .checked_add(extend)
            .ok_or("TTL_OVERFLOW")?;
    }
    simulate_storage(w, restore, keys, extend, false)
}

/// Complete both estimates against the same snapshot. A failed restore quote
/// must not escape as a usable extension quote without its required preamble.
fn simulate_extension_with_restore<T: SnapshotSource>(
    source: Rc<T>,
    cfg: &NetworkConfig,
    info: &LedgerInfo,
    keys: &[LedgerKey],
    extend: u32,
) -> R<(SorobanTransactionData, Option<SorobanTransactionData>)> {
    let snapshot =
        AutoRestoringSnapshotSource::new(source, info).map_err(|error| format!("{error:#}"))?;
    let adjustments = SimulationAdjustmentConfig::default_adjustment();
    let result = simulate_extend_ttl_op(&snapshot, cfg, &adjustments, info, keys, extend)
        .map_err(|error| format!("{error:#}"))?;
    let restore = snapshot
        .simulate_restore_keys_op(cfg, &adjustments, info)
        .map_err(|error| format!("{error:#}"))?;
    Ok((
        result.transaction_data,
        restore.map(|quote| quote.transaction_data),
    ))
}

#[cfg(test)]
mod restore_quote_tests {
    use super::*;
    use std::cell::Cell;

    struct FailingSnapshot {
        source: Source,
        calls: Cell<usize>,
        fail_at: usize,
    }
    impl SnapshotSource for FailingSnapshot {
        fn get(&self, key: &Rc<LedgerKey>) -> Result<Option<EntryWithLiveUntil>, HostError> {
            let call = self.calls.get();
            self.calls.set(call + 1);
            if call == self.fail_at {
                Err((ScErrorType::Storage, ScErrorCode::InternalError).into())
            } else {
                self.source.get(key)
            }
        }
    }

    #[test]
    fn extension_requires_complete_restore_quote_and_preserves_source_on_read_failure() {
        let mut world = World::default();
        world.config.sequence = 100;
        let contract = ScAddress::Contract(ContractId(Hash([54; 32])));
        let key = LedgerKey::ContractData(LedgerKeyContractData {
            contract: contract.clone(),
            key: ScVal::U32(8),
            durability: ContractDataDurability::Persistent,
        });
        let entry = LedgerEntry {
            last_modified_ledger_seq: 10,
            data: LedgerEntryData::ContractData(ContractDataEntry {
                ext: ExtensionPoint::V0,
                contract,
                key: ScVal::U32(8),
                durability: ContractDataDurability::Persistent,
                val: ScVal::U32(9),
            }),
            ext: LedgerEntryExt::V0,
        };
        world.config.sequence = 10;
        store(
            &mut world,
            xdr(&key).unwrap(),
            xdr(&entry).unwrap(),
            Some(99),
        )
        .unwrap();
        world.config.sequence = 100;
        let cfg = network_config(&world).unwrap();
        let info = ledger_info(&world).unwrap();
        let before = export(&world).unwrap();
        for fail_at in [0, 1, usize::MAX] {
            let source = Rc::new(FailingSnapshot {
                source: Source(world.clone()),
                calls: Cell::new(0),
                fail_at,
            });
            let result =
                simulate_extension_with_restore(source.clone(), &cfg, &info, &[key.clone()], 0);
            if fail_at == usize::MAX {
                let (extension, restore) = result.unwrap();
                assert!(extension.resources.footprint.read_only.is_empty());
                assert_eq!(
                    restore.unwrap().resources.footprint.read_write.as_slice(),
                    &[key.clone()]
                );
                assert!(source.calls.get() >= 2);
            } else {
                let error = result.unwrap_err();
                assert!(error.contains("Storage"), "{error}");
                assert!(error.contains("InternalError"), "{error}");
                assert_eq!(source.calls.get(), fail_at + 1);
            }
            assert_eq!(export(&source.source.0).unwrap(), before);
        }
        let source = Rc::new(Source(world.clone()));
        let mut invalid_info = info.clone();
        invalid_info.sequence_number = u32::MAX;
        invalid_info.min_persistent_entry_ttl = 2;
        assert!(
            simulate_extension_with_restore(source.clone(), &cfg, &invalid_info, &[], 0)
                .unwrap_err()
                .contains("overflows")
        );
        let (_, empty_restore) =
            simulate_extension_with_restore(source, &cfg, &info, &[], 0).unwrap();
        assert!(empty_restore.is_none());
        assert_eq!(export(&world).unwrap(), before);
    }
}

fn simulate_storage(
    w: &World,
    restore: bool,
    keys: &[LedgerKey],
    extend: u32,
    predict_application: bool,
) -> R<(Value, Vec<Vec<u8>>)> {
    let cfg = network_config(w)?;
    let info = ledger_info(w)?;
    let source = Source(w.clone());
    let mut restore_preamble = None;
    let simulation = if restore {
        simulate_restore_op(
            &source,
            &cfg,
            &SimulationAdjustmentConfig::default_adjustment(),
            &info,
            keys,
        )
        .map(|result| result.transaction_data)
        .map_err(|error| format!("{error:#}"))
    } else if !predict_application {
        // RPC estimates extension against an auto-restored view, then returns
        // a separate restore estimate. Neither estimate mutates the world or
        // grants an expired key admission to the extension application path.
        simulate_extension_with_restore(Rc::new(source), &cfg, &info, keys, extend).map(
            |(transaction, restore)| {
                restore_preamble = restore;
                transaction
            },
        )
    } else {
        simulate_extend_ttl_op(
            &source,
            &cfg,
            &SimulationAdjustmentConfig::default_adjustment(),
            &info,
            keys,
            extend,
        )
        .map(|result| result.transaction_data)
        .map_err(|error| format!("{error:#}"))
    };
    let mut data = match simulation {
        Ok(data) => data,
        Err(error) => {
            return Ok((
                json!({"ok":true,"success":false,"operation":if restore {"restoreFootprint"} else {"extendFootprintTtl"},"error":format!("{error:#}"),"diagnostics":[]}),
                vec![],
            ))
        }
    };
    let raw = data.resource_fee;
    let mut adjustments = vec![];
    if restore && predict_application {
        let mut resources = TransactionResources {
            instructions: 0,
            disk_read_entries: 0,
            write_entries: 0,
            disk_read_bytes: 0,
            write_bytes: 0,
            contract_events_size_bytes: 0,
            transaction_size_bytes: 0,
        };
        let before = compute_transaction_resource_fee(&resources, &cfg.fee_configuration).0;
        resources.disk_read_entries = u32::try_from(data.resources.footprint.read_write.len())
            .map_err(|_| "read-entry count overflow")?;
        let after = compute_transaction_resource_fee(&resources, &cfg.fee_configuration).0;
        let delta = after
            .checked_sub(before)
            .ok_or("restore fee correction overflow")?;
        data.resource_fee = data
            .resource_fee
            .checked_add(delta)
            .ok_or("restore fee correction overflow")?;
        if delta != 0 {
            adjustments
                .push(json!({"kind":"restore-disk-read-entry-fee","amount":delta.to_string()}));
        }
    }
    let (mut meta, mut out) = if predict_application {
        let mut next = w.clone();
        let applied = apply(&mut next, restore, keys, extend, None)?;
        (applied.meta, applied.blobs)
    } else {
        // RPC storage preflight returns an estimate, not an application grant
        // or synthesized ledger effects. In particular, invalid submission
        // declarations must not make this estimator run the apply checks.
        (
            json!({"ok":true,"success":true,"operation":if restore {"restoreFootprint"} else {"extendFootprintTtl"},
                "events":[],"auth":[],"diagnostics":[],"effects":[],"changes":[],
                "sequence":w.config.sequence,"configurationFingerprint":configuration_fingerprint(w)?}),
            vec![],
        )
    };
    meta["transactionData"] = json!(push(&mut out, xdr(&data)?));
    meta["quote"] = json!({"basis":"pinned-simulation","minimumResourceFee":data.resource_fee.to_string(),"rawMinimumResourceFee":raw.to_string(),"adjustments":adjustments});
    if let Some(restore) = restore_preamble {
        meta["restorePreamble"] = json!({
            "transactionData": push(&mut out, xdr(&restore)?),
            "minimumResourceFee": restore.resource_fee.to_string(),
        });
    }
    meta.as_object_mut().unwrap().remove("operationResult");
    meta.as_object_mut().unwrap().remove("settlement");
    Ok((meta, out))
}
pub(super) fn apply(
    w: &mut World,
    restore: bool,
    keys: &[LedgerKey],
    extend: u32,
    resources: Option<&SorobanResources>,
) -> R<AppliedOperation> {
    validate_keys(keys, restore)?;
    let target = checked_target(w, restore, extend)?;
    let cfg = execution_budget::config(w)?;
    let budget = Budget::try_from_configs(
        cfg.tx_max_instructions as u64,
        cfg.tx_memory_limit as u64,
        cfg.cpu_cost_params.clone(),
        cfg.memory_cost_params.clone(),
    )
    .map_err(execution::budget_error)?;
    let mut next = w.clone();
    let mut rent_changes = vec![];
    let mut restored_records = operation_metadata::Restored::new();
    let mut skipped = vec![];
    let mut out = vec![];
    let mut read_bytes = 0u64;
    let mut write_bytes = 0u64;
    for key in keys {
        let encoded = xdr(key)?;
        let Some((bytes, Some(ttl))) = retained(w, &encoded) else {
            skipped.push(json!({"key":push(&mut out,encoded),"reason":"missing"}));
            continue;
        };
        let skip = if restore && ttl >= w.config.sequence {
            Some("live")
        } else if !restore && ttl < w.config.sequence {
            Some("expired")
        } else if !restore && ttl >= target {
            Some("alreadyExtended")
        } else {
            None
        };
        if let Some(reason) = skip {
            skipped.push(json!({"key":push(&mut out,encoded),"reason":reason}));
            continue;
        }
        let mut entry: LedgerEntry = read(&bytes)?;
        if !execution::entry_within_limits(w, key, &entry, bytes.len())? {
            return execution::storage_failure(w, restore, "resourceLimitExceeded");
        }
        let size = entry_size_for_rent(
            &budget,
            &entry,
            u32::try_from(bytes.len()).map_err(|_| "entry size overflow")?,
        )
        .map_err(execution::rent_sizing_error)?;
        rent_changes.push(LedgerEntryRentChange {
            is_persistent: persistent(key),
            is_code_entry: matches!(key, LedgerKey::ContractCode(_)),
            old_size_bytes: if restore { 0 } else { size },
            new_size_bytes: size,
            old_live_until_ledger: if restore { 0 } else { ttl },
            new_live_until_ledger: target,
        });
        if restore {
            read_bytes += bytes.len() as u64;
            write_bytes += bytes.len() as u64;
            if resources.is_some_and(|r| {
                read_bytes > r.disk_read_bytes as u64 || write_bytes > r.write_bytes as u64
            }) {
                return execution::storage_failure(w, true, "resourceLimitExceeded");
            }
            if w.archive.contains_key(&encoded) {
                entry.last_modified_ledger_seq = w.config.sequence;
            }
            store(&mut next, encoded.clone(), xdr(&entry)?, Some(target))?;
            operation_metadata::retain_restored(&mut restored_records, &next, &encoded)?;
        } else {
            store(&mut next, encoded, bytes, Some(target))?;
        }
    }
    let rent = compute_rent_fee(
        &rent_changes,
        &cfg.rent_fee_configuration,
        w.config.sequence,
    );
    validate_calculated_rent(rent)?;
    let effects = effects(w, &next, &mut out)?;
    let changes = entry_changes(&effects);
    let operation_changes = operation_metadata::invocation(w, &next, &restored_records, &mut out)?;
    let operation = if restore {
        "restoreFootprint"
    } else {
        "extendFootprintTtl"
    };
    let result = if restore {
        OperationResult::OpInner(OperationResultTr::RestoreFootprint(
            RestoreFootprintResult::Success,
        ))
    } else {
        OperationResult::OpInner(OperationResultTr::ExtendFootprintTtl(
            ExtendFootprintTtlResult::Success,
        ))
    };
    let result_index = push(&mut out, xdr(&result)?);
    let meta = json!({"ok":true,"operation":operation,"success":true,"operationResult":result_index,"effects":effects,"changes":changes,"operationChanges":operation_changes,"skipped":skipped,"diagnostics":[],"events":[],"auth":[],"rentFee":rent.to_string(),"settlement":{"kind":"none"},"sequence":w.config.sequence,"configurationFingerprint":configuration_fingerprint(w)?});
    *w = next;
    Ok(AppliedOperation {
        result,
        meta,
        blobs: out,
        rent_fee: rent,
        event_bytes: 0,
        success: true,
    })
}
pub(super) fn dispatch(w: &mut World, req: Value, blobs: Vec<Vec<u8>>) -> R<(Value, Vec<Vec<u8>>)> {
    match req["op"].as_str().ok_or("missing op")? {
        "inspect" => inspect(w, blobs),
        "sweep" => sweep(w, req, blobs),
        op => {
            let restore = op.ends_with("restore");
            let simulate = op.starts_with("simulate_");
            let extend = if restore {
                0
            } else {
                u32::try_from(req["extendTo"].as_u64().ok_or("invalid extendTo")?)
                    .map_err(|_| "extendTo overflow")?
            };
            let keys = keys(&blobs, restore)?;
            if simulate {
                self::simulate(w, restore, &keys, extend)
            } else {
                let result = apply(w, restore, &keys, extend, None)?;
                Ok((result.meta, result.blobs))
            }
        }
    }
}
