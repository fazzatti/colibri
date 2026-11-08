//! Version-pinned, in-process Soroban host bridge.
//! Pinned host execution plus an explicit, bounded Soroban transaction model.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use soroban_env_host::{
    budget::Budget,
    e2e_invoke::{invoke_host_function_in_recording_mode, RecordingInvocationAuthMode},
    storage::{EntryWithLiveUntil, SnapshotSource},
    xdr::*,
    HostError, LedgerInfo, DEFAULT_XDR_RW_LIMITS,
};
use soroban_simulation::{
    simulation::{simulate_invoke_host_function_op, SimulationAdjustmentConfig},
    NetworkConfig,
};
use std::{cell::RefCell, collections::BTreeMap, rc::Rc};

mod accounting;
mod accounts;
mod classic;
mod envelope_auth;
mod envelopes;
mod execution;
mod execution_budget;
#[cfg(test)]
mod fixture_signing;
mod ledger_upgrade;
mod lifecycle;
mod network;
mod operation_metadata;
mod operation_support;
mod pending_queue;
mod preconditions;
mod transaction_fees;
mod transaction_set;
mod transactions;
use execution::{apply_operation, AppliedOperation};
use network::{configuration_fingerprint, configuration_settings, ledger_info, network_config};

#[cfg(all(feature = "protocol-28", feature = "protocol-29"))]
compile_error!("select exactly one protocol profile");
#[cfg(not(any(feature = "protocol-28", feature = "protocol-29")))]
compile_error!("select one protocol profile");
#[cfg(feature = "protocol-28")]
const PROFILE: (&str, u32, &str) = ("28.0.2", 28, "0.31.1-soroban.20.0.1");
#[cfg(feature = "protocol-29")]
const PROFILE: (&str, u32, &str) = ("29.0.1", 29, "0.31.1-soroban.29.0.0");
#[cfg(feature = "protocol-28")]
const ENGINE: &str = "host-28.0.2-simulation-28.0.2-xdr-28.0.0-test-ledger-v5";
#[cfg(feature = "protocol-29")]
const ENGINE: &str = "host-29.0.1-simulation-29.0.1-xdr-28.0.0-test-ledger-v5";
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const MAX_METADATA_BYTES: usize = 2 * 1024 * 1024;
const MAX_BLOBS: usize = 65_536;

fn metadata() -> Value {
    // Transport revision is independent of the unchanged world identity/schema.
    json!({"ok":true,"engine":ENGINE,"bridgeVersion":9,"snapshotSchema":3,
        "envelopeAuthorization":"rust-signatures-v1","authorizationContexts":"account-prestate-v1",
        "accountInitialization":"core-initialization-v1",
        "networkSettingsPreparation":"complete-stored-v1",
        "networkSettingsDefaultPreparation":"mainnet-65073731-clean-window-v1",
        "transactionResourceDefaults":"mainnet-65073731-clean-window-v1",
        "executionBudgetOverrides":"explicit-v1",
        "networkSettingsInstallation":"empty-world-v1",
        "classicTransactions":"account-creation-v1",
        "classicSetOptions":"native-set-options-v1",
        "classicSnapshots":"native-replay-v1",
        "classicPending":"native-admission-v1",
        "rpcPending":"native-rpc-pending-v1",
        "classicPlanning":"native-creation-batch-v1",
        "ledgerPlanning":"native-ledger-batch-v1",
        "accountCapture":"native-entry-import-v1",
        "accountSigning":"native-signing-fixture-v1",
        "envelopeAuthPolicy":"explicit-policy-v1",
        "contractAuthPolicy":"explicit-policy-v1",
        "signerCleanupProof":"preapply-accounts-v1",
        "protocol":PROFILE.1,"host":PROFILE.0,"simulation":PROFILE.0,
        "xdr":"28.0.0","interpreter":PROFILE.2,"costModel":"configurable-v1",
        "simulationAdjustment":format!("soroban-simulation-{}:default_adjustment",PROFILE.0),
        "maxFrameBytes":MAX_FRAME_BYTES,"maxMetadataBytes":MAX_METADATA_BYTES,
        "maxBlobs":MAX_BLOBS,"transactionApplication":false,
        "modeledTransactionApplication":"single-source-soroban-v1"})
}

fn decimal_u64(s: &str) -> R<u64> {
    if s.is_empty() || (s.len() > 1 && s.starts_with('0')) || !s.bytes().all(|b| b.is_ascii_digit())
    {
        return Err("expected canonical unsigned decimal string".into());
    }
    s.parse().map_err(|_| "unsigned decimal overflow".into())
}

// JSON numbers cannot preserve arbitrary u64s at the JS boundary. Accept old
// safe numeric snapshots, but export the deterministic invocation counter as text.
mod counter_decimal {
    use super::{decimal_u64, MAX_SAFE_INTEGER};
    use serde::{Deserialize, Deserializer, Serializer};
    pub fn serialize<S: Serializer>(n: &u64, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&n.to_string())
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
        let value = serde_json::Value::deserialize(deserializer)?;
        let result = match value {
            serde_json::Value::String(s) => decimal_u64(&s),
            serde_json::Value::Number(n) => n
                .as_u64()
                .filter(|n| *n <= MAX_SAFE_INTEGER)
                .ok_or_else(|| "counter number must be a safe nonnegative integer".into()),
            _ => Err("counter must be an unsigned decimal string".into()),
        };
        result.map_err(serde::de::Error::custom)
    }
}
type R<T> = Result<T, String>;

fn json_error(error: serde_json::Error) -> String {
    error.to_string()
}

