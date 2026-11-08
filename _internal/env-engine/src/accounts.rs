// Copyright 2014 Stellar Development Foundation and contributors.
// Portions adapted under Apache-2.0 from pinned Stellar Core a9d72b0:
// transactions/CreateAccountOpFrame.cpp, TransactionUtils.cpp and
// invariant/LedgerEntryIsValid.cpp.
//! Native account initialization shared by fixtures and forthcoming Classic ops.
//! Synthetic fixture funding does not execute CreateAccount or charge fees.
use super::*;

pub(super) fn from_muxed(source: &MuxedAccount) -> AccountId {
    AccountId(PublicKey::PublicKeyTypeEd25519(match source {
        MuxedAccount::Ed25519(key) => key.clone(),
        MuxedAccount::MuxedEd25519(muxed) => muxed.ed25519.clone(),
    }))
}

pub(super) fn prepare_v1(account: &mut AccountEntry) -> &mut AccountEntryExtensionV1 {
    if matches!(account.ext, AccountEntryExt::V0) {
        account.ext = AccountEntryExt::V1(AccountEntryExtensionV1 {
            liabilities: Liabilities {
                buying: 0,
                selling: 0,
            },
            ext: AccountEntryExtensionV1Ext::V0,
        });
    }
    let AccountEntryExt::V1(v1) = &mut account.ext else {
        unreachable!()
    };
    v1
}

pub(super) fn prepare_v2(account: &mut AccountEntry) -> R<&mut AccountEntryExtensionV2> {
    let signers = account.signers.len();
    let v1 = prepare_v1(account);
    if matches!(v1.ext, AccountEntryExtensionV1Ext::V0) {
        v1.ext = AccountEntryExtensionV1Ext::V2(AccountEntryExtensionV2 {
            num_sponsored: 0,
            num_sponsoring: 0,
            signer_sponsoring_i_ds: vec![SponsorshipDescriptor(None); signers]
                .try_into()
                .map_err(|_| "account signer sponsorship capacity")?,
            ext: AccountEntryExtensionV2Ext::V0,
        });
    }
    let AccountEntryExtensionV1Ext::V2(v2) = &mut v1.ext else {
        unreachable!()
    };
    Ok(v2)
}

pub(super) fn prepare_v3(account: &mut AccountEntry) -> R<&mut AccountEntryExtensionV3> {
    let v2 = prepare_v2(account)?;
    if matches!(v2.ext, AccountEntryExtensionV2Ext::V0) {
        v2.ext = AccountEntryExtensionV2Ext::V3(AccountEntryExtensionV3 {
            ext: ExtensionPoint::V0,
            seq_ledger: 0,
            seq_time: TimePoint(0),
        });
    }
    let AccountEntryExtensionV2Ext::V3(v3) = &mut v2.ext else {
        unreachable!()
    };
    Ok(v3)
}

pub(super) fn starting_sequence(ledger: u32) -> R<i64> {
    if ledger > i32::MAX as u32 {
        return Err("overflowed getStartingSequenceNumber".into());
    }
    Ok(i64::from(ledger) << 32)
}

/// Exact unsponsored Core CreateAccount initial fields. Funding/reserve and
/// sponsorship transitions belong to the surrounding operation, not this ctor.
pub(super) fn initialize(
    id: AccountId,
    balance: i64,
    ledger: u32,
    sequence_override: Option<i64>,
) -> R<LedgerEntry> {
    if balance < 0 {
        return Err("negative account balance".into());
    }
    let canonical_sequence = starting_sequence(ledger)?;
    let sequence = match sequence_override {
        Some(sequence) if sequence >= 0 => sequence,
        Some(_) => return Err("negative account sequence".into()),
        None => canonical_sequence,
    };
    Ok(LedgerEntry {
        last_modified_ledger_seq: ledger,
        data: LedgerEntryData::Account(AccountEntry {
            account_id: id,
            balance,
            seq_num: SequenceNumber(sequence),
            num_sub_entries: 0,
            inflation_dest: None,
            flags: 0,
            home_domain: Default::default(),
            thresholds: Thresholds([1, 0, 0, 0]),
            signers: Default::default(),
            ext: AccountEntryExt::V0,
        }),
        ext: LedgerEntryExt::V0,
    })
}

