//! Signer lifecycle adapted from SetOptionsOpFrame and SponsorshipUtils at
//! Core a9d72b0. Copyright Stellar Development Foundation and contributors;
//! Apache-2.0. Shared with matching one-time signer cleanup.
use super::*;

fn store(world: &mut World, mut entry: LedgerEntry) -> R<()> {
    entry.last_modified_ledger_seq = world.config.sequence;
    let key = xdr(&entry.to_key())?;
    world.entries.insert(key, (xdr(&entry)?, None));
    Ok(())
}

/// Remove an actual signer and its sponsorship without recomputing unrelated
/// counters. Caller owns transaction phase and whole-operation atomicity.
pub(crate) fn remove(world: &mut World, identity: &AccountId, key: &SignerKey) -> R<()> {
    let mut candidate = world.clone();
    let mut owner = load_account(&candidate, identity)?;
    let Some(index) = account(&owner)?.signers.iter().position(|s| &s.key == key) else {
        return Ok(());
    };
    let sponsor = match &account(&owner)?.ext {
        AccountEntryExt::V1(v1) => match &v1.ext {
            AccountEntryExtensionV1Ext::V2(v2) => {
                if v2.signer_sponsoring_i_ds.len() != account(&owner)?.signers.len() {
                    return Err("invalid signer sponsorship vector".into());
                }
                v2.signer_sponsoring_i_ds[index].0.clone()
            }
            _ => None,
        },
        _ => None,
    };
    if let Some(sponsor) = sponsor {
        if &sponsor == identity {
            return Err("invalid self-sponsored signer".into());
        }
        let mut sponsoring = load_account(&candidate, &sponsor)?;
        if accounting::sponsorship(account(&sponsoring)?).0 == 0 {
            return Err("invalid sponsoring account state".into());
        }
        if account(&owner)?.num_sub_entries == 0 || accounting::sponsorship(account(&owner)?).1 == 0
        {
            return Err("invalid sponsored account state".into());
        }
        accounts::prepare_v2(account_mut(&mut sponsoring)?)?.num_sponsoring -= 1;
        accounts::prepare_v2(account_mut(&mut owner)?)?.num_sponsored -= 1;
        store(&mut candidate, sponsoring)?;
    }
    let native = account_mut(&mut owner)?;
    native.num_sub_entries = native
        .num_sub_entries
        .checked_sub(1)
        .ok_or("invalid account state")?;
    let mut signers = native.signers.to_vec();
    signers.remove(index);
    native.signers = signers.try_into().map_err(|_| "signer capacity")?;
    if let AccountEntryExt::V1(v1) = &mut native.ext {
        if let AccountEntryExtensionV1Ext::V2(v2) = &mut v1.ext {
            let mut ids = v2.signer_sponsoring_i_ds.to_vec();
            ids.remove(index);
            v2.signer_sponsoring_i_ds =
                ids.try_into().map_err(|_| "signer sponsorship capacity")?;
        }
    }
    store(&mut candidate, owner)?;
    *world = candidate;
    Ok(())
}

/// Positive-weight add/update. Existing signer updates retain their sponsor;
/// new signers use the actual current future-reserve sponsorship context.
pub(super) fn upsert(
    world: &mut World,
    identity: &AccountId,
    signer: &Signer,
    sponsor: Option<&AccountId>,
) -> R<OperationResult> {
    let result = |code| OperationResult::OpInner(OperationResultTr::SetOptions(code));
    let mut candidate = world.clone();
    let mut owner = load_account(&candidate, identity)?;
    let mut signers = account(&owner)?.signers.to_vec();
    let index = match signers.binary_search_by(|s| s.key.cmp(&signer.key)) {
        Ok(index) => {
            signers[index].weight = signer.weight;
            account_mut(&mut owner)?.signers = signers.try_into().map_err(|_| "signer capacity")?;
            store(&mut candidate, owner)?;
            *world = candidate;
            return Ok(result(SetOptionsResult::Success));
        }
        Err(index) => index,
    };
    if signers.len() == 20 {
        return Ok(result(SetOptionsResult::TooManySigners));
    }
    let native = account(&owner)?;
    if accounting::too_many_subentries(native, 1) {
        return Ok(OperationResult::OpTooManySubentries);
    }
    let reserve = info(&world.config)?.base_reserve;
    let mut sponsor_entry = if let Some(sponsor) = sponsor {
        if sponsor == identity {
            return Err("invalid self-sponsored signer".into());
        }
        let entry = load_account(&candidate, sponsor)?;
        if accounting::available_balance(&entry, reserve)? < i64::from(reserve) {
            return Ok(result(SetOptionsResult::LowReserve));
        }
        if accounting::too_many_sponsoring(account(&entry)?, 1) {
            return Ok(OperationResult::OpTooManySponsoring);
        }
        if accounting::sponsorship(native).1 == u32::MAX {
            return Err("unexpected sponsored signer count".into());
        }
        Some(entry)
    } else {
        if accounting::available_balance(&owner, reserve)? < i64::from(reserve) {
            return Ok(result(SetOptionsResult::LowReserve));
        }
        None
    };
    signers.insert(index, signer.clone());
    let native = account_mut(&mut owner)?;
    if let AccountEntryExt::V1(v1) = &mut native.ext {
        if let AccountEntryExtensionV1Ext::V2(v2) = &mut v1.ext {
            if v2.signer_sponsoring_i_ds.len() != signers.len() - 1 {
                return Err("invalid signer sponsorship vector".into());
            }
            let mut ids = v2.signer_sponsoring_i_ds.to_vec();
            ids.insert(index, SponsorshipDescriptor(None));
            v2.signer_sponsoring_i_ds =
                ids.try_into().map_err(|_| "signer sponsorship capacity")?;
        }
    }
    native.signers = signers.try_into().map_err(|_| "signer capacity")?;
    native.num_sub_entries += 1;
    if let Some(entry) = &mut sponsor_entry {
        let v2 = accounts::prepare_v2(native)?;
        v2.num_sponsored += 1;
        let mut ids = v2.signer_sponsoring_i_ds.to_vec();
        ids[index] = SponsorshipDescriptor(sponsor.cloned());
        v2.signer_sponsoring_i_ds = ids.try_into().map_err(|_| "signer sponsorship capacity")?;
        accounts::prepare_v2(account_mut(entry)?)?.num_sponsoring += 1;
    }
    if let Some(entry) = sponsor_entry {
        store(&mut candidate, entry)?;
    }
    store(&mut candidate, owner)?;
    *world = candidate;
    Ok(result(SetOptionsResult::Success))
}
