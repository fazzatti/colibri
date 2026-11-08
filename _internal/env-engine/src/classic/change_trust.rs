//! P28/P29 ChangeTrust, including pool-share dependencies, adapted from Core
//! ChangeTrustOpFrame and TransactionUtils at a9d72b0. Copyright SDF and
//! contributors, Apache-2.0. Transaction caller owns auth/fee/sequence/metadata.
use super::*;
fn issuer(asset: &Asset) -> Option<&AccountId> {
    match asset {
        Asset::Native => None,
        Asset::CreditAlphanum4(a) => Some(&a.issuer),
        Asset::CreditAlphanum12(a) => Some(&a.issuer),
    }
}
fn credit(asset: &ChangeTrustAsset) -> Option<Asset> {
    match asset {
        ChangeTrustAsset::CreditAlphanum4(a) => Some(Asset::CreditAlphanum4(a.clone())),
        ChangeTrustAsset::CreditAlphanum12(a) => Some(Asset::CreditAlphanum12(a.clone())),
        _ => None,
    }
}
pub(super) fn validity(source: &AccountId, op: &ChangeTrustOp) -> Option<ChangeTrustResult> {
    let valid = match &op.line {
        ChangeTrustAsset::Native => false,
        ChangeTrustAsset::PoolShare(LiquidityPoolParameters::LiquidityPoolConstantProduct(p)) => {
            transactions::valid_sac_asset(&p.asset_a)
                && transactions::valid_sac_asset(&p.asset_b)
                && p.asset_a < p.asset_b
                && p.fee == 30
        }
        _ => credit(&op.line).is_some_and(|asset| {
            transactions::valid_sac_asset(&asset) && issuer(&asset) != Some(source)
        }),
    };
    if op.limit < 0 || !valid {
        Some(ChangeTrustResult::Malformed)
    } else {
        None
    }
}
pub(super) fn asset(line: &ChangeTrustAsset) -> R<TrustLineAsset> {
    Ok(match line {
        ChangeTrustAsset::Native => TrustLineAsset::Native,
        ChangeTrustAsset::CreditAlphanum4(a) => TrustLineAsset::CreditAlphanum4(a.clone()),
        ChangeTrustAsset::CreditAlphanum12(a) => TrustLineAsset::CreditAlphanum12(a.clone()),
        ChangeTrustAsset::PoolShare(p) => {
            TrustLineAsset::PoolShare(PoolId(Hash(Sha256::digest(xdr(p)?).into())))
        }
    })
}
pub(super) fn key(owner: &AccountId, line: &ChangeTrustAsset) -> R<Vec<u8>> {
    xdr(&LedgerKey::Trustline(LedgerKeyTrustLine {
        account_id: owner.clone(),
        asset: asset(line)?,
    }))
}
fn line_mut(entry: &mut LedgerEntry) -> R<&mut TrustLineEntry> {
    let LedgerEntryData::Trustline(line) = &mut entry.data else {
        return Err("invalid native trustline".into());
    };
    Ok(line)
}
fn prepare_v2(line: &mut TrustLineEntry) -> &mut TrustLineEntryExtensionV2 {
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
    if matches!(v1.ext, TrustLineEntryV1Ext::V0) {
        v1.ext = TrustLineEntryV1Ext::V2(TrustLineEntryExtensionV2 {
            liquidity_pool_use_count: 0,
            ext: TrustLineEntryExtensionV2Ext::V0,
        });
    }
    let TrustLineEntryV1Ext::V2(v2) = &mut v1.ext else {
        unreachable!()
    };
    v2
}
fn count(line: &TrustLineEntry) -> Option<i32> {
    match &line.ext {
        TrustLineEntryExt::V1(v1) => match &v1.ext {
            TrustLineEntryV1Ext::V2(v2) => Some(v2.liquidity_pool_use_count),
            _ => None,
        },
        _ => None,
    }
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
        .map(|(value, ttl)| {
            let entry = read(value)?;
            validate_entry(&read(key)?, &entry, *ttl)?;
            Ok(entry)
        })
        .transpose()
}
fn underlying(
    world: &mut World,
    owner: &AccountId,
    asset: &Asset,
    delta: i32,
) -> R<Option<ChangeTrustResult>> {
    if matches!(asset, Asset::Native) || issuer(asset) == Some(owner) {
        return Ok(None);
    }
    let line = match asset {
        Asset::CreditAlphanum4(a) => ChangeTrustAsset::CreditAlphanum4(a.clone()),
        Asset::CreditAlphanum12(a) => ChangeTrustAsset::CreditAlphanum12(a.clone()),
        _ => unreachable!(),
    };
    let Some(mut entry) = load(world, &key(owner, &line)?)? else {
        return if delta > 0 {
            Ok(Some(ChangeTrustResult::TrustLineMissing))
        } else {
            Err("asset trustline is missing".into())
        };
    };
    let native = line_mut(&mut entry)?;
    if delta > 0 {
        if native.flags & 3 == 0 {
            return Ok(Some(ChangeTrustResult::NotAuthMaintainLiabilities));
        }
        let v2 = prepare_v2(native);
        v2.liquidity_pool_use_count = v2
            .liquidity_pool_use_count
            .checked_add(1)
            .ok_or("liquidityPoolUseCount is INT32_MAX")?;
    } else {
        let old = count(native).ok_or("missing native trustline v2")?;
        if old <= 0 {
            return Err("liquidityPoolUseCount is negative".into());
        }
        prepare_v2(native).liquidity_pool_use_count = old - 1;
    }
    store(world, entry)?;
    Ok(None)
}
pub(super) fn pool(
    world: &mut World,
    owner: &AccountId,
    params: &LiquidityPoolParameters,
    delta: i32,
) -> R<Option<ChangeTrustResult>> {
    let LiquidityPoolParameters::LiquidityPoolConstantProduct(p) = params;
    for asset in [&p.asset_a, &p.asset_b] {
        if let Some(code) = underlying(world, owner, asset, delta)? {
            return Ok(Some(code));
        }
    }
    let TrustLineAsset::PoolShare(id) = asset(&ChangeTrustAsset::PoolShare(params.clone()))? else {
        unreachable!()
    };
    let key = xdr(&LedgerKey::LiquidityPool(LedgerKeyLiquidityPool {
        liquidity_pool_id: id.clone(),
    }))?;
    if let Some(mut entry) = load(world, &key)? {
        let LedgerEntryData::LiquidityPool(entry_pool) = &mut entry.data else {
            return Err("invalid liquidity pool entry".into());
        };
        let LiquidityPoolEntryBody::LiquidityPoolConstantProduct(native) = &mut entry_pool.body;
        native.pool_shares_trust_line_count = native
            .pool_shares_trust_line_count
            .checked_add(i64::from(delta))
            .ok_or("poolSharesTrustLineCount overflow")?;
        if native.pool_shares_trust_line_count < 0 {
            return Err("poolSharesTrustLineCount is negative".into());
        }
        if native.pool_shares_trust_line_count == 0 {
            world.entries.remove(&key);
        } else {
            store(world, entry)?;
        }
    } else if delta < 0 {
        return Err("liquidity pool is missing".into());
    } else {
        store(
            world,
            LedgerEntry {
                last_modified_ledger_seq: world.config.sequence,
                ext: LedgerEntryExt::V0,
                data: LedgerEntryData::LiquidityPool(LiquidityPoolEntry {
                    liquidity_pool_id: id,
                    body: LiquidityPoolEntryBody::LiquidityPoolConstantProduct(
                        LiquidityPoolEntryConstantProduct {
                            params: p.clone(),
                            reserve_a: 0,
                            reserve_b: 0,
                            total_pool_shares: 0,
                            pool_shares_trust_line_count: 1,
                        },
                    ),
                }),
            },
        )?;
    }
    Ok(None)
}
pub(super) fn apply(
    world: &mut World,
    owner: &AccountId,
    op: &ChangeTrustOp,
    sponsor: Option<&AccountId>,
) -> R<OperationResult> {
    let result = |code| OperationResult::OpInner(OperationResultTr::ChangeTrust(code));
    if let Some(code) = validity(owner, op) {
        return Ok(result(code));
    }
    load_account(world, owner)?;
    let mut candidate = world.clone();
    let key = key(owner, &op.line)?;
    if let Some(mut entry) = load(&candidate, &key)? {
        let native = line_mut(&mut entry)?;
        let minimum = native
            .balance
            .checked_add(accounting::liabilities(&entry.data)?.0)
            .ok_or("trustline minimum limit overflow")?;
        if op.limit < minimum {
            return Ok(result(ChangeTrustResult::InvalidLimit));
        }
        if op.limit == 0 {
            let native = line_mut(&mut entry)?;
            if !matches!(native.asset, TrustLineAsset::PoolShare(_))
                && count(native).is_some_and(|v| v != 0)
            {
                return Ok(result(ChangeTrustResult::CannotDelete));
            }
            entries::remove(&mut candidate, &entry, owner)?;
            if let ChangeTrustAsset::PoolShare(params) = &op.line {
                if let Some(code) = pool(&mut candidate, owner, params, -1)? {
                    return Ok(result(code));
                }
            }
        } else {
            if let Some(asset) = credit(&op.line) {
                if load(&candidate, &account_key(issuer(&asset).unwrap())?)?.is_none() {
                    return Ok(result(ChangeTrustResult::NoIssuer));
                }
            }
            line_mut(&mut entry)?.limit = op.limit;
            store(&mut candidate, entry)?;
        }
    } else {
        if op.limit == 0 {
            return Ok(result(ChangeTrustResult::InvalidLimit));
        }
        let mut flags = 0;
        if let Some(asset) = credit(&op.line) {
            let Some(issuer) = load(&candidate, &account_key(issuer(&asset).unwrap())?)? else {
                return Ok(result(ChangeTrustResult::NoIssuer));
            };
            let issuer = account(&issuer)?;
            if issuer.flags & 1 == 0 {
                flags |= 1;
            }
            if issuer.flags & 8 != 0 {
                flags |= 4;
            }
        }
        let entry = LedgerEntry {
            last_modified_ledger_seq: world.config.sequence,
            ext: LedgerEntryExt::V0,
            data: LedgerEntryData::Trustline(TrustLineEntry {
                account_id: owner.clone(),
                asset: asset(&op.line)?,
                balance: 0,
                limit: op.limit,
                flags,
                ext: TrustLineEntryExt::V0,
            }),
        };
        if let ChangeTrustAsset::PoolShare(params) = &op.line {
            if let Some(code) = pool(&mut candidate, owner, params, 1)? {
                return Ok(result(code));
            }
        }
        match entries::create(&mut candidate, &entry, owner, sponsor)? {
            entries::Created::Success => {}
            entries::Created::LowReserve => return Ok(result(ChangeTrustResult::LowReserve)),
            entries::Created::TooManySubentries => return Ok(OperationResult::OpTooManySubentries),
            entries::Created::TooManySponsoring => return Ok(OperationResult::OpTooManySponsoring),
        }
    }
    *world = candidate;
    Ok(result(ChangeTrustResult::Success))
}
