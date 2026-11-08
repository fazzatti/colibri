# Choose the execution boundary

[Env](../env.md) provides actual Soroban execution in a test-owned world. Its
[transaction API](transactions.md) adds a bounded application model;
[RpcModel](rpc.md) adds queues, closure, ingestion and client transports.
[CoreEnv](native-core.md) runs an explicitly supplied native Stellar Core
executable. Choose the layer that implements the behavior your assertion depends
on.

The portable engine contains the pinned upstream Rust Soroban host and its Wasm
interpreter. Contract Wasm executes inside that interpreter. Colibri also
compiles its own Rust integration into the same module; the bundled engine is
not Stellar Core compiled to Wasm.

| Component                             | Responsibility                                                                                                                                                                                                     |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Upstream Soroban host and interpreter | Contract execution, host functions, address authorization and resource metering.                                                                                                                                   |
| Upstream simulation and fee helpers   | Resource estimates and resource/rent arithmetic under the supplied configuration.                                                                                                                                  |
| Colibri Rust integration              | Resident/archive storage, deterministic maintenance, staged commits, configuration adapters and the supported transaction model's original-envelope signature verification, admission, payer and sequence effects. |
| Colibri TypeScript                    | Native SDK values, fixtures, scoped controls, engine lifetime, outer snapshot/receipt structure checks and RPC transport/query behavior.                                                                           |
| Optional native Stellar Core process  | Canonical ledger and transaction application under the explicitly supplied executable and configuration.                                                                                                           |

