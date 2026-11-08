//! Explicit Soroban transaction-source and operation-source model around the pinned host.
//!
//! This layer hashes original XDR and verifies account signatures in Rust. It
//! validates the bounded envelope/resources/state model and owns all
//! account/operation/fee mutations. It is not Core's general transaction engine.
use super::*;
use soroban_env_host::fees::{compute_transaction_resource_fee, TransactionResources};
use std::collections::BTreeSet;

type Reply = (Value, Vec<Vec<u8>>);
mod authorization;
mod fee_bump;
mod selected;
mod selected_metadata;
mod shape;
mod signer_cleanup;
mod signer_cleanup_proof;
pub(crate) use selected::execute as execute_selected;
pub(crate) use selected_metadata::{
    Options as SelectedMetadata, Outcome as SelectedOutcome, Pending as SelectedPending,
};

/// Verify original proofs against current ledger state or explicit historical
/// prestate. This pure witness check does not certify the witness's provenance,
/// admit/apply a transaction, or change account/fee/sequence state.
pub(super) fn verify_authorization(world: &World, blobs: &[Vec<u8>]) -> R<Reply> {
    authorization::packet(world, blobs)
}

/// Pure exact cleanup replay. It verifies account phases, not historical provenance
/// or resource-fee rate calibration; those are separate adapter witnesses.
pub(super) fn verify_signer_cleanup(world: &World, request: &Value, blobs: &[Vec<u8>]) -> R<Reply> {
    signer_cleanup_proof::packet(world, request, blobs)
}

pub(super) fn operation_name(operation: &Operation) -> R<&'static str> {
    match operation.body {
        OperationBody::InvokeHostFunction(_) => Ok("invokeHostFunction"),
        OperationBody::RestoreFootprint(_) => Ok("restoreFootprint"),
        OperationBody::ExtendFootprintTtl(_) => Ok("extendFootprintTtl"),
        _ => Err("UNSUPPORTED_TRANSACTION: exactly one Soroban operation is required".into()),
    }
}

/// Shared subset guard; simulation deliberately permits unsigned envelopes.
pub(super) fn parse_envelope(bytes: &[u8]) -> R<TransactionV1Envelope> {
    let envelope: TransactionEnvelope = read(bytes)?;
    operation_support::envelope(&envelope)?;
    let TransactionEnvelope::Tx(envelope) = envelope else {
        return Err("UNSUPPORTED_TRANSACTION: only v1 envelopes are modeled".into());
    };
    if envelope.tx.operations.len() != 1 {
        return Err("UNSUPPORTED_TRANSACTION: exactly one operation is required".into());
    }
    operation_name(&envelope.tx.operations[0])?;
    // Core's invocation-only source restriction does not apply to restore/TTL
    // operations. Keep M-address IDs in signed XDR; resolve ledger identity below.
    if matches!(
        envelope.tx.operations[0].body,
        OperationBody::InvokeHostFunction(_)
    ) && (!matches!(envelope.tx.source_account, MuxedAccount::Ed25519(_))
        || envelope.tx.operations[0]
            .source_account
            .as_ref()
            .is_some_and(|source| !matches!(source, MuxedAccount::Ed25519(_))))
    {
        return Err(
            "UNSUPPORTED_TRANSACTION: unmuxed transaction and operation sources are required"
                .into(),
        );
    }
    Ok(envelope)
}

/// The adapter samples local Unix seconds; only Rust decides whether to enforce
/// them. This test policy deliberately differs from Core's ledger close clock.
pub(super) fn local_time(world: &World, request: &Value) -> R<Option<u64>> {
    if !world.config.enforce_timeout {
        return Ok(None);
    }
    let value = request["localTime"]
        .as_str()
        .ok_or("missing local transaction clock")?;
    decimal_u64(value).map(Some)
}

fn source_account(tx: &Transaction) -> AccountId {
    accounts::from_muxed(&tx.source_account)
}

/// Resolve the host's operation source independently of the fee/sequence owner.
/// Restore/TTL permits muxed forms; their IDs never create a second account.
pub(super) fn effective_operation_source(tx: &Transaction) -> AccountId {
    tx.operations[0]
        .source_account
        .as_ref()
        .map(accounts::from_muxed)
        .unwrap_or_else(|| source_account(tx))
}

fn soroban_key(key: &LedgerKey) -> bool {
    matches!(key, LedgerKey::ContractCode(_) | LedgerKey::ContractData(_))
}

fn persistent_key(key: &LedgerKey) -> bool {
    matches!(key, LedgerKey::ContractCode(_))
        || matches!(key, LedgerKey::ContractData(data) if data.durability == ContractDataDurability::Persistent)
}

fn restored_indices(data: &SorobanTransactionData) -> &[u32] {
    match &data.ext {
        SorobanTransactionDataExt::V0 => &[],
        SorobanTransactionDataExt::V1(ext) => ext.archived_soroban_entries.as_slice(),
    }
}

