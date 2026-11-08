# Native reserve accounting

This source inventory covers the private Rust accounting foundation. It is a
maintained port of the pinned Stellar Core rules, not a reserve API supplied by
the Soroban host. The compiled profiles are P28 and P29; earlier protocol gates
are outside these profiles.

Sources at `a9d72b0cac3a89ebbcf926af449ac73089e0f8f7`:

- [TransactionUtils.cpp](https://github.com/stellar/stellar-core/blob/a9d72b0cac3a89ebbcf926af449ac73089e0f8f7/src/transactions/TransactionUtils.cpp)
- [SponsorshipUtils.cpp](https://github.com/stellar/stellar-core/blob/a9d72b0cac3a89ebbcf926af449ac73089e0f8f7/src/transactions/SponsorshipUtils.cpp)
- [util/types.cpp](https://github.com/stellar/stellar-core/blob/a9d72b0cac3a89ebbcf926af449ac73089e0f8f7/src/util/types.cpp)

Copyright 2014, 2020 Stellar Development Foundation and contributors;
Apache-2.0. `src/accounting.rs` adapts the native entry representation, uses
checked signed arithmetic at unrepresentable partial-fixture boundaries, and
provides a read-only binary-XDR query. It changes no upstream host code.

| Core rule | Rust authority | Permanent native tests |
| --- | --- | --- |
| `getMinBalance`, native V2 sponsorship counts, two account units | `minimum_balance`, `sponsorship` | `minimum_balance_uses_native_extensions_sponsorship_and_exact_integer_boundaries` |
| `getBuyingLiabilities`, `getSellingLiabilities`; absent V1 means zero | `liabilities` | account and trustline balance tests; rejected non-balance entries |
| `getAvailableBalance`; reserve and selling liabilities; negative available balance remains negative | `available_balance` | `account_balances_preserve_negative_available_capacity_liabilities_and_all_entry_bytes` |
| `getMaxAmountReceive`; buying liabilities and account/trustline capacity | `maximum_receive` | account/trustline capacity and unrepresentable-state tests |
| P10+ `checkAuthorization`; both trustline auth bits, pool-share exception | `maintain_liabilities` | `trustline_native_authorization_bits_pool_shares_extensions_and_capacity_are_distinct` |
| `computeMultiplier`, `isSubentry`; account 2, pool-share line 2, ordinary line/offer/data 1, claimant-dependent balance units | `entry_units` | `entry_units_distinguish_all_classic_types_from_contract_and_pool_records` |
| No mutation during observation | private `reserve_state` dispatch | exact entry XDR, complete snapshot equality, malformed/missing/key-mismatch cases |
| `addBalance` operation mutation; retained reserves/liabilities, legal underfunded credits, native zero-delta ordering | `add_balance`, `balance_after` | account/trustline mutation tests, exact preserved native fields and capacity refusals |

Operation debits are distinct from fee collection: the former retain reserve
and selling-liability capacity, while Core's fee phase can leave an account
underfunded. The [private creation component](classic.md) consumes this operation
helper. It does not change the still-required transaction fee/sequence phases.

The private `reserve_state` request takes one native ledger-key XDR blob. A
found entry returns its exact XDR and decimal signed balance quantities, plus
reserve units and subentry classification. Missing state returns `found:false`.
Accounts expose minimum/available/receiving balances and their native sponsor
counts. Trustlines expose available/receiving balances. Other eligible Classic
entries expose reserve units without fabricating an account balance. Contract,
TTL, configuration and liquidity-pool records are not sponsorship entries.

The reserve input comes from the same `LedgerInfo` used by the host. Its current
fixed 5,000,000-stroop value is not a captured ledger header or a Mainnet/Testnet
preset. Prepared network settings and header configuration remain separate
required implementation work. Neither full authorization nor ordinary payment
permission follows from a trustline's maintain-liabilities authorization.

Queries do not certify complete native-ledger consistency. Partial captures
retain their actual counters and liabilities without reconstructing absent
offers, sponsors or subentries. Unrepresentable arithmetic fails explicitly;
it never wraps or silently clamps. Tests of malformed partial state are not
evidence that Core would accept that state as a valid complete ledger.

These helpers and their private query do not yet replace transaction fee
admission or implement actual Classic operations, sponsorship transitions,
one-time signer removal, indirect offer/pool cleanup, queue commitments or
planner selection. Those consumers must use the same authority as they are
implemented. Component tests do not establish those lifecycles or full task
parity. Matched actual-Core operations, native-produced rich starting state,
WASM/consumer tests, snapshots and the complete acceptance matrix remain
required. Public bundled artifacts are adopted only after qualification.
