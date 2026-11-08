//! Classic metadata/events adapted from Core LedgerTxn, TransactionMeta and
//! EventManager at a9d72b0; Copyright Stellar Development Foundation and
//! contributors, Apache-2.0. Cross-key metadata order is deterministic here;
//! Core iterates an unordered entry map. Per-key and transaction phases remain
//! distinct, including a mutable load whose final value is unchanged.
use super::*;
use std::collections::BTreeSet;

pub(super) fn changed_keys(before: &World, after: &World) -> BTreeSet<Vec<u8>> {
    before
        .entries
        .keys()
        .chain(after.entries.keys())
        .filter(|key| before.entries.get(*key) != after.entries.get(*key))
        .cloned()
        .collect()
}
pub(super) fn changes(
    before: &World,
    after: &World,
    keys: BTreeSet<Vec<u8>>,
) -> R<LedgerEntryChanges> {
    let mut changes = vec![];
    for key in keys {
        let old = before
            .entries
            .get(&key)
            .map(|v| read::<LedgerEntry>(&v.0))
            .transpose()?;
        let new = after
            .entries
            .get(&key)
            .map(|v| read::<LedgerEntry>(&v.0))
            .transpose()?;
        if let Some(entry) = &old {
            changes.push(LedgerEntryChange::State(entry.clone()));
        }
        match (old, new) {
            (None, Some(entry)) => changes.push(LedgerEntryChange::Created(entry)),
            (Some(_), Some(entry)) => changes.push(LedgerEntryChange::Updated(entry)),
            (Some(_), None) => changes.push(LedgerEntryChange::Removed(read(&key)?)),
            (None, None) => {}
        }
    }
    Ok(LedgerEntryChanges(
        changes
            .try_into()
            .map_err(|_| "Classic metadata capacity")?,
    ))
}
fn symbol(value: &[u8]) -> R<ScVal> {
    Ok(ScVal::Symbol(ScSymbol(
        value
            .to_vec()
            .try_into()
            .map_err(|_| "event symbol capacity")?,
    )))
}
fn string(value: &[u8]) -> R<ScVal> {
    Ok(ScVal::String(ScString(
        value
            .to_vec()
            .try_into()
            .map_err(|_| "event string capacity")?,
    )))
}
fn integer(value: i64) -> ScVal {
    ScVal::I128(Int128Parts {
        hi: if value < 0 { -1 } else { 0 },
        lo: value as u64,
    })
}
fn asset_id(network: [u8; 32], asset: &Asset) -> R<ContractId> {
    Ok(ContractId(Hash(
        Sha256::digest(xdr(&HashIdPreimage::ContractId(
            HashIdPreimageContractId {
                network_id: Hash(network),
                contract_id_preimage: ContractIdPreimage::Asset(asset.clone()),
            },
        ))?)
        .into(),
    )))
}
fn event(network: [u8; 32], topics: Vec<ScVal>, data: ScVal) -> R<ContractEvent> {
    asset_event(network, &Asset::Native, topics, data)
}
fn asset_event(
    network: [u8; 32],
    asset: &Asset,
    topics: Vec<ScVal>,
    data: ScVal,
) -> R<ContractEvent> {
    Ok(ContractEvent {
        ext: ExtensionPoint::V0,
        contract_id: Some(asset_id(network, asset)?),
        type_: ContractEventType::Contract,
        body: ContractEventBody::V0(ContractEventV0 {
            topics: topics
                .try_into()
                .map_err(|_| "Classic event topics capacity")?,
            data,
        }),
    })
}
fn asset_string(asset: &Asset) -> R<ScVal> {
    let (code, issuer) = match asset {
        Asset::Native => return string(b"native"),
        Asset::CreditAlphanum4(a) => (a.asset_code.0.as_slice(), &a.issuer),
        Asset::CreditAlphanum12(a) => (a.asset_code.0.as_slice(), &a.issuer),
    };
    let mut value = code
        .iter()
        .copied()
        .take_while(|b| *b != 0)
        .collect::<Vec<_>>();
    value.push(b':');
    value.extend_from_slice(issuer.to_string().as_bytes());
    string(&value)
}
pub(super) fn set_authorized(
    network: [u8; 32],
    asset: &Asset,
    trustor: &AccountId,
    value: bool,
) -> R<ContractEvent> {
    asset_event(
        network,
        asset,
        vec![
            symbol(b"set_authorized")?,
            ScVal::Address(ScAddress::Account(trustor.clone())),
            asset_string(asset)?,
        ],
        ScVal::Bool(value),
    )
}
pub(super) fn asset_transfer(
    network: [u8; 32],
    asset: &Asset,
    from: ScAddress,
    to: ScAddress,
    amount: i64,
) -> R<ContractEvent> {
    asset_event(
        network,
        asset,
        vec![
            symbol(b"transfer")?,
            ScVal::Address(from),
            ScVal::Address(to),
            asset_string(asset)?,
        ],
        integer(amount),
    )
}
pub(super) fn asset_burn(
    network: [u8; 32],
    asset: &Asset,
    from: ScAddress,
    amount: i64,
) -> R<ContractEvent> {
    asset_event(
        network,
        asset,
        vec![symbol(b"burn")?, ScVal::Address(from), asset_string(asset)?],
        integer(amount),
    )
}
pub(super) fn transfer(
    network: [u8; 32],
    source: &MuxedAccount,
    destination: &AccountId,
    amount: i64,
    memo: &Memo,
) -> R<ContractEvent> {
    let PublicKey::PublicKeyTypeEd25519(key) = &destination.0;
    transfer_muxed(
        network,
        source,
        &MuxedAccount::Ed25519(key.clone()),
        amount,
        memo,
    )
}
pub(super) fn transfer_muxed(
    network: [u8; 32],
    source: &MuxedAccount,
    destination: &MuxedAccount,
    amount: i64,
    memo: &Memo,
) -> R<ContractEvent> {
    let memo = match destination {
        MuxedAccount::MuxedEd25519(account) => Some(ScVal::U64(account.id)),
        MuxedAccount::Ed25519(_) => match memo {
            Memo::None => None,
            Memo::Text(text) => Some(string(text.as_slice())?),
            Memo::Id(id) => Some(ScVal::U64(*id)),
            Memo::Hash(hash) | Memo::Return(hash) => Some(ScVal::Bytes(ScBytes(
                hash.0
                    .to_vec()
                    .try_into()
                    .map_err(|_| "memo bytes capacity")?,
            ))),
        },
    };
    let amount = integer(amount);
    let data = if let Some(memo) = memo {
        ScVal::Map(Some(ScMap(
            vec![
                ScMapEntry {
                    key: symbol(b"amount")?,
                    val: amount,
                },
                ScMapEntry {
                    key: symbol(b"to_muxed_id")?,
                    val: memo,
                },
            ]
            .try_into()
            .map_err(|_| "memo event map capacity")?,
        )))
    } else {
        amount
    };
    event(
        network,
        vec![
            symbol(b"transfer")?,
            ScVal::Address(ScAddress::Account(accounts::from_muxed(source))),
            ScVal::Address(ScAddress::Account(accounts::from_muxed(destination))),
            string(b"native")?,
        ],
        data,
    )
}
pub(crate) fn fee(
    network: [u8; 32],
    source: &AccountId,
    amount: i64,
) -> R<Option<TransactionEvent>> {
    fee_with_builder(network, source, amount, event)
}