/// Core P28/P29 counts all restore RW keys, Classic keys otherwise, plus the
/// declared autorestore indices. Live Soroban reads are not disk reads.
pub(super) fn fee_resources(
    operation: &Operation,
    data: &SorobanTransactionData,
    envelope_size: u32,
    event_size: u32,
) -> TransactionResources {
    let footprint = &data.resources.footprint;
    let disk_read_entries = if matches!(operation.body, OperationBody::RestoreFootprint(_)) {
        footprint.read_write.len()
    } else {
        footprint
            .read_only
            .iter()
            .chain(footprint.read_write.iter())
            .filter(|key| !soroban_key(key))
            .count()
            + restored_indices(data).len()
    };
    TransactionResources {
        instructions: data.resources.instructions,
        disk_read_entries: disk_read_entries as u32,
        write_entries: footprint.read_write.len() as u32,
        disk_read_bytes: data.resources.disk_read_bytes,
        write_bytes: data.resources.write_bytes,
        contract_events_size_bytes: event_size,
        transaction_size_bytes: envelope_size,
    }
}

/// Additional Core limits are not part of simulation::NetworkConfig. Captured
/// settings supply them exactly; the synthetic fixture profile has permissive
/// model limits, still bounded by the bridge's byte/capacity limits.
fn within_captured_limits(
    world: &World,
    resources: &TransactionResources,
    footprint: &LedgerFootprint,
) -> R<bool> {
    for setting in configuration_settings(world)? {
        match setting {
            ConfigSettingEntry::ContractLedgerCostV0(limits) => {
                if resources.disk_read_entries > limits.tx_max_disk_read_entries
                    || resources.disk_read_bytes > limits.tx_max_disk_read_bytes
                    || resources.write_entries > limits.tx_max_write_ledger_entries
                    || resources.write_bytes > limits.tx_max_write_bytes
                {
                    return Ok(false);
                }
            }
            ConfigSettingEntry::ContractLedgerCostExtV0(limits) => {
                if footprint.read_only.len() + footprint.read_write.len()
                    > limits.tx_max_footprint_entries as usize
                {
                    return Ok(false);
                }
            }
            ConfigSettingEntry::ContractBandwidthV0(limits) => {
                if resources.transaction_size_bytes > limits.tx_max_size_bytes {
                    return Ok(false);
                }
            }
            ConfigSettingEntry::ContractDataKeySizeBytes(limit) => {
                for key in footprint
                    .read_only
                    .iter()
                    .chain(footprint.read_write.iter())
                {
                    if xdr(key)?.len() > limit as usize {
                        return Ok(false);
                    }
                }
            }
            _ => {}
        }
    }
    Ok(true)
}

pub(super) fn valid_resources(
    world: &World,
    tx: &Transaction,
    data: &SorobanTransactionData,
    cfg: &NetworkConfig,
    envelope_size: u32,
) -> R<bool> {
    valid_resources_with_fee(world, tx, data, cfg, envelope_size, true)
}
/// Actual wrapper derives Core's chargeFee=false inner-resource rule. This is
/// not a bridge-provided validation flag; native proofs and resource costs stay.
pub(super) fn valid_fee_bump_resources(
    world: &World,
    wrapper: &FeeBumpTransactionEnvelope,
    cfg: &NetworkConfig,
    envelope_size: u32,
) -> R<bool> {
    let FeeBumpTransactionInnerTx::Tx(inner) = &wrapper.tx.inner_tx;
    let TransactionExt::V1(data) = &inner.tx.ext else {
        return Ok(false);
    };
    valid_resources_with_fee(world, &inner.tx, data, cfg, envelope_size, false)
}
fn valid_resources_with_fee(
    world: &World,
    tx: &Transaction,
    data: &SorobanTransactionData,
    cfg: &NetworkConfig,
    envelope_size: u32,
    charge_fee: bool,
) -> R<bool> {
    if data.resource_fee < 0
        || (charge_fee && data.resource_fee > i64::from(tx.fee))
        || i64::from(data.resources.instructions) > cfg.tx_max_instructions
    {
        return Ok(false);
    }
    if matches!(tx.operations[0].body, OperationBody::InvokeHostFunction(_))
        && !matches!(tx.memo, Memo::None)
    {
        return Ok(false);
    }
    let footprint = &data.resources.footprint;
    let mut unique = BTreeSet::new();
    for key in footprint
        .read_only
        .iter()
        .chain(footprint.read_write.iter())
    {
        if !matches!(
            key,
            LedgerKey::Account(_)
                | LedgerKey::ContractCode(_)
                | LedgerKey::ContractData(_)
                | LedgerKey::Trustline(_)
        ) || !unique.insert(xdr(key)?)
        {
            return Ok(false);
        }
        if matches!(key, LedgerKey::Trustline(line) if !valid_trustline_key(line)) {
            return Ok(false);
        }
    }
    let mut previous = None;
    for index in restored_indices(data) {
        if previous.is_some_and(|p| p >= *index)
            || !footprint
                .read_write
                .get(*index as usize)
                .is_some_and(persistent_key)
        {
            return Ok(false);
        }
        previous = Some(*index);
    }
    let resources = fee_resources(&tx.operations[0], data, envelope_size, 0);
    within_captured_limits(world, &resources, footprint)
}