pub(super) fn fixture(
    world: &mut World,
    req: &Value,
    blobs: &[Vec<u8>],
) -> R<(Value, Vec<Vec<u8>>)> {
    let signing = signing_state(req, blobs)?;
    let public: [u8; 32] = blob(blobs, 0)?
        .try_into()
        .map_err(|_| "public key must be 32 bytes")?;
    let id = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256(public)));
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: id.clone(),
    }))?;
    let balance = i64::try_from(decimal_u64(
        req["balance"]
            .as_str()
            .ok_or("balance must be decimal string")?,
    )?)
    .map_err(|_| "balance overflow")?;
    let sequence = req
        .get("sequence")
        .map(|value| {
            i64::try_from(decimal_u64(
                value.as_str().ok_or("sequence must be decimal string")?,
            )?)
            .map_err(|_| "account sequence overflow".to_string())
        })
        .transpose()?;
    let mode = match req.get("onExists") {
        None => "reject",
        Some(value) => value.as_str().ok_or("onExists must be reject or replace")?,
    };
    if !["reject", "replace"].contains(&mode) {
        return Err("onExists must be reject or replace".into());
    }
    let entry = if let Some((existing, _)) = world.entries.get(&key) {
        if mode != "replace" {
            return Err(
                "account fixture already exists; select onExists: replace explicitly".into(),
            );
        }
        let mut entry: LedgerEntry = read(existing)?;
        let LedgerEntryData::Account(account) = &mut entry.data else {
            return Err("invalid account fixture entry".into());
        };
        if account.account_id != id {
            return Err("account fixture key mismatch".into());
        }
        // Replacement is an explicit fixture edit, not account re-creation.
        // Preserve flags, signers, extensions, sponsorship and sequence context.
        account.balance = balance;
        if let Some(sequence) = sequence {
            account.seq_num = SequenceNumber(sequence);
        }
        entry.last_modified_ledger_seq = world.config.sequence;
        entry
    } else {
        initialize(id, balance, world.config.sequence, sequence)?
    };
    // The outer binary request already clones/commits atomically and checks
    // snapshot capacity. Keep its ordinary fixture setup O(log N), including
    // direct native bulk setup. Only explicit multi-account signing edits need
    // the additional local transaction below.
    if signing.is_none() {
        let value = xdr(&entry)?;
        world.entries.insert(key.clone(), (value.clone(), None));
        return Ok((json!({"ok":true,"key":0,"entry":1}), vec![key, value]));
    }
    let mut candidate = world.clone();
    candidate.entries.insert(key.clone(), (xdr(&entry)?, None));
    if let Some(signing) = signing {
        apply_signing(&mut candidate, &key, signing)?;
    }
    check_snapshot_capacity(&candidate)?;
    let value = candidate
        .entries
        .get(&key)
        .ok_or("missing fixture account")?
        .0
        .clone();
    *world = candidate;
    Ok((json!({"ok":true,"key":0,"entry":1}), vec![key, value]))
}

/// New fixture values use current construction bounds; captured imports are untouched.
struct SigningState {
    thresholds: Thresholds,
    signers: Vec<Signer>,
}

