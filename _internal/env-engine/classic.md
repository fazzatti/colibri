# Classic creation state transition

`src/classic.rs` is a private native state component. It has no raw bridge
dispatch, public operation capability or authorization bypass. Normal portable
Classic envelope admission/application is still required before this component
can be exposed through Env. The current public bundles retain their qualified
Soroban transaction subset.

The source target is Stellar Core `a9d72b0cac3a89ebbcf926af449ac73089e0f8f7`,
P28/P29:

- [CreateAccountOpFrame.cpp](https://github.com/stellar/stellar-core/blob/a9d72b0cac3a89ebbcf926af449ac73089e0f8f7/src/transactions/CreateAccountOpFrame.cpp)
- [SponsorshipUtils.cpp](https://github.com/stellar/stellar-core/blob/a9d72b0cac3a89ebbcf926af449ac73089e0f8f7/src/transactions/SponsorshipUtils.cpp)
- [TransactionUtils.cpp](https://github.com/stellar/stellar-core/blob/a9d72b0cac3a89ebbcf926af449ac73089e0f8f7/src/transactions/TransactionUtils.cpp)
- [LedgerTxn.cpp](https://github.com/stellar/stellar-core/blob/a9d72b0cac3a89ebbcf926af449ac73089e0f8f7/src/ledger/LedgerTxn.cpp)

Copyright 2014, 2020 Stellar Development Foundation and contributors;
Apache-2.0. Native entry representation, checked arithmetic and staged world
commit are Rust adaptations. Execution semantics for contract WASM remain
upstream; this component never invokes the host or bills Soroban resources.

| Native branch                                           | Rust mechanism / permanent tests                                                                           |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Negative balance or destination equals effective source | `Malformed`, before existing-destination lookup; validity/atomicity tests                                  |
| Existing destination before reserve/funding             | `AlreadyExist`; native Core witness retains zero starting balance to test precedence                       |
| Initial fields / creation-ledger sequence               | Shared `accounts::initialize`; prior full-entry Core initializer comparison and creation witnesses         |
| Unsponsored destination minimum reserve                 | Shared native minimum-balance helper; zero, below/exact/above boundary witnesses                           |
| Sponsored destination                                   | Two sponsor/sponsored units, native account and ledger-entry extensions; actual native sponsored witnesses |
| Sponsor available balance before count limits           | Low reserve then `OpTooManySponsoring`; counter/precedence tests                                           |
| P18+ sponsoring + subentries sum bound                  | Checked native-width counters; invalid partial-state boundary tests, not complete-ledger validity proof    |
| Same source and sponsor                                 | Funding loads current staged sponsor state; exact boundary and failure rollback witnesses                  |
| Funding after destination sponsorship                   | Shared native available/debit helpers; original source, liabilities and extensions retained                |
| Native timestamps including zero funding                | Mutable loads stamp the application ledger as `LedgerTxn::maybeUpdateLastModified` does                    |
| Refusal or infrastructure error                         | No candidate publication; snapshot equality and every-account comparisons                                  |

Earlier protocol branches are outside the compiled P28/P29 profiles. A newly
initialized destination has zero subentries and sponsorship counts. Accordingly,
the new-account sponsorship path cannot hit the ordinary subentry or existing
beneficiary sponsored-count limits; its sponsor count and sum limits still
apply. This does not waive those limits for other operations.

The state-function caller must supply the validated effective operation source
and actual sponsorship context. Begin/end/revoke context lifecycle, source
existence and authorization phases are not implemented by passing that context
to this state function. Neither the ordinary transaction source nor a fee payer
is silently substituted for the funding account. The surrounding transaction
must perform real signature checks, fee collection, sequence processing,
multi-operation rollback and canonical operation/event metadata. Those
requirements remain open at the public boundary; the component's staged rollback
alone is not complete transaction rollback.

## Private ordinary-v1 parent candidate

`src/classic/transaction.rs` surrounds the state function with a native
candidate for ordinary v1 CreateAccount and begin/end sponsorship transactions.
It has no raw bridge or public SDK dispatch. It checks the original
network-domain signatures, source sequence and full fee bid, uses the shared
ordinary inclusion authority, and preserves fee/sequence and one-time signer
effects when operation effects fail. A single signature checker is reused across
account roles; an explicit missing operation source uses Core's real public-key
proof rule.

Sponsorship context checks include duplicate/recursive contexts, native
begin/end roles and transaction-end completion. Matching preauthorized signers
are removed at the signature phase, including their native signer/sponsor
counters and vectors. Every account update loads current staged state so a
signer sponsor or funding source shared with another role cannot overwrite
earlier changes.

This candidate targets one transaction from a stable pre-admission state. It
does not replace transaction-set fee collection or late application rejection
rules, fee-bump containers, advanced preconditions, every allowed Classic
operation, canonical operation/events/transaction metadata or RPC history. Those
required integrations remain unfinished. No empty fabricated event list,
permission bypass or accepted scope exception is used to describe them.

The source-to-rule authorities are Core `TransactionFrame::checkSignature`,
`checkSignatureNoAccount`, `checkExtraSigners`, `processFeeSeqNum`,
`processSignatures`, `removeOneTimeSignerFromAllSourceAccounts`,
`OperationFrame::checkSignature`, the begin/end sponsorship frames and
`SponsorshipUtils::removeSignerWithPossibleSponsorship`, at the same pinned ref.
The common proof-role helper also distinguishes low/medium/high operation
thresholds, including an explicitly present zero SetOptions threshold. Its
extra-signer primitive is not advanced-precondition transaction support.

The fixture producer in
[`scripts/generate-create-account-vectors.ts`](scripts/generate-create-account-vectors.ts)
executes real signed Core transactions, with high test limits disabled. It
derives the state before creation from original fee-processing and transaction
metadata, separately retains the actual state before the transaction, and
captures all affected account entries afterward. It includes actual sponsorship
operations and original distinct/shared funding, sponsor and fee-paying
identities. Offers/trustlines/signers establish native rich reference state
only; they do not establish portable support for those operations.

Run the producer with explicit qualified `COLIBRI_CORE_BINARY` and
`COLIBRI_CORE_MANIFEST`, supplying a private output path as its argument. It
never overwrites a package fixture implicitly. Inspect and retain the output and
its source/command/executable provenance before adopting it at
`fixtures/create-account-core.json`. Native tests require both complete profile
case sets. During candidate qualification, `COLIBRI_CREATE_ACCOUNT_VECTORS` may
point to that same private producer output; absence is a failure, not a skip.

The component witnesses compare the private state transition and operation
result. The parent candidate additionally compares original signed-envelope
execution from the actual pre-fee ledger, complete transaction results, charged
fees, source sequences and all account bytes. New parent tests must be run
against regenerated witnesses; a component pass cannot qualify the parent. The
private parent additionally constructs V4 transaction metadata, separate
fee-processing changes, native transfer events and fee events. Its bounded
84-case P28/P29 Core corpus passed complete native suites (138/139 tests),
portable regression (109 tests/580 steps) and checked documentation examples.
This is private native creation/sponsorship proof, not public Classic support.
The producer captures both explicit upstream `EMIT_CLASSIC_EVENTS` settings, all
memo variants, successful zero-value sponsored creation and included operation
failures, with replay and physical restoration of the setting. Comparison checks
every metadata field, ordered operation/event sequences and each ledger key's
original change stream. Only distinct ledger keys are grouped: Core's
`LedgerTxn::getChanges` iterates an unordered map; Rust emits a stable key
order. This does not waive timestamps, unchanged mutable-load updates,
STATE/UPDATED ordering or transaction-phase boundaries.

Native event adaptation follows
[EventManager.cpp](https://github.com/stellar/stellar-core/blob/a9d72b0cac3a89ebbcf926af449ac73089e0f8f7/src/transactions/EventManager.cpp)
and
[TransactionMeta.cpp](https://github.com/stellar/stellar-core/blob/a9d72b0cac3a89ebbcf926af449ac73089e0f8f7/src/transactions/TransactionMeta.cpp).
No public/raw Classic dispatch or portable metadata integration is established.
Subsequent integration tests must still use the original bytes and roles, and
prove ordinary client, snapshot, HTTP, WASM, coverage and full variant
acceptance. The caller's fixed current reserve and unimplemented prepared
settings remain explicit limitations pending integration.

## Private SetOptions and signer lifecycle candidate

`src/classic/set_options.rs` implements the target's complete SetOptions field
shape, with attributed decisions from
[SetOptionsOpFrame.cpp](https://github.com/stellar/stellar-core/blob/a9d72b0cac3a89ebbcf926af449ac73089e0f8f7/src/transactions/SetOptionsOpFrame.cpp)
and the same pinned sponsorship helpers. `src/classic/signers.rs` owns signer
add/update/removal for both this operation and matching one-time signer cleanup.
Its bounded100-case original Core comparison and complete native144/145 suites
passed, including exact default-fixture execution in both native binaries. This
does not establish public Classic support, all signer/operation variants,
Testnet or coverage readiness. No capability or public bundle changed. Shared
helper changes in later slices require their own regression outcome.

Core's validation result uses a nominal `feeCharged` even for rejected
transactions: `checkValidImpl` initializes `getFee(..., applying=false)` to the
base inclusion fee multiplied by the operation count. This field does not prove
any debit. The private parent preserves this result separately from its
`included` decision and fee-processing changes. Original rejected Core cases
must still leave every native account byte unchanged. Earlier private rejection
tests expected zero; the exact original Core replies and pinned source establish
the corrected expectation. This does not change public transaction behavior.

| Rule                        | Native candidate behavior / comparison                                                                                                                   |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Field validity / precedence | Flag mask, overlapping flags, byte-width thresholds, self/invalid-weight/empty-payload signer, ASCII non-control domain; original Core rejection results |
| Inflation destination       | Existing/self target accepted, missing target refused; lookup is read-only and does not stamp the target                                                 |
| Issuer flags                | Sequential clear/set, immutable permission, clawback/revocable relationship; all field changes roll back if a later check fails                          |
| Thresholds / master weight  | Omitted remains unchanged; explicit zero and255 retained; operation threshold uses native pre-application signing state                                  |
| Signer lifecycle            | Four key types, sorted native order, add/update/weight-zero removal,20-signer limit; existing sponsor retained on weight update                          |
| Reserves / sponsorship      | Native1000-subentry and P18+ sum limits, available balance, sponsor capacity, aligned signer vectors and shared removal counters                         |
| Same-account phases         | All writes load current staged owner/sponsor state, preserve unrelated native fields, retain fee/sequence when operation effects fail                    |
| Metadata                    | Explicit mutable source load retained on no-op, original per-key/phase changes and ordered native fee events compared                                    |

The separate producer
[`generate-set-options-vectors.ts`](scripts/generate-set-options-vectors.ts)
builds actual native starting state and original signed envelopes, including
rejected validity/proof cases, reserve boundaries, existing and sponsored
signers, maximum signer count, threshold changes and combined-operation
rollback. It writes only its explicit private output path. During qualification,
`COLIBRI_SET_OPTIONS_VECTORS` selects that immutable output. Missing data fails
the permanent test; it is never skipped or fabricated. Adoption into
`fixtures/set-options-core.json` requires the actual comparison to pass.

The negative partial-state subentry/counter units are source-backed probes, not
independently validated whole-ledger Core fixtures. Subsequent signer
transactions, public clients, fee bumps/V2, all operation interactions, Testnet,
native/WASM coverage and complete task1112/1117/1121 acceptance remain required
beyond this bounded candidate.

## Private ChangeTrust and subentry candidate

`src/classic/change_trust.rs` ports
[ChangeTrustOpFrame.cpp](https://github.com/stellar/stellar-core/blob/a9d72b0cac3a89ebbcf926af449ac73089e0f8f7/src/transactions/ChangeTrustOpFrame.cpp)
for both credit asset widths and pool shares. Its validity phase uses the same
native asset-code predicate as SAC admission, plus the native source/limit and
constant-product parameter rules. Existing trustline limit changes, liabilities,
issuer checks and deletion dependencies remain separate from new-line creation.
Issuer flags affect the initial line at the actual native creation phase.

`src/classic/entries.rs` stages native trustline/offer/data subentry reserve
ownership. It creates/removes the actual entry, retains sponsor descriptors,
updates the correct owner's and sponsor's counters, and uses shared P18+
subentry/sponsoring limits. The generic native representation does not expose
excluded standalone operations. Account and signer paths share those limits;
claimable-balance ownership remains a distinct required lifecycle.

Pool-share creation/removal uses two reserve units and the real parameter hash,
creates/removes or updates the pool record, and promotes/increments/decrements
underlying credit-line use counts. Issuer/native underlying assets do not
require a holder trustline. Missing or unauthorized underlying lines, nonzero
dependencies, counter overflow and late reserve refusal retain atomic rollback
across pool, line, owner and sponsor state. Native operation metadata retains
mutable line loads even when their bytes do not change.

New native units and prior full suites passed150/151 tests. The subsequent
permanent comparison uses64 original actual Core cases per profile, covering
both credit widths, balances/liabilities, issuer flags and absence,
sponsor/reserve bounds, pool-share creation/deletion/shared references,
dependency rollback and raw malformed parameters. NativeCore submission,
checkpoint validation and restored history hash decoded wire directly, keeping
SDK operation interpretation outside Core's protocol authority. The fixture
producer signs the intended original wire body explicitly; malformed pool cases
never change actors or parameters to fit SDK constructors. SDK hash-domain and
rejected-checkpoint unit checks pass.

The128-case Core corpus, exact native result/state/V4 comparison, rejected
raw-envelope physical/replay restoration, full portable regression and checked
public native guide passed: native151/152, portable110/584 and165 checked
examples. The exact permanent128 fixture also passes both unchanged native
binaries with default lookup. This is bounded component/native-transport proof.
Remaining variants, frozen-key overlay admission, prepared headers/settings,
full phase/invariant checks, normal portable SDK/Colibri/RPC/HTTP/WASM exposure,
snapshots/Testnet and coverage remain required. Source-backed and partial-state
units do not replace these comparisons or complete task1117/1121. Public ABI9
remains unchanged.

## Private AccountMerge candidate

`src/classic/merge.rs` ports P28/P29
[MergeOpFrame::doApplyFromV16](https://github.com/stellar/stellar-core/blob/a9d72b0cac3a89ebbcf926af449ac73089e0f8f7/src/transactions/MergeOpFrame.cpp)
and reuses native signer, balance and sponsorship state. Destination existence,
immutable flags, non-signer subentries, source/ledger-set sequence guards and
existing/future sponsorship obligations retain their native error precedence.
All signers are removed through the shared sponsor-aware lifecycle, then the
destination receives the actual current source balance. Deleting a sponsored
source releases its two reserve units. Every shared-role account is reloaded
after prior mutations; destination refusal rolls the entire operation back.

Generalized state is explicit in `merge::Context`: future-reserve sponsorship
and maximum transaction sequence to apply. The private parent currently has a
stable one-transaction context and derives that transaction's real sequence map.
Full ledger-set maximum sequences still belong to task1115 integration. Explicit
unit probes for an arbitrary future maximum are source-backed branch tests, not
a completed multi-transaction Core comparison or an accepted omission.

Native transfer events drop source/destination mux labels from address topics,
but retain a destination mux ID in the data map, including ID0. That ID takes
precedence over a transaction memo. Unmuxed destinations retain the native memo
rules already compared for creation. These event changes remain private Rust;
public WASM assets have not been replaced.

Five new state units and the47-case-per-profile original Core comparison pass
in both full native suites (157/158). Cases include both payer/source roles, destination
sponsor overlap, four/twenty signer cleanup, disabled master and high threshold,
real matching preauth cleanup on success/included failure, sponsored
zero-balance source, destination buying-liability capacity, exact fee-payer
capacity, source recreation, later rollback, current-ledger sequence refusal,
missing sources, real bad/unused proofs, mux IDs and every memo variant.
Destination capacity is produced by native issued assets/offers; native balances
are not forged or silently increased. Excluded setup operations remain
reference-only fixtures.

Exact94 Core result/state/fee/V4/event comparisons and all prior312
creation/SetOptions/ChangeTrust cases pass. The unchanged permanent fixture
(SHA25612f9b3ac14fcedc236374f31380fd5e4380287900febe7d12cd6ad3547ce07eb)
also passes both already-built native binaries through default lookup.
Full ledger-set/fee-bump/V2/overlay/settings/invariant/public consumer/WASM/
Testnet/coverage obligations remain required. This is not public AccountMerge
support or complete task1112/1117/1121 acceptance.

## Private RevokeSponsorship candidate

`src/classic/revoke.rs` ports P28/P29
[RevokeSponsorshipOpFrame](https://github.com/stellar/stellar-core/blob/a9d72b0cac3a89ebbcf926af449ac73089e0f8f7/src/transactions/RevokeSponsorshipOpFrame.cpp)
and [SponsorshipUtils](https://github.com/stellar/stellar-core/blob/a9d72b0cac3a89ebbcf926af449ac73089e0f8f7/src/transactions/SponsorshipUtils.cpp).
Eligible existing account, credit/pool-share trustline, offer, data and claimable
balance entries and all four signer keys retain native target validation,
permission, no-op, reserve removal, establishment and transfer behavior. Excluded
standalone creation operations remain outside the portable operation allowlist.
The effective operation source's future sponsorship context chooses the new
reserve backer. No implicit beneficiary signature or value transfer is invented.

Account/pool-share targets cost two reserve units; ordinary subentries and
signers cost one; claimable balances require claimant-dependent units and can
only transfer their sponsorship. Ownership changes preserve existing subentry
counts, balances, signer weights and unrelated sponsor vectors. Establishment
checks the new sponsor's available reserve and counter limit; removal checks
the beneficiary's available reserve; transfer does not load/check the
beneficiary account for entry targets. Successful no-ops retain extension
versions and the mutable target's native metadata. Shared account roles reload
staged state so sponsor descriptors cannot erase counters or fee settlement.

The private ordinary-v1 parent dispatches this transition with actual signature
proofs, contexts, retained fees/sequence and atomic operation rollback. Eight
new parameterized state/transaction regressions passed in both full native
suites (165/166), retaining all406 prior original Core comparisons.
They cover every eligible target/key, reserve boundaries, underfunded no-ops
and transfers, claimable balances, malformed/missing targets, permissions,
corrupt counter/vector rollback, multiple sponsors and signed batches. These
are native units, not actual Core Revoke comparison evidence. A181-case per
protocol original Core producer/test passed. It covers
all eligible ledger-entry and signer targets, reserve boundaries, fee/sponsor
overlaps, legitimate underfunding after reserve upgrades, permission/missing/
malformed targets, real signature failures, multiple signer sponsors and late
rollback. All362 new and406 retained original Core cases pass in native166/167.
The exact3328344-byte fixture (SHA256
f6b1e092a650750f789dc252ed95440ecf1533bb180998c34f61440dcb1b26b3) also
passes both unchanged native binaries via default lookup. This establishes
bounded private component parity; remaining variants and
frozen-key/settings/phase/invariant,
fee-bump/V2/set-planner, normal portable SDK/RPC/WASM consumers, Testnet and
coverage gates. Public ABI9 assets and portable Classic exposure are unchanged.

## Private SetTrustLineFlags candidate

`src/classic/trust_flags.rs` and `trust_flags_cleanup.rs` adapt pinned
[SetTrustLineFlagsOpFrame](https://github.com/stellar/stellar-core/blob/a9d72b0cac3a89ebbcf926af449ac73089e0f8f7/src/transactions/SetTrustLineFlagsOpFrame.cpp),
[TrustFlagsOpFrameBase](https://github.com/stellar/stellar-core/blob/a9d72b0cac3a89ebbcf926af449ac73089e0f8f7/src/transactions/TrustFlagsOpFrameBase.cpp),
[TransactionUtils](https://github.com/stellar/stellar-core/blob/a9d72b0cac3a89ebbcf926af449ac73089e0f8f7/src/transactions/TransactionUtils.cpp)
and [OfferExchange](https://github.com/stellar/stellar-core/blob/a9d72b0cac3a89ebbcf926af449ac73089e0f8f7/src/transactions/OfferExchange.cpp).
Validation retains native issuer/trustor/asset/mask restrictions. Permission
checks use the issuer's actual revocable flag before target lookup and inspect
the explicit requested masks; resulting auth flags are checked independently.
This operation requires the native LOW threshold, correcting its former
private role-table grouping with medium operations.

Full deauthorization removes the holder's offers on both sides of the asset,
releases exact liabilities, subentries and sponsorships, and redeems affected
pool shares in sorted native LedgerKey order. Native proportional withdrawal
uses signed-width checked integer arithmetic. Issuer/zero redemption exceptions,
pool use/reference counts, deterministic revoke-preimage claim IDs, claimant
and clawback flags, old reserve backers and active future sponsorship contexts
remain distinct. The non-sandwich path reuses released pool reserves even when
an upgrade has underfunded its backer; a new backer must pass actual reserve
and sponsoring-count checks. One staged operation owns every state/event effect.

The ordinary-v1 parent supplies the actual transaction source, sequence,
operation index and sponsorship map; it retains fee/sequence and rolls operation
state/events back on failure. Generalized Classic events now support native
asset contract IDs/SEP11 names, pool-to-claim transfers, issuer burns and
set_authorized, including no-op flag updates. Shared-role writes reload current
state after liability, reserve and pool changes.

Eleven new parameterized native units passed in full native177/178: masks and
permission precedence, all auth transitions, offer sides/liabilities/sponsors,
rounding/caps, owner/sponsor pool claims, zero/issuer exceptions, sorted pool
events and final/shared references, late claim reserve/counter failure and
recovery, and a real signed low-versus-medium threshold case. These state-level
fixtures and source reasoning do not establish whole-ledger validity or new Core
parity. The original Core112 cases/profile (224 total) producer/comparison is
passed, covering all auth transitions, issuer/clawback
variants, source/low-threshold proofs, both offer sides, native/credit/issuer
pools, zero/shared/rounded/final/multiple pool states, original/new reserve
backers and legitimate underfunding, fee overlaps, sorted events and late
rollback. Every target STATE key must have actual captured pre-fee state.
All224 new and768 retained Core cases pass in full native178/179. Exact permanent
fixture SHA2563a0a10f9b7315b4488684d0d5d4bdcad9c220b9bc2eb71a5ae2f44f842eddb50
also passes both same binaries through default lookup. This remains bounded
private native component evidence. Broader native comparisons,
all remaining variants, frozen-key/settings/phase/invariant,
fee-bump/V2/set integration, public consumers/WASM, Testnet and coverage gates
remain required. Public portable ABI9 assets are unchanged.

## Shared native precondition candidate

`src/preconditions.rs` adapts pinned
[TransactionFrame](https://github.com/stellar/stellar-core/blob/a9d72b0cac3a89ebbcf926af449ac73089e0f8f7/src/transactions/TransactionFrame.cpp)
P28/P29 shape, bounds, sequence and account-age decisions as pure functions.
Duplicate extra keys and empty signed-payload keys are malformed; different
payloads on the same Ed25519 key remain distinct. Ledger minimums are inclusive,
maximums exclusive and zero maximums unbounded. Native lower-bound precedence
spans both time and ledger checks. Minimum sequence relaxes only its actual
range; the starting-sequence replay guard still applies. Age/gap reads retained
V3 sequence metadata (native zero defaults otherwise) with explicit unsigned
underflow checks, even for zero/default conditions.

The approved timeout control applies only to Time/V2 time bounds. When enabled,
the adapter's local clock is enforced; when bypassed, ledger bounds, minimum
sequence, logical ledger age/gap, shape and extra proofs remain enforced.
The private ordinary parent now uses these decisions for complete V2 conditions
and real extra-signature matching. Missing operations and invalid ordinary
extensions return their native result codes; empty-operation rejection quotes
the native one-operation minimum without debit or sequence effects.

Six pure boundary tests and five signed parent regressions passed in native
189/190 before the subsequent phase refactor. Shared helpers do not merge Core phases: queue admission can use
the next validation ledger with the last closed header's time, while application
uses the final header/time. Starting-sequence validation depends on the actual
header, not a guessed clock or validation override. Explicit admission and
application context/phase integration and exact original Core comparisons remain
required; applying against a changed clock is not evidence of admission parity.
Public Soroban parsing still rejects V2, and public portable ABI9 assets remain
unchanged. Full outer/inner fee-bump rules, source/bypass/resource/queue/history/
public-client integration, Testnet and coverage are separate retained gates.

### Private admission, fee and application phases

The native-tested refactor separates pure `validate_v1`, owned
`prepare_fee_v1` and current-state `apply_charged_v1` paths. `LedgerContext`
keeps the actual header sequence/time distinct from the next validation-ledger
override. Bounds/gap use the override; starting-sequence validation uses the
header. The stable one-transaction convenience validates and applies against
its current context; it does not claim to implement a queue or ledger planner.

Native fee processing permits reserve underfunding, caps debit at current
balance and saturates a selected base fee before taking the bid minimum.
Its owned phase value binds the exact signed wire, closing network/protocol,
base fee, timeout policy and clock. It is consumed once and is not serialized
adapter authority, admission proof, or history/snapshot provenance. Classic
fees do not depend on Soroban budgets/costs. Application rechecks actual state
after fee processing, performs sequence updates at Core's stage boundary,
checks every operation proof, and removes matching one-time signers on every
P13+ application validation failure. Early failures retain their real fee,
sequence/cleanup changes and native metadata; they never resurrect a removed
source from an old fee entry. Body validity still runs at operation application.

Nine new native regressions passed in full native198/199 for clock separation,
starting-sequence failure/cleanup, changed age/auth/thresholds, all operation
proofs, debit/reserve limits, signed-wire/network/clock binding, removed sources,
and independence from Soroban cost inputs. Internal consistency errors remain
Rust errors; they are not evidence of a complete native fatal/internal-error
policy. Exact phase-specific Core comparisons, original interleavings, complete
ledger-set fee/order/max-sequence context, public/host/fee-bump/history integration
and all task readiness gates remain required. No new public capability is exposed.


### Original Core phase qualification candidate

[`scripts/generate-precondition-vectors.ts`](scripts/generate-precondition-vectors.ts)
now prepares74 original cases per protocol (148 total) using the pinned actual
Core executable, ordinary limits and real synthetic signatures. The producer
retains the actual last closed header, its next-ledger validation sequence,
actual application header, full signed wire, full result, fee changes, V4 metadata
and all touched account entries. Admission is compared without mutation; selected
transactions then use their actual closing header for fee processing/application.
Three cases explicitly target a sequence admitted under the previous header that
becomes the new header's starting sequence. The first Core run disproved the
initial expectation of automatic inclusion/application failure: upstream
`TransactionQueue::getTransactions` omits that sequence from nomination. These
same original cases now assert queue acceptance, empty closed-ledger metadata,
no inclusion/result and unchanged fees/sequence/preauth/sponsor state. The
private source-backed `transaction_set::collectable` predicate models only that
collection boundary; it neither grants admission nor implements a full planner.
The existing direct application-stage failure/cleanup regressions remain; they
are not counted as new actual-Core application proof.

The corpus includes strict/minimum/i64 sequence boundaries, V3 and native-zero
age/gap, ledger bounds and precedence, all extra-key shapes and proof failures,
and unused signatures. Minimal time comparisons explicitly match the approved
local test clock to the observed Core header; they do not equate Env's local
clock policy with Core's close-time estimates. The producer and native comparator passed all148 cases, with62 included,
80 admission rejections and6 nomination exclusions across both protocols. Full
native201/202 passed, retaining992 prior cases (1140 bounded Core cases total).
The exact1100139-byte permanent fixture SHA256
cd2da90843f5300000a1954cba00ea6136f50d5b4599df18ba4d285c52245ad4
also passes both same native binaries through default lookup. Candidate
output is required through `COLIBRI_PRECONDITIONS_VECTORS`; no missing oracle
is skipped or fabricated. Only a qualified immutable output may be adopted at
`fixtures/preconditions-core.json`. Full queue/set ordering, interleavings,
fee bumps, host/public adoption and all remaining task gates remain open.


## Private fixed selected Classic batch candidate

`src/transaction_set/selected_classic.rs` adapts the pinned Core
[TxSetFrame](https://github.com/stellar/stellar-core/blob/a9d72b0cac3a89ebbcf926af449ac73089e0f8f7/src/herder/TxSetFrame.cpp)
sequential serialization and order for supplied ordinary, unique-source selected
sets with one inclusion-fee component and the real empty P23+ Soroban parallel
phase. Full signed envelopes determine wire hash ordering; full-envelope hashes
XOR the canonical generalized-set contents hash determine application order.
Input order and fee bid do not replace this algorithm. Duplicate underlying
sources, including muxed aliases, are rejected. This is an internal selected-set
component; it does not select a congested set or accept a caller-provided order.

`src/classic/batch.rs` validates selected ordinary envelopes against the actual
last closed header and next validation sequence, stages one explicit close,
collects every fee before applying any body, and then rechecks current state in
the derived order. All selected source sequences supply merge's native maximum
sequence context, including another transaction's source. Owned fee phases and
all entry/clock changes commit together; failure of an internal consistency step
publishes no candidate. It currently receives a private previous-header hash,
not a public or snapshot provenance token. World-owned complete ledger records,
complete candidate preparation and all planner/history integrations remain open.

Two new unit tests and the original-Core comparator passed in full native
204/205. The
[`scripts/generate-classic-batch-vectors.ts`](scripts/generate-classic-batch-vectors.ts)
producer type-checks and prepares384 original cases (12 scenarios,16 network
seeds,2 protocols). It varies submission/signature order and uncongested fee
bids, requires both naturally derived actor/target orders for each scenario,
and captures exact set wire/hash, complete results, all fee stages, V4/events and
physical final account state. It covers threshold/master/signer revocation,
sponsored/ordinary preauth cleanup, removal/replacement of a source, an absent
operation source, unused proof after threshold lowering, and cross-transaction
merge maximum sequences. It never forces Core's order. Missing or mismatched
required order coverage fails qualification; no case is silently skipped.

Candidate data must be supplied via `COLIBRI_CLASSIC_BATCH_VECTORS` until an
exact qualified output can be adopted at `fixtures/classic-batch-core.json`.
All384 original Core cases and both natural actor/target directions for each
scenario passed, with exact wire/hash/order, fee/V4/event and final account
comparisons. Exact7407658-byte fixture SHA256
6b7fbab454831193efa141859f2bd2e9383ebcf09e8b3a3c6ab52499f93a98b0
also passes default lookup in both same native binaries. These384 cases retain
1140 prior cases (1524 bounded original Core cases total). This slice
is not a complete planner: capacity/auctions/lanes, all candidate validation,
fee-bump/Soroban/parallel set execution, queue policy, authoritative ledger
construction, public transport, Testnet and all readiness gates remain required.
Public portable ABI9 assets remain unchanged.


## Private ordinary-inner fee-bump validation candidate

`src/classic/fee_bump.rs` adapts pinned Core
[FeeBumpTransactionFrame](https://github.com/stellar/stellar-core/blob/a9d72b0cac3a89ebbcf926af449ac73089e0f8f7/src/transactions/FeeBumpTransactionFrame.cpp)
and [MutableTransactionResult](https://github.com/stellar/stellar-core/blob/a9d72b0cac3a89ebbcf926af449ac73089e0f8f7/src/transactions/MutableTransactionResult.cpp)
for pure ordinary-inner admission. The outer fee payer uses its real LOW
threshold and independent network-domain checker/used bits. Minimum outer fees,
full-bid affordability, fee-rate equality/ceiling/required-quote override and
native error precedence precede inner validation. The wrapper uses actual
nested result/hash XDR with zero inner fee in both supported P25+ profiles.

The ordinary validation core now has an internal fee-bump-inner entrypoint.
Core does not charge the inner source or apply its ordinary fee-bid/minimum-
balance checks when the wrapper pays. This is the native fee-container rule,
not a user auth/validation bypass: original inner signatures, all operation
proofs, shape and sequence/preconditions still run. Ordinary envelopes retain
both fee/balance checks. No private or TypeScript proof Boolean is trusted.

Three native units and the original-Core comparator passed in full native
208/209, retaining1524 earlier cases. All166 original pure-validation cases
(68 admitted/98 rejected) match exact nested XDR/quotes and no mutation. The
exact1022434-byte fixture SHA256
fee5141efdc78953255bd72ecac57d1160f087daf627b7beb49c80697c7c81dc
also passes default lookup in both same native binaries. This is1690 bounded
original Core cases, not whole-task or application proof.
The typed/checked
[`scripts/generate-fee-bump-validation-vectors.ts`](scripts/generate-fee-bump-validation-vectors.ts)
prepares83 cases/profile (166 total): both domains and precedence, same/different
and muxed roles, each signer mechanism, shared keys, zero/missing proofs,
weighted/multisig insufficiency, valid/invalid preauth and sponsorship, short/64-
byte payloads/empty Hash-X, fee/rate/integer boundaries and inner preconditions.
The corpus retains actual application metadata/state for later integration;
current Rust checks qualify only pure admission and exact nested results.
`COLIBRI_FEE_BUMP_VALIDATION_VECTORS` must supply the original candidate output
until an immutable qualified fixture is adopted. Missing data is never skipped.

Application still needs actual outer fee reservation/cleanup phases, inner
current-state execution, result/fee-event/refund routing, batch/queue/history
integration and stateful comparisons. Soroban inner resource-fee partitioning,
shared CAP-77 frozen-key decisions, full policy/role/variant matrices, public
WASM/client integration, Testnet and coverage gates remain required. This
candidate exposes no public fee-bump support and leaves public ABI9 unchanged.


### Private ordinary-inner fee-bump application candidate

The shared native fee-phase authority now derives the real payer, bid,
operation count and source-fee responsibility from the original ordinary or
fee-bump envelope. It records actual debit separately from the reported inner
fee. Both wrappers use the same saturating/capped fee calculation and native
account update path; no separate fee formula or caller proof flag is accepted.
The inner source pays no second fee and its result retains zero fee, while the
transaction fee event names the actual outer payer and total charge.

The owned outer phase binds the entire signed wrapper, including outer
signatures. Application stages outer matching-preauth removal before inner
sequence/proof/cleanup/application. It concatenates those exact metadata phases
without merging same-key streams. Core does not recheck outer authorization at
this stage; the inner source and operation proofs recheck current state. The
stable one-wrapper convenience performs strict admission first; a selected
batch must use its actual prior validation context. A consistency failure
publishes no candidate cleanup or body changes. World-owned ledger records and
complete selected-set atomicity remain part of the broader integration.

Two new units and an application comparator are prepared/uncompiled. The
comparator reuses all68 admitted transactions from the immutable original166
corpus, requiring every exact result/fee/V4/event and physical account field.
The same checked producer's explicit `--application-only` mode adds9 new cases
per profile (18 total), requiring actual included ChangeTrust NoIssuer failures
with distinct/shared payers, ordinary/sponsored/shared preauth and multisig.
Its default83-case catalog is unchanged. These cases retain fees/sequence and
both cleanup phases while rolling operation effects back. They are separate
original inputs, not substitutions for the pure-validation corpus. The new
candidate output must be supplied through `COLIBRI_FEE_BUMP_APPLICATION_VECTORS`
until qualified for `fixtures/fee-bump-application-core.json`.

New application code and86 comparisons are unexecuted. Fee-bump batch ordering,
actual outer-auth interleavings, Soroban allowances/refunds/host/CAP-77/resource
rules, queue/history/policy/public integration and full variants/readiness gates
remain required. No new public fee-bump capability or task completion is claimed.


Application qualification run01 compiled both profiles and generated all18
original included failures, but its new native comparator failed the first
original success on both profiles. Every other test passed (P28:210/P29:211).
Core's outer cleanup mutably loads the fee payer even without a matching signer;
its State/Updated metadata remains observable with identical entry values.
The model previously used only changed keys and omitted that exact touch. The
candidate now includes a present payer in the touched set and retains all changed
sponsors. An independent existing wrapper unit asserts that unchanged stream.
No reference, identity, fee, state or metadata assertion changed. The exact
Core18 corpus is retained and hash-pinned for the native-only rerun; it is not
regenerated. Full86 application comparison still awaits a passing run.


Application run02 passed all86 strict comparisons and full native211/212 in
100.353s. The payer-touch fix and explicit regression retain exact original
values and State/Updated phases. Exact175530-byte Core18 fixture
SHA2561d842caf362869739b8ae7b3158ecef74f27d1d43ded3cebe68d028b7289f978
was adopted unchanged and both same native binaries pass default lookup. Together
with previous corpora this is1708 bounded original Core cases; the68 successful
fee-bump applications reuse existing cases rather than inflating that count.

### Mixed ordinary / fee-bump selected-set candidate

The selected Classic component now accepts original ordinary and fee-bump
containers, deriving uniqueness and merge maximum sequences from the inner
transaction source while hashing/sorting the full signed outer envelope. It
rejects Soroban operations in this Classic component. Generic batch dispatch
has typed ordinary/wrapper fee ownership, validates both domains before
selection, checks aggregate full bids from each actual payer and then processes
all fees before either kind of body. Core's INT64_MAX saturation of fee-bid
aggregates is retained; it is not an invented overflow rejection. Immutable
ordinary entrypoints delegate to this same component. No raw caller order,
fee/payer override or proof flag is introduced.

Two new source-derived arithmetic/atomicity units and a second required Core
batch comparator are uncompiled. The checked producer's explicit
`--fee-bump-only` mode prepares384 additional original cases across12 scenarios,
16 network seeds and both profiles. Its default192-case ordinary catalog remains
unchanged. New cases cover same/different/shared actual payers, muxed aliases,
current inner master/source changes, removed/replaced accounts, ordinary and
sponsored cleanup, a revoked outer master/signer, outer preauth threshold
changes, removed outer payer and inner selected-sequence merge constraints.
Both natural actor/target orders are required per scenario. The existing Core384
assertions are shared unchanged; each new row requires one actual wrapper and
one actual ordinary envelope. A saturated-sum kernel unit uses an extreme
synthetic account field fixture; it is not a whole-ledger coin-supply proof.

`COLIBRI_FEE_BUMP_BATCH_VECTORS` must supply the original candidate output until
qualified at `fixtures/fee-bump-batch-core.json`. New mixed-batch code and cases
are not yet executed. Capacity/auction/lane selection, complete queue policy,
parallel Soroban stages/host/resource/refund/CAP-77 behavior, world-owned
complete ledger records and public/policy/Testnet/coverage gates remain required.
Public portable ABI9 remains unchanged; no task is complete.


## Mixed fee-bump/ordinary batch qualification — 2026-10-22

fee-bump-batch-core-tests-01 completed exit0 in293.002s: both offline
compiles,384 original Core witnesses and native214/215 passed. Twelve scenarios
×16 network seeds×P28/P29 cover independent/same/shared actual payers, muxed
aliases, revoked outer master/signer (not rechecked at apply), current inner
authorization, source removal/replacement, sponsored inner/outer preauth, outer
payer removal after all fees and full selected inner-source merge constraints.
Every scenario requires both genuine Core orders. Complete canonical set XDR/
hash/order, raw proofs/results, fee changes, native V4, all per-key phase streams,
events and final account/entry bytes match. No oracle/actor/assertion changed.

The exact8361958-byte corpus is retained as fixtures/fee-bump-batch-core.json,
SHA256 f8fef741166f924d71f7ccc147d330a1c831cd877d1aa852fc3f8ecab5c25542.
Both same native binaries pass default lookup, recorded under
fee-bump-batch-01/default-path-check.json. Total retained original Core cases
are2092; reused application comparisons are not double-counted. Public ABI9
WASM remains unchanged. Candidate selection/capacity/auctions/queue, complete
Soroban/resource/refund/CAP77/history/policy/public/runtime/Testnet/100% gates
remain; no task/acceptance row is complete. Next: source-backed legacy input
normalization and exhaustive operation capability integration, still unverified.


## Canonical incoming boundary and capability candidate — 2026-10-22

The source clarification is Core CommandHandler.cpp:1173 calling
TransactionBridge::convertForV13 before queue admission. Raw v0 remains invalid
inside generalized sets; actual incoming legacy transactions are converted to
v1 with all fields/proofs preserved. The earlier task1112 blanket prohibition
was corrected to distinguish these boundaries, without weakening strict proof
or changing native set validity. New private Rust envelopes::canonical and
batch::apply_submitted mirror that route and preserve original caller evidence.
The fixed native-set API still rejects raw v0.

A single exhaustive XDR28 operation registry classifies all27 discriminants:
8Classic+3Soroban allowed,16 excluded. It is enforced before private batch/fee/
authorization and existing Soroban-parser mutations. Unsupported capability
errors stay distinct from protocol results; no mixed/empty/single-operation
shape rule is invented here. Public ABI9 is not replaced. Units cover every
excluded type in both positions and all3containers, valid earlier transactions,
real legacy proof/tamper/source-alias behavior and field-preserving conversion.

The checked existing producer adds explicit --legacy-v0-only mode:384 original
Core cases, all5memo types, absent/zero/finite time bounds and both genuine
orders across12scenarios×16networkseeds×2profiles. Default ordinary192 and
fee-bump192 catalogs remain unchanged. The exact existing complete wire/hash/
order/fee/state/V4/event comparator is reused with additional original-v0
count and mode assertions. Native candidate/tests and actual legacy comparisons
are unexecuted until legacy-input-core-tests-01 finishes. No task is complete;
all remaining acceptance-map requirements and readiness gates are retained.


## Legacy input and operation capability qualification — 2026-10-22

legacy-input-core-tests-02 completed exit0 in291.040s. Both profiles compile
and native219/220 pass, including384 exact comparisons against original Core
legacy ingress:12scenarios×16networkseeds×2profiles, every memo type and
absent/zero/finite time bounds, both genuine orders in each scenario. Complete
canonical set wire/hash/order, retained real proofs/actors, fee/sequence/current
auth, full native state/V4/events match without forced ordering or weakened
assertions. The exact7450813-byte fixtures/legacy-batch-core.json has SHA256
9ecb573b265e0d5678fef4000daaf1a8c0579d372762e22c2ed002feebba9a87. Both same
qualified binaries pass default lookup; legacy-input-01/default-path-check.json
retains receipt. Total retained original Core cases2476; no double-counting.

Exhaustive27-type scope and96 excluded-type/container/position combinations,
pre-fee atomicity, genuine legacy proof/tamper/source-alias units also pass.
Raw v0 remains invalid inside native generalized sets, with canonical incoming
conversion verified against actual Core. Public ABI9 remains unchanged; none
of the tasks is complete. Next native integration slice: Soroban admission with
shared strict account/operation proofs, V2/preconditions and canonical resource/
shape/fee validation. Old bounded public transaction path remains its prior
capability until the integrated candidate is qualified; no runtime parity claim.


## Shared ordinary Soroban admission candidate — 2026-10-22

Added private transaction::validate_soroban_v1, factoring common native account/
proof/precondition decisions without changing the old Classic interface. The
new parent validates original ordinary signed XDR, allows real native operation
accounts, V2/extras/multisig, applies invocation-specific memo/muxed restrictions
without blocking restore/extension, uses full ordinary envelope bytes and real
upstream resource fee computation, native resource-fee shape/range and nominal
quotes, complete explicitly captured13-setting inputs and native malformed
operation results. Oversized upload returns txFAILED with Core's untouched
default operation success/hash0 arm, after real proof checks; no unsupported
workaround or host execution during admission. No sequence/fee/cleanup mutation.

Six unit groups cover all3operations and positive/negative memo/muxed/account
roles, low-vs-medium weighted/multisig/unused proofs, V2/sequence/age/ledger/extra/
timeout independence, declaration/fee/scalar boundaries, upload size/proof
precedence and pure missing-configuration behavior. They are uncompiled and
unexecuted until soroban-admission-native-tests-01 finishes. Actual Core
comparisons for this slice are not yet produced. Prior2476 exact Core corpora
remain regressions, not proof of new Soroban admission. Initial source/resource
inventory is task1114/resource-inventory.md; full defaults/Mainnet target, all
resource/host/wrapper/frozen/application/refund/queue/history/policy/public/
runtime/Testnet/coverage requirements remain open. Public ABI9 unchanged.


2026-10-22 soroban-admission-native-tests-01 completed exit0 in104.432s:
P28=225/P29=226, including all six new source/explicit-fixture-cost native
admission groups and unchanged2476 prior original Core regression cases. No
new Soroban Core oracle was generated; no new actual-reference parity is
claimed. Preparing the original-input Core submission/state/rejection-result
comparison next; public ABI9 and old public transaction path remain unchanged.


## Original Soroban admission comparison candidate — 2026-10-22

Prepared127 named original-input cases/profile (254 total) and a required Rust
comparator. New producer uses existing actual Core with normal limits and
captures all13 current settings plus complete account/header prestate. Original
signed envelopes cover all3Soroban operations, memo/muxed/explicit operation
sources, source/operation/extra proofs and native signers (Ed25519, Hash-X,
payload, preauth), low/medium roles, V2/sequence/age, fee/resource shape, scalar
ceilings/nearest XDR size boundaries, footprint/key/index variants and malformed
operation results. Fees are explicit synthetic original bids on both engines;
higher bids cannot admit a declared resource ceiling violation. No public keys,
actors, proofs, wire or expected results are replaced after an observed failure.

Actual Core positive PENDING supplies admission evidence only, not an applied
result; its absent result stays null. Rejections require the exact original
complete TransactionResult including nominal fee. Every case asserts Core's
ledger/header/accounts unchanged, and the Rust comparator asserts pure native
state as well. No operation is executed after candidate submission in this
corpus. All127 cases in each protocol must appear; no unsupported/failed case
can be dropped, skipped or replaced. Six prior unit groups/native225/226 pass,
but this new original Core corpus/comparator remain unexecuted until
soroban-admission-core-tests-01 finishes. Full application/simulation/wrapper/
CAP77/defaults/policy/public/transport/Testnet/readiness contracts remain open.


## Soroban queue-versus-direct validation correction — 2026-10-22

soroban-admission-core-tests-01 completed exit1 in166.591s: both native
profiles compiled, but the producer stopped after102 partial P28 rows at
invoke-resource-above-full-fee. Core returned txMALFORMED/fee0; the initial
producer expectation was the direct transaction validator's txSOROBAN_INVALID.
The full native comparator correctly did not run. Generated partial rows are
evidence of Core observations, not successful complete native comparisons.

Independent pinned Core source establishes distinct phases: TransactionQueue
tryAdd:686 checks XDRProvidesValidFee; canAdd:348 then rejects a negative
inclusion partition through createTxErrorResult (zero quote), before direct
TransactionFrame commonValidPreSeqNum's resourceFee>fullFee check. That later
direct result is txSOROBAN_INVALID with its initialized nominal quote.

Added a separate Rust incoming fee guard and queue entry to the same strict
Soroban validator. Direct semantics/assertions remain intact; a new phase test
asserts both outcomes against the same original bytes with unchanged state.
The producer's one incorrect expected code changes from txSOROBAN_INVALID to
txMALFORMED; the full exact result/state assertion remains, with no changed
actors/envelope/fees. A SHA assertion pins the original failing signed wire:
537b5ed6ebe03dbee9f7818e298f2590861b28d26d36d205bc3f87832fe8ba10.
Detailed old/new/source evidence is soroban-admission-01/queue-phase-diagnosis.json.

The shared early fee helper derives the actual outer payer bid for wrappers;
a kernel unit preserves valid wrapped inner resource deficits instead of
substituting the inner fee. This is not full wrapper/queue qualification.
All127 cases/profile,254 original Core inputs, strict no-state/result checks
and existing2476 Core regressions remain required in retry02. New code/tests
remain uncompiled/unexecuted until that run finishes. Public ABI9 unchanged,
no task complete and all broader acceptance/readiness gates remain open.


## Ordinary Soroban admission Core qualification — 2026-10-22

soroban-admission-core-tests-02 completed exit0 in266.972s: native228/229 and
all254 actual Core admission comparisons pass. Each profile has49 actual
positive PENDING and78 exact complete rejection results. Every case verifies
unchanged Core ledger/accounts and pure Rust state; positive PENDING has no
fabricated applied result. The source-backed queue/direct phase distinction
retains both assertions and the original failing signed wire SHA. All127 case
names and original builder/proof code remain unchanged.

Exact5315982-byte fixtures/soroban-admission-core.json is retained, SHA256
275a448f5321a03a5f72413755a97b6028aaadb426b46cab39063150bd85470a. Both same
qualified native binaries pass permanent default lookup, recorded under
soroban-admission-01/default-path-check.json. Retained original Core cases now
total2730, with admission-only positive scope explicit rather than described as
applied parity. Public ABI9 remains unchanged. No task is complete.

Next slice: actual Soroban fee-bump native resource/inclusion admission, keeping
outer/inner proof domains and actual container-derived fee responsibility. Core
FeeBumpTransactionFrame delegates resource checking and TX_BYTE_SIZE to its
actual inner transaction while its operation count includes the wrapper. Tests
must keep the original full signed wrapper, never substitute an ordinary
transaction; full wrapper/inner wire sizes and the native counting rule remain
explicit. Actual wrapper application, refunds, ledger/history, full queue,
CAP77/settings/defaults/policies/public/runtime/Testnet/coverage remain open.


## Soroban fee-bump admission candidate — 2026-10-22

Shared Rust transaction_fees::envelope_fees derives full/resource/inner inclusion
from the actual canonical envelope and checks native XDR fee shape. The early
queue guard reuses that partition rather than duplicating it. Fee-bump direct
validation now partitions Soroban resource allowance from inclusion, computes
minimum/relative-rate checks in native integer arithmetic, preserves source-
backed required-inclusion-only ratio-failure quotes, verifies independent outer
and inner proof domains, and delegates to the same strict Soroban inner path
with actual wrapper-derived chargeFee=false. No bridge validity/policy flag is
introduced; instructions/footprint/resource floors, V2/source/operation/extra
proofs remain enforced. Missing complete resource settings still fail closed.

Core FeeBumpTransactionFrame::checkSorobanResources/getResources delegates
resource checks and TX_BYTE_SIZE to the actual signed inner transaction, while
operation count includes the wrapper. Tests keep the complete original signed
wrapper as their input, not an ordinary replacement. Existing ordinary entry
semantics and application paths stay behind prior gates. New units exercise all
3Soroban operations with resource allowances aboveu32/full inner fee, real
independent proofs, exact-reserve source, queue/direct fee phases, minimum/rate
boundaries and quotes, and delegated byte limits with unchanged full wrapper.

New code/three unit groups are uncompiled/unexecuted until
soroban-fee-bump-native-tests-01 finishes. Existing native228/229,2730 original
Core cases (including98positive admission/156exact rejection scopes) and all
ordinary-inner wrapper application assertions remain regressions. Fresh actual
Soroban wrapper Core comparisons/application/refunds, complete CAP77/settings/
queue/ledger/history/policy/public/runtime/Testnet/coverage remain open. This is
not public admission/application adoption; ABI9 unchanged; no task complete.


2026-10-22 soroban-fee-bump-native-tests-01 completed exit0 in104.350s:
P28=231/P29=232. Three new source/unit wrapper groups and all2730 retained
original Core cases pass. The new actual Soroban wrapper admission scope is
not yet Core-qualified; preparing original full signed wrapper captures next.
Application/refunds/public ABI9 and full task readiness remain gated.


## Original Soroban wrapper Core comparison candidate — 2026-10-22

Prepared explicit --fee-bump-only producer mode with147 cases/profile,294
total: all127 previously qualified original signed inner inputs remain byte-
identical and20 new parent variants cover minimum/rate/resource partitions,
negative/zero/full-u32-exceeding resource fees, exact-reserve/zero-fee source,
missing/wrong/unused/reused-domain outer proofs, missing/poor/muxed/shared
payers and actual complete/insufficient parent multisig. Ordinary127 catalog
remains unchanged. Every new case submits the original complete signed native
wrapper; Core captures full outer wire/actual inner resource bytes, all13 native
settings and full account/header prestate. All127 base inner wires are asserted
against the retained original corpus rather than replaced to fit this model.

The shared native comparator retains all original exact error/nominal-fee/state
assertions and adds container/inner-byte identity and delegated-size checks.
Positive Core PENDING means admission only and has no invented applied result.
Complete actual Core corpus is required before full native suites; no failed/
unsupported case may be omitted. New comparator and294 actual wrapped Core
cases are uncompiled/unexecuted until soroban-fee-bump-core-tests-01 finishes.
Prior native231/232 and2730 retained Core cases remain scoped regressions.
Public ABI9 and application/refund/CAP77/queue/settings/history/policy/public/
runtime/Testnet/readiness gates remain open; no task is complete.


## Wrapped parent-rate expectation correction — 2026-10-22

soroban-fee-bump-core-tests-01 completed exit1 in168.644s: both profiles
compiled; producer stopped after104 partial P28 rows before full native
comparison at fee-bump-invoke-insufficient-resource-fee. Resource allowance0
and inner full fee1000000100 imply inner inclusion1000000100. Original outer
full/inclusion200 fails Core's parent rate test first, with exact quote2000000200.
Old producer expectation was nested txSOROBAN_INVALID; independent Core
FeeBumpTransactionFrame:387–424 and MutableTransactionResult:237 plus the actual
original response establish outer txINSUFFICIENT_FEE. The native model already
implements this and is unchanged. Detailed inputs/source/old-new expectations
are in soroban-fee-bump-01/parent-rate-diagnosis.json.

The exact original failed outer wire is retained and SHA-asserted:
bfa6620eef9ef2bbcc36223b44280cf73fe7099b62f4f83ee2096c1531ba58ff. Its fee
is not raised, and no original actor/inner proof/body/case/assertion is replaced.
A separately named valid-parent/insufficient-resource case is appended, with
its own complete signed input, to cover the inner floor after valid outer rate
validation. A permanent native test asserts both distinct phases and keeps the
original failed wire unchanged. All147 existing wrapper names remain in order;
one case is added (148/profile,296 total). Ordinary127 catalog and all127
original inner references remain unchanged. The complete strict full/nested
result/state comparator is retained, not skipped or weakened.

Retry02 retains compile→complete actual Core296→full native gates. Partial
rows are not full native proof. Prior native231/232 and2730 original Core cases
remain the qualified baseline. New expectation/test/case additions and actual
Core comparison remain unexecuted; public ABI9 and all broader acceptance/
application/refund/queue/settings/history/policy/runtime/Testnet gates remain.


## Fresh empty Soroban pool capacity — 2026-10-22

The private classic/admission.rs controller distinguishes incoming fee errors,
fresh-empty-pool capacity retry (no transaction result), and subsequent protocol
validation. Seven-resource accounting lives in transaction_set/soroban_pool.rs.
Captured execution-lane and parallel-compute settings are required; an explicit
positive node multiplier is separate from ledger protocol settings. Signed
inner byte accounting and native wrapper count/disk reads/float scaling are
preserved. No queue mutation, ban/eviction/aging, ledger selection or application
is implemented by this helper. Six native capacity groups and one phase test
are prepared but uncompiled/unexecuted. Original full-wrapper actual Core296
comparison remains pending run03; all original cases/wires and later malformed
assertions retained. Public ABI9 is unchanged; no complete queue parity claim.


Run03 now qualifies the preceding candidate: full native240/241 and296 actual
Core P28/P29 full-wrapper cases pass, retained as fixtures/soroban-fee-bump-core.json
(SHA2a0b53c1cfc6e9250e2bdee1aae6afa57a5ab6acf54cc6fbfcd7648e104040f0).
Default fixture lookup also passes. Per profile62 pending,84 exact errors and2
retry/no-result outcomes. Same original wrappers retain separate direct malformed
assertions. Native units cover all seven capacity dimensions; actual Core retry
evidence here covers count. No queue/application/public support is implied.


Separate fresh-pool matrix prepared: fixtures/soroban-pool-cases.json and
scripts/generate-soroban-pool-vectors.ts define117 cases/profile, all7 declared
dimensions,3 Soroban operations and both native containers. Count below2 uses
ordinary1; count at2/above2 uses real wrapper2/3. Bytes are signed-inner XDR,
nearest4-byte increments. Restore read/write coupling remains observable.
The shared strict test comparator retains earlier original-corpus assertions
and requires every new vector/result/state boundary. Producer types/lint pass;
native compilation/actual234 comparisons remain pending. No application or
complete pending/selection/public parity claim.


The separate matrix now passes:234 actual Core rows and native241/242;
per profile6pending/68errors/43retry. fixtures/soroban-pool-core.json is retained
with SHAfe62b787907cf10ef2236af4fa82d994b1be69642cb465ddea88a577ae132f57;
default lookups pass both qualified binaries. This is declared fresh-pool
capacity only; remaining queue/application/public/reference gates stay open.