struct Admission {
    tx: Transaction,
    data: SorobanTransactionData,
    operation_source: AccountId,
    key: Vec<u8>,
    original_entry: LedgerEntry,
    // A distinct inner source owns sequence; the outer payer owns fees only.
    sequence_source: Option<(Vec<u8>, LedgerEntry)>,
    fee_bump_inner: Option<TransactionV1Envelope>,
    outer_authorization_hash: Option<[u8; 32]>,
    non_refundable: i64,
    inclusion_bid: i64,
    inclusion_charged: i64,
}

/// Body/settlement facts need no stale payer snapshot or admission authority.
/// In a ledger set the native preapply phase has already consumed those proofs.
struct BodyAdmission {
    tx: Transaction,
    data: SorobanTransactionData,
    operation_source: AccountId,
    key: Vec<u8>,
    fee_bump_inner: Option<TransactionV1Envelope>,
    non_refundable: i64,
    inclusion_bid: i64,
    inclusion_charged: i64,
}

impl From<Admission> for BodyAdmission {
    fn from(admission: Admission) -> Self {
        Self {
            tx: admission.tx,
            data: admission.data,
            operation_source: admission.operation_source,
            key: admission.key,
            fee_bump_inner: admission.fee_bump_inner,
            non_refundable: admission.non_refundable,
            inclusion_bid: admission.inclusion_bid,
            inclusion_charged: admission.inclusion_charged,
        }
    }
}

struct SettlementOutcome {
    result: TransactionResultResult,
    meta: Value,
    blobs: Vec<Vec<u8>>,
    success: bool,
}

struct BodyContext {
    account_phases: Vec<signer_cleanup::Phase>,
    signer_cleanup: bool,
    operation_context: Option<Option<Vec<u8>>>,
    seed: Option<[u8; 32]>,
}

enum Checked {
    Accepted(Admission),
    Rejected(TransactionResultResult),
}

/// Shared native byte predicate. The canonical validator owns the rejection
/// phase/result; checking this predicate never grants application.
pub(super) fn oversized_upload(world: &World, operation: &Operation) -> R<bool> {
    let OperationBody::InvokeHostFunction(invoke) = &operation.body else {
        return Ok(false);
    };
    if let HostFunction::UploadContractWasm(wasm) = &invoke.host_function {
        for setting in configuration_settings(world)? {
            if let ConfigSettingEntry::ContractMaxSizeBytes(limit) = setting {
                if wasm.len() > limit as usize {
                    return Ok(true);
                }
            }
        }
    }
    Ok(false)
}

/// Accepted execution must never reach an oversized upload. Supported captured
/// inputs receive Core's canonical rejection before this defensive guard.
fn supported_admission(world: &World, operation: &Operation) -> R<()> {
    if oversized_upload(world, operation)? {
        return Err("UNSUPPORTED_TRANSACTION: oversized upload escaped native admission".into());
    }
    Ok(())
}

// Core's InvokeHostFunctionOpFrame::doCheckValidForSoroban validates the
// CREATE_CONTRACT asset preimage with isAssetValid before host application.
// P28/P29 use the same ASCII/length/padding rule. The upstream host's private
// SAC validator repeats it during initialization; invoking that validator here
// would execute/meter a host operation during admission. Keep only this small
// admission predicate local; deployment, asset state and metering stay upstream.
pub(super) fn valid_sac_asset(asset: &Asset) -> bool {
    let (code, minimum): (&[u8], usize) = match asset {
        Asset::Native => return true,
        Asset::CreditAlphanum4(asset) => (&asset.asset_code.0, 1),
        Asset::CreditAlphanum12(asset) => (&asset.asset_code.0, 5),
    };
    let length = code
        .iter()
        .position(|byte| *byte == 0)
        .unwrap_or(code.len());
    length >= minimum
        && code[..length].iter().all(u8::is_ascii_alphanumeric)
        && code[length..].iter().all(|byte| *byte == 0)
}

// Pinned Core TransactionFrame::footprintKeyIsValid: valid non-native asset,
// and a holder distinct from its issuer. Pool-share keys are valid from P18;
// both supported profiles are later. This admits keys only: SAC authorization,
// balances, limits and trustline state changes still execute in the real host.
fn valid_trustline_key(line: &LedgerKeyTrustLine) -> bool {
    match &line.asset {
        TrustLineAsset::Native => false,
        TrustLineAsset::CreditAlphanum4(asset) => {
            line.account_id != asset.issuer
                && valid_sac_asset(&Asset::CreditAlphanum4(asset.clone()))
        }
        TrustLineAsset::CreditAlphanum12(asset) => {
            line.account_id != asset.issuer
                && valid_sac_asset(&Asset::CreditAlphanum12(asset.clone()))
        }
        TrustLineAsset::PoolShare(_) => true,
    }
}

