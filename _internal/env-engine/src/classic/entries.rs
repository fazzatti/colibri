//! Native subentry reserve/sponsorship from Core SponsorshipUtils at a9d72b0.
//! Copyright SDF and contributors, Apache-2.0. Does not expose excluded ops.
use super::*;
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Created {
    Success,
    LowReserve,
    TooManySubentries,
    TooManySponsoring,
}
fn owned(entry: &LedgerEntry, owner: &AccountId) -> R<u32> {
    let expected = match &entry.data {
        LedgerEntryData::Trustline(e) => &e.account_id,
        LedgerEntryData::Offer(e) => &e.seller_id,
        LedgerEntryData::Data(e) => &e.account_id,
        _ => return Err("native subentry required".into()),
    };
    if expected != owner {
        return Err("subentry owner mismatch".into());
    }
    Ok(accounting::entry_units(&entry.data)?.0)
}
fn store(world: &mut World, mut entry: LedgerEntry) -> R<()> {
    entry.last_modified_ledger_seq = world.config.sequence;
    world
        .entries
        .insert(xdr(&entry.to_key())?, (xdr(&entry)?, None));
    Ok(())
}
pub(super) fn create(
    world: &mut World,
    entry: &LedgerEntry,
    owner: &AccountId,
    sponsor: Option<&AccountId>,
) -> R<Created> {
    let units = owned(entry, owner)?;
    let key = xdr(&entry.to_key())?;
    if world.entries.contains_key(&key) {
        return Err("subentry already exists".into());
    }
    if matches!(&entry.ext,LedgerEntryExt::V1(v1) if v1.sponsoring_id.0.is_some()) {
        return Err("sponsoring sponsored entry".into());
    }
    let mut candidate = world.clone();
    let mut owner_entry = load_account(&candidate, owner)?;
    if accounting::too_many_subentries(account(&owner_entry)?, units) {
        return Ok(Created::TooManySubentries);
    }
    let reserve = i64::from(info(&world.config)?.base_reserve) * i64::from(units);
    let mut entry = entry.clone();
    if let Some(sponsor) = sponsor {
        if sponsor == owner {
            return Err("invalid self-sponsored subentry".into());
        }
        let mut sponsoring = load_account(&candidate, sponsor)?;
        if accounting::available_balance(&sponsoring, info(&world.config)?.base_reserve)? < reserve
        {
            return Ok(Created::LowReserve);
        }
        if accounting::too_many_sponsoring(account(&sponsoring)?, units) {
            return Ok(Created::TooManySponsoring);
        }
        let sponsored = accounts::prepare_v2(account_mut(&mut owner_entry)?)?;
        sponsored.num_sponsored = sponsored
            .num_sponsored
            .checked_add(units)
            .ok_or("unexpected sponsored subentry count")?;
        let sponsoring_v2 = accounts::prepare_v2(account_mut(&mut sponsoring)?)?;
        sponsoring_v2.num_sponsoring = sponsoring_v2
            .num_sponsoring
            .checked_add(units)
            .ok_or("sponsoring subentry overflow")?;
        entry.ext = LedgerEntryExt::V1(LedgerEntryExtensionV1 {
            sponsoring_id: SponsorshipDescriptor(Some(sponsor.clone())),
            ext: LedgerEntryExtensionV1Ext::V0,
        });
        store(&mut candidate, sponsoring)?;
    } else if accounting::available_balance(&owner_entry, info(&world.config)?.base_reserve)?
        < reserve
    {
        return Ok(Created::LowReserve);
    }
    let owner_native = account_mut(&mut owner_entry)?;
    owner_native.num_sub_entries = owner_native
        .num_sub_entries
        .checked_add(units)
        .ok_or("subentry count overflow")?;
    store(&mut candidate, owner_entry)?;
    store(&mut candidate, entry)?;
    *world = candidate;
    Ok(Created::Success)
}
pub(super) fn remove(world: &mut World, entry: &LedgerEntry, owner: &AccountId) -> R<()> {
    let units = owned(entry, owner)?;
    let key = xdr(&entry.to_key())?;
    if world.entries.get(&key) != Some(&(xdr(entry)?, None)) {
        return Err("missing or stale native subentry".into());
    }
    let mut candidate = world.clone();
    let mut owner_entry = load_account(&candidate, owner)?;
    if account(&owner_entry)?.num_sub_entries < units {
        return Err("invalid account state".into());
    }
    if let LedgerEntryExt::V1(ext) = &entry.ext {
        if let Some(sponsor) = &ext.sponsoring_id.0 {
            if sponsor == owner {
                return Err("invalid self-sponsored subentry".into());
            }
            let mut sponsoring = load_account(&candidate, sponsor)?;
            if accounting::sponsorship(account(&sponsoring)?).0 < units {
                return Err("invalid sponsoring account state".into());
            }
            if accounting::sponsorship(account(&owner_entry)?).1 < units {
                return Err("invalid sponsored account state".into());
            }
            accounts::prepare_v2(account_mut(&mut sponsoring)?)?.num_sponsoring -= units;
            accounts::prepare_v2(account_mut(&mut owner_entry)?)?.num_sponsored -= units;
            store(&mut candidate, sponsoring)?;
        }
    }
    account_mut(&mut owner_entry)?.num_sub_entries -= units;
    store(&mut candidate, owner_entry)?;
    candidate.entries.remove(&key);
    *world = candidate;
    Ok(())
}
