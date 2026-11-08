//! P28/P29 RevokeSponsorshipOpFrame and SponsorshipUtils at Core a9d72b0.
//! Copyright Stellar Development Foundation and contributors, Apache-2.0.
//! Ownership changes do not create/delete entries, signers or subentries.
use super::*;

pub(super) fn key(op: &RevokeSponsorshipOp) -> R<Vec<u8>> {
    match op {
        RevokeSponsorshipOp::LedgerEntry(key) => xdr(key),
        RevokeSponsorshipOp::Signer(signer) => account_key(&signer.account_id),
    }
}
pub(super) fn validity(op: &RevokeSponsorshipOp) -> Option<RevokeSponsorshipResult> {
    let valid = match op {
        // Native Revoke does not apply SetOptions' signer-key validity checks.
        RevokeSponsorshipOp::Signer(_) => true,
        RevokeSponsorshipOp::LedgerEntry(key) => match key {
            LedgerKey::Account(_) | LedgerKey::ClaimableBalance(_) => true,
            LedgerKey::Trustline(line) => match &line.asset {
                TrustLineAsset::Native => false,
                TrustLineAsset::CreditAlphanum4(a) => {
                    line.account_id != a.issuer
                        && transactions::valid_sac_asset(&Asset::CreditAlphanum4(a.clone()))
                }
                TrustLineAsset::CreditAlphanum12(a) => {
                    line.account_id != a.issuer
                        && transactions::valid_sac_asset(&Asset::CreditAlphanum12(a.clone()))
                }
                TrustLineAsset::PoolShare(_) => true,
            },
            LedgerKey::Offer(offer) => offer.offer_id > 0,
            LedgerKey::Data(data) => {
                !data.data_name.is_empty() && data.data_name.iter().all(|b| (32..=126).contains(b))
            }
            _ => false,
        },
    };
    (!valid).then_some(RevokeSponsorshipResult::Malformed)
}
fn store(world: &mut World, mut entry: LedgerEntry) -> R<()> {
    entry.last_modified_ledger_seq = world.config.sequence;
    world
        .entries
        .insert(xdr(&entry.to_key())?, (xdr(&entry)?, None));
    Ok(())
}
fn load(world: &World, key: &[u8]) -> R<Option<LedgerEntry>> {
    world
        .entries
        .get(key)
        .map(|(bytes, ttl)| {
            let entry = read(bytes)?;
            validate_entry(&read(key)?, &entry, *ttl)?;
            Ok(entry)
        })
        .transpose()
}
struct Target {
    // Claimable balances have a reserve sponsor but no beneficiary account.
    owner: Option<AccountId>,
    permission_owner: AccountId,
    old_sponsor: Option<AccountId>,
    units: u32,
    signer_index: Option<usize>,
}
fn target(entry: &LedgerEntry, op: &RevokeSponsorshipOp) -> R<Option<Target>> {
    if let RevokeSponsorshipOp::Signer(signer) = op {
        let native = account(entry)?;
        let Some(index) = native
            .signers
            .iter()
            .position(|s| s.key == signer.signer_key)
        else {
            return Ok(None);
        };
        let old_sponsor = match &native.ext {
            AccountEntryExt::V1(v1) => match &v1.ext {
                AccountEntryExtensionV1Ext::V2(v2) => v2
                    .signer_sponsoring_i_ds
                    .get(index)
                    .ok_or("bad signer sponsorships")?
                    .0
                    .clone(),
                _ => None,
            },
            _ => None,
        };
        return Ok(Some(Target {
            owner: Some(signer.account_id.clone()),
            permission_owner: signer.account_id.clone(),
            old_sponsor,
            units: 1,
            signer_index: Some(index),
        }));
    }
    let old_sponsor = match &entry.ext {
        LedgerEntryExt::V0 => None,
        LedgerEntryExt::V1(v1) => v1.sponsoring_id.0.clone(),
    };
    let owner = match &entry.data {
        LedgerEntryData::Account(a) => Some(a.account_id.clone()),
        LedgerEntryData::Trustline(a) => Some(a.account_id.clone()),
        LedgerEntryData::Offer(a) => Some(a.seller_id.clone()),
        LedgerEntryData::Data(a) => Some(a.account_id.clone()),
        LedgerEntryData::ClaimableBalance(_) => None,
        _ => return Err("Invalid key type".into()),
    };
    let permission_owner = owner
        .clone()
        .or_else(|| old_sponsor.clone())
        .ok_or("claimable balance requires sponsorship")?;
    Ok(Some(Target {
        owner,
        permission_owner,
        old_sponsor,
        units: accounting::entry_units(&entry.data)?.0,
        signer_index: None,
    }))
}
// Reload each role from staged state. An account target is also the beneficiary;
// writing an earlier copy would otherwise erase its updated numSponsored.
fn adjust(world: &mut World, id: &AccountId, sponsoring: i64, sponsored: i64) -> R<()> {
    let mut entry = load_account(world, id)?;
    let v2 = accounts::prepare_v2(account_mut(&mut entry)?)?;
    v2.num_sponsoring = (i64::from(v2.num_sponsoring) + sponsoring)
        .try_into()
        .map_err(|_| "invalid sponsoring account state")?;
    v2.num_sponsored = (i64::from(v2.num_sponsored) + sponsored)
        .try_into()
        .map_err(|_| "invalid sponsored account state")?;
    store(world, entry)
}
pub(super) fn apply(
    world: &mut World,
    source: &AccountId,
    op: &RevokeSponsorshipOp,
    future_sponsor: Option<&AccountId>,
) -> R<OperationResult> {
    let result = |code| OperationResult::OpInner(OperationResultTr::RevokeSponsorship(code));
    if let Some(code) = validity(op) {
        return Ok(result(code));
    }
    let key = key(op)?;
    let Some(entry) = load(world, &key)? else {
        return Ok(result(RevokeSponsorshipResult::DoesNotExist));
    };
    let Some(target) = target(&entry, op)? else {
        return Ok(result(RevokeSponsorshipResult::DoesNotExist));
    };
    if target
        .old_sponsor
        .as_ref()
        .unwrap_or(&target.permission_owner)
        != source
    {
        return Ok(result(RevokeSponsorshipResult::NotSponsor));
    }
    // Context belongs to the effective operation source, not the target owner.
    let new_sponsor = future_sponsor.filter(|id| *id != &target.permission_owner);
    if target.owner.is_none() && new_sponsor.is_none() {
        return Ok(result(RevokeSponsorshipResult::OnlyTransferable));
    }
    let reserve = info(&world.config)?.base_reserve;
    let needed = i64::from(reserve) * i64::from(target.units);
    if let Some(old) = &target.old_sponsor {
        if accounting::sponsorship(account(&load_account(world, old)?)?).0 < target.units {
            return Err("insufficient numSponsoring".into());
        }
        // A transfer intentionally does not load/check the beneficiary account.
        if new_sponsor.is_none() {
            let owner = load_account(world, target.owner.as_ref().ok_or("missing beneficiary")?)?;
            if accounting::sponsorship(account(&owner)?).1 < target.units {
                return Err("insufficient numSponsored".into());
            }
            if accounting::available_balance(&owner, reserve)? < needed {
                return Ok(result(RevokeSponsorshipResult::LowReserve));
            }
        }
    }
    if let Some(new) = new_sponsor {
        let sponsor = load_account(world, new)?;
        if accounting::available_balance(&sponsor, reserve)? < needed {
            return Ok(result(RevokeSponsorshipResult::LowReserve));
        }
        if accounting::too_many_sponsoring(account(&sponsor)?, target.units) {
            return Ok(OperationResult::OpTooManySponsoring);
        }
        if target.old_sponsor.is_none() {
            let owner = load_account(world, target.owner.as_ref().ok_or("missing beneficiary")?)?;
            if u64::from(accounting::sponsorship(account(&owner)?).1) + u64::from(target.units)
                > u64::from(u32::MAX)
            {
                return Err("unexpected sponsorship result: too many sponsored".into());
            }
        }
    }
    let mut candidate = world.clone();
    if let Some(old) = &target.old_sponsor {
        adjust(&mut candidate, old, -i64::from(target.units), 0)?;
    }
    if let Some(new) = new_sponsor {
        adjust(&mut candidate, new, i64::from(target.units), 0)?;
    }
    if target.old_sponsor.is_some() != new_sponsor.is_some() {
        let delta = if new_sponsor.is_some() { 1 } else { -1 } * i64::from(target.units);
        adjust(
            &mut candidate,
            target.owner.as_ref().ok_or("missing beneficiary")?,
            0,
            delta,
        )?;
    }
    let mut entry = load(&candidate, &key)?.ok_or("missing sponsorship target")?;
    // No-op success keeps native extension versions intact, but Core's mutable
    // target load still produces a last-modified update and operation metadata.
    if target.old_sponsor.is_some() || new_sponsor.is_some() {
        if let Some(index) = target.signer_index {
            let v2 = accounts::prepare_v2(account_mut(&mut entry)?)?;
            let mut ids = v2.signer_sponsoring_i_ds.to_vec();
            *ids.get_mut(index).ok_or("bad signer sponsorships")? =
                SponsorshipDescriptor(new_sponsor.cloned());
            v2.signer_sponsoring_i_ds =
                ids.try_into().map_err(|_| "signer sponsorship capacity")?;
        } else {
            entry.ext = LedgerEntryExt::V1(LedgerEntryExtensionV1 {
                ext: LedgerEntryExtensionV1Ext::V0,
                sponsoring_id: SponsorshipDescriptor(new_sponsor.cloned()),
            });
        }
    }
    store(&mut candidate, entry)?;
    *world = candidate;
    Ok(result(RevokeSponsorshipResult::Success))
}