pub(super) fn malformed_operation(
    operation: &Operation,
    data: &SorobanTransactionData,
    maximum_ttl: u32,
) -> Option<OperationResult> {
    let footprint = &data.resources.footprint;
    let result = match &operation.body {
        OperationBody::InvokeHostFunction(InvokeHostFunctionOp {
            host_function: HostFunction::CreateContract(args),
            ..
        }) if matches!(&args.contract_id_preimage, ContractIdPreimage::Asset(asset) if !valid_sac_asset(asset)) =>
        {
            // Pinned Core rejects this check without assigning the operation
            // result. Preserve its default success arm (zero hash) inside the
            // outer TxFailed result; this is never an accepted transaction.
            // V2 has no corresponding Core pre-check and reaches the host.
            OperationResultTr::InvokeHostFunction(InvokeHostFunctionResult::Success(Hash([0; 32])))
        }
        OperationBody::RestoreFootprint(_)
            if !footprint.read_only.is_empty()
                || footprint.read_write.iter().any(|key| !persistent_key(key)) =>
        {
            OperationResultTr::RestoreFootprint(RestoreFootprintResult::Malformed)
        }
        OperationBody::ExtendFootprintTtl(op)
            if !footprint.read_write.is_empty()
                || footprint.read_only.iter().any(|key| !soroban_key(key))
                || op.extend_to >= maximum_ttl =>
        {
            OperationResultTr::ExtendFootprintTtl(ExtendFootprintTtlResult::Malformed)
        }
        _ => return None,
    };
    Some(OperationResult::OpInner(result))
}

fn check(
    world: &World,
    envelope: TransactionV1Envelope,
    size: u32,
    local_time: Option<u64>,
    validation_ledger: u32,
) -> R<Checked> {
    let tx = &envelope.tx;
    let reject = |code| Ok(Checked::Rejected(code));
    if let Some(code) = preconditions::shape(&tx.cond) {
        return reject(code);
    }
    let TransactionExt::V1(data) = &tx.ext else {
        return reject(TransactionResultResult::TxSorobanInvalid);
    };
    let cfg = network_config(world)?;
    if !valid_resources(world, &tx, data, &cfg, size)? {
        return reject(TransactionResultResult::TxSorobanInvalid);
    }
    let resources = fee_resources(&tx.operations[0], data, size, 0);
    let (non_refundable, _) = compute_transaction_resource_fee(&resources, &cfg.fee_configuration);
    if data.resource_fee < non_refundable {
        return reject(TransactionResultResult::TxSorobanInvalid);
    }
    let enforced_time = if world.config.enforce_timeout {
        Some(local_time.ok_or("missing local transaction clock")?)
    } else {
        None
    };
    if let Some(code) = preconditions::bounds(&tx.cond, validation_ledger, enforced_time) {
        return reject(code);
    }
    let inclusion = inclusion_quote(world, &tx, data)?;
    let inclusion_bid = inclusion.bid;
    if inclusion_bid < inclusion.required {
        return reject(TransactionResultResult::TxInsufficientFee);
    }
    let source = source_account(tx);
    let ledger_key = LedgerKey::Account(LedgerKeyAccount {
        account_id: source.clone(),
    });
    let key = xdr(&ledger_key)?;
    let Some((entry, _)) = world.entries.get(&key) else {
        return reject(TransactionResultResult::TxNoAccount);
    };
    let original_entry: LedgerEntry = read(entry)?;
    if network::transaction_blocked(world, &envelope)? {
        return reject(TransactionResultResult::TxFrozenKeyAccessed);
    }
    let account = authorization::supported_account(&original_entry)?;
    if let Some(code) = preconditions::sequence(
        &tx.cond,
        account.seq_num.0,
        tx.seq_num.0,
        world.config.sequence,
    )? {
        return reject(code);
    }
    if let Some(code) = preconditions::account_age(
        &tx.cond,
        account,
        validation_ledger,
        decimal_u64(&world.config.timestamp)?,
    ) {
        return reject(code);
    }
    let available_balance =
        accounting::available_balance(&original_entry, info(&world.config)?.base_reserve)?;
    if let Some(code) = authorization::check(world, &envelope, account, Some(available_balance))? {
        return reject(code);
    }
    // Core rejects current envelope/operation authorization before an operation
    // capability check. Keep the upload guard for authorized/bypassed inputs;
    // it must not hide a canonical auth failure or publish any fee/state effect.
    supported_admission(world, &tx.operations[0])?;
    if let Some(result) = malformed_operation(&tx.operations[0], data, cfg.max_entry_ttl) {
        return reject(TransactionResultResult::TxFailed(
            vec![result]
                .try_into()
                .map_err(|_| "operation result capacity")?,
        ));
    }
    let operation_source = effective_operation_source(tx);
    Ok(Checked::Accepted(Admission {
        data: data.clone(),
        tx: envelope.tx,
        operation_source,
        key,
        original_entry,
        sequence_source: None,
        fee_bump_inner: None,
        outer_authorization_hash: None,
        non_refundable,
        inclusion_bid,
        inclusion_charged: inclusion.charged,
    }))
}

fn result_blob(out: &mut Vec<Vec<u8>>, code: TransactionResultResult, charged: i64) -> R<usize> {
    Ok(push(
        out,
        xdr(&TransactionResult {
            fee_charged: charged,
            result: code,
            ext: TransactionResultExt::V0,
        })?,
    ))
}

