# Native pending queue candidate

This is a private, unadopted implementation in
[`src/pending_queue.rs`](src/pending_queue.rs). It currently owns a **Classic
generic-lane** lifecycle pool or an explicitly selected **Soroban admission**
pool. These are isolated modes; mixed pools and coordinated Soroban close are
not yet integrated. Bundled engines and the ordinary TypeScript RPC pending
model are unchanged. This candidate is not complete matched-Core queue
qualification or a Mainnet node profile.

## Ownership and native calls

Rust retains the original submitted envelope, canonical native identity,
underlying source slot, full maximum-bid commitments, age, bans and generic-lane
eviction fee floor. It reuses the existing native transaction signature,
precondition, fee and reserve validation.

| Native operation                                        | Inputs and effects                                                                                                                                                                                                                                                             |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pending_queue_configure`                               | An explicit profile; no default policy is invented. Configuration is instance-local and cannot replace an existing queue. Resetting the native world with its existing initialization operation starts a fresh world.                                                          |
| `pending_queue_submit`                                  | Exactly one original envelope blob and the existing local-time input when timeout enforcement requires it. Rust decides admission, duplication, source occupancy, replacement and affordability. Caller-supplied validity, fees or eviction choices are rejected.              |
| `pending_queue_inspect`                                 | Read-only logical state, original-envelope blobs, operation totals and derived full-bid commitments. These diagnostics are not a second admission authority.                                                                                                                   |
| Existing `plan_creation_batch` / `apply_creation_batch` | When a native queue is configured, preview inputs must equal its complete original pending snapshot. Queue changes invalidate the preview. A successful staged creation close performs queue removal, aging, ban shifts and current-state revalidation before committing once. |

The profile records the Core revision, supported protocol, network ID,
`classic-generic-v1`, `classic-generic-observed-v2`, or
`classic-generic-logical-v3`, `classic-generic-logical-ledger-v4`, or
`soroban-generic-logical-v5` pool kind, operation capacity, pending depth and
ban depth. Capacity/depth are explicit node or test inputs; they are not
silently derived from a current Mainnet claim. Envelope and contract
authorization policies stay bound to queue creation. Explicit bypass policies do
not prove strict authorization and cannot be changed by ordinary queue inputs.

The queue uses complete canonical signed-envelope hashes separately from public
network-domain signing hashes. A queued fee bump recognizes its exact signed
inner transaction; an ordinary queued transaction does not make an incoming
wrapper a duplicate. Legacy input retains its original bytes while the existing
[conversion boundary](src/envelopes.rs) supplies native V1 identity.

## Captured production priority context

The explicit `classic-generic-observed-v2` profile replays a known production
allocator context. Its `tie_context` contains `pointer_bits: 64`, a
decimal-string `seed`, and an ordered `allocations` list. Each allocation has
the original canonical signed-envelope `full_hash` byte array and a
decimal-string `pointer` label. Complete actual contexts are in the
[immutable Core fixture](fixtures/classic-queue-production-core.json). Rust
ranks by exact wide inclusion fee rate, then by the captured unsigned
`pointer XOR seed`, following the production comparator. It does not use the
upstream BUILD_TESTS hash tie-breaker or a caller-supplied winner/validity flag.

Only a fully validated accepted admission consumes the next allocation input.
The full signed identity must match; a label cannot alias another live record.
Normal refusal and invalid signature checks cannot consume the context or
partially evict pending work. Context exhaustion or a mismatched future input
fails before commit. This is a bounded captured node context, not a general
portable allocator model for arbitrary future submissions. Legacy profiles
without a context retain their explicit ambiguous-tie guard. No context is
guessed and no default artifact changes.

The
[permanent production-reference tests](src/pending_queue/tests/production_reference.rs)
compare the original Core outcomes and exercise invalid-candidate atomicity,
remaining future context after snapshot/fork, malformed bindings and label
collisions. The admission witness binds the complete profile digest and its
allocation index. This is native replay/consistency evidence, not external
historical authentication or completion of all queue requirements.

## Explicit logical allocation mode

`classic-generic-logical-v3` accepts future signed envelopes without a captured
allocation tape. It requires `tie_context` with `pointer_bits: 64`, a decimal
`seed`, and an **empty** `allocations` list. Rust derives opaque labels from
`0x600000000000 | ((slot + 1) << 12)`, orders equal rates by label XOR seed, and
never dereferences those labels. This explicitly selected mode implements
deterministic **production-comparator-valid outcomes**, not another Core
process's allocator layout or identical process-local choices. It is not
silently substituted for the captured mode or enabled by default.

Rust owns the next unused slot and a sorted released-slot set. A fully valid
candidate takes the lowest released slot, or the next unused slot, **before**
releasing replaced or evicted work. Invalid proposals do not consume slots.
Replacement, eviction, application, expiry and revalidation release their
records' slots; later unrecorded inputs can reuse them. Live labels remain
distinct. Checked cursor exhaustion fails without publishing partial state.

The original task's R06 permits comparator-valid outcomes while requiring the
native-layout limit to be explicit; R08 distinguishes exact logical snapshots
from physical process restoration. The source-body constraint harness compiles
Core's unchanged production comparator with lightweight frame getters and checks
real pointer inputs mapped to the logical ordering. It is a comparator
constraint witness, **not** a full Core node or allocator test. Actual captured
node references remain separate. The
[permanent logical-mode tests](src/pending_queue/tests/logical_reference.rs)
cover both tie orders, unknown future inputs, invalid proposals, replacement,
real close, slot reuse, expiry/revalidation, snapshot/fork and malformed state.
Retained Core inputs also verify unique-rate eviction and same/different-payer
replacement/close outcomes under this mode; they are not new Core observations.

## Ledger-scaled Classic limits and header upgrades

The explicit `classic-generic-logical-ledger-v4` profile uses the same logical
allocator, but replaces the static `maximum_operations` input with a positive
`pool_ledger_multiplier`. Do not provide both. The next admission's operation
limit is the current ledger capacity in
[`classic_planning_context`](src/transaction_set/classic_selection.rs), scaled
by that node multiplier with Core's signed-resource saturation bound. Ledger and
pending-pool limits remain separate. Earlier profile kinds keep their static
capacity contract; no default changes or guessed node policy are introduced.

[`plan_creation_batch`](src/classic/bridge/batch.rs) can bind an explicit
`ledgerUpgrade` object containing positive integer `baseFee`, `baseReserve`, or
`maxTxSetSize` fields. At least one is required; unknown fields, zero, strings
and unsupported protocol changes reject before replacing a valid preview. The
opaque preview capability binds the upgrade and complete original world.
Transactions execute under the old header; only then does the staged world apply
the new header and perform queue cleanup and revalidation. A failed commit
publishes no partial header or queue state. Upgrade receipts use a distinct
`native-creation-batch-upgrade-v2` witness and replay the same phase order. Old
receipts and calls without upgrades keep their existing format.

Core does **not** reset the Classic queue when the ledger limit changes. Work
can legitimately remain above a newly reduced pool capacity. The next admission
uses the refreshed limit and may need multiple evictions. A base-fee increase
can instead invalidate retained low-fee work during post-close validation
without debiting its source. Native snapshot version4 preserves such retained
state; restore bounds its total using the current capacity and the original
native admission-world capacities, rather than trusting a supplied retention
ceiling. This is internal replay consistency, not authenticated ledger history.

The [upgrade comparisons](src/pending_queue/tests/upgrade_reference.rs) preserve
four actual Core sequences: 50 admissions and eight closes across P28/P29. They
compare original signed envelopes, exact statuses/error XDR, old-header fees,
all account fields, transaction sets, metadata, snapshot/fork and receipt
replay. Soroban's separate reset-and-rebuild path, protocol transitions and the
broader node-policy/resource matrix remain unfinished.

## Native Soroban admission pool

`soroban-generic-logical-v5` explicitly selects a single Soroban pool. Supply
the positive `pool_ledger_multiplier`, empty logical allocation tape and
complete captured transaction-cost/resource settings. A static
`maximum_operations` field is forbidden in this mode. Classic inputs remain
unsupported here rather than being routed into an incomplete mixed-pool model.

The shared [native resource implementation](src/transaction_set/soroban_pool.rs)
owns seven dimensions: operation count, instructions, signed-inner envelope
bytes, disk-read bytes, write bytes, disk-read entries and write entries. Node
scaling follows Core's double rounding and signed64 saturation, including the
Classic ledger-scaled profile. Replacement discounts each dimension by the old
record without crediting negative deltas. Checked sums and component-wise
eviction accounting do not substitute a transaction-count cap for other limits.
Fee-rate ranking uses inclusion bids; insufficient-fee quotes include the
incoming resource allowance. Full maximum bids remain payer commitments rather
than ledger debits.

The [live Core comparisons](src/pending_queue/tests/soroban_reference.rs)
preserve six independent P28/P29 sequences and58admission results. They cover
resource validation after duplicate/older-sequence precedence but before
occupied source refusal, invalid-proof proposal atomicity, eviction/floors,
source-limiter refusal before outer proof, and a separate successful fee-bump
resource discount with payer release. The original limiter-refused transaction
was preserved; changing its actor/fee was not used to make the implementation
pass. Live count/ byte cases and existing pure seven-dimension bounds are
separate evidence, not complete live Core coverage of every resource
combination.

Queue snapshotv5 adds a configuration fingerprint and preserves logical slot
ownership and full original admission witnesses. Restore validates all resource
sums and rejects mixed/forged configuration. Loading changed settings is staged
and fails without mutation until the required rebuild exists. Forks
independently continue the same original signed inputs. This is replay
consistency, not external historical authentication.

**Soroban application, coordinated close/aging and reset-and-rebuild remain
unfinished and explicitly guarded.** The Classic creation bridge does not grant
Soroban execution. Filters, DEX and cross-pool interactions, client migration,
native coverage/performance and the full original acceptance inventory remain
open. No new private WASM or default adoption follows from admission tests.

## Atomicity and lifecycle

Pending commitments do not debit balances or consume sequences. Replacement and
generic-lane evictions remain staged until signatures, native validation and
shared-payer affordability pass. Failed replacement retains old work, age and
unrelated commitments. Ordinary limiter refusal may insert the candidate's local
ban, following the separately represented Core boundary.

The [native creation-batch bridge](src/classic/bridge/batch.rs) owns close
integration. Included success and failure consume the relevant source slot;
remaining work ages through actual native close transitions. Wall-clock passage
and direct ledger-clock setters do not implicitly count as queue closes. Applied
hashes and age-expired hashes retain their different ban insertion order. The
generic eviction floor clears at close. The queue then validates the surviving
nomination candidates against the new native state. Individually invalid work is
banned; only individually valid work contributes its full maximum fee to the
payer total. If that combined total exceeds available balance, every affected
valid record is banned together. No greedy choice, debit or sequence consumption
occurs during this bookkeeping. The complete queue/ledger transition remains
inside the staged commit; infrastructure failure cannot publish a partial close.

## Snapshots

Native worlds without this queue keep schema3. Queue-bearing worlds export
schema4, so old schema3 consumers cannot silently drop pending state. Restore
validates profile, source/full-hash uniqueness, ages, bans, pool totals,
fee-commitment arithmetic and the original native admission-state witness before
replacing state. Original signed inputs and both creation-time auth policies
remain bound. Forked worlds own independent state.

The observed profile uses internal queue version2, with an `allocationCursor`
and per-record allocation indices; legacy queues retain version1. Width, integer
encoding, profile/version agreement, cursor bounds, full signed identity and
unique live pointer labels are checked before restore. Future captured
allocations and cursor state are copied independently, so restore/fork reproduce
the recorded future decisions. Unknown or inconsistent versions never silently
discard this state.

Logical mode uses internal queue version3 and adds `freeAllocations` alongside
`allocationCursor` and per-record indices. Import rejects duplicates,
out-of-range indices, live/free overlap, missing slots and mixed
captured/logical profiles. Live indices plus released indices must form the
complete issued partition; validation uses bounded collections rather than
iterating a claimed huge cursor. The allocator state and seed are preserved
independently by restore/fork.

These checks establish logical consistency, not external historical
authentication. Public Env/RPC snapshot migration and full reset/dispose/fault
qualification remain unfinished.

## Unqualified boundaries

- Bounded actual-Core queue qualification now covers 242 admission responses and
  42 ledger closes across P28/P29, not the complete original queue matrix. The
  [admission comparisons](src/pending_queue/tests/core_reference.rs) retain
  original signed envelopes, statuses, errors, fees, account state and metadata.
  The [lifecycle comparisons](src/pending_queue/tests/lifecycle_reference.rs)
  verify ledger-bound expiry and source-slot release, four-close pending expiry
  and ten-close ban release. Independent-key metadata iteration is normalized;
  all fields, phase/event order and each key-local change stream remain exact.
  The pinned Core binary includes the existing task manual-clock/delta adapter;
  ordinary admission entrypoints are used without force or loadgen. No
  stock-binary, peer-network or consensus qualification is claimed.
- The isolated Soroban admission pool is implemented at the scope above; its
  coordinated lifecycle/rebuild, DEX limited lanes, configured filters and all
  cross-pool/error precedence remain incomplete.
- Generic unique-rate eviction/floors and captured production tie outcomes match
  the bounded Core fixture. Explicit logical mode supplies a deterministic valid
  outcome contract for unrecorded future inputs, including the tested
  replacement/close paths. It does not reproduce arbitrary Core heap layouts.
  Native coverage/performance, full tie/lifetime combinations and the original
  case matrix remain incomplete. Legacy mode still rejects ambiguous ties;
  captured mode never silently fabricates future inputs.
- Native surviving-invalid revalidation is implemented and its ledger-bound
  expiry path matches Core. The full time-offset/source-removal/fee-only matrix,
  Soroban/protocol/node-policy upgrade rebuilding, concurrency/fault cases and
  remaining original lifecycle combinations stay open. Group full-bid
  affordability has a native regression, not a new actual-Core post-close
  shared-payer reference.
- Ordinary RPC/client integration, new private WASM qualification and default
  adoption are not implied. No publication or remote change is involved.
