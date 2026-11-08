// Copyright 2016, 2025 Stellar Development Foundation and contributors.
// Apache-2.0; ported rules from Core a9d72b0 TransactionQueue.cpp,
// TxQueueLimiter.cpp and SurgePricingUtils.cpp. See task1116 source map.
//! Private pending-state candidate: Classic generic lifecycle and an explicit
//! Soroban generic admission pool, with coordinated Soroban close still gated.
//! Captured allocation inputs replay an observed production comparator. Explicit
//! logical allocation supplies deterministic comparator-valid inputs, not a claim
//! to reproduce another process's heap. Rebuild/DEX/cross-pool clients remain open.
use super::*;
use std::{cmp::Ordering, collections::BTreeSet};
type Resources = transaction_set::QueueResources;
#[cfg(test)]
mod tests;

const REVISION: &str = "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7";
// Opaque labels, never dereferenced. Every issued u32 slot occupies a distinct
// 4096-byte-aligned position within one 44-bit region.
const LOGICAL_BASE: u64 = 0x6000_0000_0000;
fn logical_pointer(index: u32) -> u64 {
    LOGICAL_BASE | ((u64::from(index) + 1) << 12)
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Profile {
    kind: String,
    core_revision: String,
    protocol: u32,
    network_id: [u8; 32],
    #[serde(default, skip_serializing_if = "Option::is_none")]
    maximum_operations: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pool_ledger_multiplier: Option<u32>,
    pending_depth: u32,
    ban_depth: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tie_context: Option<TieContext>,
}
/// Explicit captured production-node inputs, not validity/eviction decisions.
/// u64 values use decimal strings so JS transports cannot lose pointer/seed bits.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct TieContext {
    pointer_bits: u32,
    seed: String,
    allocations: Vec<Allocation>,
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Allocation {
    full_hash: [u8; 32],
    pointer: String,
}
// The count is validated independently of storage allocation so the wire bound
// can be tested without attempting to allocate an attacker-sized vector.
fn validate_priority_context_shape(pointer_bits: u32, allocation_count: usize) -> R<()> {
    if pointer_bits != 64 || allocation_count > u32::MAX as usize {
        return Err("invalid native priority context width/length".into());
    }
    Ok(())
}
fn digest_serialized_profile(bytes: Result<Vec<u8>, serde_json::Error>) -> R<[u8; 32]> {
    let bytes = bytes.map_err(|e| e.to_string())?;
    Ok(Sha256::digest(bytes).into())
}
#[derive(Clone, PartialEq, Eq)]
struct Record {
    submitted: Vec<u8>,
    envelope: TransactionEnvelope,
    age: u32,
    admission: Vec<u8>,
    allocation: Option<u32>,
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct FeeRate {
    bid: i64,
    operations: u32,
}
#[derive(Clone, PartialEq, Eq)]
pub(super) struct Queue {
    profile: Profile,
    envelope_policy: EnvelopeAuthPolicy,
    contract_policy: ContractAuthPolicy,
    records: BTreeMap<AccountId, Record>,
    bans: Vec<BTreeSet<[u8; 32]>>,
    evicted_fee: Option<FeeRate>,
    allocation_cursor: u32,
    free_allocations: BTreeSet<u32>,
    configuration_identity: Option<String>,
}
fn inner(envelope: &TransactionEnvelope) -> &TransactionV1Envelope {
    match envelope {
        TransactionEnvelope::Tx(tx) => tx,
        TransactionEnvelope::TxFeeBump(tx) => {
            let FeeBumpTransactionInnerTx::Tx(inner) = &tx.tx.inner_tx;
            inner
        }
        TransactionEnvelope::TxV0(_) => unreachable!("canonical ingress"),
    }
}
fn source(envelope: &TransactionEnvelope) -> AccountId {
    accounts::from_muxed(&inner(envelope).tx.source_account)
}
fn payer(envelope: &TransactionEnvelope) -> AccountId {
    match envelope {
        TransactionEnvelope::TxFeeBump(tx) => accounts::from_muxed(&tx.tx.fee_source),
        _ => source(envelope),
    }
}
fn operations(envelope: &TransactionEnvelope) -> u32 {
    inner(envelope).tx.operations.len() as u32
        + u32::from(matches!(envelope, TransactionEnvelope::TxFeeBump(_)))
}
fn rate(envelope: &TransactionEnvelope) -> R<FeeRate> {
    let fees = transaction_fees::envelope_fees(envelope)?.ok_or("invalid queued fee")?;
    Ok(FeeRate {
        bid: fees.inclusion(),
        operations: operations(envelope).max(1),
    })
}
fn compare(a: &FeeRate, b: &FeeRate) -> Ordering {
    (i128::from(a.bid) * i128::from(b.operations))
        .cmp(&(i128::from(b.bid) * i128::from(a.operations)))
}
fn better_fee(reference: &FeeRate, incoming: &FeeRate) -> i64 {
    (i128::from(reference.bid) * i128::from(incoming.operations) / i128::from(reference.operations)
        + 1)
    .min(i128::from(i64::MAX)) as i64
}
fn admission_witness(
    world: &World,
    envelope: &TransactionEnvelope,
    submitted: &[u8],
    request: &Value,
    profile: &Profile,
    allocation: Option<u32>,
) -> R<Vec<u8>> {
    let mut original = world.clone();
    original.pending_queue = None;
    original.creation_plan = None;
    let (mut meta, blobs) = export(&original)?;
    meta["pendingAdmission"] = json!({"version":1,"fullHash":envelopes::full_hash(envelope)?,
        "submittedHash":<[u8;32]>::from(Sha256::digest(submitted)),
        "localTime":if world.config.enforce_timeout {request["localTime"].clone()}else{Value::Null}});
    if profile.tie_context.is_some() {
        meta["pendingAdmission"]["priorityContext"] =
            json!({"profileDigest":profile.digest()?,"allocation":allocation});
    }
    bounded_packet(meta, blobs)
}
fn verify_admission(
    world: &World,
    envelope: &TransactionEnvelope,
    submitted: &[u8],
    witness: &[u8],
    profile: &Profile,
    allocation: Option<u32>,
) -> R<Resources> {
    let (mut meta, blobs) = parse_packet(witness)?;
    let evidence = meta["pendingAdmission"].clone();
    if meta["schema"] != 3
        || !meta["pendingQueue"].is_null()
        || evidence["version"] != 1
        || evidence["fullHash"] != json!(envelopes::full_hash(envelope)?)
        || evidence["submittedHash"] != json!(<[u8; 32]>::from(Sha256::digest(submitted)))
    {
        return Err("invalid native pending admission binding".into());
    }
    let context = if profile.tie_context.is_some() {
        json!({"profileDigest":profile.digest()?,"allocation":allocation})
    } else {
        Value::Null
    };
    if evidence["priorityContext"] != context {
        return Err("native pending priority context mismatch".into());
    }
    meta["op"] = json!("import");
    let mut original = World::default();
    dispatch(&mut original, meta, blobs)?;
    if original.config.network != world.config.network
        || original.config.protocol != world.config.protocol
        || original.config.envelope_auth != world.config.envelope_auth
        || original.config.contract_auth != world.config.contract_auth
    {
        return Err("native pending admission profile/policy mismatch".into());
    }
    let result = classic::validate_pending(
        &original,
        envelope,
        &json!({"localTime":evidence["localTime"]}),
    )?;
    if !success(&result) {
        return Err("inconsistent original native pending admission".into());
    }
    if profile.soroban()
        && configuration_fingerprint(&original)? != configuration_fingerprint(world)?
    {
        return Err("Soroban admission configuration requires verified queue rebuild".into());
    }
    profile.resource_limits(&original)
}
fn fields(request: &Value, allowed: &[&str]) -> R<()> {
    if request
        .as_object()
        .ok_or("invalid native queue request")?
        .keys()
        .any(|k| !allowed.contains(&k.as_str()))
    {
        return Err("unexpected native queue input".into());
    }
    Ok(())
}

fn tx_error(code: TransactionResultResult, fee: i64) -> TransactionResult {
    TransactionResult {
        fee_charged: fee,
        result: code,
        ext: TransactionResultExt::V0,
    }
}
fn success(result: &TransactionResult) -> bool {
    matches!(
        result.result,
        TransactionResultResult::TxSuccess(_) | TransactionResultResult::TxFeeBumpInnerSuccess(_)
    )
}
struct Decision {
    status: &'static str,
    result: Option<TransactionResult>,
}
impl Decision {
    fn status(status: &'static str) -> Self {
        Self {
            status,
            result: None,
        }
    }
    fn error(code: TransactionResultResult, fee: i64) -> Self {
        Self {
            status: "ERROR",
            result: Some(tx_error(code, fee)),
        }
    }
}
impl Profile {
    fn logical(&self) -> bool {
        self.kind == "classic-generic-logical-v3" || self.ledger_scaled() || self.soroban()
    }
    fn soroban(&self) -> bool {
        self.kind == "soroban-generic-logical-v5"
    }
    fn ledger_scaled(&self) -> bool {
        self.kind == "classic-generic-logical-ledger-v4"
    }
    fn operation_limit(&self, world: &World) -> R<u64> {
        if self.soroban() {
            Ok(self.resource_limits(world)?[0] as u64)
        } else if self.ledger_scaled() {
            let ledger = world
                .config
                .classic_planning_context
                .as_ref()
                .ok_or("missing queue ledger capacity context")?;
            let multiplier = self
                .pool_ledger_multiplier
                .ok_or("missing queue pool multiplier")?;
            // Match Core's double rounding and signed-resource saturation.
            Ok(transaction_set::scale_nonnegative_queue_resource(
                u64::from(ledger.maximum_operations),
                multiplier,
            ) as u64)
        } else {
            Ok(u64::from(
                self.maximum_operations
                    .ok_or("missing queue operation limit")?,
            ))
        }
    }
    fn resource_limits(&self, world: &World) -> R<Resources> {
        if self.soroban() {
            transaction_set::scaled_soroban_pool_limits(
                world,
                self.pool_ledger_multiplier
                    .ok_or("missing queue pool multiplier")?,
            )
        } else {
            Ok([self.operation_limit(world)? as i64, 0, 0, 0, 0, 0, 0])
        }
    }
    fn digest(&self) -> R<[u8; 32]> {
        digest_serialized_profile(serde_json::to_vec(self))
    }
    fn validate(&self, world: &World) -> R<()> {
        let observed = self.kind == "classic-generic-observed-v2";
        if (!observed && !self.logical() && self.kind != "classic-generic-v1")
            || (observed || self.logical()) != self.tie_context.is_some()
            || self.core_revision != REVISION
            || self.protocol != PROFILE.1
            || self.protocol != world.config.protocol
            || self.network_id.as_slice() != world.config.network
            || (if self.ledger_scaled() || self.soroban() {
                self.maximum_operations.is_some()
                    || self.pool_ledger_multiplier.is_none_or(|n| n == 0)
            } else {
                self.maximum_operations.is_none_or(|n| n == 0)
                    || self.pool_ledger_multiplier.is_some()
            })
            || !(1..=1024).contains(&self.pending_depth)
            || !(1..=1024).contains(&self.ban_depth)
        {
            return Err("incompatible or invalid native queue profile".into());
        }
        self.operation_limit(world)?;
        if self.soroban() {
            classic::check_soroban_queue_configuration(world)?;
        }
        if let Some(context) = &self.tie_context {
            if self.logical() && !context.allocations.is_empty() {
                return Err("logical allocation profile cannot contain captured inputs".into());
            }
            validate_priority_context_shape(context.pointer_bits, context.allocations.len())?;
            decimal_u64(&context.seed)?;
            for allocation in &context.allocations {
                let pointer = decimal_u64(&allocation.pointer)?;
                if pointer == 0 || pointer % 8 != 0 {
                    return Err("invalid native allocation pointer label".into());
                }
            }
        }
        Ok(())
    }
}
/// Source-slot decision shared by the live native queue and scripted RPC ingress.
/// It intentionally does not select capacity, age bans, debit fees or mutate state.
fn slot_decision(
    world: &World,
    envelope: &TransactionEnvelope,
    old: Option<&TransactionEnvelope>,
) -> R<Option<Decision>> {
    let fees = transaction_fees::envelope_fees(envelope)?.ok_or("invalid queued fee")?;
    if let Some(old) = old {
        if envelopes::queue_duplicate(old, &envelope)? {
            return Ok(Some(Decision::status("DUPLICATE")));
        }
        if inner(&envelope).tx.seq_num < inner(old).tx.seq_num {
            return Ok(Some(Decision::error(TransactionResultResult::TxBadSeq, 0)));
        }
        if fees.soroban && !classic::check_soroban_queue_resources(world, &envelope)? {
            return Ok(Some(Decision::error(
                TransactionResultResult::TxSorobanInvalid,
                0,
            )));
        }
        if !matches!(envelope, TransactionEnvelope::TxFeeBump(_))
            || inner(&envelope).tx.seq_num != inner(old).tx.seq_num
        {
            return Ok(Some(Decision::status("TRY_AGAIN_LATER")));
        }
        let previous = rate(old)?;
        let incoming = rate(&envelope)?;
        let required = 10i128 * i128::from(previous.bid) * i128::from(incoming.operations);
        if i128::from(incoming.bid) * i128::from(previous.operations) < required {
            let minimum = ((required + i128::from(previous.operations) - 1)
                / i128::from(previous.operations))
            .min(i128::from(i64::MAX)) as i64;
            return Ok(Some(Decision::error(
                TransactionResultResult::TxInsufficientFee,
                minimum
                    .checked_add(fees.resource)
                    .ok_or("native queue replacement fee quote overflow")?,
            )));
        }
    }
    Ok(None)
}

/// Full submitted bids reserve affordability, never a ledger debit. The replacing
/// source releases only its old same-payer bid; unrelated source commitments stay.
/// Core keeps Classic and Soroban queue commitments separate. Mixed-set
/// nomination subsequently checks cross-phase affordability in planning.rs.
fn commitments_fit<'a>(
    world: &World,
    envelope: &TransactionEnvelope,
    pending: impl Iterator<Item = &'a TransactionEnvelope>,
) -> R<bool> {
    let fees = transaction_fees::envelope_fees(envelope)?.ok_or("invalid queued fee")?;
    let payer_id = payer(envelope);
    let incoming_source = source(envelope);
    let mut total = 0i64;
    let mut delta = fees.full;
    for old in pending {
        if payer(old) == payer_id {
            let old_fees = transaction_fees::envelope_fees(old)?.ok_or("queued fee")?;
            if old_fees.soroban != fees.soroban {
                continue;
            }
            let full = old_fees.full;
            total = total
                .checked_add(full)
                .ok_or("native pending commitment overflow")?;
            if source(old) == incoming_source {
                delta -= full;
            }
        }
    }
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: payer_id,
    }))?;
    let entry: LedgerEntry = read(&world.entries.get(&key).ok_or("validated payer missing")?.0)?;
    Ok(i128::from(accounting::available_balance(
        &entry,
        world.config.base_reserve,
    )?) - i128::from(delta)
        >= i128::from(total))
}