fn rejection(
    world: &World,
    operation: &str,
    code: TransactionResultResult,
    apply: bool,
) -> R<Reply> {
    let mut blobs = vec![];
    let result = result_blob(&mut blobs, code, 0)?;
    let mut meta = json!({"ok":true,"accepted":false,"operation":operation,"envelopeAuth":world.config.envelope_auth,
        "transactionResult":result,"diagnostics":[],"configurationFingerprint":configuration_fingerprint(world)?});
    if apply {
        meta["phase"] = json!("rejected");
        meta["success"] = json!(false);
        for field in [
            "auth",
            "events",
            "changes",
            "effects",
            "txChangesBefore",
            "txChangesAfter",
        ] {
            meta[field] = json!([]);
        }
        meta["sequence"] = json!(world.config.sequence);
    }
    Ok((meta, blobs))
}

#[cfg(test)]
pub(super) fn validate(world: &mut World, bytes: &[u8], local_time: Option<u64>) -> R<Reply> {
    validate_context(world, bytes, local_time, "direct")
}

/// A request selects a named phase, never an arbitrary ledger or authority flag.
/// Admission/collection use the next logical ledger; direct validation/application
/// use the current world context. No phase reserves fees or grants future validity.
pub(super) fn validate_context(
    world: &mut World,
    bytes: &[u8],
    local_time: Option<u64>,
    context: &str,
) -> R<Reply> {
    let validation_ledger = match context {
        "direct" => world.config.sequence,
        "admission" | "collection" => world
            .config
            .sequence
            .checked_add(1)
            .ok_or("validation ledger overflow")?,
        _ => return Err("invalid Soroban validation context".into()),
    };
    if let TransactionEnvelope::TxFeeBump(wrapper) = read(bytes)? {
        return fee_bump::validate(world, &wrapper, local_time, context);
    }
    if let Some(reply) = shape::rejection(world, bytes, local_time, context, false)? {
        return Ok(reply);
    }
    let envelope = parse_envelope(bytes)?;
    let operation = operation_name(&envelope.tx.operations[0])?;
    let collectable = context == "collection"
        && transaction_set::collectable(envelope.tx.seq_num.0, world.config.sequence)?;
    let quote = match &envelope.tx.ext {
        TransactionExt::V1(data) if (0..=(1i64 << 50)).contains(&data.resource_fee) => {
            data.resource_fee + i64::from(world.config.base_fee)
        }
        _ => 0,
    };
    match check(
        world,
        envelope,
        bytes.len() as u32,
        local_time,
        validation_ledger,
    )? {
        Checked::Accepted(_) => {
            let mut meta = json!({"ok":true,"accepted":true,"operation":operation,"diagnostics":[],"envelopeAuth":world.config.envelope_auth,
                "configurationFingerprint":configuration_fingerprint(world)?});
            if context == "collection" {
                meta["collectable"] = json!(collectable);
            }
            Ok((meta, vec![]))
        }
        Checked::Rejected(code) => {
            let (mut meta, blobs) = rejection(world, operation, code, false)?;
            // An ingress quote is not an application debit. The public rejected
            // transaction result remains explicitly uncharged.
            meta["admissionFeeQuote"] = json!(quote.to_string());
            Ok((meta, blobs))
        }
    }
}

/// Quote the ordinary transaction's separate inclusion bid without reserving
/// funds or treating the resource allowance as inclusion fee.
fn inclusion_quote(
    world: &World,
    tx: &Transaction,
    data: &SorobanTransactionData,
) -> R<transaction_fees::Inclusion> {
    transaction_fees::inclusion(
        tx.fee,
        data.resource_fee,
        world.config.base_fee,
        tx.operations.len(),
    )
}

fn account_change(
    blobs: &mut Vec<Vec<u8>>,
    key: &[u8],
    before: &LedgerEntry,
    after: &LedgerEntry,
) -> R<Value> {
    // Serialization can fail for inconsistent private inputs. Do not leave a
    // partially appended metadata record in that case.
    let before = xdr(before)?;
    let after = xdr(after)?;
    Ok(
        json!({"key":push(blobs,key.to_vec()),"before":push(blobs,before),"after":push(blobs,after)}),
    )
}

struct PayerRefund {
    transition: Option<(LedgerEntry, LedgerEntry)>,
    amount: i64,
}

impl PayerRefund {
    /// The recorded amount and account transition come from the same prepared
    /// refund. A refused refund produces no account-change metadata.
    fn changes(&self, blobs: &mut Vec<Vec<u8>>, key: &[u8]) -> R<Value> {
        if self.amount == 0 {
            return Ok(json!([]));
        }
        match &self.transition {
            Some((before, after)) => {
                account_change(blobs, key, before, after).map(|change| json!([change]))
            }
            None => Ok(json!([])),
        }
    }
}