fn signing_state(req: &Value, blobs: &[Vec<u8>]) -> R<Option<SigningState>> {
    let Some(state) = req.get("signing") else {
        if blobs.len() != 1 {
            return Err("account fixture requires one public key".into());
        }
        return Ok(None);
    };
    let object = state.as_object().ok_or("invalid signing fixture state")?;
    let fields = ["masterWeight", "low", "medium", "high", "signers"];
    if object.len() != fields.len() || object.keys().any(|key| !fields.contains(&key.as_str())) {
        return Err("invalid signing fixture fields".into());
    }
    let byte = |name: &str| -> R<u8> {
        u8::try_from(
            state[name]
                .as_u64()
                .ok_or("signing value must be an unsigned byte")?,
        )
        .map_err(|_| "signing value exceeds 255".into())
    };
    let thresholds = Thresholds([
        byte("masterWeight")?,
        byte("low")?,
        byte("medium")?,
        byte("high")?,
    ]);
    let values = state["signers"]
        .as_array()
        .ok_or("fixture signers must be an array")?;
    if values.len() > 20 || blobs.len() != values.len() + 1 {
        return Err("invalid fixture signer count or key blobs".into());
    }
    let public: [u8; 32] = blob(blobs, 0)?
        .try_into()
        .map_err(|_| "public key must be 32 bytes")?;
    let master = SignerKey::Ed25519(Uint256(public));
    let mut signers = Vec::new();
    for (index, value) in values.iter().enumerate() {
        let object = value.as_object().ok_or("invalid fixture signer")?;
        if object.len() != 2
            || object
                .keys()
                .any(|key| !["key", "weight"].contains(&key.as_str()))
            || value["key"].as_u64() != Some((index + 1) as u64)
        {
            return Err("invalid fixture signer key reference".into());
        }
        let weight = value["weight"]
            .as_u64()
            .filter(|w| (1..=255).contains(w))
            .ok_or("fixture signer weight must be 1 through 255")?;
        let key: SignerKey = read(blob(blobs, index + 1)?)?;
        if key == master
            || matches!(&key, SignerKey::Ed25519SignedPayload(p) if p.payload.is_empty())
        {
            return Err("invalid self or empty-payload fixture signer".into());
        }
        signers.push(Signer {
            key,
            weight: weight as u32,
        });
    }
    signers.sort_by(|left, right| left.key.cmp(&right.key));
    if signers.windows(2).any(|pair| pair[0].key == pair[1].key) {
        return Err("duplicate fixture signer key".into());
    }
    Ok(Some(SigningState {
        thresholds,
        signers,
    }))
}

fn apply_signing(world: &mut World, key: &[u8], signing: SigningState) -> R<()> {
    let mut entry: LedgerEntry = read(
        &world
            .entries
            .get(key)
            .ok_or("signing fixture account does not exist")?
            .0,
    )?;
    let LedgerEntryData::Account(account) = &mut entry.data else {
        return Err("signing fixture requires account entry".into());
    };
    if account.num_sub_entries < account.signers.len() as u32 {
        return Err("inconsistent existing fixture signer state".into());
    }
    validate_captured_signers(account)?;
    let identity = account.account_id.clone();
    let removed: Vec<_> = account
        .signers
        .iter()
        .filter(|old| !signing.signers.iter().any(|new| new.key == old.key))
        .map(|old| old.key.clone())
        .collect();
    for signer in removed {
        // The same native transition handles one-time cleanup and fixture revocation.
        classic::signers::remove(world, &identity, &signer)?;
    }
    entry = read(
        &world
            .entries
            .get(key)
            .ok_or("missing fixture account after cleanup")?
            .0,
    )?;
    let LedgerEntryData::Account(account) = &mut entry.data else {
        unreachable!()
    };
    let old = account.signers.to_vec();
    let added = signing
        .signers
        .iter()
        .filter(|new| !old.iter().any(|old| old.key == new.key))
        .count() as u32;
    account.num_sub_entries = account
        .num_sub_entries
        .checked_add(added)
        .filter(|value| *value <= i32::MAX as u32)
        .ok_or("fixture subentry overflow")?;
    if let AccountEntryExt::V1(v1) = &mut account.ext {
        if let AccountEntryExtensionV1Ext::V2(v2) = &mut v1.ext {
            if account
                .num_sub_entries
                .checked_add(v2.num_sponsoring)
                .is_none()
            {
                return Err("fixture sponsorship counter overflow".into());
            }
            let ids: Vec<_> = signing
                .signers
                .iter()
                .map(|new| {
                    old.iter()
                        .position(|old| old.key == new.key)
                        .map(|index| v2.signer_sponsoring_i_ds[index].clone())
                        .unwrap_or(SponsorshipDescriptor(None))
                })
                .collect();
            v2.signer_sponsoring_i_ds = ids.try_into().map_err(|_| "fixture sponsor capacity")?;
        }
    }
    account.signers = signing
        .signers
        .try_into()
        .map_err(|_| "fixture signer capacity")?;
    account.thresholds = signing.thresholds;
    entry.last_modified_ledger_seq = world.config.sequence;
    world.entries.insert(key.to_vec(), (xdr(&entry)?, None));
    Ok(())
}