/// Pure transport boundary for RPC's explicit scripted pool. Rust consumes the
/// original signed containers and decides identity/replacement/fee commitments.
/// Full queue capacity, allocation, bans and aging remain the separate live pool.
pub(super) fn rpc_transition(
    world: &World,
    request: &Value,
    blobs: &[Vec<u8>],
) -> R<(Value, Vec<Vec<u8>>)> {
    fields(request, &["op", "context"])?;
    let context = request["context"]
        .as_str()
        .ok_or("missing RPC pending context")?;
    if context != "slot" && context != "fees" {
        return Err("invalid RPC pending context".into());
    }
    let incoming = envelopes::canonical(&read(blob(blobs, 0)?)?);
    operation_support::envelope(&incoming)?;
    let pending = blobs[1..]
        .iter()
        .map(|bytes| {
            let envelope: TransactionEnvelope = read(bytes)?;
            operation_support::envelope(&envelope)?;
            Ok(envelopes::canonical(&envelope))
        })
        .collect::<R<Vec<_>>>()?;
    let mut sources = BTreeSet::new();
    for envelope in &pending {
        if !sources.insert(source(envelope)) {
            return Err("duplicate RPC pending source".into());
        }
    }
    let replacement = pending
        .iter()
        .position(|old| source(old) == source(&incoming));
    let decision = if context == "slot" {
        match transaction_fees::envelope_fees(&incoming)? {
            None => Some(Decision::error(TransactionResultResult::TxMalformed, 0)),
            Some(fees) if fees.inclusion() < 0 => {
                Some(Decision::error(TransactionResultResult::TxMalformed, 0))
            }
            Some(fees) => {
                if replacement.is_some_and(|index| {
                    transaction_fees::envelope_fees(&pending[index])
                        .ok()
                        .flatten()
                        .is_none_or(|old| old.soroban != fees.soroban)
                }) {
                    return Err("UNQUALIFIED_RPC_PENDING_CROSS_POOL: separate pool coordination remains required".into());
                }
                slot_decision(world, &incoming, replacement.map(|index| &pending[index]))?
            }
        }
    } else if commitments_fit(world, &incoming, pending.iter())? {
        None
    } else {
        Some(Decision::error(
            TransactionResultResult::TxInsufficientBalance,
            0,
        ))
    };
    let mut out = vec![];
    let status = decision.as_ref().map_or("CONTINUE", |d| d.status);
    let result = decision
        .and_then(|d| d.result)
        .map(|r| xdr(&r).map(|bytes| push(&mut out, bytes)))
        .transpose()?;
    Ok((
        json!({"ok":true,"kind":"native-rpc-pending-v1","status":status,"replacement":replacement,"transactionResult":result}),
        out,
    ))
}