fn supported_account_extension(account: &AccountEntry) -> bool {
    match &account.ext {
        AccountEntryExt::V0 => true,
        AccountEntryExt::V1(v1) => {
            // Fee affordability uses the shared native available_balance,
            // including selling liabilities. Preserve captured nonnegative
            // liability fields rather than rebuilding a zero extension.
            v1.liabilities.buying >= 0
                && v1.liabilities.selling >= 0
                && match &v1.ext {
                    AccountEntryExtensionV1Ext::V0 => true,
                    AccountEntryExtensionV1Ext::V2(v2) => {
                        // Shared native signer removal updates both the owner
                        // and the actual captured sponsor atomically. Historical
                        // replay supplies exact external contexts in proof v2.
                        v2.signer_sponsoring_i_ds.len() == account.signers.len()
                    }
                }
        }
    }
}

pub(super) fn charged_account(
    entry: &LedgerEntry,
    balance_delta: i64,
    sequence: Option<(i64, u64)>,
    ledger: u32,
) -> R<LedgerEntry> {
    let mut entry = entry.clone();
    let LedgerEntryData::Account(account) = &mut entry.data else {
        return Err("invalid fee source".into());
    };
    account.balance = account
        .balance
        .checked_add(balance_delta)
        .filter(|b| *b >= 0)
        .ok_or("fee source balance overflow")?;
    if let Some((sequence, timestamp)) = sequence {
        account.seq_num = SequenceNumber(sequence);
        // Adapted from Stellar Core TransactionUtils.cpp at a9d72b0:
        // prepareAccountEntryExtensionV1/V2/V3 and
        // maybeUpdateAccountOnLedgerSeqUpdate. Copyright Stellar Development
        // Foundation and contributors; Apache-2.0. Both profiles are >= 19.
        // Promote only missing extension layers. Existing liabilities, reserve
        // counters and signer sponsorship belong to the native account state.
        let v3 = accounts::prepare_v3(account)?;
        v3.seq_ledger = ledger;
        v3.seq_time = TimePoint(timestamp);
    }
    entry.last_modified_ledger_seq = ledger;
    Ok(entry)
}

/// Core refundSorobanFee uses receive-capacity checks, not fee-debit rules.
/// A full account keeps the already-applied operation and the unrefunded fee.
/// Malformed internal state still fails closed before candidate publication.
fn refunded_account(
    entry: &LedgerEntry,
    requested: i64,
    base_reserve: u32,
    ledger: u32,
) -> R<(LedgerEntry, i64)> {
    if !matches!(entry.data, LedgerEntryData::Account(_)) {
        return Err("invalid fee source".into());
    }
    if requested < 0 {
        return Err("negative fee refund".into());
    }
    let mut after = entry.clone();
    if !accounting::add_balance(&mut after, requested, base_reserve)? {
        return Ok((after, 0));
    }
    if requested != 0 {
        after.last_modified_ledger_seq = ledger;
    }
    Ok((after, requested))
}

/// Resolve and validate the post-operation payer before preparing any refund.
/// No candidate state is mutated until every load/capacity check has succeeded.
fn refund_payer(world: &World, key: &[u8], requested: i64) -> R<PayerRefund> {
    if requested < 0 {
        return Err("negative fee refund".into());
    }
    // Core refundSorobanFee leaves a merged/absent payer absent. The body and
    // the full reserved fee survive; no synthetic account or refund is created.
    let Some((bytes, _)) = world.entries.get(key) else {
        return Ok(PayerRefund {
            transition: None,
            amount: 0,
        });
    };
    let before: LedgerEntry = read(bytes)?;
    let (after, refund) = refunded_account(
        &before,
        requested,
        world.config.base_reserve,
        world.config.sequence,
    )?;
    Ok(PayerRefund {
        transition: (refund != 0).then_some((before, after)),
        amount: refund,
    })
}

fn insufficient_refund(operation: &Operation) -> OperationResult {
    OperationResult::OpInner(match operation.body {
        OperationBody::InvokeHostFunction(_) => OperationResultTr::InvokeHostFunction(
            InvokeHostFunctionResult::InsufficientRefundableFee,
        ),
        OperationBody::RestoreFootprint(_) => {
            OperationResultTr::RestoreFootprint(RestoreFootprintResult::InsufficientRefundableFee)
        }
        OperationBody::ExtendFootprintTtl(_) => OperationResultTr::ExtendFootprintTtl(
            ExtendFootprintTtlResult::InsufficientRefundableFee,
        ),
        _ => unreachable!("validated operation kind"),
    })
}

#[cfg(test)]
mod refund_operation_guard_tests {
    use super::*;

    #[test]
    #[should_panic(expected = "validated operation kind")]
    fn resource_private_refund_result_rejects_non_soroban_internal_operation() {
        // The public parser rejects this before admission. Keep the private
        // invariant observable if a future internal caller violates it.
        insufficient_refund(&Operation {
            source_account: None,
            body: OperationBody::Inflation,
        });
    }
}

pub(super) fn apply(world: &mut World, bytes: &[u8], local_time: Option<u64>) -> R<Reply> {
    if let TransactionEnvelope::TxFeeBump(wrapper) = read(bytes)? {
        return fee_bump::apply(world, &wrapper, local_time);
    }
    if let Some(reply) = shape::rejection(world, bytes, local_time, "direct", true)? {
        return Ok(reply);
    }
    let envelope = parse_envelope(bytes)?;
    apply_envelope(world, envelope, bytes.len() as u32, local_time)
}