/// Explicit test exception, independent of contract authorization and timeouts.
#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum EnvelopeAuthPolicy {
    #[default]
    Enforce,
    Bypass,
}
/// Explicit host test exception, independent of envelope authorization.
#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum ContractAuthPolicy {
    #[default]
    Enforce,
    Bypass,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    #[serde(default)]
    envelope_auth: EnvelopeAuthPolicy,
    #[serde(default)]
    contract_auth: ContractAuthPolicy,
    #[serde(default)]
    enforce_timeout: bool,
    protocol: u32,
    sequence: u32,
    timestamp: String,
    network: Vec<u8>,
    seed: Vec<u8>,
    #[serde(with = "counter_decimal")]
    counter: u64,
    cpu_limit: u64,
    memory_limit: u32,
    instruction_price: i64,
    event_price: i64,
    write_price: i64,
    rent_price: i64,
    min_ttl: u32,
    max_ttl: u32,
    #[serde(default = "default_temp_ttl")]
    min_temp_ttl: u32,
    #[serde(default = "default_base_fee", with = "network::base_fee_decimal")]
    base_fee: u32,
    #[serde(default = "default_base_reserve", with = "network::base_fee_decimal")]
    base_reserve: u32,
    /// Native ledger/node inputs; fresh worlds install pinned defaults.
    /// Imported legacy worlds retain their recorded absence, not guessed inputs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    classic_planning_context: Option<transaction_set::classic_selection::Context>,
    /// Explicit proposer inputs, distinct from pinned on-chain resource limits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    parallel_planning_context: Option<transaction_set::ParallelPlanningContext>,
    /// Synthetic local continuity, absent for explicit reference contexts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    planning_origin: Option<transaction_set::local_context::Origin>,
    #[serde(default = "default_denominator")]
    persistent_rent_denominator: i64,
    #[serde(default = "default_denominator")]
    temporary_rent_denominator: i64,
}
fn default_temp_ttl() -> u32 {
    16
}
fn default_base_fee() -> u32 {
    100
}
fn default_base_reserve() -> u32 {
    5_000_000
}
fn default_denominator() -> i64 {
    1
}
impl Default for Config {
    fn default() -> Self {
        Self {
            envelope_auth: EnvelopeAuthPolicy::Enforce,
            contract_auth: ContractAuthPolicy::Enforce,
            enforce_timeout: false,
            protocol: PROFILE.1,
            sequence: 100,
            timestamp: "1700000000".into(),
            network: vec![7; 32],
            seed: vec![0; 32],
            counter: 0,
            cpu_limit: 100_000_000,
            memory_limit: 40_000_000,
            instruction_price: 100,
            event_price: 0,
            write_price: 0,
            rent_price: 0,
            min_ttl: 4096,
            max_ttl: 6_312_000,
            min_temp_ttl: 16,
            base_fee: 100,
            base_reserve: default_base_reserve(),
            classic_planning_context: None,
            parallel_planning_context: None,
            planning_origin: None,
            persistent_rent_denominator: 1,
            temporary_rent_denominator: 1,
        }
    }
}
#[derive(Clone, Default)]
struct World {
    config: Config,
    // Explicit native candidate; absent worlds retain schema3/default behavior.
    pending_queue: Option<pending_queue::Queue>,
    // Ephemeral creation capabilities are never imported from snapshot metadata.
    default_resources: bool,
    creation_policy_pending: bool,
    execution_budget_override: Option<execution_budget::Limits>,
    // Ephemeral preview capability. Exports omit it: restored/forked worlds
    // require a new preview against their own current native state.
    creation_plan: Option<(Vec<u8>, classic::planning::Plan, Vec<u8>)>,
    ledger_plan: Option<(Vec<u8>, transaction_set::planning::Plan, Vec<u8>)>,
    entries: BTreeMap<Vec<u8>, (Vec<u8>, Option<u32>)>,
    archive: BTreeMap<Vec<u8>, ArchivedEntry>,
    // Keyed by the owning contract key. Archived rows retain their prior TTL
    // record as provenance; it is not a physically live TTL ledger entry.
    ttl_entries: BTreeMap<Vec<u8>, Vec<u8>>,
    captured: Option<CapturedNetwork>,
}
#[derive(Clone)]
struct ArchivedEntry {
    entry: Vec<u8>,
    live_until: u32,
    archived_at: u32,
}

// TTL ownership and archive eligibility are validated by the import caller.
// Keep this independent uniqueness defense atomic even for inconsistent inputs.
fn insert_archive_entry(
    world: &mut World,
    key: Vec<u8>,
    entry: Vec<u8>,
    live_until: u32,
    archived_at: u32,
) -> R<()> {
    if world.entries.contains_key(&key) {
        return Err("duplicate archive key".into());
    }
    match world.archive.entry(key) {
        std::collections::btree_map::Entry::Occupied(_) => Err("duplicate archive key".into()),
        std::collections::btree_map::Entry::Vacant(slot) => {
            slot.insert(ArchivedEntry {
                entry,
                live_until,
                archived_at,
            });
            Ok(())
        }
    }
}

/// Keep an existing guest failure authoritative. Only successful execution is
/// subject to the additional configured event-size check.
fn simulation_event_error(
    world: &World,
    previous: Option<String>,
    bytes: u32,
) -> R<Option<String>> {
    if previous.is_some() {
        return Ok(previous);
    }
    if execution::events_within_limits(world, bytes)? {
        Ok(None)
    } else {
        Ok(Some(
            "RESOURCE_LIMIT_EXCEEDED: configured event and return-value byte limit".into(),
        ))
    }
}

/// Validate the complete recorded result before constructing a simulation
/// receipt. Corrupt settings or encoded changes fail closed at this boundary.
fn recording_result_error(
    world: &World,
    result: &soroban_env_host::e2e_invoke::InvokeHostFunctionRecordingModeResult,
) -> R<Option<String>> {
    let previous = result
        .invoke_result
        .as_ref()
        .err()
        .map(|e| format!("{e:?}"));
    let mut error = simulation_event_error(
        world,
        previous,
        result.contract_events_and_return_value_size,
    )?;
    for change in &result.ledger_changes {
        if let Some(bytes) = &change.encoded_new_value {
            if !execution::entry_within_limits(
                world,
                &read(&change.encoded_key)?,
                &read(bytes)?,
                bytes.len(),
            )? {
                error = Some("RESOURCE_LIMIT_EXCEEDED: configured ledger-entry size limit".into());
            }
        }
    }
    Ok(error)
}