fn fee_with_builder(
    network: [u8; 32],
    source: &AccountId,
    amount: i64,
    build_event: impl FnOnce([u8; 32], Vec<ScVal>, ScVal) -> R<ContractEvent>,
) -> R<Option<TransactionEvent>> {
    if amount == 0 {
        return Ok(None);
    }
    Ok(Some(TransactionEvent {
        stage: TransactionEventStage::BeforeAllTxs,
        event: build_event(
            network,
            vec![
                symbol(b"fee")?,
                ScVal::Address(ScAddress::Account(source.clone())),
            ],
            integer(amount),
        )?,
    }))
}

/// Compare all native fields while grouping only distinct ledger keys. Core's
/// unordered cross-key iteration is not a protocol order; each key's complete
/// STATE/UPDATED/CREATED/REMOVED stream stays in its original order.
#[cfg(test)]
pub(super) fn grouped(changes: &LedgerEntryChanges) -> BTreeMap<LedgerKey, Vec<LedgerEntryChange>> {
    let mut result: BTreeMap<_, Vec<_>> = BTreeMap::new();
    for change in changes.0.iter() {
        let key = match change {
            LedgerEntryChange::Removed(key) => key.clone(),
            LedgerEntryChange::Created(entry)
            | LedgerEntryChange::Updated(entry)
            | LedgerEntryChange::State(entry)
            | LedgerEntryChange::Restored(entry) => entry.to_key(),
        };
        result.entry(key).or_default().push(change.clone());
    }
    result
}

