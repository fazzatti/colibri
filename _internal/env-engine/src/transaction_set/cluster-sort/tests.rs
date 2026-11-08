use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
struct Vector {
    heap: bool,
    weights: Vec<u64>,
    order: Vec<usize>,
}
#[derive(Deserialize)]
struct Reference {
    policy: String,
    vectors: Vec<Vector>,
}

#[test]
fn pinned_cpp_cluster_permutations_include_equal_weights_and_heap_fallback() {
    let fixture: Reference = serde_json::from_str(include_str!(
        "../../../fixtures/cluster-sort-reference.json"
    ))
    .unwrap();
    assert_eq!(fixture.policy, "libc++-sdk27-nonbranchless");
    assert_eq!(fixture.vectors.len(), 384);
    for vector in fixture.vectors {
        let actual = if vector.heap {
            let mut sorter = Sort {
                weights: &vector.weights,
                order: (0..vector.weights.len()).collect(),
            };
            sorter.introsort(0, vector.weights.len(), 0, true);
            sorter.order
        } else {
            decreasing(&vector.weights)
        };
        assert_eq!(
            actual, vector.order,
            "heap={} weights={:?}",
            vector.heap, vector.weights
        );
        assert!(actual
            .windows(2)
            .all(|pair| vector.weights[pair[0]] >= vector.weights[pair[1]]));
    }
}

#[test]
fn empty_and_single_element_ranges_and_private_sift_guards_preserve_identity() {
    assert_eq!(decreasing(&[]), Vec::<usize>::new());
    assert_eq!(decreasing(&[u64::MAX]), vec![0]);
    let mut sorter = Sort {
        weights: &[8, 7, 6],
        order: vec![0, 1, 2],
    };
    sorter.sift_down(0, 1, 0);
    sorter.sift_down(0, 3, 2);
    assert_eq!(sorter.order, vec![0, 1, 2]);
}

#[test]
fn a_valid_fresh_heap_insertion_can_reach_the_preserved_root_bound() {
    let mut sorter = Sort {
        weights: &[8, 9, 10, 1],
        order: vec![0, 1, 2, 3],
    };
    sorter.sift_up(0, 3, 3);
    assert_eq!(sorter.order, vec![3, 0, 2, 1]);
    assert_eq!(sorter.weights[sorter.order[0]], 1);
    sorter.sift_up(0, 0, 3);
    assert_eq!(sorter.order, vec![3, 0, 2, 1]);
}