#[derive(Clone)]
struct CapturedNetwork {
    settings: BTreeMap<ConfigSettingId, Vec<u8>>,
    ledger_entries: BTreeMap<ConfigSettingId, Vec<u8>>,
    ledger_metadata: &'static str,
    provenance: Value,
    frozen: network::FrozenState,
    // Complete installed inputs have a context/profile-bound identity. Legacy
    // explicit synthetic/configuration loading retains its prior contract.
    prepared: bool,
}
struct Source(World);
impl SnapshotSource for Source {
    fn get(&self, key: &Rc<LedgerKey>) -> Result<Option<EntryWithLiveUntil>, HostError> {
        let encoded = key
            .to_xdr(DEFAULT_XDR_RW_LIMITS)
            .map_err(|_| HostError::from((ScErrorType::Value, ScErrorCode::InvalidInput)))?;
        self.0
            .entries
            .get(&encoded)
            .map(|(entry, ttl)| (entry, *ttl))
            .or_else(|| {
                self.0
                    .archive
                    .get(&encoded)
                    .map(|e| (&e.entry, Some(e.live_until)))
            })
            .map(|(entry, ttl)| {
                LedgerEntry::from_xdr(entry, DEFAULT_XDR_RW_LIMITS)
                    .map(|e| (Rc::new(e), ttl))
                    .map_err(|_| HostError::from((ScErrorType::Value, ScErrorCode::InvalidInput)))
            })
            .transpose()
    }
}
thread_local! { static WORLD: RefCell<Option<World>> = const { RefCell::new(None) }; }
fn xdr<T: WriteXdr>(v: &T) -> R<Vec<u8>> {
    v.to_xdr(DEFAULT_XDR_RW_LIMITS).map_err(|e| e.to_string())
}
fn read<T: ReadXdr>(v: &[u8]) -> R<T> {
    T::from_xdr(v, DEFAULT_XDR_RW_LIMITS).map_err(|e| e.to_string())
}
fn index(v: &Value, field: &str) -> R<usize> {
    let index = v
        .get(field)
        .and_then(Value::as_u64)
        .filter(|index| *index < MAX_BLOBS as u64)
        .ok_or_else(|| format!("invalid {field} index"))?;
    // The wire bound fits both wasm32 and native usize; diagnostics do not
    // depend on the execution target's pointer width.
    Ok(index as usize)
}
fn validate_entry(key: &LedgerKey, entry: &LedgerEntry, ttl: Option<u32>) -> R<()> {
    if &entry.to_key() != key {
        return Err("SNAPSHOT_KEY_MISMATCH".into());
    }
    if matches!(key, LedgerKey::Ttl(_) | LedgerKey::ConfigSetting(_)) {
        return Err("SNAPSHOT_MANAGED_ENTRY_KIND".into());
    }
    let expiring = matches!(key, LedgerKey::ContractCode(_) | LedgerKey::ContractData(_));
    if expiring != ttl.is_some()
        || ttl.is_some_and(|t| t == 0 || t < entry.last_modified_ledger_seq)
    {
        return Err("SNAPSHOT_TTL_MISMATCH".into());
    }
    if let LedgerEntryData::Account(account) = &entry.data {
        accounts::validate_captured_signers(account)?;
    }
    if let LedgerEntryData::ContractCode(code) = &entry.data {
        let digest: [u8; 32] = Sha256::digest(code.code.as_slice()).into();
        if code.hash.0 != digest {
            return Err("SNAPSHOT_CODE_HASH_MISMATCH".into());
        }
    }
    Ok(())
}
fn blob(b: &[Vec<u8>], i: usize) -> R<&[u8]> {
    b.get(i)
        .map(|b| b.as_slice())
        .ok_or_else(|| format!("missing blob {i}"))
}
fn parse_packet(bytes: &[u8]) -> R<(Value, Vec<Vec<u8>>)> {
    if bytes.len() < 4 || bytes.len() > MAX_FRAME_BYTES {
        return Err("invalid frame length".into());
    }
    let size = u32::from_le_bytes(bytes[..4].try_into().unwrap()) as usize;
    if size > MAX_METADATA_BYTES || size > bytes.len() - 4 {
        return Err("invalid metadata length".into());
    }
    let meta: Value = serde_json::from_slice(&bytes[4..4 + size]).map_err(|e| e.to_string())?;
    let mut offset = 4 + size;
    let mut blobs = vec![];
    let lengths = meta["blobLengths"]
        .as_array()
        .ok_or("missing blob lengths")?;
    if lengths.len() > MAX_BLOBS {
        return Err("too many blobs".into());
    }
    for n in lengths {
        let n = n.as_u64().ok_or("invalid blob length")?;
        if n > MAX_FRAME_BYTES as u64 {
            return Err("blob outside frame".into());
        }
        let n = n as usize;
        if n > bytes.len() - offset {
            return Err("blob outside frame".into());
        }
        blobs.push(bytes[offset..offset + n].to_vec());
        offset += n;
    }
    if offset != bytes.len() {
        return Err("trailing frame bytes".into());
    }
    Ok((meta, blobs))
}
fn packet(mut meta: Value, blobs: Vec<Vec<u8>>) -> Vec<u8> {
    meta["blobLengths"] = json!(blobs.iter().map(Vec::len).collect::<Vec<_>>());
    let header = serde_json::to_vec(&meta).unwrap();
    let mut result = (header.len() as u32).to_le_bytes().to_vec();
    result.extend(header);
    for b in blobs {
        result.extend(b)
    }
    result
}
fn bounded_packet(meta: Value, blobs: Vec<Vec<u8>>) -> R<Vec<u8>> {
    if blobs.len() > MAX_BLOBS {
        return Err("response exceeds blob limit".into());
    }
    let output = packet(meta, blobs);
    if output.len() > MAX_FRAME_BYTES {
        return Err("response exceeds frame limit".into());
    }
    let metadata_len = u32::from_le_bytes(output[..4].try_into().unwrap()) as usize;
    if metadata_len > MAX_METADATA_BYTES {
        return Err("response exceeds metadata limit".into());
    }
    Ok(output)
}
fn push(out: &mut Vec<Vec<u8>>, b: Vec<u8>) -> usize {
    let i = out.len();
    out.push(b);
    i
}
fn info(c: &Config) -> R<LedgerInfo> {
    if c.protocol != PROFILE.1 {
        return Err(format!(
            "UNSUPPORTED_PROTOCOL: only protocol {} was compiled",
            PROFILE.1
        ));
    }
    if c.network.len() != 32
        || c.seed.len() != 32
        || c.min_ttl == 0
        || c.max_ttl < c.min_ttl
        || c.min_temp_ttl == 0
        || c.max_ttl < c.min_temp_ttl
    {
        return Err("invalid network/seed/TTL configuration".into());
    }
    Ok(LedgerInfo {
        protocol_version: PROFILE.1,
        sequence_number: c.sequence,
        timestamp: decimal_u64(&c.timestamp).map_err(|_| "invalid timestamp")?,
        network_id: c.network.clone().try_into().unwrap(),
        base_reserve: c.base_reserve,
        min_temp_entry_ttl: c.min_temp_ttl,
        min_persistent_entry_ttl: c.min_ttl,
        max_entry_ttl: c.max_ttl,
    })
}
fn config(c: &Config) -> R<NetworkConfig> {
    transaction_set::local_context::validate(c)?;
    if let Some(policy) = &c.parallel_planning_context {
        policy.validate()?;
    }
    if c.cpu_limit == 0
        || c.cpu_limit > MAX_SAFE_INTEGER
        || c.memory_limit == 0
        || c.persistent_rent_denominator <= 0
        || c.temporary_rent_denominator <= 0
        || c.persistent_rent_denominator as u64 > MAX_SAFE_INTEGER
        || c.temporary_rent_denominator as u64 > MAX_SAFE_INTEGER
        || [
            c.instruction_price,
            c.event_price,
            c.write_price,
            c.rent_price,
        ]
        .iter()
        .any(|p| *p < 0 || *p as u64 > MAX_SAFE_INTEGER)
    {
        return Err("invalid cost/limit configuration".into());
    }
    let costs: Vec<_> = ContractCostType::variants()
        .iter()
        .map(|_| ContractCostParamEntry {
            ext: ExtensionPoint::V0,
            const_term: 1,
            linear_term: 1,
        })
        .collect();
    let mut cfg = NetworkConfig {
        cpu_cost_params: ContractCostParams(costs.clone().try_into().map_err(|_| "cost params")?),
        memory_cost_params: ContractCostParams(costs.try_into().map_err(|_| "cost params")?),
        tx_max_instructions: c.cpu_limit as i64,
        tx_memory_limit: c.memory_limit,
        min_temp_entry_ttl: c.min_temp_ttl,
        min_persistent_entry_ttl: c.min_ttl,
        max_entry_ttl: c.max_ttl,
        ..NetworkConfig::default()
    };
    cfg.fee_configuration.fee_per_instruction_increment = c.instruction_price;
    cfg.fee_configuration.fee_per_contract_event_1kb = c.event_price;
    cfg.fee_configuration.fee_per_write_1kb = c.write_price;
    cfg.rent_fee_configuration.fee_per_rent_1kb = c.rent_price;
    cfg.rent_fee_configuration.fee_per_write_1kb = c.write_price;
    cfg.rent_fee_configuration.persistent_rent_rate_denominator = c.persistent_rent_denominator;
    cfg.rent_fee_configuration.temporary_rent_rate_denominator = c.temporary_rent_denominator;
    Ok(cfg)
}
fn export(w: &World) -> R<(Value, Vec<Vec<u8>>)> {
    let mut out = vec![];
    let mut entries = vec![];
    for (key, (value, ttl)) in &w.entries {
        let mut entry = json!({"key":push(&mut out,key.clone()),"value":push(&mut out,value.clone()),"ttl":ttl});
        if let Some(bytes) = w.ttl_entries.get(key) {
            entry["ttlEntry"] = json!(push(&mut out, bytes.clone()));
        }
        entries.push(entry);
    }
    let archive = w.archive.iter().map(|(key,e)| json!({"key":push(&mut out,key.clone()),"value":push(&mut out,e.entry.clone()),"ttl":e.live_until,"archivedAtLedger":e.archived_at,
        "ttlEntry":w.ttl_entries.get(key).map(|b|push(&mut out,b.clone()))})).collect::<Vec<_>>();
    let network_configuration = w.captured.as_ref().map(|c| {
        let mut row = json!({"provenance":c.provenance,"settings":c.settings.values().map(|b|push(&mut out,b.clone())).collect::<Vec<_>>(),
        "ledgerEntries":c.ledger_entries.values().map(|b|push(&mut out,b.clone())).collect::<Vec<_>>(),"ledgerMetadata":c.ledger_metadata});
        if c.prepared { row["preparedSettings"] = json!(true); }
        row
    });
    let mut meta = json!({"ok":true,"schema":3,"engine":ENGINE,"config":w.config,"entries":entries,"archive":archive,"networkConfiguration":network_configuration});
    if let Some(limits) = &w.execution_budget_override {
        meta["executionBudgetOverride"] = json!(limits);
    }
    if let Some(queue) = &w.pending_queue {
        meta["schema"] = json!(4);
        meta["pendingQueue"] = pending_queue::export_queue(queue, &mut out);
    }
    Ok((meta, out))
}
fn check_snapshot_capacity(w: &World) -> R<()> {
    let (meta, blobs) = export(w)?;
    bounded_packet(meta, blobs)
        .map(|_| ())
        .map_err(|error| format!("SNAPSHOT_CAPACITY: {error}"))
}
// Mock comparison supports the recorded source/address forms only. A delegated
// proof must never be silently flattened into an ordinary address requirement.
fn mock_authorization_address(
    credentials: &SorobanCredentials,
    source: &AccountId,
) -> R<ScAddress> {
    match credentials {
        SorobanCredentials::SourceAccount => Ok(ScAddress::Account(source.clone())),
        SorobanCredentials::Address(c) | SorobanCredentials::AddressV2(c) => Ok(c.address.clone()),
        _ => Err("UNSUPPORTED_AUTH: delegated authorization mock".into()),
    }
}