#[cfg(test)]
mod fee_tests {
    use super::*;

    #[test]
    fn real_fee_builder_preserves_signed_amounts_and_event_fields() {
        let network = [3; 32];
        let source = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([1; 32])));
        let topics = vec![
            ScVal::Symbol(ScSymbol(b"fee".to_vec().try_into().unwrap())),
            ScVal::Address(ScAddress::Account(source.clone())),
        ];
        for (amount, hi, lo) in [
            (100, 0, 100),
            (-100, -1, u64::MAX - 99),
            (i64::MAX, 0, i64::MAX as u64),
            (i64::MIN, -1, 1_u64 << 63),
        ] {
            let actual = fee(network, &source, amount).unwrap().unwrap();
            assert_eq!(actual.stage, TransactionEventStage::BeforeAllTxs);
            assert_eq!(actual.event.ext, ExtensionPoint::V0);
            assert_eq!(actual.event.type_, ContractEventType::Contract);
            assert_eq!(
                actual.event.contract_id,
                Some(asset_id(network, &Asset::Native).unwrap())
            );
            let ContractEventBody::V0(body) = actual.event.body;
            assert_eq!(body.topics.as_slice(), topics.as_slice());
            assert_eq!(body.data, ScVal::I128(Int128Parts { hi, lo }));
        }
    }

    #[test]
    fn fee_builder_failure_propagates_without_changing_source() {
        let network = [3; 32];
        let source = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([1; 32])));
        let unchanged_source = source.clone();
        let mut calls = 0;
        let actual = fee_with_builder(network, &source, 100, |domain, topics, data| {
            calls += 1;
            assert_eq!(domain, network);
            assert_eq!(
                topics,
                vec![
                    ScVal::Symbol(ScSymbol(b"fee".to_vec().try_into().unwrap())),
                    ScVal::Address(ScAddress::Account(source.clone())),
                ]
            );
            assert_eq!(data, ScVal::I128(Int128Parts { hi: 0, lo: 100 }));
            Err("fee-event-builder-failure".to_string())
        });
        assert_eq!(actual, Err("fee-event-builder-failure".to_string()));
        assert_eq!(calls, 1);
        assert_eq!(source, unchanged_source);
    }

    #[test]
    fn zero_fee_skips_event_construction() {
        let source = AccountId(PublicKey::PublicKeyTypeEd25519(Uint256([1; 32])));
        assert_eq!(
            fee_with_builder([3; 32], &source, 0, |_, _, _| {
                panic!("zero fee must not invoke the event builder")
            }),
            Ok(None)
        );
        assert_eq!(fee([3; 32], &source, 0), Ok(None));
    }
}
