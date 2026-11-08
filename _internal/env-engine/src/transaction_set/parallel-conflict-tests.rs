use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
struct ReferenceTransaction {
    instructions: u32,
    read: Vec<usize>,
    write: Vec<usize>,
    conflicts: BTreeSet<usize>,
}
#[derive(Deserialize)]
struct Scenario {
    transactions: Vec<ReferenceTransaction>,
}
#[derive(Deserialize)]
struct Reference {
    source: String,
    key: [u8; 16],
    keys: Vec<Vec<u8>>,
    #[serde(rename = "collisionPair")]
    collision_pair: [usize; 2],
    scenarios: Vec<Scenario>,
}
fn transaction(
    instructions: i64,
    read: Vec<LedgerKey>,
    write: Vec<LedgerKey>,
) -> soroban_parallel::Transaction {
    soroban_parallel::Transaction {
        resources: [1, instructions, 10, 0, 0, 0, 0],
        footprint: LedgerFootprint {
            read_only: read.try_into().unwrap(),
            read_write: write.try_into().unwrap(),
        },
    }
}
fn key(id: u8) -> LedgerKey {
    LedgerKey::ContractCode(LedgerKeyContractCode {
        hash: Hash([id; 32]),
    })
}

#[test]
fn original_core_preparation_matches_every_graph_and_conservative_collision() {
    let reference: Reference = serde_json::from_str(include_str!(
        "../../fixtures/parallel-conflict-reference.json"
    ))
    .unwrap();
    assert_eq!(reference.source, "Core-a9d72b0-prepareBuilderTxs-exact");
    assert_eq!(reference.scenarios.len(), 64);
    let keys = reference
        .keys
        .iter()
        .map(|wire| {
            let key = LedgerKey::from_xdr(wire, DEFAULT_XDR_RW_LIMITS).unwrap();
            assert_eq!(key.to_xdr(DEFAULT_XDR_RW_LIMITS).unwrap(), *wire);
            key
        })
        .collect::<Vec<_>>();
    let [a, b] = reference.collision_pair;
    assert_ne!(keys[a], keys[b]);
    assert_eq!(
        ledger_key_hash::ledger_key(&reference.key, &keys[a]).unwrap(),
        ledger_key_hash::ledger_key(&reference.key, &keys[b]).unwrap()
    );
    let mut count = 0;
    for (case, scenario) in reference.scenarios.into_iter().enumerate() {
        let transactions = scenario
            .transactions
            .iter()
            .map(|tx| {
                transaction(
                    i64::from(tx.instructions),
                    tx.read.iter().map(|i| keys[*i].clone()).collect(),
                    tx.write.iter().map(|i| keys[*i].clone()).collect(),
                )
            })
            .collect::<Vec<_>>();
        let prepared = prepare(&transactions, &reference.key).unwrap();
        assert_eq!(prepared.len(), transactions.len());
        count += prepared.len();
        for (id, (actual, expected)) in prepared.iter().zip(&scenario.transactions).enumerate() {
            assert_eq!(actual.id, id);
            assert_eq!(actual.instructions, expected.instructions);
            assert_eq!(
                actual.conflicts, expected.conflicts,
                "Core case {case}, tx {id}"
            );
            assert!(!actual.conflicts.contains(&id));
            for &other in &actual.conflicts {
                assert!(prepared[other].conflicts.contains(&id));
            }
        }
    }
    assert_eq!(count, 1024);
}