fn dispatch(w: &mut World, req: Value, blobs: Vec<Vec<u8>>) -> R<(Value, Vec<Vec<u8>>)> {
    let op = req["op"].as_str().ok_or("missing op")?;
    match op {
        "metadata" => Ok((metadata(), vec![])),
        "execution_budget_get" | "execution_budget_set" => {
            execution_budget::packet(w, &req, &blobs)
        }
        "rpc_pending_transition" => pending_queue::rpc_transition(w, &req, &blobs),
        "pending_queue_configure" => pending_queue::configure(w, &req),
        "pending_queue_submit" => pending_queue::submit(w, &req, &blobs),
        "pending_queue_inspect" => pending_queue::inspect(w),
        "network_settings_prepare" => network::prepare_settings(w, &req, &blobs),
        "network_settings_default_prepare" => network::prepare_default_settings(w, &req, &blobs),
        "network_settings_install" => network::install_settings(w, &req, &blobs),
        "validate_creation_transaction" => {
            classic::validate_creation_transaction(w, blob(&blobs, 0)?, &req)
        }
        "apply_creation_transaction" => {
            classic::apply_creation_transaction(w, blob(&blobs, 0)?, &req)
        }
        "verify_creation_transaction" => classic::verify_creation_transaction(w, &blobs),
        "verify_creation_proof" => classic::verify_creation_proof(w, blob(&blobs, 0)?),
        "verify_creation_admission" => classic::verify_creation_admission(w, &blobs),
        "plan_creation_batch" => classic::plan_creation_batch(w, &req, &blobs),
        "apply_creation_batch" => classic::apply_creation_batch(w, &blobs),
        "verify_creation_batch" => classic::verify_creation_batch(w, &blobs),
        "plan_ledger_batch" => transaction_set::planning::bridge::preview(w, &req, &blobs),
        "apply_ledger_batch" => transaction_set::planning::bridge::commit(w, &blobs),
        "verify_ledger_batch" => transaction_set::planning::bridge::verify(w, &blobs),
        "init" => {
            let c: Config = match req.get("config") {
                Some(c) => serde_json::from_value(c.clone()).map_err(|e| e.to_string())?,
                None => Config::default(),
            };
            info(&c)?;
            config(&c)?;
            let next = network::default_world(c)?;
            *w = next;
            Ok((metadata(), vec![]))
        }
        "export" => export(w),
        "import" | "validate" => {
            if req["engine"] != ENGINE
                || (req["schema"] != 3 && req["schema"] != 4)
                || (req["schema"] == 3 && !req["pendingQueue"].is_null())
                || (req["schema"] == 4 && req["pendingQueue"].is_null())
            {
                return Err("INCOMPATIBLE_SNAPSHOT".into());
            }
            let c: Config =
                serde_json::from_value(req["config"].clone()).map_err(|e| e.to_string())?;
            info(&c)?;
            config(&c)?;
            let mut next = World {
                config: c,
                ..World::default()
            };
            for e in req["entries"].as_array().ok_or("invalid entries")? {
                let key = blob(&blobs, index(e, "key")?)?.to_vec();
                let value = blob(&blobs, index(e, "value")?)?.to_vec();
                let ledger_key: LedgerKey = read(&key)?;
                let ledger_entry: LedgerEntry = read(&value)?;
                let ttl = if e["ttl"].is_null() {
                    None
                } else {
                    Some(
                        u32::try_from(e["ttl"].as_u64().ok_or("invalid ttl")?)
                            .map_err(|_| "TTL overflow")?,
                    )
                };
                validate_entry(&ledger_key, &ledger_entry, ttl)?;
                lifecycle::import_ttl(&mut next, &key, ttl, e, &blobs)?;
                if next.entries.insert(key, (value, ttl)).is_some() {
                    return Err("duplicate snapshot key".into());
                }
            }
            for e in req["archive"].as_array().ok_or("invalid archive")? {
                let key = blob(&blobs, index(e, "key")?)?.to_vec();
                let value = blob(&blobs, index(e, "value")?)?.to_vec();
                let ttl = u32::try_from(e["ttl"].as_u64().ok_or("invalid archived ttl")?)
                    .map_err(|_| "TTL overflow")?;
                let archived_at = u32::try_from(
                    e["archivedAtLedger"]
                        .as_u64()
                        .ok_or("invalid archive sequence")?,
                )
                .map_err(|_| "archive sequence overflow")?;
                let ledger_key: LedgerKey = read(&key)?;
                let entry: LedgerEntry = read(&value)?;
                validate_entry(&ledger_key, &entry, Some(ttl))?;
                lifecycle::import_ttl(&mut next, &key, Some(ttl), e, &blobs)?;
                if !lifecycle::persistent(&ledger_key)
                    || archived_at <= ttl
                    || ttl >= next.config.sequence
                {
                    return Err("INVALID_ARCHIVE_ENTRY".into());
                }
                insert_archive_entry(&mut next, key, value, ttl, archived_at)?;
            }
            if !req["networkConfiguration"].is_null() {
                let settings = req["networkConfiguration"]["settings"]
                    .as_array()
                    .ok_or("invalid configuration settings")?
                    .iter()
                    .map(|i| {
                        let n = i
                            .as_u64()
                            .filter(|n| *n < MAX_BLOBS as u64)
                            .ok_or("invalid configuration index")?;
                        blob(&blobs, n as usize).map(|b| b.to_vec())
                    })
                    .collect::<R<Vec<_>>>()?;
                let ledger_entries =
                    network::indexed_blobs(&req["networkConfiguration"]["ledgerEntries"], &blobs)?;
                let prepared = match req["networkConfiguration"].get("preparedSettings") {
                    None => false,
                    Some(Value::Bool(true)) => true,
                    _ => return Err("invalid prepared settings snapshot marker".into()),
                };
                let mut captured = if prepared {
                    network::capture_complete(
                        next.config.protocol,
                        req["networkConfiguration"]["provenance"].clone(),
                        settings,
                        Some(ledger_entries),
                        next.config.sequence,
                    )?
                } else {
                    network::capture(
                        req["networkConfiguration"]["provenance"].clone(),
                        settings,
                        Some(ledger_entries),
                        next.config.sequence,
                    )?
                };
                captured.prepared = prepared;
                captured.ledger_metadata =
                    match req["networkConfiguration"]["ledgerMetadata"].as_str() {
                        Some("captured") => "captured",
                        Some("fixture") => "fixture",
                        _ => return Err("invalid configuration ledger metadata origin".into()),
                    };
                next.captured = Some(captured);
            }
            network_config(&next)?;
            next.execution_budget_override =
                serde_json::from_value(req["executionBudgetOverride"].clone())
                    .map_err(|_| "INVALID_EXECUTION_BUDGET_OVERRIDE")?;
            if let Some(limits) = &next.execution_budget_override {
                limits.validate()?;
            }
            if req["schema"] == 4 {
                next.pending_queue = Some(pending_queue::import_queue(
                    &next,
                    &req["pendingQueue"],
                    &blobs,
                )?);
            }
            check_snapshot_capacity(&next)?;
            if op == "import" {
                *w = next;
            }
            Ok((json!({"ok":true}), vec![]))
        }
        "configure" => {
            let mut v = serde_json::to_value(&w.config).unwrap();
            for (k, value) in req["patch"].as_object().ok_or("missing patch")? {
                if v.get(k).is_none()
                    && !matches!(
                        k.as_str(),
                        "classic_planning_context" | "parallel_planning_context"
                    )
                {
                    return Err(format!("unknown config {k}"));
                }
                let creation_policy = w.creation_policy_pending
                    && matches!(
                        k.as_str(),
                        "envelope_auth" | "contract_auth" | "enforce_timeout"
                    );
                if w.captured.is_some()
                    && !creation_policy
                    && !matches!(
                        k.as_str(),
                        "protocol"
                            | "sequence"
                            | "timestamp"
                            | "network"
                            | "seed"
                            | "counter"
                            | "base_fee"
                            | "base_reserve"
                            | "classic_planning_context"
                            | "parallel_planning_context"
                    )
                {
                    return Err("CAPTURED_CONFIGURATION_REQUIRES_RELOAD".into());
                }
                v[k] = value.clone();
            }
            let mut c: Config = serde_json::from_value(v).map_err(|e| e.to_string())?;
            transaction_set::local_context::reconfigure(&w.config, &mut c, &req["patch"])?;
            info(&c)?;
            config(&c)?;
            if w.archive.values().any(|e| e.live_until >= c.sequence) {
                return Err("ARCHIVED_ENTRY_WOULD_BE_LIVE".into());
            }
            if let Some(queue) = &w.pending_queue {
                let mut candidate = w.clone();
                candidate.config = c.clone();
                queue.compatible(&candidate)?;
            }
            w.config = c;
            w.creation_plan = None;
            w.ledger_plan = None;
            w.creation_policy_pending = false;
            Ok((json!({"ok":true}), vec![]))
        }
        "network_config_get" => network::packet(w),
        "network_config_load" => {
            let settings = if req.get("settings").is_some() {
                network::indexed_blobs(&req["settings"], &blobs)?
            } else {
                blobs.clone()
            };
            let entries = req
                .get("ledgerEntries")
                .map(|refs| network::indexed_blobs(refs, &blobs))
                .transpose()?;
            let mut candidate = w.clone();
            candidate.captured = Some(network::capture(
                req["provenance"].clone(),
                settings,
                entries,
                w.config.sequence,
            )?);
            if let Some(queue) = &candidate.pending_queue {
                queue.compatible(&candidate)?;
            }
            candidate.creation_plan = None;
            candidate.ledger_plan = None;
            candidate.default_resources = false;
            candidate.creation_policy_pending = false;
            *w = candidate;
            network::packet(w)
        }
        "inspect"
        | "sweep"
        | "simulate_restore"
        | "restore"
        | "simulate_extend_ttl"
        | "extend_ttl" => lifecycle::dispatch(w, req, blobs),
        "simulate_transaction" => execution::simulate_transaction(w, blob(&blobs, 0)?, &req),
        "validate_transaction" => {
            let now = transactions::local_time(w, &req)?;
            let context = match req.get("context") {
                None => "direct",
                Some(value) => value.as_str().ok_or("invalid Soroban validation context")?,
            };
            transactions::validate_context(w, blob(&blobs, 0)?, now, context)
        }
        "apply_transaction" => {
            let now = transactions::local_time(w, &req)?;
            transactions::apply(w, blob(&blobs, 0)?, now)
        }
        "verify_authorization" => transactions::verify_authorization(w, &blobs),
        "verify_signer_cleanup" => transactions::verify_signer_cleanup(w, &req, &blobs),
        "reserve_state" => accounting::packet(w, &blobs),
        "account" => accounts::fixture(w, &req, &blobs),
        "configure_account_signing" => accounts::configure_signing(w, &req, &blobs),
        "import_account" => accounts::import_entry(w, &req, &blobs),
        "entries" => {
            let mut out = vec![];
            let mut entries = vec![];
            for key in blobs {
                let ledger_key: LedgerKey = read(&key)?;
                if let Some(value) = network::ledger_entry(w, &ledger_key) {
                    entries.push(
                        json!({"key":push(&mut out,key),"value":push(&mut out,value),"ttl":null}),
                    );
                    continue;
                }
                if let Some((value, ttl)) = w.entries.get(&key) {
                    if ttl.is_some_and(|t| t < w.config.sequence) {
                        continue;
                    }
                    entries.push(json!({"key":push(&mut out,key),"value":push(&mut out,value.clone()),"ttl":ttl}));
                }
            }
            Ok((
                json!({"ok":true,"entries":entries,"sequence":w.config.sequence}),
                out,
            ))
        }
        "invoke" | "simulate" => {
            let hf: HostFunction = read(blob(&blobs, 0)?)?;
            let source: AccountId = read(blob(&blobs, 1)?)?;
            let auths: VecM<SorobanAuthorizationEntry> = read(blob(&blobs, 2)?)?;
            let auth_mode = match req["authMode"].as_str().unwrap_or("enforce") {
                "enforce" => RecordingInvocationAuthMode::Enforcing(auths.to_vec()),
                "record" => RecordingInvocationAuthMode::recording(
                    true,
                    req["useUpgradedAuth"].as_bool().unwrap_or(false),
                ),
                "record_allow_nonroot" => RecordingInvocationAuthMode::recording(
                    false,
                    req["useUpgradedAuth"].as_bool().unwrap_or(false),
                ),
                _ => return Err("unsupported auth mode".into()),
            };
            let ledger_info = ledger_info(w)?;
            let cfg = execution_budget::config(w)?;
            let mut hash = Sha256::new();
            hash.update(&w.config.seed);
            hash.update(w.config.counter.to_le_bytes());
            let seed: [u8; 32] = hash.finalize().into();
            let source_state = Rc::new(Source(w.clone()));
            if op == "simulate" {
                let result = simulate_invoke_host_function_op(
                    source_state,
                    &cfg,
                    &SimulationAdjustmentConfig::default_adjustment(),
                    &ledger_info,
                    hf,
                    auth_mode,
                    &source,
                    seed,
                    true,
                )
                .map_err(|e| format!("simulation: {e:?}"))?;
                let mut out = vec![];
                let value = result
                    .invoke_result
                    .as_ref()
                    .ok()
                    .map(|v| xdr(v).map(|b| push(&mut out, b)))
                    .transpose()?;
                let error = result
                    .invoke_result
                    .as_ref()
                    .err()
                    .map(|e| format!("{e:?}"));
                let auth = result
                    .auth
                    .iter()
                    .map(|a| xdr(a).map(|b| push(&mut out, b)))
                    .collect::<R<Vec<_>>>()?;
                let events = result
                    .contract_events
                    .iter()
                    .map(|e| xdr(e).map(|b| push(&mut out, b)))
                    .collect::<R<Vec<_>>>()?;
                let diagnostics = result
                    .diagnostic_events
                    .iter()
                    .map(|e| xdr(e).map(|b| push(&mut out, b)))
                    .collect::<R<Vec<_>>>()?;
                let tx_data = result
                    .transaction_data
                    .as_ref()
                    .map(|d| xdr(d).map(|b| push(&mut out, b)))
                    .transpose()?;
                let fee = result
                    .transaction_data
                    .as_ref()
                    .map(|d| d.resource_fee.to_string());
                // The public simulation result omits TTL changes. Replaying
                // recording execution into a private clone supplies exact host
                // effects (including guest TTL extension and auto-restoration),
                // without committing the world or guessing from its footprint.
                let mut predicted = w.clone();
                let mut predicted_request = req.clone();
                predicted_request["op"] = json!("invoke");
                predicted_request["commit"] = json!(true);
                let prediction = if error.is_none() {
                    Some(dispatch(&mut predicted, predicted_request, blobs.clone())?)
                } else {
                    None
                };
                let effects = lifecycle::effects(w, &predicted, &mut out)?;
                let rent = prediction
                    .as_ref()
                    .and_then(|(m, _)| m["rentFee"].as_str())
                    .unwrap_or("0");
                return Ok((
                    json!({"ok":true,"success":error.is_none(),"error":error,"value":value,"auth":auth,"events":events,"diagnostics":diagnostics,"transactionData":tx_data,"resourceFee":fee,"instructions":result.simulated_instructions,"memory":result.simulated_memory,"sequence":w.config.sequence,"modifiedCount":result.modified_entries.len(),"effects":effects,"rentFee":rent,"settlement":{"kind":"none"},"configurationFingerprint":configuration_fingerprint(w)?}),
                    out,
                ));
            }
            let budget = Budget::try_from_configs(
                cfg.tx_max_instructions as u64,
                cfg.tx_memory_limit as u64,
                cfg.cpu_cost_params.clone(),
                cfg.memory_cost_params.clone(),
            )
            .map_err(execution::budget_error)?;
            let mut diagnostics = vec![];
            let outcome = invoke_host_function_in_recording_mode(
                &budget,
                true,
                &hf,
                &source,
                auth_mode,
                ledger_info,
                source_state,
                seed,
                &mut diagnostics,
            );
            let mut out = vec![];
            let diagnostics = diagnostics
                .iter()
                .map(|e| xdr(e).map(|b| push(&mut out, b)))
                .collect::<R<Vec<_>>>()?;
            let mut result = match outcome {
                Ok(r) => r,
                Err(e) => {
                    return Ok((
                        json!({"ok":true,"success":false,"error":format!("{e:?}"),"diagnostics":diagnostics,"events":[],"auth":[],"effects":[],"changes":[],"rentFee":"0","settlement":{"kind":"none"},"configurationFingerprint":configuration_fingerprint(w)?,"sequence":w.config.sequence,"instructions":budget.get_cpu_insns_consumed().unwrap_or(0),"memory":budget.get_mem_bytes_consumed().unwrap_or(0)}),
                        out,
                    ))
                }
            };
            let mut error = recording_result_error(w, &result)?;
            if let Some(expected) = req["expectedAuth"].as_array().filter(|_| error.is_none()) {
                let mut actual = vec![];
                for a in &result.auth {
                    let address = mock_authorization_address(&a.credentials, &source)?;
                    actual.push((xdr(&address)?, xdr(&a.root_invocation)?));
                }
                let mut wanted = vec![];
                for e in expected {
                    wanted.push((
                        blob(&blobs, index(e, "address")?)?.to_vec(),
                        blob(&blobs, index(e, "invocation")?)?.to_vec(),
                    ));
                }
                actual.sort();
                wanted.sort();
                if actual != wanted {
                    error = Some("AUTH_MOCK_MISMATCH: required authorization tree differed".into());
                }
            }
            let value = result
                .invoke_result
                .as_ref()
                .ok()
                .map(|v| xdr(v).map(|b| push(&mut out, b)))
                .transpose()?;
            let auth = result
                .auth
                .iter()
                .map(|a| xdr(a).map(|b| push(&mut out, b)))
                .collect::<R<Vec<_>>>()?;
            let events = if error.is_none() {
                result
                    .contract_events
                    .iter()
                    .map(|e| xdr(e).map(|b| push(&mut out, b)))
                    .collect::<R<Vec<_>>>()?
            } else {
                vec![]
            };
            let resource = push(&mut out, xdr(&result.resources)?);
            let rent = if error.is_none() {
                soroban_env_host::fees::compute_rent_fee(
                    &soroban_env_host::e2e_invoke::extract_rent_changes(&result.ledger_changes),
                    &cfg.rent_fee_configuration,
                    w.config.sequence,
                )
            } else {
                0
            };
            lifecycle::validate_calculated_rent(rent)?;
            let mut changes = vec![];
            let mut next = w.clone();
            if error.is_none() {
                for c in result.ledger_changes.drain(..) {
                    // Core applies read-only TTL effects only for an increase.
                    // In particular, an absent/expired temporary read reports
                    // old=0,new=0; it must not rewrite retained expired state.
                    if c.read_only
                        && !c
                            .ttl_change
                            .as_ref()
                            .is_some_and(|t| t.new_live_until_ledger > t.old_live_until_ledger)
                    {
                        continue;
                    }
                    let key = c.encoded_key;
                    let before = lifecycle::retained(&next, &key);
                    let ttl = c
                        .ttl_change
                        .map(|t| t.new_live_until_ledger)
                        .or(before.as_ref().and_then(|e| e.1));
                    if !c.read_only {
                        match c.encoded_new_value {
                            Some(bytes) => {
                                let mut entry: LedgerEntry = read(&bytes)?;
                                entry.last_modified_ledger_seq = w.config.sequence;
                                lifecycle::store(&mut next, key.clone(), xdr(&entry)?, ttl)?;
                            }
                            None => {
                                next.entries.remove(&key);
                                next.archive.remove(&key);
                                next.ttl_entries.remove(&key);
                            }
                        }
                    } else {
                        lifecycle::refresh_resident_ttl(&mut next, &key, ttl)?;
                    }
                    let after = next.entries.get(&key).cloned();
                    if before != after {
                        changes.push(json!({"key":push(&mut out,key),"before":before.map(|e|push(&mut out,e.0)),"after":after.map(|e|push(&mut out,e.0)),"ttl":ttl}));
                    }
                }
            }
            let effects = lifecycle::effects(w, &next, &mut out)?;
            if error.is_none() && req["commit"].as_bool().unwrap_or(true) {
                next.config.counter = next
                    .config
                    .counter
                    .checked_add(1)
                    .ok_or("counter overflow")?;
                *w = next;
            }
            Ok((
                json!({"ok":true,"success":error.is_none(),"error":error,"value":value,"auth":auth,"events":events,"diagnostics":diagnostics,"resources":resource,"instructions":budget.get_cpu_insns_consumed().unwrap_or(0),"memory":budget.get_mem_bytes_consumed().unwrap_or(0),"changes":changes,"effects":effects,"rentFee":rent.to_string(),"settlement":{"kind":"none"},"configurationFingerprint":configuration_fingerprint(w)?,"sequence":w.config.sequence}),
                out,
            ))
        }
        _ => Err(format!("UNSUPPORTED_OPERATION: {op}")),
    }
}
fn error_packet(error: String) -> Vec<u8> {
    let inline = packet(json!({"ok":false,"error":&error}), vec![]);
    if inline.len() - 4 <= MAX_METADATA_BYTES {
        return inline;
    }
    // Preserve the complete diagnostic without JSON escaping in bounded metadata.
    // Under the validated request ABI, diagnostics are bounded by 6 * the input
    // metadata limit plus fixed context, below the 16 MiB frame limit. Host errors
    // have no testutils/backtrace feature; see the pinned source-bound review.
    packet(
        json!({"ok":false,"error":{"encoding":"utf-8","blob":0}}),
        vec![error.into_bytes()],
    )
}

