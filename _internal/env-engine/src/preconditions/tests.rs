use super::*;
fn v2(value: PreconditionsV2) -> Preconditions {
    Preconditions::V2(value)
}
fn time(min: u64, max: u64) -> TimeBounds {
    TimeBounds {
        min_time: TimePoint(min),
        max_time: TimePoint(max),
    }
}
fn account(sequence_time: u64, sequence_ledger: u32) -> AccountEntry {
    let mut native = AccountEntry::default();
    let v3 = accounts::prepare_v3(&mut native).unwrap();
    v3.seq_time = TimePoint(sequence_time);
    v3.seq_ledger = sequence_ledger;
    native
}
#[test]
fn extra_signer_shape_rejects_duplicates_for_every_key_and_empty_payload_but_preserves_distinct_keys(
) {
    let keys = [
        SignerKey::Ed25519(Uint256([1; 32])),
        SignerKey::PreAuthTx(Uint256([2; 32])),
        SignerKey::HashX(Uint256([3; 32])),
        SignerKey::Ed25519SignedPayload(SignerKeyEd25519SignedPayload {
            ed25519: Uint256([4; 32]),
            payload: vec![5].try_into().unwrap(),
        }),
    ];
    assert!(shape(&Preconditions::None).is_none());
    assert!(shape(&Preconditions::Time(time(0, 0))).is_none());
    for first in &keys {
        for second in &keys {
            let conditions = v2(PreconditionsV2 {
                extra_signers: vec![first.clone(), second.clone()].try_into().unwrap(),
                ..Default::default()
            });
            assert_eq!(
                shape(&conditions),
                (first == second).then_some(TransactionResultResult::TxMalformed)
            );
        }
    }
    let empty = SignerKey::Ed25519SignedPayload(SignerKeyEd25519SignedPayload {
        ed25519: Uint256([4; 32]),
        payload: Default::default(),
    });
    assert_eq!(
        shape(&v2(PreconditionsV2 {
            extra_signers: vec![empty].try_into().unwrap(),
            ..Default::default()
        })),
        Some(TransactionResultResult::TxMalformed)
    );
    let second_payload = SignerKey::Ed25519SignedPayload(SignerKeyEd25519SignedPayload {
        ed25519: Uint256([4; 32]),
        payload: vec![6].try_into().unwrap(),
    });
    assert!(shape(&v2(PreconditionsV2 {
        extra_signers: vec![keys[3].clone(), second_payload].try_into().unwrap(),
        ..Default::default()
    }))
    .is_none());
}
#[test]
fn logical_ledger_bounds_are_minimum_inclusive_maximum_exclusive_and_zero_unbounded() {
    for (min, max, ledger, expected) in [
        (100, 102, 99, Some(TransactionResultResult::TxTooEarly)),
        (100, 102, 100, None),
        (100, 102, 101, None),
        (100, 102, 102, Some(TransactionResultResult::TxTooLate)),
        (0, 0, u32::MAX, None),
        (u32::MAX, 0, u32::MAX, None),
        (
            0,
            u32::MAX,
            u32::MAX,
            Some(TransactionResultResult::TxTooLate),
        ),
        (200, 100, 150, Some(TransactionResultResult::TxTooEarly)),
    ] {
        let conditions = v2(PreconditionsV2 {
            ledger_bounds: Some(LedgerBounds {
                min_ledger: min,
                max_ledger: max,
            }),
            ..Default::default()
        });
        for now in [None, Some(0), Some(u64::MAX)] {
            assert_eq!(bounds(&conditions, ledger, now), expected);
        }
    }
}
#[test]
fn timeout_policy_is_independent_and_native_lower_bound_precedence_spans_time_and_ledger() {
    for conditions in [
        Preconditions::Time(time(100, 200)),
        v2(PreconditionsV2 {
            time_bounds: Some(time(100, 200)),
            ..Default::default()
        }),
    ] {
        assert_eq!(
            bounds(&conditions, 1, Some(99)),
            Some(TransactionResultResult::TxTooEarly)
        );
        assert!(bounds(&conditions, 1, Some(100)).is_none());
        assert!(bounds(&conditions, 1, Some(200)).is_none());
        assert_eq!(
            bounds(&conditions, 1, Some(201)),
            Some(TransactionResultResult::TxTooLate)
        );
        assert!(bounds(&conditions, 1, None).is_none());
    }
    let conditions = v2(PreconditionsV2 {
        time_bounds: Some(time(0, 1)),
        ledger_bounds: Some(LedgerBounds {
            min_ledger: 101,
            max_ledger: 102,
        }),
        ..Default::default()
    });
    assert_eq!(
        bounds(&conditions, 100, Some(1000)),
        Some(TransactionResultResult::TxTooEarly),
        "early ledger precedes expired local timeout"
    );
    assert_eq!(
        bounds(&conditions, 102, None),
        Some(TransactionResultResult::TxTooLate),
        "timeout bypass never disables ledger expiry"
    );
    assert!(bounds(&Preconditions::Time(time(u64::MAX, 0)), 0, Some(u64::MAX)).is_none());
    assert!(
        bounds(&Preconditions::Time(time(u64::MAX, 1)), 0, None).is_none(),
        "owner timeout bypass includes any bounds values"
    );
}
#[test]
fn minimum_sequence_relaxes_only_native_sequence_range_and_starting_sequence_still_rejects() {
    let none = Preconditions::None;
    let minimum = |n| {
        v2(PreconditionsV2 {
            min_seq_num: Some(SequenceNumber(n)),
            ..Default::default()
        })
    };
    for conditions in [none.clone(), v2(Default::default())] {
        assert!(sequence(&conditions, 10, 11, 100).unwrap().is_none());
        for proposed in [9, 10, 12, i64::MAX] {
            assert_eq!(
                sequence(&conditions, 10, proposed, 100).unwrap(),
                Some(TransactionResultResult::TxBadSeq)
            );
        }
    }
    for min in [-1, 0, 9, 10] {
        assert!(sequence(&minimum(min), 10, 12, 100).unwrap().is_none());
    }
    for (min, current, proposed) in [(11, 10, 12), (0, 10, 10), (0, i64::MAX, i64::MAX)] {
        assert_eq!(
            sequence(&minimum(min), current, proposed, 100).unwrap(),
            Some(TransactionResultResult::TxBadSeq)
        );
    }
    assert!(sequence(&none, i64::MAX - 1, i64::MAX, 100)
        .unwrap()
        .is_none());
    assert_eq!(
        sequence(&minimum(0), 10, 100i64 << 32, 100).unwrap(),
        Some(TransactionResultResult::TxBadSeq)
    );
    assert!(sequence(&none, 10, 11, i32::MAX as u32 + 1).is_err());
}
#[test]
fn sequence_age_and_gap_use_actual_v3_or_native_zero_defaults_with_checked_unsigned_edges() {
    let conditions = |age, gap| {
        v2(PreconditionsV2 {
            min_seq_age: Duration(age),
            min_seq_ledger_gap: gap,
            ..Default::default()
        })
    };
    let native = account(75, 90);
    assert!(account_age(&conditions(25, 10), &native, 100, 100).is_none());
    for (age, gap) in [(26, 10), (25, 11), (u64::MAX, 0), (0, u32::MAX)] {
        assert_eq!(
            account_age(&conditions(age, gap), &native, 100, 100),
            Some(TransactionResultResult::TxBadMinSeqAgeOrGap)
        );
    }
    assert!(account_age(&conditions(100, 100), &AccountEntry::default(), 100, 100).is_none());
    assert_eq!(
        account_age(&conditions(101, 0), &AccountEntry::default(), 100, 100),
        Some(TransactionResultResult::TxBadMinSeqAgeOrGap)
    );
    assert!(account_age(
        &conditions(u64::MAX, u32::MAX),
        &AccountEntry::default(),
        u32::MAX,
        u64::MAX
    )
    .is_none());
    let future = account(u64::MAX, u32::MAX);
    assert!(account_age(&conditions(0, 0), &future, u32::MAX, u64::MAX).is_none());
    assert_eq!(
        account_age(&conditions(1, 0), &future, u32::MAX, u64::MAX),
        Some(TransactionResultResult::TxBadMinSeqAgeOrGap)
    );
}
#[test]
fn future_account_sequence_metadata_is_not_bypassed_by_none_time_or_all_zero_v2_conditions() {
    for conditions in [
        Preconditions::None,
        Preconditions::Time(time(0, 0)),
        v2(Default::default()),
    ] {
        for native in [account(101, 100), account(100, 101)] {
            assert_eq!(
                account_age(&conditions, &native, 100, 100),
                Some(TransactionResultResult::TxBadMinSeqAgeOrGap)
            );
        }
    }
}