impl Queue {
    fn new(world: &World, profile: Profile) -> R<Self> {
        profile.validate(world)?;
        let configuration_identity = if profile.soroban() {
            Some(configuration_fingerprint(world)?)
        } else {
            None
        };
        Ok(Self {
            bans: vec![BTreeSet::new(); profile.ban_depth as usize],
            profile,
            envelope_policy: world.config.envelope_auth,
            contract_policy: world.config.contract_auth,
            records: BTreeMap::new(),
            evicted_fee: None,
            allocation_cursor: 0,
            free_allocations: BTreeSet::new(),
            configuration_identity,
        })
    }
    fn version(&self) -> u32 {
        if self.profile.soroban() {
            5
        } else if self.profile.ledger_scaled() {
            4
        } else if self.profile.logical() {
            3
        } else if self.profile.tie_context.is_some() {
            2
        } else {
            1
        }
    }
    fn kind(&self) -> &'static str {
        if self.profile.soroban() {
            "native-soroban-queue-admission-v5"
        } else if self.profile.ledger_scaled() {
            "native-classic-queue-v4"
        } else if self.profile.logical() {
            "native-classic-queue-v3"
        } else if self.profile.tie_context.is_some() {
            "native-classic-queue-v2"
        } else {
            "native-classic-queue-v1"
        }
    }
    fn pointer(&self, record: &Record) -> R<u64> {
        match (&self.profile.tie_context, record.allocation) {
            (None, None) => Ok(0),
            (Some(context), Some(index)) => {
                if self.profile.logical() {
                    if index >= self.allocation_cursor || self.free_allocations.contains(&index) {
                        return Err("inconsistent logical allocation ownership".into());
                    }
                    return Ok(logical_pointer(index));
                }
                let allocation = context
                    .allocations
                    .get(index as usize)
                    .ok_or("missing native allocation label")?;
                if index >= self.allocation_cursor
                    || allocation.full_hash != envelopes::full_hash(&record.envelope)?
                {
                    return Err("inconsistent native allocation identity/cursor".into());
                }
                decimal_u64(&allocation.pointer)
            }
            _ => Err("native allocation profile mismatch".into()),
        }
    }
    fn allocate(&mut self, envelope: &TransactionEnvelope) -> R<Option<u32>> {
        if self.profile.logical() {
            if let Some(index) = self.free_allocations.pop_first() {
                return Ok(Some(index));
            }
            let index = self.allocation_cursor;
            self.allocation_cursor = index
                .checked_add(1)
                .ok_or("logical allocation cursor overflow")?;
            return Ok(Some(index));
        }
        let Some(context) = &self.profile.tie_context else {
            return Ok(None);
        };
        let index = self.allocation_cursor;
        let observed = context
            .allocations
            .get(index as usize)
            .ok_or("captured native allocation context exhausted")?;
        if observed.full_hash != envelopes::full_hash(envelope)? {
            return Err("captured native allocation ingress mismatch".into());
        }
        let pointer = decimal_u64(&observed.pointer)?;
        for record in self.records.values() {
            if self.pointer(record)? == pointer {
                return Err("native allocation label aliases a live record".into());
            }
        }
        self.allocation_cursor = index
            .checked_add(1)
            .ok_or("native allocation cursor overflow")?;
        Ok(Some(index))
    }
    fn release(&mut self, record: &Record) -> R<()> {
        if self.profile.logical() {
            let index = record.allocation.ok_or("missing logical allocation")?;
            if index >= self.allocation_cursor || !self.free_allocations.insert(index) {
                return Err("inconsistent released logical allocation".into());
            }
        }
        Ok(())
    }
    fn drop_record(&mut self, id: &AccountId) -> R<Record> {
        let record = self.records.remove(id).ok_or("missing queue record")?;
        self.release(&record)?;
        Ok(record)
    }
    // Admission proof validation precedes this insertion guard during import.
    // Keep the guard independently testable: future admission changes must not
    // silently permit a mismatched pool, negative inclusion, or duplicate slot.
    fn restore_record(
        &mut self,
        record: Record,
        fees: &transaction_fees::EnvelopeFees,
        hash: [u8; 32],
        full_hashes: &mut BTreeSet<[u8; 32]>,
    ) -> R<()> {
        if fees.soroban != self.profile.soroban()
            || fees.inclusion() < 0
            || record.age >= self.profile.pending_depth
            || self.banned(&hash)
            || !full_hashes.insert(hash)
            || self
                .records
                .insert(source(&record.envelope), record)
                .is_some()
        {
            return Err("inconsistent pending record, identity, age or ban".into());
        }
        Ok(())
    }
    fn full_fees(&self, id: &AccountId) -> R<i64> {
        self.records
            .values()
            .filter(|r| payer(&r.envelope) == *id)
            .try_fold(0i64, |total, r| {
                total
                    .checked_add(
                        transaction_fees::envelope_fees(&r.envelope)?
                            .ok_or("invalid native queue fee")?
                            .full,
                    )
                    .ok_or("native queue commitment overflow".into())
            })
    }
    fn used_operations(&self) -> u64 {
        self.records
            .values()
            .map(|r| u64::from(operations(&r.envelope)))
            .sum()
    }
    fn resources(&self, envelope: &TransactionEnvelope) -> R<Resources> {
        if self.profile.soroban() {
            transaction_set::soroban_pool_resources(envelope)
        } else {
            Ok([i64::from(operations(envelope)), 0, 0, 0, 0, 0, 0])
        }
    }
    fn used_resources(&self) -> R<Resources> {
        let mut total = [0i64; 7];
        for record in self.records.values() {
            for (sum, value) in total.iter_mut().zip(self.resources(&record.envelope)?) {
                *sum = sum
                    .checked_add(value)
                    .ok_or("native pool resource sum overflow")?;
            }
        }
        Ok(total)
    }
    fn banned(&self, hash: &[u8; 32]) -> bool {
        self.bans.iter().any(|bucket| bucket.contains(hash))
    }
    fn ban(&mut self, envelope: &TransactionEnvelope) -> R<()> {
        self.bans[0].insert(envelopes::full_hash(envelope)?);
        Ok(())
    }
    /// Core discounts only replacement's old resources, and never evicts it.
    /// Candidates are staged; no eviction or commitment release precedes validity.
    fn capacity(
        &self,
        world: &World,
        envelope: &TransactionEnvelope,
        old: Option<&Record>,
    ) -> R<Result<Vec<AccountId>, Option<i64>>> {
        let incoming = rate(envelope)?;
        if let Some(floor) = &self.evicted_fee {
            if compare(&incoming, floor) != Ordering::Greater {
                return Ok(Err(Some(better_fee(floor, &incoming))));
            }
        }
        let requested = self.resources(envelope)?;
        let discount = old
            .map(|r| self.resources(&r.envelope))
            .transpose()?
            .unwrap_or([0; 7]);
        let added: Resources =
            std::array::from_fn(|i| requested[i].saturating_sub(discount[i]).max(0));
        let limits = self.profile.resource_limits(world)?;
        if added.iter().zip(limits).any(|(n, limit)| *n > limit) {
            return Ok(Err(None));
        }
        let used = self.used_resources()?;
        self.evictions_for_resources(envelope, &incoming, used, added, limits)
    }
    // Resource accounting and eviction planning have separate invariants. Keep
    // overflow/inconsistent-total rejection testable without enormous queues.
    fn evictions_for_resources(
        &self,
        envelope: &TransactionEnvelope,
        incoming: &FeeRate,
        used: Resources,
        added: Resources,
        limits: Resources,
    ) -> R<Result<Vec<AccountId>, Option<i64>>> {
        let mut needed = [0i64; 7];
        for i in 0..7 {
            let Some(total) = used[i].checked_add(added[i]) else {
                return Ok(Err(None));
            };
            needed[i] = total.saturating_sub(limits[i]).max(0);
        }
        let mut candidates = self
            .records
            .iter()
            .map(|(id, r)| Ok((id.clone(), rate(&r.envelope)?, self.pointer(r)?)))
            .collect::<R<Vec<_>>>()?;
        let seed = self
            .profile
            .tie_context
            .as_ref()
            .map(|c| decimal_u64(&c.seed))
            .transpose()?;
        // Core production TxFeeComparator(false): fee rate first, then actual
        // allocation label XOR seed. Labels are captured in v2 and explicitly
        // logical in explicit logical profiles. No full-hash ordering or caller winner.
        candidates.sort_by(|a, b| {
            compare(&a.1, &b.1).then_with(|| match seed {
                Some(seed) => (a.2 ^ seed).cmp(&(b.2 ^ seed)),
                None => Ordering::Equal,
            })
        });
        let mut evicted = vec![];
        for (index, (id, bid, _)) in candidates.iter().enumerate() {
            if needed.iter().all(|n| *n == 0) {
                break;
            }
            if compare(bid, incoming) != Ordering::Less {
                return Ok(Err(Some(better_fee(bid, incoming))));
            }
            if *id == source(envelope) {
                return Ok(Err(None));
            }
            // BUILD_TESTS full-hash ordering is not a production tie oracle.
            if seed.is_none()
                && candidates
                    .get(index + 1)
                    .is_some_and(|next| compare(bid, &next.1) == Ordering::Equal)
            {
                return Err(
                    "UNQUALIFIED_NATIVE_QUEUE_EVICTION_TIE: production choice trace required"
                        .into(),
                );
            }
            for (left, released) in needed
                .iter_mut()
                .zip(self.resources(&self.records[id].envelope)?)
            {
                *left = left.saturating_sub(released).max(0);
            }
            evicted.push(id.clone());
        }
        if needed.iter().any(|n| *n != 0) {
            return Err("inconsistent native queue resource total".into());
        }
        Ok(Ok(evicted))
    }
    fn admit(&mut self, world: &World, submitted: Vec<u8>, request: &Value) -> R<Decision> {
        self.compatible(world)?;
        let original: TransactionEnvelope = read(&submitted)?;
        operation_support::envelope(&original)?;
        let envelope = envelopes::canonical(&original);
        // tryAdd's XDR fee guard is before bans; negative inclusion is later.
        let Some(fees) = transaction_fees::envelope_fees(&envelope)? else {
            return Ok(Decision::error(TransactionResultResult::TxMalformed, 0));
        };
        let hash = envelopes::full_hash(&envelope)?;
        if self.banned(&hash) {
            return Ok(Decision::status("TRY_AGAIN_LATER"));
        }
        if fees.inclusion() < 0 {
            return Ok(Decision::error(TransactionResultResult::TxMalformed, 0));
        }
        if fees.soroban != self.profile.soroban() {
            return Err(
                "UNQUALIFIED_NATIVE_QUEUE_POOL: configured pool does not own this transaction kind"
                    .into(),
            );
        }
        let id = source(&envelope);
        let old = self.records.get(&id);
        if let Some(decision) = slot_decision(world, &envelope, old.map(|r| &r.envelope))? {
            return Ok(decision);
        }
        let evicted = match self.capacity(world, &envelope, old)? {
            Ok(rows) => rows,
            Err(minimum) => {
                self.ban(&envelope)?;
                return Ok(match minimum {
                    Some(fee) => Decision::error(
                        TransactionResultResult::TxInsufficientFee,
                        fee.checked_add(fees.resource)
                            .ok_or("native queue full fee quote overflow")?,
                    ),
                    None => Decision::status("TRY_AGAIN_LATER"),
                });
            }
        };
        let mut validation = classic::validate_pending(world, &envelope, request)?;
        if !success(&validation) {
            return Ok(Decision {
                status: "ERROR",
                result: Some(validation),
            });
        }
        if !commitments_fit(world, &envelope, self.records.values().map(|r| &r.envelope))? {
            return Ok(Decision::error(
                TransactionResultResult::TxInsufficientBalance,
                0,
            ));
        }
        let age = old.map_or(0, |r| r.age);
        // Only a fully valid accepted transition consumes an allocation input.
        // The enclosing queue/world are staged, so any later error rolls back it.
        let allocation = self.allocate(&envelope)?;
        for id in evicted {
            let row = self.drop_record(&id)?;
            self.evicted_fee = Some(rate(&row.envelope)?);
            self.ban(&row.envelope)?;
        }
        let admission = admission_witness(
            world,
            &envelope,
            &submitted,
            request,
            &self.profile,
            allocation,
        )?;
        let replaced = self.records.insert(
            id,
            Record {
                submitted,
                envelope,
                age,
                admission,
                allocation,
            },
        );
        if let Some(old) = replaced {
            self.release(&old)?;
        }
        validation.fee_charged = 0;
        Ok(Decision {
            status: "PENDING",
            result: Some(validation),
        })
    }
    /// Called only from a successful staged native close, never a wall timer.
    pub(super) fn closed(&mut self, world: &World, applied: &[TransactionEnvelope]) -> R<()> {
        if self.profile.soroban() {
            return Err("UNQUALIFIED_NATIVE_SOROBAN_QUEUE_CLOSE: coordinated Soroban close/rebuild is not integrated".into());
        }
        for envelope in applied {
            let canonical = envelopes::canonical(envelope);
            let id = source(&canonical);
            if self
                .records
                .get(&id)
                .is_some_and(|r| inner(&r.envelope).tx.seq_num <= inner(&canonical).tx.seq_num)
            {
                self.drop_record(&id)?;
            }
            self.ban(&canonical)?;
        }
        self.bans.pop();
        self.bans.insert(0, BTreeSet::new());
        let expired = self
            .records
            .iter_mut()
            .filter_map(|(id, r)| {
                r.age += 1;
                (r.age == self.profile.pending_depth).then_some(id.clone())
            })
            .collect::<Vec<_>>();
        for id in expired {
            let row = self.drop_record(&id)?;
            self.ban(&row.envelope)?;
        }
        self.evicted_fee = None;
        self.revalidate(world)
    }
    /// HerderImpl::updateTransactionQueue runs removeApplied, shift, then
    /// TxSetUtils::getInvalidTxListWithErrors against the new ledger. Invalid
    /// individual proofs do not reserve fees; all otherwise valid transactions
    /// sharing an unaffordable full-bid total are banned together, not greedily.
    fn revalidate(&mut self, world: &World) -> R<()> {
        let request = json!({"localTime":world.config.timestamp});
        let mut invalid = BTreeSet::new();
        let mut totals: BTreeMap<AccountId, i64> = BTreeMap::new();
        let mut eligible = Vec::new();
        for (id, record) in &self.records {
            if !transaction_set::collectable(
                inner(&record.envelope).tx.seq_num.0,
                world.config.sequence,
            )? {
                continue;
            }
            let validation = classic::validate_pending(world, &record.envelope, &request)?;
            if !success(&validation) {
                invalid.insert(id.clone());
            } else {
                let payer = payer(&record.envelope);
                let full = transaction_fees::envelope_fees(&record.envelope)?
                    .ok_or("invalid retained queue fee")?
                    .full;
                let total = totals.entry(payer.clone()).or_default();
                *total = total.saturating_add(full);
                eligible.push((id.clone(), payer));
            }
        }
        invalid.extend(unaffordable_sources(world, eligible, &totals)?);
        for id in invalid {
            let row = self.drop_record(&id)?;
            self.ban(&row.envelope)?;
        }
        Ok(())
    }
    pub(super) fn compatible(&self, world: &World) -> R<()> {
        self.profile.validate(world)?;
        if let Some(identity) = &self.configuration_identity {
            if *identity != configuration_fingerprint(world)? {
                return Err(
                    "UNQUALIFIED_NATIVE_SOROBAN_QUEUE_REBUILD: resource configuration changed"
                        .into(),
                );
            }
        }
        if self.envelope_policy != world.config.envelope_auth
            || self.contract_policy != world.config.contract_auth
        {
            return Err("native queue creation-time authorization policy mismatch".into());
        }
        Ok(())
    }
    pub(super) fn originals(&self) -> Vec<Vec<u8>> {
        self.records.values().map(|r| r.submitted.clone()).collect()
    }
}