pub fn request(bytes: &[u8]) -> Vec<u8> {
    // Commit the complete operation only after its result is representable on the
    // wire. Malformed input, oversized output, or dispatch errors leave state intact.
    let result = parse_packet(bytes).and_then(|(mut meta, blobs)| {
        // parse_packet has validated every framing length and all payload bytes.
        // Consume transport-owned metadata before strict operation validation;
        // semantic handlers must neither accept nor manufacture blobLengths.
        meta.as_object_mut()
            .ok_or("invalid request metadata")?
            .remove("blobLengths");
        WORLD.with(|cell| {
            let mut world = cell.try_borrow_mut().map_err(|_| "ENGINE_BUSY")?;
            if world.is_none() && meta["op"] == "metadata" {
                return bounded_packet(metadata(), vec![]);
            }
            // Wire callers cannot obtain a permissive synthetic world by
            // omitting init or importing an absent resource configuration.
            if matches!(meta["op"].as_str(), Some("import" | "validate"))
                && meta["networkConfiguration"].is_null()
            {
                return Err("INCOMPLETE_RESOURCE_CONFIGURATION_SNAPSHOT".into());
            }
            let mut next = match world.as_ref() {
                Some(current) => current.clone(),
                None if meta["op"] == "init" => World::default(),
                None => network::default_world(Config::default())?,
            };
            // Creation policy is a one-time pre-execution choice. Pure startup
            // queries may precede configure; a successful action seals it even
            // when a raw caller omitted the usual creation-time configuration.
            let startup_query = matches!(
                meta["op"].as_str(),
                Some(
                    "init"
                        | "configure"
                        | "metadata"
                        | "export"
                        | "network_config_get"
                        | "execution_budget_get"
                        | "network_settings_prepare"
                        | "network_settings_default_prepare"
                )
            );
            let (meta, blobs) = dispatch(&mut next, meta, blobs)?;
            if !startup_query {
                next.creation_policy_pending = false;
            }
            let output = bounded_packet(meta, blobs)?;
            // A small mutation response must not commit a world that the next
            // snapshot/export cannot represent. This is a bridge capacity limit.
            check_snapshot_capacity(&next)?;
            *world = Some(next);
            Ok(output)
        })
    });
    result.unwrap_or_else(error_packet)
}