/// Synthetic signing edit with shared sponsor cleanup and atomic publication.
pub(super) fn configure_signing(
    world: &mut World,
    req: &Value,
    blobs: &[Vec<u8>],
) -> R<(Value, Vec<Vec<u8>>)> {
    let signing = signing_state(req, blobs)?.ok_or("signing fixture state is required")?;
    let public: [u8; 32] = blob(blobs, 0)?
        .try_into()
        .map_err(|_| "public key must be 32 bytes")?;
    let key = xdr(&LedgerKey::Account(LedgerKeyAccount {
        account_id: AccountId(PublicKey::PublicKeyTypeEd25519(Uint256(public))),
    }))?;
    let mut candidate = world.clone();
    apply_signing(&mut candidate, &key, signing)?;
    check_snapshot_capacity(&candidate)?;
    *world = candidate;
    Ok((json!({"ok":true}), vec![]))
}

#[cfg(test)]
mod tests;

/// Intrinsic account-shape rules from Core a9d72b0 LedgerEntryIsValid.cpp.
/// Preserve captured historical zero/u32 weights; SignatureChecker clamps them.
/// Cross-ledger reserve/sponsor existence is deliberately not inferred here.
pub(super) fn validate_captured_signers(account: &AccountEntry) -> R<()> {
    if account
        .signers
        .windows(2)
        .any(|pair| pair[0].key >= pair[1].key)
    {
        return Err("account signers must be unique and strictly increasing".into());
    }
    if let AccountEntryExt::V1(v1) = &account.ext {
        if let AccountEntryExtensionV1Ext::V2(v2) = &v1.ext {
            if v2.signer_sponsoring_i_ds.len() != account.signers.len() {
                return Err("bad signer sponsorships".into());
            }
        }
    }
    Ok(())
}

/// Captured ledger fixture import preserves native state and grants no key.
pub(super) fn import_entry(
    world: &mut World,
    req: &Value,
    blobs: &[Vec<u8>],
) -> R<(Value, Vec<Vec<u8>>)> {
    if blobs.len() != 1 {
        return Err("account import requires exactly one native ledger entry".into());
    }
    let entry: LedgerEntry = read(blob(blobs, 0)?)?;
    let LedgerEntryData::Account(native) = &entry.data else {
        return Err("account import requires an account ledger entry".into());
    };
    if native.balance < 0
        || native.seq_num.0 < 0
        || entry.last_modified_ledger_seq > world.config.sequence
    {
        return Err("invalid captured account balance, sequence or modification ledger".into());
    }
    let key = entry.to_key();
    validate_entry(&key, &entry, None)?;
    let encoded_key = xdr(&key)?;
    let mode = req
        .get("onExists")
        .and_then(Value::as_str)
        .unwrap_or("reject");
    if !["reject", "replace"].contains(&mode) || req.get("onExists").is_some_and(|v| !v.is_string())
    {
        return Err("onExists must be reject or replace".into());
    }
    if world.entries.contains_key(&encoded_key) && mode != "replace" {
        return Err("account import already exists; select onExists: replace explicitly".into());
    }
    let value = xdr(&entry)?;
    let mut candidate = world.clone();
    candidate
        .entries
        .insert(encoded_key.clone(), (value.clone(), None));
    check_snapshot_capacity(&candidate)?;
    *world = candidate;
    Ok((
        json!({"ok":true,"key":0,"entry":1}),
        vec![encoded_key, value],
    ))
}