/// Assess payer state before publishing any queue removals. The private phase
/// retains the missing-account, XDR and balance/reserve checks independently of
/// the preceding transaction-validation phase.
fn unaffordable_sources(
    world: &World,
    eligible: Vec<(AccountId, AccountId)>,
    totals: &BTreeMap<AccountId, i64>,
) -> R<BTreeSet<AccountId>> {
    let mut invalid = BTreeSet::new();
    for (id, payer) in eligible {
        let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
            account_id: payer.clone(),
        }))?;
        let entry: LedgerEntry = read(
            &world
                .entries
                .get(&key)
                .ok_or("validated retained payer missing")?
                .0,
        )?;
        if accounting::available_balance(&entry, world.config.base_reserve)? < totals[&payer] {
            invalid.insert(id);
        }
    }
    Ok(invalid)
}
pub(super) fn export_queue(queue: &Queue, out: &mut Vec<Vec<u8>>) -> Value {
    let records=queue.records.values().map(|r|{
        let mut row=json!({"envelope":push(out,r.submitted.clone()),"admission":push(out,r.admission.clone()),"age":r.age});
        if queue.profile.tie_context.is_some(){row["allocation"]=json!(r.allocation);}
        row
    }).collect::<Vec<_>>();
    let mut value = json!({"version":queue.version(),"profile":queue.profile,"envelopePolicy":queue.envelope_policy,"contractPolicy":queue.contract_policy,"records":records,"bans":queue.bans,"evictedFee":queue.evicted_fee});
    if queue.profile.tie_context.is_some() {
        value["allocationCursor"] = json!(queue.allocation_cursor);
    }
    if queue.profile.logical() {
        value["freeAllocations"] = json!(queue.free_allocations);
    }
    if queue.profile.soroban() {
        value["resourceConfiguration"] = json!(queue.configuration_identity);
    }
    value
}
pub(super) fn import_queue(world: &World, value: &Value, blobs: &[Vec<u8>]) -> R<Queue> {
    if value
        .as_object()
        .ok_or("invalid native queue snapshot")?
        .keys()
        .any(|k| {
            !matches!(
                k.as_str(),
                "version"
                    | "profile"
                    | "envelopePolicy"
                    | "contractPolicy"
                    | "records"
                    | "bans"
                    | "evictedFee"
            ) && !((2..=5).contains(&value["version"].as_u64().unwrap_or(0))
                && k == "allocationCursor")
                && !((3..=5).contains(&value["version"].as_u64().unwrap_or(0))
                    && k == "freeAllocations")
                && !(value["version"] == 5 && k == "resourceConfiguration")
        })
        || !(1..=5).contains(&value["version"].as_u64().unwrap_or(0))
    {
        return Err("invalid native queue snapshot version/fields".into());
    }
    let profile: Profile =
        serde_json::from_value(value["profile"].clone()).map_err(|e| e.to_string())?;
    let mut queue = Queue::new(world, profile)?;
    if value["version"] != queue.version() {
        return Err("native queue snapshot priority version mismatch".into());
    }
    if queue.profile.soroban()
        && value["resourceConfiguration"] != json!(queue.configuration_identity)
    {
        return Err("native queue resource configuration binding mismatch".into());
    }
    if let Some(context) = &queue.profile.tie_context {
        queue.allocation_cursor = u32::try_from(
            value["allocationCursor"]
                .as_u64()
                .ok_or("missing native allocation cursor")?,
        )
        .map_err(|_| "native allocation cursor overflow")?;
        if !queue.profile.logical() && queue.allocation_cursor as usize > context.allocations.len()
        {
            return Err("native allocation cursor exceeds context".into());
        }
    }
    if queue.profile.logical() {
        let raw: Vec<u32> =
            serde_json::from_value(value["freeAllocations"].clone()).map_err(|e| e.to_string())?;
        queue.free_allocations = raw.iter().copied().collect();
        if raw.len() != queue.free_allocations.len()
            || raw.iter().any(|i| *i >= queue.allocation_cursor)
        {
            return Err("invalid logical free allocation set".into());
        }
    }
    if value["envelopePolicy"] != json!(world.config.envelope_auth)
        || value["contractPolicy"] != json!(world.config.contract_auth)
    {
        return Err("native queue snapshot authorization policy mismatch".into());
    }
    // Parse once through vectors so malformed entries and duplicate hashes are
    // both rejected, without an initial set conversion sanitizing duplicates.
    let raw_bans: Vec<Vec<[u8; 32]>> =
        serde_json::from_value(value["bans"].clone()).map_err(|e| e.to_string())?;
    if raw_bans.len() != queue.profile.ban_depth as usize {
        return Err("invalid native ban depth".into());
    }
    queue.bans = raw_bans
        .iter()
        .map(|raw| raw.iter().copied().collect())
        .collect();
    if raw_bans
        .iter()
        .zip(&queue.bans)
        .any(|(raw, set)| raw.len() != set.len())
    {
        return Err("duplicate native ban hash".into());
    }
    queue.evicted_fee =
        serde_json::from_value(value["evictedFee"].clone()).map_err(|e| e.to_string())?;
    if queue
        .evicted_fee
        .as_ref()
        .is_some_and(|r| r.bid < 0 || r.operations == 0)
    {
        return Err("invalid native eviction fee floor".into());
    }
    let mut full_hashes = BTreeSet::new();
    let mut live_pointers = BTreeSet::new();
    let mut retained_capacity = queue.profile.resource_limits(world)?;
    for row in value["records"]
        .as_array()
        .ok_or("invalid pending records")?
    {
        if row
            .as_object()
            .ok_or("invalid pending record")?
            .keys()
            .any(|k| {
                !matches!(k.as_str(), "envelope" | "admission" | "age")
                    && !((2..=5).contains(&value["version"].as_u64().unwrap_or(0))
                        && k == "allocation")
            })
        {
            return Err("unknown pending record field".into());
        }
        let submitted = blob(blobs, index(row, "envelope")?)?.to_vec();
        let original: TransactionEnvelope = read(&submitted)?;
        operation_support::envelope(&original)?;
        let envelope = envelopes::canonical(&original);
        let fees = transaction_fees::envelope_fees(&envelope)?.ok_or("invalid pending fee")?;
        let age = u32::try_from(row["age"].as_u64().ok_or("invalid pending age")?)
            .map_err(|_| "pending age overflow")?;
        let hash = envelopes::full_hash(&envelope)?;
        let admission = blob(blobs, index(row, "admission")?)?.to_vec();
        let allocation = if queue.profile.tie_context.is_some() {
            Some(
                u32::try_from(
                    row["allocation"]
                        .as_u64()
                        .ok_or("missing native allocation index")?,
                )
                .map_err(|_| "native allocation index overflow")?,
            )
        } else {
            None
        };
        let record = Record {
            submitted: submitted.clone(),
            envelope: envelope.clone(),
            age,
            admission: admission.clone(),
            allocation,
        };
        if queue.profile.tie_context.is_some() && !live_pointers.insert(queue.pointer(&record)?) {
            return Err("duplicate live native allocation label".into());
        }
        let admitted_capacity = verify_admission(
            world,
            &envelope,
            &submitted,
            &admission,
            &queue.profile,
            allocation,
        )?;
        for (bound, capacity) in retained_capacity.iter_mut().zip(admitted_capacity) {
            *bound = (*bound).max(capacity);
        }
        queue.restore_record(record, &fees, hash, &mut full_hashes)?;
    }
    // pointer() proves active/free disjointness and injective slot ownership;
    // cardinality then proves no missing slot without iterating an attacker's
    // potentially huge claimed cursor.
    if queue.profile.logical()
        && queue
            .records
            .len()
            .checked_add(queue.free_allocations.len())
            != Some(queue.allocation_cursor as usize)
    {
        return Err("incomplete logical allocation partition".into());
    }
    // Classic can retain more work than a newly reduced limit. Each original
    // native admission witness must establish a sufficient historical limit;
    // an arbitrary inflated retention ceiling is never accepted from the caller.
    if queue
        .used_resources()?
        .iter()
        .zip(retained_capacity)
        .any(|(used, limit)| *used > limit)
    {
        return Err("queue exceeds native pool capacity".into());
    }
    for record in queue.records.values() {
        queue.full_fees(&payer(&record.envelope))?;
    }
    Ok(queue)
}
pub(super) fn configure(world: &mut World, request: &Value) -> R<(Value, Vec<Vec<u8>>)> {
    fields(request, &["op", "profile"])?;
    if world.pending_queue.is_some() {
        return Err("native queue is already configured; reset the world explicitly".into());
    }
    let profile: Profile =
        serde_json::from_value(request["profile"].clone()).map_err(|e| e.to_string())?;
    let mut candidate = world.clone();
    candidate.pending_queue = Some(Queue::new(world, profile)?);
    candidate.creation_plan = None;
    check_snapshot_capacity(&candidate)?;
    let kind = candidate.pending_queue.as_ref().unwrap().kind();
    *world = candidate;
    Ok((json!({"ok":true,"kind":kind}), vec![]))
}
pub(super) fn submit(
    world: &mut World,
    request: &Value,
    blobs: &[Vec<u8>],
) -> R<(Value, Vec<Vec<u8>>)> {
    fields(request, &["op", "localTime"])?;
    if blobs.len() != 1 {
        return Err("native queue submission requires one original envelope".into());
    }
    let mut queue = world
        .pending_queue
        .clone()
        .ok_or("native queue profile is absent")?;
    let decision = queue.admit(world, blobs[0].clone(), request)?;
    let envelope = envelopes::canonical(&read(&blobs[0])?);
    let network = world
        .config
        .network
        .as_slice()
        .try_into()
        .map_err(|_| "invalid queue network")?;
    let mut out = vec![
        envelopes::full_hash(&envelope)?.to_vec(),
        envelope_auth::envelope_hash(network, &envelope)?.to_vec(),
    ];
    let result = decision
        .result
        .map(|r| xdr(&r).map(|bytes| push(&mut out, bytes)))
        .transpose()?;
    let reply = json!({"ok":true,"status":decision.status,"fullHash":0,"hash":1,"transactionResult":result});
    bounded_packet(reply.clone(), out.clone())?;
    let changed = world.pending_queue.as_ref() != Some(&queue);
    let mut candidate = world.clone();
    candidate.pending_queue = Some(queue);
    if changed {
        candidate.creation_plan = None;
    }
    check_snapshot_capacity(&candidate)?;
    *world = candidate;
    Ok((reply, out))
}
pub(super) fn inspect(world: &World) -> R<(Value, Vec<Vec<u8>>)> {
    let queue = world
        .pending_queue
        .as_ref()
        .ok_or("native queue profile is absent")?;
    let mut out = vec![];
    let snapshot = export_queue(queue, &mut out);
    let commitments=queue.records.values().map(|r|payer(&r.envelope)).collect::<BTreeSet<_>>()
        .iter().map(|payer|Ok(json!({"account":push(&mut out,xdr(payer)?),"fullBid":queue.full_fees(payer)?.to_string()}))).collect::<R<Vec<_>>>()?;
    Ok((
        json!({"ok":true,"kind":queue.kind(),"snapshot":snapshot,
        "usedOperations":queue.used_operations(),"commitments":commitments}),
        out,
    ))
}