#[cfg(target_arch = "wasm32")]
mod abi {
    use super::*;
    thread_local! { static ALLOCATIONS: RefCell<BTreeMap<u32, u32>> = RefCell::new(BTreeMap::new()); }
    fn own(bytes: Vec<u8>) -> (u32, u32) {
        let len = bytes.len() as u32;
        let ptr = Box::into_raw(bytes.into_boxed_slice()) as *mut u8 as u32;
        ALLOCATIONS.with(|a| a.borrow_mut().insert(ptr, len));
        (ptr, len)
    }
    #[no_mangle]
    pub extern "C" fn env_alloc(len: u32) -> u32 {
        if len == 0 || len as usize > MAX_FRAME_BYTES {
            return 0;
        }
        own(vec![0; len as usize]).0
    }
    #[no_mangle]
    pub extern "C" fn env_free(ptr: u32, len: u32) {
        let owned = ALLOCATIONS.with(|a| {
            let mut allocations = a.borrow_mut();
            if allocations.get(&ptr) == Some(&len) {
                allocations.remove(&ptr);
                true
            } else {
                false
            }
        });
        if owned {
            // The pointer and length came from this module's live allocation map.
            unsafe {
                drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(
                    ptr as *mut u8,
                    len as usize,
                )));
            }
        }
    }
    #[no_mangle]
    pub extern "C" fn env_request(ptr: u32, len: u32) -> u64 {
        let owned = ALLOCATIONS.with(|a| a.borrow().get(&ptr) == Some(&len));
        let output = if owned {
            // Input remains caller-owned until env_free; request never keeps a slice.
            request(unsafe { std::slice::from_raw_parts(ptr as *const u8, len as usize) })
        } else {
            packet(
                json!({"ok":false,"error":"invalid input allocation"}),
                vec![],
            )
        };
        let (ptr, len) = own(output);
        ((ptr as u64) << 32) | len as u64
    }
}

#[cfg(test)]
mod tests;