#[test]
fn native_footprints_join_transitive_dependencies_without_joining_readers() {
    let seed = [6; 16];
    let txs = [
        transaction(10, vec![], vec![key(1)]),
        transaction(10, vec![key(1)], vec![key(2)]),
        transaction(10, vec![key(2)], vec![]),
    ];
    let prepared = prepare(&txs, &seed).unwrap();
    assert_eq!(prepared[0].conflicts, BTreeSet::from([1]));
    assert_eq!(prepared[1].conflicts, BTreeSet::from([0, 2]));
    assert_eq!(prepared[2].conflicts, BTreeSet::from([1]));
    let mut stage = parallel_packing::Stage::new(2, 30, 3).unwrap();
    for id in [0, 2, 1] {
        assert!(stage.try_add(&prepared[id]).unwrap());
    }
    assert_eq!(stage.transactions(), vec![vec![0, 1, 2]]);
    let read = [
        transaction(1, vec![key(1)], vec![]),
        transaction(1, vec![key(1)], vec![]),
    ];
    assert!(prepare(&read, &seed)
        .unwrap()
        .iter()
        .all(|tx| tx.conflicts.is_empty()));
}

#[test]
fn actual_ordinary_and_wrapped_resource_extraction_preserves_graph_identity() {
    let data = SorobanTransactionData {
        resources: SorobanResources {
            instructions: 7,
            footprint: transaction(0, vec![], vec![key(9)]).footprint,
            ..Default::default()
        },
        resource_fee: 100,
        ..Default::default()
    };
    let inner = TransactionV1Envelope {
        tx: crate::Transaction {
            fee: 1000,
            operations: vec![Operation {
                source_account: None,
                body: OperationBody::ExtendFootprintTtl(ExtendFootprintTtlOp {
                    ext: ExtensionPoint::V0,
                    extend_to: 100,
                }),
            }]
            .try_into()
            .unwrap(),
            ext: TransactionExt::V1(data),
            ..Default::default()
        },
        signatures: VecM::default(),
    };
    let ordinary = TransactionEnvelope::Tx(inner.clone());
    let wrapped = TransactionEnvelope::TxFeeBump(FeeBumpTransactionEnvelope {
        tx: FeeBumpTransaction {
            fee: 2000,
            inner_tx: FeeBumpTransactionInnerTx::Tx(inner),
            ..Default::default()
        },
        signatures: VecM::default(),
    });
    let transactions = [ordinary, wrapped]
        .iter()
        .map(soroban_parallel::Transaction::from_envelope)
        .collect::<R<Vec<_>>>()
        .unwrap();
    let prepared = prepare(&transactions, &[0; 16]).unwrap();
    assert_eq!(prepared[0].instructions, 7);
    assert_eq!(prepared[1].instructions, 7);
    assert_eq!(prepared[0].conflicts, BTreeSet::from([1]));
    assert_eq!(prepared[1].conflicts, BTreeSet::from([0]));
    // This boundary consumes resource data; it does not accept these unsigned
    // frames as authenticated candidates or admit future-sequence duplicates.
}

#[test]
fn invalid_native_resource_width_or_unencodable_key_returns_no_partial_graph() {
    let valid = transaction(1, vec![], vec![key(1)]);
    for instructions in [-1, i64::from(u32::MAX) + 1] {
        let invalid = transaction(instructions, vec![], vec![]);
        assert_eq!(
            prepare(&[valid_for_error(), invalid], &[0; 16])
                .err()
                .unwrap(),
            "parallel conflict input exceeds native instruction width"
        );
    }
    let mut value = ScVal::Void;
    for _ in 0..=DEFAULT_XDR_RW_LIMITS.depth {
        value = ScVal::Vec(Some(ScVec(vec![value].try_into().unwrap())));
    }
    let invalid = transaction(
        1,
        vec![LedgerKey::ContractData(LedgerKeyContractData {
            contract: ScAddress::Contract(ContractId(Hash([0; 32]))),
            key: value,
            durability: ContractDataDurability::Persistent,
        })],
        vec![],
    );
    let error = prepare(&[valid, invalid], &[0; 16]).err().unwrap();
    assert!(error.starts_with("native ledger-key hash XDR encoding failed:"));
    assert!(prepare(&[], &[0; 16]).unwrap().is_empty());
}
fn valid_for_error() -> soroban_parallel::Transaction {
    transaction(1, vec![], vec![key(1)])
}