fn apply_envelope(
    world: &mut World,
    envelope: TransactionV1Envelope,
    size: u32,
    local_time: Option<u64>,
) -> R<Reply> {
    let operation = operation_name(&envelope.tx.operations[0])?;
    let admission = match check(world, envelope, size, local_time, world.config.sequence)? {
        Checked::Accepted(admission) => admission,
        Checked::Rejected(code) => return rejection(world, operation, code, true),
    };
    apply_admitted(world, admission, size)
}

/// A body result owns its refund entitlement but cannot publish a ledger or
/// refund twice. Its configuration seal permits later account writes within the
/// same close while rejecting a changed ledger, protocol or execution policy.
pub(crate) struct PendingSettlement {
    operation: &'static str,
    inclusion: i64,
    reserved: i64,
    requested_refund: i64,
    refundable_consumed: i64,
    rent: i64,
    account_phases: Vec<signer_cleanup::Phase>,
    signer_cleanup: bool,
    outcome: SettlementOutcome,
    admission: BodyAdmission,
    operation_context: Option<Option<Vec<u8>>>,
    configuration: Value,
    fingerprint: String,
}

fn settlement_configuration(config: &Config) -> R<Value> {
    // Successful host bodies advance the invocation cursor, including bodies
    // after this result in the same close. It is execution state, not a change
    // to the ledger, seed, policies or resource configuration being sealed.
    let mut context = config.clone();
    context.counter = 0;
    serde_json::to_value(context).map_err(json_error)
}

fn apply_admitted(world: &mut World, admission: Admission, size: u32) -> R<Reply> {
    let (mut candidate, pending) = execute_admitted(world, admission, size)?;
    let reply = pending.settle(&mut candidate)?;
    *world = candidate;
    Ok(reply)
}

fn execute_admitted(
    world: &World,
    admission: Admission,
    size: u32,
) -> R<(World, PendingSettlement)> {
    let reserved = admission
        .data
        .resource_fee
        .checked_add(admission.inclusion_charged)
        .ok_or("reserved fee overflow")?;
    let (reserved_world, account_phases, signer_cleanup) =
        signer_cleanup::prepare(world, &admission, reserved)?;
    let operation_source_key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: admission.operation_source.clone(),
    }))?;
    let operation_context =
        (admission.operation_source != source_account(&admission.tx)).then(|| {
            world
                .entries
                .get(&operation_source_key)
                .map(|(entry, _)| entry.clone())
        });
    execute_body(
        &reserved_world,
        admission.into(),
        size,
        BodyContext {
            account_phases,
            signer_cleanup,
            operation_context,
            seed: None,
        },
    )
}

/// Execute on an already reserved/prepared world. Failure rolls back only this
/// body, retaining all fees, preapplications and earlier successful bodies.
fn execute_body(
    world: &World,
    admission: BodyAdmission,
    size: u32,
    context: BodyContext,
) -> R<(World, PendingSettlement)> {
    let operation = operation_name(&admission.tx.operations[0])?;
    let inclusion = admission.inclusion_charged;
    let reserved = admission
        .data
        .resource_fee
        .checked_add(inclusion)
        .ok_or("reserved fee overflow")?;
    let maximum_refundable = admission.data.resource_fee - admission.non_refundable;
    let mut candidate = world.clone();
    let operation_source_key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: admission.operation_source.clone(),
    }))?;
    let mut outcome = if candidate.entries.contains_key(&operation_source_key) {
        execution::apply_operation_with_seed(
            &mut candidate,
            &admission.tx.operations[0],
            &admission.operation_source,
            &admission.data,
            context.seed,
        )?
    } else {
        execution::missing_operation_source(&candidate, operation)?
    };
    let cfg = network_config(world)?;
    let (_, event_fee) = compute_transaction_resource_fee(
        &fee_resources(
            &admission.tx.operations[0],
            &admission.data,
            size,
            outcome.event_bytes,
        ),
        &cfg.fee_configuration,
    );
    let actual_refundable = outcome
        .rent_fee
        .checked_add(event_fee)
        .ok_or("refundable fee overflow")?;
    if outcome.success && actual_refundable > maximum_refundable {
        outcome.success = false;
        outcome.result = insufficient_refund(&admission.tx.operations[0]);
        outcome.meta["error"] = json!("insufficient refundable resource fee");
    }
    let (refundable_consumed, rent) = if outcome.success {
        (actual_refundable, outcome.rent_fee)
    } else {
        candidate = world.clone();
        for field in ["changes", "operationChanges", "effects", "events"] {
            outcome.meta[field] = json!([]);
        }
        outcome
            .meta
            .as_object_mut()
            .ok_or("invalid operation metadata")?
            .remove("value");
        (0, 0)
    };
    let requested_refund = maximum_refundable - refundable_consumed;
    let results = vec![outcome.result]
        .try_into()
        .map_err(|_| "operation result capacity")?;
    let result = if outcome.success {
        TransactionResultResult::TxSuccess(results)
    } else {
        TransactionResultResult::TxFailed(results)
    };
    let pending = PendingSettlement {
        operation,
        inclusion,
        reserved,
        requested_refund,
        refundable_consumed,
        rent,
        account_phases: context.account_phases,
        signer_cleanup: context.signer_cleanup,
        outcome: SettlementOutcome {
            result,
            meta: outcome.meta,
            blobs: outcome.blobs,
            success: outcome.success,
        },
        admission,
        operation_context: context.operation_context,
        configuration: settlement_configuration(&world.config)?,
        fingerprint: configuration_fingerprint(world)?,
    };
    Ok((candidate, pending))
}

