//! Native P28/P29 reserve and balance queries shared by ledger application.
//!
//! Adapted from Stellar Core TransactionUtils.cpp and SponsorshipUtils.cpp at
//! a9d72b0cac3a89ebbcf926af449ac73089e0f8f7. Copyright 2014, 2020 Stellar
//! Development Foundation and contributors; licensed under Apache-2.0.
//! These helpers observe supplied native state; they do not certify whole-ledger
//! consistency, reconstruct missing entries, or apply an operation.
use super::*;

pub(super) fn sponsorship(account: &AccountEntry) -> (u32, u32) {
    if let AccountEntryExt::V1(v1) = &account.ext {
        if let AccountEntryExtensionV1Ext::V2(v2) = &v1.ext {
            return (v2.num_sponsoring, v2.num_sponsored);
        }
    }
    (0, 0)
}

/// Core P18+ account limits; an existing partial capture is never recounted.
pub(super) fn too_many_subentries(account: &AccountEntry, units: u32) -> bool {
    u64::from(account.num_sub_entries) + u64::from(units) > 1000
        || u64::from(sponsorship(account).0) + u64::from(account.num_sub_entries) + u64::from(units)
            > u64::from(u32::MAX)
}
pub(super) fn too_many_sponsoring(account: &AccountEntry, units: u32) -> bool {
    u64::from(sponsorship(account).0) + u64::from(account.num_sub_entries) + u64::from(units)
        > u64::from(u32::MAX)
}

pub(super) fn minimum_balance(account: &AccountEntry, base_reserve: u32) -> R<i64> {
    // Both compiled profiles are >=14. Keep signed arithmetic: a sponsored
    // account can have fewer effective units than its ordinary entry count.
    let (sponsoring, sponsored) = sponsorship(account);
    let units =
        2 + i64::from(account.num_sub_entries) + i64::from(sponsoring) - i64::from(sponsored);
    if units < 0 {
        return Err("unexpected account state".into());
    }
    units
        .checked_mul(i64::from(base_reserve))
        .ok_or_else(|| "ACCOUNTING_OVERFLOW: minimum balance".into())
}

/// Buying and selling liabilities in their native signed widths. No extension
/// means zero; unrelated extension fields and partial capture counters survive.
pub(super) fn liabilities(data: &LedgerEntryData) -> R<(i64, i64)> {
    let value = match data {
        LedgerEntryData::Account(account) => match &account.ext {
            AccountEntryExt::V0 => return Ok((0, 0)),
            AccountEntryExt::V1(v1) => &v1.liabilities,
        },
        LedgerEntryData::Trustline(line) => match &line.ext {
            TrustLineEntryExt::V0 => return Ok((0, 0)),
            TrustLineEntryExt::V1(v1) => &v1.liabilities,
        },
        _ => return Err("Unknown LedgerEntry type".into()),
    };
    Ok((value.buying, value.selling))
}

fn maintain_liabilities(line: &TrustLineEntry) -> R<()> {
    // Core checkAuthorization at P10+ accepts either native authorization bit,
    // including AUTHORIZED_TO_MAINTAIN_LIABILITIES. Pool shares are always
    // eligible. This is not permission for an ordinary asset payment.
    if matches!(line.asset, TrustLineAsset::PoolShare(_)) || line.flags & 3 != 0 {
        Ok(())
    } else {
        Err("Invalid authorization".into())
    }
}

pub(super) fn available_balance(entry: &LedgerEntry, base_reserve: u32) -> R<i64> {
    let before_liabilities = match &entry.data {
        LedgerEntryData::Account(account) => account
            .balance
            .checked_sub(minimum_balance(account, base_reserve)?)
            .ok_or("ACCOUNTING_OVERFLOW: available balance")?,
        LedgerEntryData::Trustline(line) => {
            maintain_liabilities(line)?;
            line.balance
        }
        _ => return Err("Unknown LedgerEntry type".into()),
    };
    // An already-underfunded account has a negative available balance. Do not
    // clamp it or impose a blanket post-write reserve assertion.
    before_liabilities
        .checked_sub(liabilities(&entry.data)?.1)
        .ok_or_else(|| "ACCOUNTING_OVERFLOW: available balance".into())
}

pub(super) fn maximum_receive(entry: &LedgerEntry) -> R<i64> {
    let capacity = match &entry.data {
        LedgerEntryData::Account(account) => i64::MAX.checked_sub(account.balance),
        LedgerEntryData::Trustline(line) => {
            maintain_liabilities(line)?;
            line.limit.checked_sub(line.balance)
        }
        _ => return Err("Unknown LedgerEntry type".into()),
    }
    .ok_or("ACCOUNTING_OVERFLOW: receiving capacity")?;
    capacity
        .checked_sub(liabilities(&entry.data)?.0)
        .ok_or_else(|| "ACCOUNTING_OVERFLOW: receiving capacity".into())
}

