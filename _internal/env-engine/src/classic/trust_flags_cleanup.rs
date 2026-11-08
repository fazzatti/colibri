//! Revocation cleanup from TransactionUtils/OfferExchange/SponsorshipUtils at
//! Core a9d72b0, P28/P29. Copyright SDF and contributors, Apache-2.0.
//! Caller stages the entire operation, including ordered events, atomically.
use super::*;
use std::collections::BTreeSet;
pub(super) enum Removed {
    Success,
    LowReserve,
    TooManySponsoring,
}
pub(super) struct Outcome {
    pub result: Removed,
    pub events: Vec<ContractEvent>,
    pub touched: BTreeSet<Vec<u8>>,
}
fn store(world: &mut World, mut entry: LedgerEntry) -> R<()> {
    entry.last_modified_ledger_seq = world.config.sequence;
    world
        .entries
        .insert(xdr(&entry.to_key())?, (xdr(&entry)?, None));
    Ok(())
}
fn load(world: &World, key: &[u8]) -> R<LedgerEntry> {
    let (bytes, ttl) = world
        .entries
        .get(key)
        .ok_or("missing native cleanup entry")?;
    let entry = read(bytes)?;
    validate_entry(&read(key)?, &entry, *ttl)?;
    Ok(entry)
}
/// Exact specialization of exchangeV10WithoutPriceErrorThresholds(NORMAL) for
/// getOffer{Buying,Selling}Liabilities' three INT64_MAX limits. In this call,
/// wheatValue<=sheepValue, so wheatStays is always false. The P29 adjusted
/// receive-value expression is capped at MAX*d and gives the same value here.
pub(super) fn offer_liabilities(offer: &OfferEntry) -> R<(i64, i64)> {
    let n = i128::from(offer.price.n);
    let d = i128::from(offer.price.d);
    if n <= 0 || d <= 0 || offer.amount < 0 {
        return Err("invalid native offer price/amount".into());
    }
    let max = i128::from(i64::MAX);
    let value = (i128::from(offer.amount) * n).min(max * d);
    let (selling, buying) = if n > d {
        let selling = value / n;
        (selling, selling * n / d)
    } else {
        let buying = value / d;
        ((buying * d + n - 1) / n, buying)
    };
    Ok((
        buying
            .try_into()
            .map_err(|_| "offer buying liabilities overflow")?,
        selling
            .try_into()
            .map_err(|_| "offer selling liabilities overflow")?,
    ))
}
fn release(
    world: &mut World,
    owner: &AccountId,
    asset: &Asset,
    amount: i64,
    buying: bool,
) -> R<Option<Vec<u8>>> {
    if trust_flags::issuer(asset) == Some(owner) {
        return Ok(None);
    }
    let key = if matches!(asset, Asset::Native) {
        account_key(owner)?
    } else {
        trust_flags::key(owner, asset)?
    };
    let mut entry = load(world, &key)?;
    // add{Buying,Selling}Liabilities returns early on zero delta, but its
    // caller already loaded the account/trustline mutably.
    if amount != 0 {
        let (old_buying, old_selling) = accounting::liabilities(&entry.data)?;
        let old = if buying { old_buying } else { old_selling };
        let maximum = match &entry.data {
            LedgerEntryData::Account(a) => {
                if buying {
                    i64::MAX - a.balance
                } else {
                    a.balance
                        .checked_sub(accounting::minimum_balance(
                            a,
                            info(&world.config)?.base_reserve,
                        )?)
                        .ok_or("liability capacity overflow")?
                }
            }
            LedgerEntryData::Trustline(line) => {
                if line.flags & 3 == 0 {
                    return Err("could not release unauthorized liabilities".into());
                }
                if buying {
                    line.limit
                        .checked_sub(line.balance)
                        .ok_or("liability capacity overflow")?
                } else {
                    line.balance
                }
            }
            _ => return Err("invalid native liability entry".into()),
        };
        let next = old
            .checked_sub(amount)
            .ok_or("liability release overflow")?;
        if next < 0 || maximum < 0 || next > maximum {
            return Err("could not release liabilities".into());
        }
        let liabilities = match &mut entry.data {
            LedgerEntryData::Account(a) => &mut accounts::prepare_v1(a).liabilities,
            LedgerEntryData::Trustline(line) => {
                if matches!(line.ext, TrustLineEntryExt::V0) {
                    line.ext = TrustLineEntryExt::V1(TrustLineEntryV1 {
                        liabilities: Liabilities {
                            buying: 0,
                            selling: 0,
                        },
                        ext: TrustLineEntryV1Ext::V0,
                    });
                }
                let TrustLineEntryExt::V1(v1) = &mut line.ext else {
                    unreachable!()
                };
                &mut v1.liabilities
            }
            _ => unreachable!(),
        };
        if buying {
            liabilities.buying = next;
        } else {
            liabilities.selling = next;
        }
    }
    store(world, entry)?;
    Ok(Some(key))
}
fn offers(
    world: &mut World,
    owner: &AccountId,
    asset: &Asset,
    touched: &mut BTreeSet<Vec<u8>>,
) -> R<()> {
    let mut offers = vec![];
    for (bytes, _) in world.entries.values() {
        let entry: LedgerEntry = read(bytes)?;
        if let LedgerEntryData::Offer(offer) = &entry.data {
            if &offer.seller_id == owner && (&offer.selling == asset || &offer.buying == asset) {
                offers.push(entry);
            }
        }
    }
    for entry in offers {
        let LedgerEntryData::Offer(offer) = &entry.data else {
            unreachable!()
        };
        if offer.buying == offer.selling {
            return Err("buying and selling same asset".into());
        }
        let (buying, selling) = offer_liabilities(offer)?;
        if let Some(key) = release(world, owner, &offer.buying, buying, true)? {
            touched.insert(key);
        }
        if let Some(key) = release(world, owner, &offer.selling, selling, false)? {
            touched.insert(key);
        }
        entries::remove(world, &entry, owner)?;
    }
    Ok(())
}
fn pool_key(id: &PoolId) -> R<Vec<u8>> {
    xdr(&LedgerKey::LiquidityPool(LedgerKeyLiquidityPool {
        liquidity_pool_id: id.clone(),
    }))
}
fn params(pool: &LedgerEntry) -> R<&LiquidityPoolEntryConstantProduct> {
    let LedgerEntryData::LiquidityPool(pool) = &pool.data else {
        return Err("invalid native pool".into());
    };
    let LiquidityPoolEntryBody::LiquidityPoolConstantProduct(cp) = &pool.body;
    Ok(cp)
}
fn withdrawal(balance: i64, total: i64, reserve: i64) -> R<i64> {
    if balance < 0 || total <= 0 || reserve < 0 || balance > total {
        return Err("Invalid amountPoolShares".into());
    }
    (i128::from(balance) * i128::from(reserve) / i128::from(total))
        .try_into()
        .map_err(|_| "pool withdrawal overflow".into())
}
fn claim(
    world: &mut World,
    owner: &AccountId,
    backer: &AccountId,
    pool: &PoolId,
    asset: &Asset,
    amount: i64,
    context: &trust_flags::Context<'_>,
    events: &mut Vec<ContractEvent>,
) -> R<Removed> {
    if amount == 0 {
        return Ok(Removed::Success);
    }
    let network = world
        .config
        .network
        .as_slice()
        .try_into()
        .map_err(|_| "network ID length")?;
    if trust_flags::issuer(asset) == Some(owner) {
        events.push(metadata::asset_burn(
            network,
            asset,
            ScAddress::LiquidityPool(pool.clone()),
            amount,
        )?);
        return Ok(Removed::Success);
    }
    let balance_id = ClaimableBalanceId::ClaimableBalanceIdTypeV0(Hash(
        Sha256::digest(xdr(&HashIdPreimage::PoolRevokeOpId(
            HashIdPreimageRevokeId {
                source_account: context.source.clone(),
                seq_num: context.sequence.clone(),
                op_num: context.index,
                liquidity_pool_id: pool.clone(),
                asset: asset.clone(),
            },
        ))?)
        .into(),
    ));
    let mut cb = ClaimableBalanceEntry {
        balance_id: balance_id.clone(),
        asset: asset.clone(),
        amount,
        claimants: vec![Claimant::ClaimantTypeV0(ClaimantV0 {
            destination: owner.clone(),
            predicate: ClaimPredicate::Unconditional,
        })]
        .try_into()
        .map_err(|_| "claimant capacity")?,
        ext: ClaimableBalanceEntryExt::V0,
    };
    if !matches!(asset, Asset::Native) {
        let line = load(world, &trust_flags::key(owner, asset)?)?;
        let LedgerEntryData::Trustline(line) = &line.data else {
            return Err("invalid native asset trustline".into());
        };
        if line.flags & 4 != 0 {
            cb.ext = ClaimableBalanceEntryExt::V1(ClaimableBalanceEntryExtensionV1 {
                ext: ClaimableBalanceEntryExtensionV1Ext::V0,
                flags: 1,
            });
        }
    }
    let sponsor = context.sponsors.get(backer).unwrap_or(backer);
    let mut sponsoring = load_account(world, sponsor)?;
    if context.sponsors.contains_key(backer) {
        let reserve = info(&world.config)?.base_reserve;
        if accounting::available_balance(&sponsoring, reserve)? < i64::from(reserve) {
            return Ok(Removed::LowReserve);
        }
        if accounting::too_many_sponsoring(account(&sponsoring)?, 1) {
            return Ok(Removed::TooManySponsoring);
        }
    } else if accounting::sponsorship(account(&sponsoring)?).0 == u32::MAX {
        // The native non-sandwich path reuses the released pool reserve even
        // after an upgrade underfunded its backer. It checks this count only.
        return Err("no numSponsoring available for revoke".into());
    }
    accounts::prepare_v2(account_mut(&mut sponsoring)?)?.num_sponsoring += 1;
    store(world, sponsoring)?;
    let entry = LedgerEntry {
        data: LedgerEntryData::ClaimableBalance(cb),
        last_modified_ledger_seq: world.config.sequence,
        ext: LedgerEntryExt::V1(LedgerEntryExtensionV1 {
            ext: LedgerEntryExtensionV1Ext::V0,
            sponsoring_id: SponsorshipDescriptor(Some(sponsor.clone())),
        }),
    };
    if world.entries.contains_key(&xdr(&entry.to_key())?) {
        return Err("revoke claimable balance already exists".into());
    }
    store(world, entry)?;
    events.push(metadata::asset_transfer(
        network,
        asset,
        ScAddress::LiquidityPool(pool.clone()),
        ScAddress::ClaimableBalance(balance_id),
        amount,
    )?);
    Ok(Removed::Success)
}
pub(super) fn apply(
    world: &mut World,
    owner: &AccountId,
    asset: &Asset,
    context: &trust_flags::Context<'_>,
) -> R<Outcome> {
    let mut touched = BTreeSet::new();
    let mut events = vec![];
    offers(world, owner, asset, &mut touched)?;
    // Core sorts LedgerKeys because unordered traversal can change reserve
    // feasibility. Sort the native keys, not textual pool IDs or insertion order.
    let mut pool_keys = BTreeMap::new();
    for (bytes, _) in world.entries.values() {
        let entry: LedgerEntry = read(bytes)?;
        let LedgerEntryData::Trustline(line) = &entry.data else {
            continue;
        };
        if &line.account_id != owner {
            continue;
        }
        if let TrustLineAsset::PoolShare(id) = &line.asset {
            let pool = load(world, &pool_key(id)?)?;
            let cp = params(&pool)?;
            if &cp.params.asset_a == asset || &cp.params.asset_b == asset {
                pool_keys.insert(entry.to_key(), id.clone());
            }
        }
    }
    for (key, id) in pool_keys {
        let line = load(world, &xdr(&key)?)?;
        let LedgerEntryData::Trustline(native_line) = &line.data else {
            unreachable!()
        };
        let balance = native_line.balance;
        let backer = match &line.ext {
            LedgerEntryExt::V1(v1) => v1.sponsoring_id.0.as_ref().unwrap_or(owner),
            _ => owner,
        }
        .clone();
        entries::remove(world, &line, owner)?;
        let mut pool = load(world, &pool_key(&id)?)?;
        let cp = params(&pool)?.clone();
        if balance != 0 {
            let amount_a = withdrawal(balance, cp.total_pool_shares, cp.reserve_a)?;
            let amount_b = withdrawal(balance, cp.total_pool_shares, cp.reserve_b)?;
            for (asset, amount) in [
                (&cp.params.asset_a, amount_a),
                (&cp.params.asset_b, amount_b),
            ] {
                let result = claim(
                    world,
                    owner,
                    &backer,
                    &id,
                    asset,
                    amount,
                    context,
                    &mut events,
                )?;
                if !matches!(result, Removed::Success) {
                    return Ok(Outcome {
                        result,
                        events: vec![],
                        touched,
                    });
                }
            }
            let LedgerEntryData::LiquidityPool(p) = &mut pool.data else {
                unreachable!()
            };
            let LiquidityPoolEntryBody::LiquidityPoolConstantProduct(native) = &mut p.body;
            native.total_pool_shares -= balance;
            native.reserve_a -= amount_a;
            native.reserve_b -= amount_b;
            store(world, pool)?;
        }
        // This shared helper decrements both underlying use counts and the
        // pool's trustline reference count, erasing only its final reference.
        if change_trust::pool(
            world,
            owner,
            &LiquidityPoolParameters::LiquidityPoolConstantProduct(cp.params),
            -1,
        )?
        .is_some()
        {
            return Err("unexpected pool revocation dependency result".into());
        }
    }
    Ok(Outcome {
        result: Removed::Success,
        events,
        touched,
    })
}