Using an upstream fee function does not make the surrounding queue, inclusion,
reserve policy or archival schedule canonical. The sections below identify those
model rules and the
[comparison workflow](#differential-validation-with-quickstart) needed for
assertions that depend on Core behavior.

Profiles exposing `account-creation-v1` have a separate Rust Classic creation
path with actual funding, configured reserves, inclusion fees, native metadata
and operation rollback. Explicit
[native creation batches](rpc.md#native-creation-batches) also derive their
Classic component fee from the supplied context. This does not extend the
Soroban API subset or implement general Classic operations, full-set planning or
network behavior. Its strict/default and explicit optional envelope-policy
evidence is described in
[the transaction guide](transactions.md#classic-account-creation-uses-the-normal-rpc-path).
The separately advertised `native-set-options-v1` capability adds
[SetOptions](accounts.md#change-signers-and-thresholds-with-setoptions) with
native HIGH authorization, signer/reserve transitions and snapshot replay. This
is included in the bundled P28/P29 profiles with strict authentication defaults.

## Capability matrix

| Area                     | In-process Env and RPC model                                                                                                                                                                              | Native Core provider                                                                              | Quickstart                                  |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| Contract Wasm            | Actual host/interpreter, results and events                                                                                                                                                               | Core plus selected host                                                                           | Core plus RPC service stack                 |
| Funded accounts          | Direct synthetic fixtures; `account-creation-v1` also transfers actual Classic funding with configured reserves                                                                                           | Classic create-account transaction                                                                | Classic operations or configured Friendbot  |
| Contract authorization   | Host verification and separately scoped direct-call mocks                                                                                                                                                 | Canonical host/transaction verification                                                           | Canonical host/transaction verification     |
| Envelope signatures      | Bundled P28/P29 profiles verify current weighted native signers, V2 extra signers and separate operation/fee-bump roles                                                                                   | Core signer and threshold rules                                                                   | Core signer and threshold rules             |
| Application and rollback | Three Soroban operations; declared resources; included failure retains modeled fee/sequence effects                                                                                                       | Core transaction application                                                                      | Core transaction application                |
| Fees and rent            | Pinned Rust algorithms; synthetic or captured inputs; supported envelopes debit/refund payer                                                                                                              | Core fees and reserves                                                                            | Core fees and reserves                      |
| Classic operations       | `account-creation-v1`: CreateAccount and begin/end sponsorship; separately advertised [SetOptions](accounts.md#change-signers-and-thresholds-with-setoptions) through normal RPC; other operations reject | Selected Core protocol                                                                            | Selected Core protocol                      |
| Stellar Asset Contract   | Actual built-in SAC over supplied entries; restricted payer model                                                                                                                                         | Core and host with Classic ledger rules                                                           | Core and host with Classic ledger rules     |
| TTL and archive          | Logical expiry, deterministic sweep, permanent temporary discard, persistent restoration and extension                                                                                                    | Canonical storage lifecycle                                                                       | Canonical storage plus RPC/archive services |
| Ledger clock             | Direct fixture controls and modeled RPC close                                                                                                                                                             | Explicit clock in qualified test-runtime modes; stock Core otherwise                              | Configured Core behavior                    |
| RPC                      | Explicit method subset, synthetic metadata/header, bounded query retention                                                                                                                                | Bounded facade or optional owned upstream RPC with preflight/events                               | Actual RPC service                          |
| Scripted scheduling      | Per-close transaction limits and bid ordering are test controls; no congestion or surge-pricing fidelity                                                                                                  | Standalone Core queue/application                                                                 | Configured service/network behavior         |
| Consensus                | None                                                                                                                                                                                                      | Standalone validator or private validator/reader test overlay                                     | Depends on configured network               |
| Snapshots                | Logical resident/archive/configuration/payer state; independent forks                                                                                                                                     | Replay checkpoints and settled physical worlds; optional owned RPC/captive/archive state included | Container persistence or fresh services     |
| Browser                  | Portable Env/model; use Workers for heavy execution                                                                                                                                                       | Unavailable                                                                                       | Browser client reaches external endpoint    |

The native column includes the qualified
[overlay clock and reader](native-core.md#opt-into-the-local-overlay-runtime)
and [physical Core state](native-core.md#capture-physical-core-state), with
optional [owned RPC](native-core.md#own-stellar-rpc-and-its-captive-core). These
capabilities do not capture an external RPC database or qualify multi-validator
consensus. Qualified native
[physical restoration](native-core.md#capture-physical-core-state) preserves the
saved ledger and owned history exactly, with independent worlds. It reports
`deterministicSnapshotBytes: false`: new execution may change
[diagnostic timings and metadata ordering](native-core.md#checkpoints-forks-and-cleanup),
and physical files contain process bookkeeping. Portable
[logical snapshots](snapshots.md#reset-and-fork-a-world) retain deterministic
replay within the same pinned profile.

See exact entrypoints: [`/env`](https://jsr.io/@colibri/test-tooling/doc/env),
[`/env/rpc`](https://jsr.io/@colibri/test-tooling/doc/env/rpc) and
[`/env/core`](https://jsr.io/@colibri/test-tooling/doc/env/core).

Congestion and surge-pricing simulation are outside this feature's scope.
[Queue controls and failure injection](rpc.md) are deterministic testing
conveniences. [Ordinary fees and resource accounting](#resources-and-fees),
[transaction execution](transactions.md) and unrelated
[error injection](failures.md) remain supported within their documented limits.

## Rule-by-rule enforcement map

This map describes the portable [Env](../env.md) and its [RPC model](rpc.md),
reviewed against the implementation on 2026-10-20. It does not describe the
separate [native Core provider](native-core.md). A supported contract execution
path is not a claim that the surrounding ledger follows every network rule.

Read the states literally:

- **Host**: the pinned upstream Rust host/interpreter executes the rule, using
  the supplied state and configuration.
- **Bridge**: Colibri's Rust or TypeScript integration checks the stated rule
  within its supported subset. This is custom implementation, even when it calls
  an upstream helper.
- **Policy**: an explicit fixture or test rule, including a documented default
  that differs from network behavior.
- **Rejected**: unsupported input fails explicitly; the missing behavior is not
  approximated or silently accepted.
- **Absent**: the model does not enforce the network rule. A portable test can
  therefore accept a scenario that a network ledger would reject or schedule
  differently.
- **Unqualified**: a behavior may be available, but canonical equivalence has
  not been established for the stated scenario.

These states describe implementation boundaries, not a per-row attestation that
every network edge case has been tested. Use the
[comparison workflow](#differential-validation-with-quickstart) to establish
equivalence for a particular assertion, configuration and protocol. In
particular, **Bridge** does not promise Core's complete validation precedence
when an envelope violates several rules at once.

### Contract execution and authorization rules

| ID  | Rule                                                   | State and owner         | Enforced behavior and boundary                                                                                                                                                                                                                                    |
| --- | ------------------------------------------------------ | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H01 | Contract Wasm and built-in SAC execution               | Host                    | Actual host functions, interpreter, contract errors and cross-contract calls execute. [Direct execution](host-execution.md) still uses fixture-supplied ledger state.                                                                                             |
| H02 | Contract address authorization                         | Host                    | Normal invocation uses enforcing authorization. Signatures, invocation trees and supported custom-account authorization execute in the host; see [authorization](authorization.md).                                                                               |
| H03 | Authorization nonce, replay and expiration             | Host                    | Real address authorization uses the host's nonce and expiration-ledger rules. These are independent of the transaction [timeout policy](transactions.md#transaction-timeout-policy).                                                                              |
| H04 | Direct invocation source identity                      | Policy, TypeScript/Rust | A [direct call](host-execution.md) supplies its source as fixture input. It is not a signed transaction and does not prove ownership of that source account.                                                                                                      |
| H05 | Simulated authorization and state                      | Policy plus host        | [Simulation](sdk-integration.md) is noncommitting and can accept unsigned envelopes. Invocation simulation records authorization by default; an explicit enforcing mode is available. Success does not guarantee later admission or execution.                    |
| H06 | Mocked authorization and impersonation                 | Policy, TypeScript/Rust | [Exact scoped mocks](authorization.md#impersonate-one-fixture-account) permit one direct invocation, validate the expected authorization tree and roll back on scope failure. They grant no RPC/envelope-signature bypass; contract business rules still execute. |
| H07 | Randomness inputs                                      | Policy plus host        | The host executes its PRNG using a deterministic fixture seed and invocation counter. [Snapshot replay](snapshots.md) preserves these inputs; they are not Core's ledger-derived transaction randomness.                                                          |
| H08 | Direct installation, deployment and invocation charges | Policy, Rust            | [Direct host helpers](host-execution.md) have no signed envelope, implicit fee payer or account-sequence charge. Use a [signed transaction](transactions.md) to test those effects.                                                                               |

### Envelope, account and precondition rules

| ID  | Rule                                        | State and owner               | Enforced behavior and boundary                                                                                                                                                                                                                                                                                                                                                                   |
| --- | ------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| T01 | Envelope and operation shape                | Bridge; other shapes rejected | The [supported subset](transactions.md#supported-envelope-subset) requires a v1 envelope with exactly one invoke-host-function, restore-footprint or extend-footprint-TTL operation. Other shapes reject on that Soroban boundary. The separate [Classic creation ingress](accounts.md#create-an-account-with-an-actual-classic-transaction) supports its own original V0/V1/fee-bump envelopes. |
| T02 | Transaction and operation sources           | Bridge; other shapes rejected | The Soroban [envelope subset](transactions.md#supported-envelope-subset) preserves distinct payer/operation roles. Restore/extension admit M-address forms with underlying G-account identity; invocation requires G-address sources. [Classic creation](accounts.md#create-an-account-with-an-actual-classic-transaction) has a separate ingress.                                               |
| T03 | Envelope signature and network domain       | Bridge, Rust                  | Rust hashes original envelope XDR, verifies decorated proofs in the correct network domain and rejects unused signatures, including proof matching against retained pre-reservation account context during snapshot validation. The current simple-account subset and complete history-provenance limits remain explicit. [Host address authorization](authorization.md) is separate.            |
| T04 | Source existence and sequence               | Bridge, Rust                  | [Admission](transactions.md#distinguish-rejection-from-included-failure) requires an existing source and exactly its current sequence plus one. Application rechecks this state and consumes the sequence for an included operation failure as well as success.                                                                                                                                  |
| T05 | Operation changes to its own payer          | Bridge plus host              | [Self-paid SAC operations](assets.md#trust-mint-and-transfer-through-ordinary-clients) can change the payer's balance/subentries. Refund settlement preserves the current post-operation account; ordinary subentries do not themselves exclude the payer.                                                                                                                                       |
| T06 | Fee affordability                           | Bridge plus policy, Rust      | Soroban [admission](transactions.md#read-the-fee-basis) requires the full submitted fee bid under a zero-fixture reserve policy. [Classic creation](accounts.md#create-an-account-with-an-actual-classic-transaction) uses its configured reserve and native account rules.                                                                                                                      |
| T07 | Complex payer account state                 | Soroban payer subset          | [Liabilities, sponsorship and additional signers/unsupported thresholds](transactions.md#supported-envelope-subset) remain outside the modeled Soroban payer subset. The separate [Classic creation ingress](accounts.md#create-an-account-with-an-actual-classic-transaction) has its own account and authorization rules.                                                                      |
| T08 | Transaction minTime/maxTime by default      | Policy, Rust                  | [Both bounds are bypassed](transactions.md#transaction-timeout-policy) by default, without rewriting the signed envelope. This is an intentional test policy, not canonical timeout validation.                                                                                                                                                                                                  |
| T09 | Opt-in transaction timeout enforcement      | Policy, TypeScript/Rust       | With [enforceTimeout](transactions.md#transaction-timeout-policy), validation/application use freshly sampled local Unix seconds. Bounds are inclusive, and maxTime zero is unbounded. The clock is not the modeled ledger-close timestamp and is not rewound by snapshots.                                                                                                                      |
| T10 | Advanced preconditions                      | Rejected                      | [PreconditionsV2](transactions.md#supported-envelope-subset), including all-zero variants, reject. Ledger bounds, minimum sequence age/gap and extra signers are not implemented through that envelope form.                                                                                                                                                                                     |
| T11 | Memo rules                                  | Bridge                        | [Invocation requires memoNone](transactions.md#supported-envelope-subset). Restore and extension accept valid SDK memos; there is no application-level memo policy.                                                                                                                                                                                                                              |
| T12 | Legacy SAC asset and footprint-key validity | Bridge, Rust                  | The [documented pinned asset-code/trustline predicates](transactions.md#supported-envelope-subset) run before host execution. SAC initialization, authorization, balances and trustline mutations remain host behavior.                                                                                                                                                                          |
| T13 | Oversized Wasm upload admission result      | Bridge, Rust                  | The [native upload rejection](transactions.md#supported-envelope-subset) preserves Core's outer `txFAILED` and untouched default inner success/hash0 arm after source and operation authorization. The outer failure is authoritative; no host execution, fee or sequence effect occurs.                                                                                                         |

### Per-transaction resource rules

| ID  | Rule                                          | State and owner                      | Enforced behavior and boundary                                                                                                                                                                                                                                                                     |
| --- | --------------------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R01 | Execution instruction and memory budget       | Host plus bridge                     | Signed invocation uses the submitted instruction allowance and configured memory limit. Actual execution exhaustion fails. [Scoped direct-call budgets](controls.md#control-time-and-budgets-explicitly) are separate test controls.                                                               |
| R02 | Footprint shape and access                    | Bridge plus host                     | [Signed transactions](transactions.md) reject duplicate keys and unsupported key kinds, validate trustline keys and enforce declared read/write access during invocation. Supported key kinds are account, trustline, contract code and contract data.                                             |
| R03 | Declared disk-read and write bytes            | Bridge plus host                     | [Application](transactions.md) checks declared read/write allowances against the relevant loaded and changed entries, including restoration. A successful earlier simulation is not a reservation.                                                                                                 |
| R04 | Per-transaction instruction maximum           | Bridge, Rust                         | The declaration cannot exceed the maximum in the [loaded configuration](storage.md#configure-ttl-rent-and-resource-inputs), even if execution would use fewer instructions.                                                                                                                        |
| R05 | Complete individual transaction limits        | Bridge plus host, enabled by default | [Bundled pinned settings](storage.md#configure-ttl-rent-and-resource-inputs) enforce disk-read/write entry and byte maxima, total footprint entries, signed transaction bytes, key/entry/code sizes and event/return bytes. Missing required settings reject; omission does not disable a maximum. |
| R06 | Bridge memory, frame and persistence capacity | Bridge                               | [Infrastructure bounds](failures.md) can reject a request or commit even if its protocol resources would fit. Such failures are not protocol resource-limit results and must not publish partial state.                                                                                            |
| R07 | Sum of resources across one ledger            | Mixed/Soroban limits absent          | Scripted [RPC closure](#ledger-assembly-ordering-and-congestion-rules) does not sum Soroban ledger resources. The [native creation batch](rpc.md#native-creation-batches) accounts for Classic operation and byte capacities; mixed/Soroban ledger limits remain unsupported.                      |

### Fee, refund and reserve rules

| ID  | Rule                                          | State and owner                       | Enforced behavior and boundary                                                                                                                                                                                                                                                                                   |
| --- | --------------------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F01 | Minimum inclusion bid                         | Bridge, Rust                          | [Inclusion bid](transactions.md#read-the-fee-basis) is the envelope fee minus its declared resource fee. It must cover the configured base fee, default 100 stroops.                                                                                                                                             |
| F02 | Nonrefundable resource charges                | Bridge plus upstream fee helper       | [Charges](transactions.md#read-the-fee-basis) use declared resources and actual envelope bytes under supplied fee parameters. They are not simply actual consumed CPU multiplied by a price or a copied simulation quote.                                                                                        |
| F03 | Rent, event and return-value charges          | Host plus upstream fee helpers/bridge | [Settlement](transactions.md#read-the-fee-basis) uses operation effects and configured resource/rent prices. Synthetic zero-priced dimensions can legitimately produce zero charges.                                                                                                                             |
| F04 | Insufficient refundable allowance and refunds | Bridge, Rust                          | [Insufficient allowance](transactions.md#read-the-fee-basis) fails the included operation; unused refundable allowance returns to the current payer after success or rollback.                                                                                                                                   |
| F05 | Default cost and limit inputs                 | Pinned inputs plus Rust               | [Bundled settings](storage.md#configure-ttl-rent-and-resource-inputs) use the versioned Mainnet P29 capture with an explicit clean-Core state-size window; P28 is a compatible regression profile. Local clock, signature domain and test policies remain separate. This is not a live Mainnet or Testnet clone. |
| F06 | Congestion-dependent inclusion charge         | Scripted policy; native creation      | Scripted [selection](#ledger-assembly-ordering-and-congestion-rules) keeps the base fee; its clearing bid is informational. [Native creation batches](rpc.md#native-creation-batches) derive a Classic component fee, not general Soroban surge pricing.                                                         |
| F07 | Account reserve and host reserve              | Policy plus host and Classic          | Soroban [envelope admission](transactions.md#read-the-fee-basis) uses zero-fixture reserve; SAC uses the host ledger reserve. [Classic creation](accounts.md#create-an-account-with-an-actual-classic-transaction) uses configured Classic reserve inputs.                                                       |
| F08 | Transaction-set-wide fee phases               | Scripted; native Classic batch        | Scripted [settlement](transactions.md#distinguish-rejection-from-included-failure) handles envelopes in turn. [Native creation batches](rpc.md#native-creation-batches) collect selected Classic fees first; mixed/Soroban set-wide phases remain unsupported.                                                   |
| F09 | Evolving network storage prices               | Absent                                | [Captured cost/state-size inputs](#resources-and-fees) can feed upstream arithmetic, but submitting transactions does not reproduce Core's evolving state-size window, voting or automatic network pricing evolution.                                                                                            |

The table describes the bundled engines. The unadopted
[native mixed-ledger candidate](rpc.md#native-mixed-ledger-close-candidate)
separately implements aggregate planning and whole-set settlement. Its original
P28/P29 congestion-fee regression now matches Core through RPC closure and
snapshot replay; wider task acceptance and default-artifact qualification remain
open.

### Ledger assembly, ordering and congestion rules

| ID  | Rule                                         | State and owner                 | Enforced behavior and boundary                                                                                                                                                                                                                                                                                                           |
| --- | -------------------------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| L01 | Admission versus pending work                | Bridge, TypeScript/Rust         | An accepted [RPC submission](sdk-integration.md) enters the in-memory queue without executing its operation, charging its payer or reserving ledger capacity.                                                                                                                                                                            |
| L02 | Multiple queued transactions from one source | Rejected                        | The [RPC queue](rpc.md) retains one active pending transaction per normalized source, without future-sequence chains. Bundled P28/P29 profiles support the documented ordinary/fee-bump replacement and retry boundaries; a replaced or retried hash cannot apply twice. This is not a claim of general canonical queue or pool support. |
| L03 | Automatic versus manual closure              | Policy, TypeScript              | The [Env-owned connection](../env.md#use-ordinary-colibri-clients) defaults to autoClose true; a separately constructed [RpcModel](sdk-integration.md) defaults to false. Automatic mode closes after each accepted send. Manual mode advances only when close is called; an empty close also advances.                                  |
| L04 | Number selected per ledger                   | Scripted; native Classic batch  | In scripted mode [maxTransactions](rpc.md#script-failure-and-ingestion-cases), default 100, limits attempted envelopes. An explicit [native creation batch](rpc.md#native-creation-batches) instead uses its supplied Classic operation and byte capacities.                                                                             |
| L05 | Selection and application order              | Scripted; native Classic batch  | Scripted [closure](rpc.md) sorts descending inclusion bid, then ascending transaction hash, and applies in that order. An explicit [native creation batch](rpc.md#native-creation-batches) uses native selection/application order; mixed and parallel sets remain unsupported.                                                          |
| L06 | Overflow, starvation and queue lifetime      | Policy; network eviction absent | [Unselected envelopes](rpc.md) stay queued for later explicit closes without resubmission. New higher bids can precede them. No background flush, aging, queue ban/eviction or automatic fee escalation is modeled.                                                                                                                      |
| L07 | Ledger sequence and time                     | Policy, TypeScript              | [Each close](rpc.md#supported-surface-and-failure-handling) increments sequence by one and defaults to timestamp plus five seconds. A custom timestamp must advance. Sleeping, polling and reads do not advance the ledger; no wall-clock timer creates ledgers.                                                                         |
| L08 | Revalidation and filling vacated slots       | Bridge plus policy              | Scripted [closure](rpc.md) revalidates Classic candidates before selection. An application-time pre-inclusion rejection is not an included failure and does not backfill the selected slot. [Native creation batches](rpc.md#native-creation-batches) revalidate against their native context.                                           |
| L09 | Failed operation versus failed close         | Bridge, Rust/TypeScript         | An [included operation failure](transactions.md#distinguish-rejection-from-included-failure) rolls back its operation effects and retains modeled fee/sequence effects; other selected attempts continue. A thrown infrastructure error restores the host state preceding the close and does not publish that ledger.                    |
| L10 | Consensus, propagation and ledger commitment | Absent                          | [RPC model](rpc.md) has no SCP, peer gossip, validator nomination, quorum/fork behavior or cryptographic ledger commitment. A closed model ledger is local execution history.                                                                                                                                                            |

For example, in scripted mode with
[maxTransactions](rpc.md#script-failure-and-ingestion-cases) set to two and
inclusion bids of 500, 300 and 100 stroops, the first close attempts the 500 and
300 bids in that order; the 100 bid remains queued. With the default
[base inclusion fee](transactions.md#read-the-fee-basis), accepted applications
still use 100 stroops for inclusion plus their resource charges. The 300-stroop
model clearing bid does not create surge pricing. Equal bids use hash order, not
arrival order.

The network distinction is substantive: Stellar has
[resource competition and surge pricing](https://developers.stellar.org/docs/learn/fundamentals/fees-resource-limits-metering#surge-pricing),
and its
[transaction-set apply order](https://developers.stellar.org/docs/learn/fundamentals/transactions/transaction-lifecycle#8-transaction-apply-order-is-determined-validator-network)
is a separate step from fee-prioritized inclusion. Portable scheduling is useful
for client tests, but cannot establish those network properties.

### Storage, fixtures and persistence rules

| ID  | Rule                                           | State and owner                                            | Enforced behavior and boundary                                                                                                                                                                                                                                                                                                                                                                            |
| --- | ---------------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S01 | Logical expiry and temporary data              | Host plus bridge                                           | [TTL is inclusive](#ttl-and-restoration); temporary entries cannot be restored. Authorization nonce state participates in lifecycle and snapshot state.                                                                                                                                                                                                                                                   |
| S02 | Persistent automatic restoration               | Host plus bridge                                           | [Invocation/simulation](#ttl-and-restoration) can restore expired persistent data/code in the supported profiles. Submitted archived-entry read-write indices are checked; no selectable separate-restore-preamble mode is exposed.                                                                                                                                                                       |
| S03 | Explicit restore and extension                 | Bridge plus upstream simulation/fee helpers                | [Storage operations](storage.md#choose-simulation-or-application) enforce supported key/footprint and TTL rules. Simulation and application have different no-op/missing-key behavior; neither substitutes for the other.                                                                                                                                                                                 |
| S04 | Physical archival scheduling                   | Policy; Core scheduling absent                             | [Explicit bounded sweeps](storage.md#expire-archive-restore-and-extend-contract-code) move expired persistent entries to the model archive and discard expired temporary data. Ledger close does not reproduce bucket lists, eviction cursors or archive files.                                                                                                                                           |
| S05 | Fixture accounts and balances                  | Policy, TypeScript/Rust                                    | Direct [account fixtures](accounts.md) share the native initializer with CreateAccount but add synthetic state without a funding transaction, funding-account debit, total-supply accounting or ledger close. Registered public identities gain no inferred signer.                                                                                                                                       |
| S06 | Classic asset and ledger operations            | Creation and capability-gated SetOptions; other ops reject | The [creation ingress](accounts.md#create-an-account-with-an-actual-classic-transaction) accepts CreateAccount and begin/end sponsorship via V0/V1/fee-bump envelopes. Separately advertised [SetOptions](accounts.md#change-signers-and-thresholds-with-setoptions) applies native signing/account changes. [SAC](assets.md) does not implement Classic ChangeTrust, payment, AMM/SDEX or account merge. |
| S07 | Snapshot/reset/fork consistency                | Bridge                                                     | [Logical snapshots](snapshots.md) retain world, payer, archive, configuration and bound RPC state; compatible restores are validated atomically and forks have independent state. These are not Core databases or canonical network checkpoints.                                                                                                                                                          |
| S08 | Protocol upgrades and configuration changes    | Policy; incompatible profiles rejected                     | The [engine tuple](../../test-ledger-engines.md) is fixed and integrity checked; relabeling or live protocol upgrade is unsupported. Test configuration changes are explicit fixture edits, not validator-approved network upgrades.                                                                                                                                                                      |
| S09 | Concurrent work and world isolation            | Bridge; Core parallel scheduling absent                    | [Independent worlds/forks](snapshots.md) own separate mutable state. The RPC owner serializes requests and closures; conflicting direct controls reject. This does not implement Core's transaction-set parallel scheduler.                                                                                                                                                                               |
| S10 | Captured configuration validity and provenance | Bridge plus policy                                         | [Loading configuration](storage.md#configure-ttl-rent-and-resource-inputs) validates required settings atomically and prevents synthetic aliases from silently editing captured costs. A provenance label is descriptive input, not authenticated network evidence.                                                                                                                                       |

### RPC and observability rules

| ID  | Rule                                        | State and owner    | Enforced behavior and boundary                                                                                                                                                                                                                                                                                                             |
| --- | ------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Q01 | Client transport                            | Bridge, TypeScript | [Injected SDK server/fetch handler](rpc.md) use an in-process model. The optional HTTP facade exercises HTTP without adding network-ledger semantics.                                                                                                                                                                                      |
| Q02 | Submission and transaction status           | Bridge plus policy | [sendTransaction](sdk-integration.md) can acknowledge PENDING; queued work has no execution result and getTransaction reports NOT_FOUND until a visible retained result exists. An included attempt can report SUCCESS or FAILED.                                                                                                          |
| Q03 | History retention and ingestion             | Policy, TypeScript | [History](rpc.md#script-failure-and-ingestion-cases) defaults to 16 retained ledgers and 1,024 closed-but-uningested ledgers. Pausing ingestion hides results and enforces that backlog cap; historical entry reads during lag reject. This is not RPC database replication.                                                               |
| Q04 | Ledger header, hashes and close metadata    | Policy, synthetic  | [getLatestLedger](rpc.md#supported-surface-and-failure-handling) carries model sequence/time/protocol/count capacity. State/consensus/fee fields are placeholders; the ID is synthetic and close metadata contains no canonical transaction set.                                                                                           |
| Q05 | Canonical ledger history and fee statistics | Rejected           | [getLedgers and getFeeStats](rpc.md#supported-surface-and-failure-handling) fail explicitly. They do not return a fabricated canonical history or congestion fee distribution.                                                                                                                                                             |
| Q06 | Transaction/event metadata                  | Bridge, adapted    | [Transaction metadata](rpc.md#transaction-metadata-phases) projects real host results and modeled fees/sequence into the supported SDK shape. Receipt/snapshot consistency checks do not turn it into Core ledger-close evidence.                                                                                                          |
| Q07 | Busy, disconnect and RPC faults             | Policy             | [Counted injected faults](failures.md) test client handling, including lost acknowledgements after acceptance. They do not derive from congestion, peers, quorum health or production throughput.                                                                                                                                          |
| Q08 | Unsupported RPC inputs                      | Rejected           | The [supported method/parameter subset](rpc.md#supported-surface-and-failure-handling) rejects unsupported methods/options. Only base64 XDR is supported; custom simulation instruction leeway is not implemented.                                                                                                                         |
| Q09 | Ledger-entry queries                        | Bridge plus policy | [Queries](rpc.md#supported-surface-and-failure-handling) preserve retained native entry bytes/metadata, but project expired persistent entries with liveUntilLedgerSeq zero and omit expired temporary entries. Direct TTL-key queries reject. Captured configuration records and values-only fixture metadata remain explicitly distinct. |

### What a passing test establishes

An assertion about contract return values, authorization or storage can use the
real host path, provided its [fixture inputs](#resources-and-fees) and
[test controls](controls.md) are part of the stated test contract. An assertion
about envelope admission, payer effects or refunds additionally depends on the
custom [transaction model](transactions.md).

Assertions about ledger resource packing, market-clearing fees, transaction-set
order, whole-ledger settlement or consensus require a backend that implements
those rules. Neither a passing portable batch nor an imported configuration
fills the **Absent** or **Unqualified** rows. Use the
[native Core provider](native-core.md) or an appropriately configured
[Quickstart environment](../quick-start.md) and retain the exact
[comparison evidence](#differential-validation-with-quickstart). A local Core
instance still does not qualify a multi-validator network merely by running.

## Resources and fees

The host enforces configured instruction and memory budgets. Fresh worlds load
[complete pinned resource settings](storage.md#configure-ttl-rent-and-resource-inputs)
offline before exposing transaction execution. The bundled dataset derives from
Mainnet protocol 29 at ledger 65,073,731, with an explicitly pinned clean-Core
state-size window. P28 uses compatible inputs for regression; it is not a claim
about historical Mainnet P28 settings. No creation-time network fetch or
floating update occurs. A profile identifies the compiled implementation; the
[configuration fingerprint](storage.md#configure-ttl-rent-and-resource-inputs)
identifies the actual inputs used for a result. Neither identifies a cloned
network ledger or reproduces future price evolution.

Tests can replace the complete settings set through
[configuration loading](storage.md#configure-ttl-rent-and-resource-inputs), or
select explicit
[execution budget controls](controls.md#control-time-and-budgets-explicitly). A
budget control changes execution allowance, not the submitted transaction's
resource ceiling, footprint rules or required signatures.

For [submitted invocations](transactions.md), the engine prepares a fresh
upstream module cache from live code already present in the declared footprint.
Preparation uses the
[configured cost tables](storage.md#configure-ttl-rent-and-resource-inputs)
outside the transaction meter, matching the pinned
[recording host's cache-hit assumption](https://github.com/stellar/rs-soroban-env/blob/ff6ae01b3465ac44185d2824876491e62c9a4cc4/soroban-env-host/src/host/frame.rs#L1033-L1088)
and
[enforcing cache fixture](https://github.com/stellar/rs-soroban-env/blob/5061e9c40ce6fc74ade9b9b3b49465b0cf7fdccb/soroban-env-host/src/test/e2e_tests.rs#L432-L455).
[Restored code](storage.md#expire-archive-restore-and-extend-contract-code) and
code uploaded within the current invocation retain their metered cache-miss
path. Optional cache preparation does not reject an unused malformed code entry;
the host validates code when invoked. This per-invocation cache does not model
[Core's](native-core.md) cache lifetime or eviction schedule, and a simulation
quote does not guarantee success after ledger, configuration or state changes.

Simulation estimates and actual settlement are separate
[fee bases](transactions.md#read-the-fee-basis). Simulation includes its
resource/envelope sizing assumptions and exposes the raw helper quote plus named
adjustments. Applied envelopes use declared resources, actual envelope size and
operation effects. Rust calculates nonrefundable/refundable resources and rent;
the supported transaction model reserves funds and refunds unused refundable
allowance.

### Compare simulation builds, not just protocol numbers

The bundled host profiles enable `recording_mode` without `testutils`. Exact
quote comparisons also depend on host patch version, compile features,
simulation adjustment policy, captured configuration, state and envelope. For
example, the
[Stellar RPC v29.0.0 preflight manifest](https://github.com/stellar/stellar-rpc/blob/v29.0.0/cmd/stellar-rpc/lib/preflight/Cargo.toml)
enables `testutils` for its Protocol 28 host. A matching protocol number alone
does not establish an identical simulation build.

In the measured Protocol 28 comparison, toggling `testutils` on host 28.0.1
changed recorded constructor and invocation instruction counts by 11,362 and
5,651 respectively. Those differences matched the reference RPC's resource
declarations and explained its aggregate 12-stroop quote difference for those
two calls under the captured fee settings. This does not establish that all RPC
builds differ, or attest to that cached RPC binary's complete build inputs. The
catalog profile remains pinned to host/simulation 28.0.2 with its own recording
feature set; it does not add a compatibility fee adjustment.

Record the precise RPC executable/version and engine profile when asserting
quote equality. Replaying the same signed envelope separately tests application
and settlement; it does not establish equality between independently produced
quotes. The broader
[oracle comparison](#differential-validation-with-quickstart) must keep these
assertions separate.

Direct host calls and
[direct restore/extend](storage.md#choose-simulation-or-application) have no
signed envelope and no implicit payer. Their rent receipt is a calculation.
Signed [Env transactions](transactions.md) and accepted
[RPC submissions](rpc.md) change source balance and sequence.
`chargedFees: true` on an RPC close identifies this modeled fee processing.

The modeled Soroban transaction path has a fixed configurable inclusion base
fee, default 100 stroops, and an explicit zero-reserve fixture policy for
envelope admission. Direct host SAC execution retains the host's own checks
against its ledger information, including a base reserve of 5,000,000 stroops.
These are distinct boundaries. Scripted bid ordering and the close receipt's
clearing bid do not implement surge pricing. The explicit
[native creation batch](rpc.md#native-creation-batches) derives its Classic
component fee from its supplied context; it does not qualify general Soroban
congestion pricing. Complex Soroban payer lifecycles remain outside the modeled
subset. A synthetic latest-ledger header still contains placeholder fee/reserve
fields; read
[normalized configuration](storage.md#configure-ttl-rent-and-resource-inputs)
and transaction receipts for the model's actual values.

Captured inputs can align bounded comparisons; they do not reproduce future
network upgrades or state-size-window evolution. Use [Core](native-core.md) or
[Quickstart](../quick-start.md) to verify canonical fees, reserves and
[resource declarations](../../../core/resources.md) for the precise transaction
being tested.

## Authorization and atomicity

[Direct Env authorization](authorization.md#verify-or-narrowly-mock-authorization)
exercises actual address authorization, nonce expiry and supported
custom-account paths. Its recorded mocks are explicit scopes, not a global
bypass. A signed envelope additionally requires the supported source signature,
current sequence, balance and resource declarations. The portable
[envelope subset](transactions.md#supported-envelope-subset) does not include
Core's complete signer/threshold or precondition rules.

A failed direct host/storage operation leaves the world unchanged. In the
[transaction model](transactions.md#distinguish-rejection-from-included-failure),
admission rejection does not commit. An included execution failure rolls back
operation storage/TTL/archive effects while retaining the defined fee and source
sequence effects. Infrastructure/capacity errors must not publish a partial
world. Snapshots capture payer and archive state together.

RPC transaction metadata represents these modeled effects. It is not canonical
Core transaction application evidence. Compare exact operation/transaction
results and semantic effects using the oracle workflow below.

## Classic assets and SAC

The host includes the built-in
[Stellar Asset Contract](../../../core/asset/stellar-asset-contract.md). Its
execution reads and changes supplied account, trustline and contract state. The
[native and issued asset guide](assets.md) exercises explicit SAC deployment,
signed direct-host changes and normal Colibri client reads. Fixture insertion
does not reproduce Classic issuance, sponsorship, reserves or payments. Actual
direct SAC calls can create or change ledger entries through the upstream host;
they are not manually synthesized Classic operation results. Those calls still
enforce the host's relevant authorization and reserve checks.

[Signed SAC deployment](assets.md#deploy-through-a-signed-colibri-client)
supports native and issued assets without recreating host initialization in
TypeScript. A narrow Rust predicate mirrors Core's legacy asset-code admission;
the upstream host owns deployment, metadata, authorization and metering. See the
[pinned malformed-input result](transactions.md#supported-envelope-subset) for
the distinction between legacy creation and `CreateContractV2`.

Use canonical transactions when Classic-to-SAC behavior is the assertion. The
[Classic transaction pipeline](../../../core/pipelines/classic-transaction.md)
needs a backend that actually applies those Classic-to-SAC operations; the
portable model rejects them. Direct host SAC execution and the signed
transaction model's supported payer/account subset are separate boundaries. The
[modeled envelope guard](transactions.md#supported-envelope-subset) admits valid
trustline keys using Core’s pinned rules, with actual SAC trust/mint/transfer
executed by the host. A holder may be its own source and fee payer, including
after the host creates a trustline subentry. The
[signed client example](assets.md#trust-mint-and-transfer-through-ordinary-clients)
uses this flow; [Rust settlement](transactions.md#read-the-fee-basis) refunds
the payer’s current account after host balance/subentry changes. This bounded
support does not implement Classic `ChangeTrust`, payment or full Soroban
reserve admission. The separate
[Classic creation ingress](accounts.md#create-an-account-with-an-actual-classic-transaction)
supports begin/end sponsorship only within its creation subset.

## TTL and restoration

[Storage inspection](storage.md#inspect-state-without-changing-it) distinguishes
live, expired resident, archived and missing entries. TTL is inclusive. With
`min_ttl: 16`, a new persistent entry at sequence 100 lives through 115; it
expires at 116. Direct `env.storage.entries()` hides expired entries. The
[RPC query projection](rpc.md#supported-surface-and-failure-handling) retains
expired persistent bytes with `liveUntilLedgerSeq: 0`, both before and after
archival, and omits expired temporary entries. Retained Soroban records also
preserve the full native TTL record. Explicit extension metadata uses its exact
prior and resulting XDR; archival retains the prior record until restore. Loaded
configuration queries preserve supplied full ledger records, or expose
current-ledger/ext0 records explicitly labeled as fixtures when only setting
values were supplied. Synthetic configuration has no stored settings dataset.

The P28/P29 recording host automatically restores persistent entries accessed by
an invocation. Simulation predicts the renewed TTL without committing it;
successful direct invocation commits it. Submitted transactions must preserve
and enforce the simulated archived-entry read-write indices. Automatic
restoration remains available both before and after a deterministic sweep. There
is no advertised selectable separate-restore-preamble mode.

[Explicit restoration](storage.md#choose-simulation-or-application) revives
persistent data/code with a fresh minimum lifetime; extension affects eligible
live entries only. Simulation and application have distinct missing or
expired-key handling. Application skips valid no-op keys while simulation can
reject them. Do not use simulation success as a substitute for application
validation.

[Deterministic maintenance](storage.md#expire-archive-restore-and-extend-contract-code)
moves expired persistent entries into the model archive and permanently discards
expired temporary entries. Temporary data, including authorization nonces, never
becomes restorable archive state. Deletion removes retained state so a later
access cannot resurrect an old archived value.

This supports complete portable lifecycle tests, including rent and signed
restore/extension transactions. The physical scheduling remains an explicit test
control: it does not reproduce Core's bucket lists, eviction cursor, archive
files or canonical archive metadata. Observe those separately with
[Core](native-core.md) or [Quickstart](../quick-start.md).

## RPC, retention and failure injection

[RpcModel](rpc.md) tests client decisions: simulation before explicit signing,
submission, pending status, controlled close, ingestion lag,
[bounded query history and backlog](rpc.md#script-failure-and-ingestion-cases),
and recovery after transport failures. The Rust world is authoritative for
source sequence, balance and contract/archive state; RPC owns queue and
ingestion state.

Injected busy responses, dropped acknowledgements and scripted capacity limits
are not simulations of quorum behavior, network partitions or production
throughput. They can prove that a client handles uncertain outcomes without
double-submitting, but cannot predict consensus behavior.

## Differential validation with Quickstart

Keep fast portable tests and a smaller canonical comparison suite.

1. Pin the [Quickstart image](../quickstart/networks-services.md) or native Core
   executable, [engine profile](../../test-ledger-engines.md), SDK version and
   contract Wasm digest. Record the actual protocol.
2. Align ledger sequence/time and exact
   [captured configuration](storage.md#configure-ttl-rent-and-resource-inputs).
   Initialize equivalent accounts/storage through each backend's supported path;
   record fixture funding and reserve-policy differences.
3. Run the same native operation/envelope and authorization inputs. Compare
   return XDR, operation errors, events, contract entries, TTLs, restored
   indices and modeled fee components only where the supported inputs are
   aligned.
4. Include unauthorized/replayed/expired auth, write-then-fail,
   declared-resource exhaustion, temporary expiry, persistent auto-restoration,
   explicit restore, extension and insufficient refundable fee cases. Use
   nonzero fee/rent prices.
5. Distinguish predicted simulation minimums from applied charges. Observe
   actual Core eviction independently of an Env sweep. Keep separate canonical
   tests for fee bumps, Classic operations, reserve/sponsorship rules and
   unsupported preconditions.
6. Save identity, configuration, exact inputs, outcomes and differences with
   [execution evidence](../recorder.md). A type check, bundle, or passing host
   test does not establish full-service differential parity.

Never advance a local engine by editing its protocol label. Host, simulation,
XDR, interpreter, guest target and bridge must stay aligned.
[Historical catalogs](../../test-ledger-engines.md) cover an explicit supported
set; snapshots do not migrate across profiles or incompatible schemas.

A qualified
[native standalone extension](native-core.md#opt-into-the-standalone-test-runtime)
can hold Core's idle virtual clock and seed/verify its restored query snapshot.
These test controls are custom native infrastructure; actual transaction
application, signatures, fees and host execution still belong to the pinned
Core/host build. This does not establish full RPC/overlay behavior or
compatibility between databases from different executable revisions.