/// Core util/types.cpp addBalance, with checked bounds and no unsigned casts.
fn balance_after(balance: i64, delta: i64, maximum: i64) -> R<Option<i64>> {
    if balance < 0 || maximum < 0 {
        return Err("invalid native balance or capacity".into());
    }
    if delta == 0 {
        return Ok(Some(balance));
    }
    if delta < -balance || i128::from(maximum) - i128::from(balance) < i128::from(delta) {
        return Ok(None);
    }
    Ok(Some(
        balance
            .checked_add(delta)
            .ok_or("ACCOUNTING_OVERFLOW: balance mutation")?,
    ))
}

/// Operation balance mutation, not fee collection. A credit to an underfunded
/// account can succeed; a debit must preserve minimum reserve and selling
/// liabilities. Return false without mutation for an ordinary capacity refusal.
/// Entry timestamps and transaction phases are owned by the caller.
pub(super) fn add_balance(entry: &mut LedgerEntry, delta: i64, base_reserve: u32) -> R<bool> {
    match &entry.data {
        LedgerEntryData::Account(_) | LedgerEntryData::Trustline(_) => {}
        _ => return Err("Unknown LedgerEntry type".into()),
    }
    // Core's outer helper returns before authorization or liability checks.
    if delta == 0 {
        return Ok(true);
    }
    let (buying, selling) = liabilities(&entry.data)?;
    let (balance, maximum) = match &entry.data {
        LedgerEntryData::Account(account) => (account.balance, i64::MAX),
        LedgerEntryData::Trustline(line) => {
            maintain_liabilities(line)?;
            (line.balance, line.limit)
        }
        _ => unreachable!(),
    };
    let Some(next) = balance_after(balance, delta, maximum)? else {
        return Ok(false);
    };
    match &entry.data {
        LedgerEntryData::Account(account) => {
            let minimum = minimum_balance(account, base_reserve)?;
            if delta < 0
                && next
                    .checked_sub(minimum)
                    .ok_or("ACCOUNTING_OVERFLOW: operation reserve")?
                    < selling
            {
                return Ok(false);
            }
            if next
                > i64::MAX
                    .checked_sub(buying)
                    .ok_or("ACCOUNTING_OVERFLOW: buying liabilities")?
            {
                return Ok(false);
            }
        }
        LedgerEntryData::Trustline(line) => {
            if next < selling
                || next
                    > line
                        .limit
                        .checked_sub(buying)
                        .ok_or("ACCOUNTING_OVERFLOW: buying liabilities")?
            {
                return Ok(false);
            }
        }
        _ => unreachable!(),
    }
    match &mut entry.data {
        LedgerEntryData::Account(account) => account.balance = next,
        LedgerEntryData::Trustline(line) => line.balance = next,
        _ => unreachable!(),
    }
    Ok(true)
}

/// Sponsorship units and whether the entry is an account subentry. Claimable
/// balances charge claimant-dependent sponsorship units but no owner subentry.
/// An excluded standalone operation can still leave relevant native state.
pub(super) fn entry_units(data: &LedgerEntryData) -> R<(u32, bool)> {
    match data {
        LedgerEntryData::Account(_) => Ok((2, false)),
        LedgerEntryData::Trustline(line) => Ok((
            if matches!(line.asset, TrustLineAsset::PoolShare(_)) {
                2
            } else {
                1
            },
            true,
        )),
        LedgerEntryData::Offer(_) | LedgerEntryData::Data(_) => Ok((1, true)),
        LedgerEntryData::ClaimableBalance(balance) => Ok((balance.claimants.len() as u32, false)),
        _ => Err("Invalid LedgerEntry type in SponsorshipUtils".into()),
    }
}

/// Private native query over one actual resident key. This is read-only and
/// retains the complete entry XDR as the witness. It neither validates a full
/// capture nor enables any currently unsupported transaction or signer state.
pub(super) fn packet(world: &World, blobs: &[Vec<u8>]) -> R<(Value, Vec<Vec<u8>>)> {
    if blobs.len() != 1 {
        return Err("reserve_state requires one native ledger key".into());
    }
    let key: LedgerKey = read(&blobs[0])?;
    let base_reserve = info(&world.config)?.base_reserve;
    let Some((encoded, ttl)) = world.entries.get(&blobs[0]) else {
        return Ok((json!({"ok":true,"found":false}), vec![]));
    };
    let entry: LedgerEntry = read(encoded)?;
    validate_entry(&key, &entry, *ttl)?;
    let (units, subentry) = entry_units(&entry.data)?;
    let balances = match &entry.data {
        LedgerEntryData::Account(account) => {
            let (sponsoring, sponsored) = sponsorship(account);
            json!({"minimumBalance":minimum_balance(account,base_reserve)?.to_string(),
                "availableBalance":available_balance(&entry,base_reserve)?.to_string(),
                "maximumReceive":maximum_receive(&entry)?.to_string(),
                "numSponsoring":sponsoring,"numSponsored":sponsored})
        }
        LedgerEntryData::Trustline(_) => json!({
            "availableBalance":available_balance(&entry,base_reserve)?.to_string(),
            "maximumReceive":maximum_receive(&entry)?.to_string()}),
        _ => Value::Null,
    };
    Ok((
        json!({"ok":true,"found":true,"entry":0,"baseReserve":base_reserve.to_string(),
            "reserveUnits":units,"isSubentry":subentry,"balances":balances}),
        vec![encoded.clone()],
    ))
}

#[cfg(test)]
mod tests;
