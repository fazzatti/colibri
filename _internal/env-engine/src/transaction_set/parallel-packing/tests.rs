use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
struct Input {
    id: usize,
    instructions: u32,
    conflicts: BTreeSet<usize>,
}
#[derive(Deserialize)]
struct Step {
    accepted: bool,
    clusters: Vec<Vec<usize>>,
}
#[derive(Deserialize)]
struct Vector {
    bins: u32,
    capacity: u64,
    transactions: Vec<Input>,
    steps: Vec<Step>,
}
#[derive(Deserialize)]
struct Reference {
    source: String,
    vectors: Vec<Vector>,
}

#[test]
fn exact_core_stage_admission_merge_repacking_and_rollback_traces() {
    let reference: Reference = serde_json::from_str(include_str!(
        "../../../fixtures/parallel-packing-reference.json"
    ))
    .unwrap();
    assert_eq!(reference.source, "Core-a9d72b0-Stage-exact");
    assert_eq!(reference.vectors.len(), 432);
    let mut accepted = 0;
    let mut deferred = 0;
    for (case, vector) in reference.vectors.into_iter().enumerate() {
        assert_eq!(vector.transactions.len(), vector.steps.len());
        let mut stage =
            Stage::new(vector.bins, vector.capacity, vector.transactions.len()).unwrap();
        assert!(stage.transactions().is_empty());
        for (input, expected) in vector.transactions.into_iter().zip(vector.steps) {
            let result = stage
                .try_add(&Transaction {
                    id: input.id,
                    instructions: input.instructions,
                    conflicts: input.conflicts,
                })
                .unwrap();
            assert_eq!(
                result, expected.accepted,
                "case={case} id={} bins={} capacity={}",
                input.id, vector.bins, vector.capacity
            );
            assert_eq!(
                stage.transactions(),
                expected.clusters,
                "case={case} state after id={} admission={result}",
                input.id
            );
            if result {
                accepted += 1;
            } else {
                deferred += 1;
            }
        }
    }
    assert_eq!((accepted, deferred), (5321, 3535));
}

#[test]
fn invalid_private_identities_and_missing_rollback_cluster_fail_closed() {
    assert!(Stage::new(0, 10, 2).is_err());
    let mut stage = Stage::new(2, 10, 2).unwrap();
    let transaction = Transaction {
        id: 0,
        instructions: 1,
        conflicts: BTreeSet::new(),
    };
    assert!(stage.try_add(&transaction).unwrap());
    let before = stage.transactions();
    assert!(stage.try_add(&transaction).is_err());
    assert!(stage
        .try_add(&Transaction {
            id: 2,
            instructions: 1,
            conflicts: BTreeSet::new()
        })
        .is_err());
    assert!(stage
        .try_add(&Transaction {
            id: 1,
            instructions: 1,
            conflicts: BTreeSet::from([2])
        })
        .is_err());
    assert!(stage.rollback(55, vec![]).is_err());
    assert_eq!(stage.transactions(), before);
}