struct SettledTransaction {
    reply: Reply,
    result: TransactionResult,
    post_fee_changes: LedgerEntryChanges,
    refunded: i64,
}

impl PendingSettlement {
    /// Consume one result at the post-set boundary. Payer state is loaded now,
    /// so earlier refunds cannot fund bodies and later account writes survive.
    pub(crate) fn settle(self, world: &mut World) -> R<Reply> {
        self.finish(world).map(|settled| settled.reply)
    }

    fn finish(self, world: &mut World) -> R<SettledTransaction> {
        let Self {
            operation,
            inclusion,
            reserved,
            requested_refund,
            refundable_consumed,
            rent,
            account_phases,
            signer_cleanup,
            mut outcome,
            admission,
            operation_context,
            configuration,
            fingerprint,
        } = self;
        if settlement_configuration(&world.config)? != configuration
            || configuration_fingerprint(world)? != fingerprint
        {
            return Err(
                "pending settlement does not match closing ledger/policy/configuration".into(),
            );
        }
        let mut candidate = world.clone();
        let refund_record = refund_payer(&candidate, &admission.key, requested_refund)?;
        let refund = refund_record.amount;
        let charged = reserved - refund;
        if let Some((_, after)) = &refund_record.transition {
            candidate
                .entries
                .insert(admission.key.clone(), (xdr(after)?, None));
        }
        let transaction_result = TransactionResult {
            fee_charged: charged,
            result: outcome.result,
            ext: TransactionResultExt::V0,
        };
        let transaction_result = if let Some(inner) = &admission.fee_bump_inner {
            classic::soroban_fee_bump_result(world, inner, transaction_result)?
        } else {
            transaction_result
        };
        let post_fee_changes = LedgerEntryChanges(match &refund_record.transition {
            Some((before, after)) => vec![
                LedgerEntryChange::State(before.clone()),
                LedgerEntryChange::Updated(after.clone()),
            ]
            .try_into()
            .map_err(|_| "refund metadata capacity")?,
            None => VecM::default(),
        });
        let result = push(&mut outcome.blobs, xdr(&transaction_result)?);
        // Direct-operation metadata has a different fee/result basis. The complete
        // transaction result below is authoritative, including a fee-induced failure.
        for field in ["operationResult", "settlement", "rentFee", "quote"] {
            outcome
                .meta
                .as_object_mut()
                .ok_or("invalid operation metadata")?
                .remove(field);
        }
        outcome.meta["ok"] = json!(true);
        outcome.meta["phase"] = json!("applied");
        outcome.meta["envelopeAuth"] = json!(world.config.envelope_auth);
        outcome.meta["operation"] = json!(operation);
        outcome.meta["success"] = json!(outcome.success);
        outcome.meta["transactionResult"] = json!(result);
        let before_changes = account_phases
            .iter()
            .map(|(key, before, after)| account_change(&mut outcome.blobs, key, before, after))
            .collect::<R<Vec<_>>>()?;
        outcome.meta["txChangesBefore"] = json!(before_changes);
        if signer_cleanup {
            outcome.meta["signerCleanup"] = json!(1);
        }
        outcome.meta["txChangesAfter"] =
            refund_record.changes(&mut outcome.blobs, &admission.key)?;
        if let Some(prestate) = operation_context {
            let prestate = prestate.map(|entry| push(&mut outcome.blobs, entry));
            outcome.meta["operationAuthorizationContext"] =
                json!({"version":1,"prestate":prestate});
        }
        outcome.meta["fees"] = json!({"basis":"declared-resources-actual-envelope",
        "inclusionBid":admission.inclusion_bid.to_string(),"inclusionCharged":inclusion.to_string(),
        "resourceAllowance":admission.data.resource_fee.to_string(),"nonRefundable":admission.non_refundable.to_string(),
        "refundableConsumed":refundable_consumed.to_string(),"rent":rent.to_string(),"refunded":refund.to_string(),"charged":charged.to_string()});
        outcome.meta["configurationFingerprint"] = json!(fingerprint);
        outcome.meta["sequence"] = json!(world.config.sequence);
        // The outer request additionally validates output and full snapshot capacity
        // before publishing this staged world.
        *world = candidate;
        Ok(SettledTransaction {
            reply: (outcome.meta, outcome.blobs),
            result: transaction_result,
            post_fee_changes,
            refunded: refund,
        })
    }
}

#[cfg(test)]
mod tests;
