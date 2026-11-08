# Apply signed Soroban transactions in process

[Env](../env.md) exposes `transactions.simulate`, `validate` and `apply` for a
bounded, explicit transaction model. It uses real host execution and Rust fee
algorithms, commits account sequence and fee effects, and accepts native SDK
`xdr.TransactionEnvelope` values. The [RPC model](rpc.md) uses this same
boundary for queued client submissions.

Rust hashes the original envelope XDR in the selected network domain and
verifies its decorated proofs during validation and application. A
caller-supplied signature-validity claim cannot admit a transaction. Both
bundled profiles use bridge ABI 9 and declare `rust-signatures-v1`; older
engines are rejected before world creation. This does not expand the
account/envelope subset described below. RPC snapshot persistence also asks Rust
to check proofs, using native pre-reservation account entries for included
transactions and current account state for pending/rejected transactions within
this bounded model. This checks proofs against account context; it does not
establish complete history provenance or broader account/envelope parity. The
additive `account-prestate-v1` capability is retained in ABI9, and snapshots
still require their exact artifact hash.

The [rule-by-rule enforcement map](fidelity.md#rule-by-rule-enforcement-map)
distinguishes host checks, custom bridge rules, explicit test policies,
unsupported inputs and missing network behavior. In particular,
[per-transaction resource checks](fidelity.md#per-transaction-resource-rules) do
not imply
[ledger-wide resource packing](fidelity.md#ledger-assembly-ordering-and-congestion-rules).

Public `transactions.apply` is available before RPC binding. Once a model owns
the world, submit signed transactions through `env.rpc.server` or a normal
Colibri client; direct `apply` rejects so committed sequence/fee effects cannot
bypass model history. Pure `simulate` and `validate` remain available, as do
payerless direct contract/storage operations.

Use [direct storage operations](storage.md) when a test needs restoration or
extension without a payer. Use [native Core](native-core.md) or
[Quickstart](../quick-start.md) for complete canonical transaction application.

API reference: [`/env`](https://jsr.io/@colibri/test-tooling/doc/env).

In the updated enforcing candidate, Rust checks current envelope and operation
[authorization](#creation-time-authorization-policies) before an
operation-specific capability guard. An oversized Wasm upload with an invalid
proof or insufficient operation weight therefore returns the native
authorization rejection without fee or account effects. Valid or explicitly
[bypassed envelope authorization](#creation-time-authorization-policies) still
encounters the existing upload capability error. This does not expand the
[supported operation subset](fidelity.md#rule-by-rule-enforcement-map).

## Classic account creation uses the normal RPC path

Profiles exposing `account-creation-v1` also accept original signed Classic
creation envelopes through `env.rpc.server.sendTransaction` and the ordinary
Colibri Classic pipeline. See
[actual account creation](accounts.md#create-an-account-with-an-actual-classic-transaction)
for funding, reserve, sponsorship, inclusion and rollback semantics. This is a
separate Rust ledger path. `transactions.simulate/validate/apply` below remains
the Soroban API; a Classic creation has no Soroban footprint, CPU/memory budget,
resource fee or rent.

Profiles additionally advertising `native-set-options-v1` accept
[actual SetOptions transactions](accounts.md#change-signers-and-thresholds-with-setoptions)
through that same RPC path, including native HIGH-threshold authorization,
signer/reserve changes and retained replay evidence. The Soroban-only direct
transaction methods do not accept Classic operations. Older bundled profiles
remain capability-gated; synthetic fixture configuration is a separate API.

## Protocol rejection before execution capability checks

Validation and application preserve the original signed Soroban container,
including invalid invocation memos, muxed sources and multiple or mixed
operations. The candidate engine returns the native protocol rejection without
sequence, fee or storage effects before applying its narrower execution
capability checks. Simulation still requires one supported operation and its
supported source/memo shape. Excluded operation types remain unsupported;
malformed containers do not grant Classic or multi-operation execution.

Pure `validate(..., "admission")` checks the transaction, not an occupied node
queue. A Core `TRY_AGAIN_LATER` capacity response has no transaction result and
is not proof of semantic acceptance or rejection. Capacity-only witnesses remain
separate from protocol-result comparisons.

## Creation-time authorization policies

Envelope authorization defaults to enforcing. Engines exposing
`explicit-policy-v1` accept `Env.create({ auth: { envelope: "bypass" } })` as an
explicit test exception. It skips envelope source/operation/extra-signer and
outer/inner fee-bump proofs, while preserving account existence, shape,
sequence, non-auth preconditions, fees, balances, reserves and rollback.
Contract authorization independently defaults to enforcing. An explicit
`auth.contract: "bypass"` requires an engine advertising the separate contract
policy capability. The bundled Protocol 28/29 engines advertise both
capabilities while retaining strict defaults. `env.auth`, native packets and
retained Classic model receipt evidence identify bypass outside canonical XDR; a
bypassed proof is never labeled cryptographically verified. Snapshot
import/restore requires the same creation policy; fork and reset preserve it.
Network/RPC inputs cannot change it. An older engine rejects the unsupported
bypass option explicitly.

The bundled Protocol 28/29 profiles exercise all four combinations of these
policies. A missing local signer, failed signing attempt, malformed option or
unsupported strict path never changes the chosen policy. Direct validation is
observational. An RPC candidate that becomes invalid before collection is
omitted from the closed ledger; it is not a fabricated `FAILED` inclusion and
publishes no fee, sequence or guest effects. Its status remains `NOT_FOUND`
without a retained inclusion. An included guest failure is different: its actual
failure result, fees, consumed sequence and rolled-back guest effects are
retained.

## Fee-bump validation candidate

The bundled implementation forwards the complete signed Soroban fee-bump
envelope through `transactions.validate`. Rust independently checks the outer
fee source and inner transaction proofs, including the actual outer fee bid,
resource allowance and nested rejection result. A rejected validation has no
debit or state effect; `admissionFeeQuote` retains the native ingress quote.
Validation does not reserve fees or guarantee later application.

For an invalid wrapped invocation memo or muxed invocation source, the candidate
returns the native nested protocol rejection on the original envelope rather
than an adapter capability error. Rejected application leaves state and fees
unchanged. Simulation retains its separate supported-shape restrictions.

The bundled application path also forwards the complete wrapper through
`transactions.apply`. Rust reserves and refunds the outer payer's fee while the
inner source consumes sequence; included body failures roll back operation
writes while retaining the fee and sequence effects. The receipt retains the
complete nested result, with its original inner transaction hash and a zero
inner fee charge. Unsponsored fee-bump signer-mechanism cases cover ordered
Ed25519, preauth, Hash-X or Ed25519 signed-payload signers without liabilities;
the separate [account-liability qualification](#account-liabilities-candidate)
below covers captured liability-bearing roles. Matching one-time preauth signers
are removed in their outer, inner and operation-source domains before the
operation body; included body failures retain that cleanup. Persistent Hash-X
and signed-payload signers remain present. The retained original Core fixtures
match both direct and RPC application, including exact result, fee, account and
cleanup-phase effects.

RPC retains the native cleanup phases and verifies them in Rust from the full
original envelope, account prestates and ledger clock before retaining or
restoring history. Snapshot restoration checks the sequential account chain and
rejects omitted, duplicated or forged cleanup phases. Public wire metadata uses
Core's pre-application phase stream, excluding Env's separate internal fee
reservation. These consistency checks do not authenticate an external ledger.
Broader sponsorship, liability and signer-role variants remain under
implementation.

This bounded support is included in the bundled Protocol 28/29 profiles. Soroban
fee-bump simulation remains unsupported. The RPC integration preserves the outer
container through admission, collection, close and retained receipts. It checks
separate source/payer/operation proof contexts against the account-transition
journal when restoring snapshots; these logical checks are not independently
authenticated ledger certificates. The existing one-pending-
transaction-per-source limit remains, so this does not implement the original
general canonical queue capacity or aging/eviction requirements. The separate
[native pending boundary](rpc.md#understand-closure-and-pending-batches) covers
qualified replacement, retry and payer commitment controls. Do not submit an
unwrapped inner transaction as a substitute for the original fee-bump
transaction. Classic creation fee bumps use their existing separate native path
below.

## Persistent sponsorship candidate

The bundled application path preserves existing persistent signer
[sponsorship metadata](accounts.md#import-captured-native-account-state) for an
ordinary Ed25519 fee-source account that owns a sponsored signer or sponsors
another account's signer. Native settlement retains the signer sponsor IDs and
sponsorship counters while applying the configured reserve rules. Successful
application and included operation failure retain Core-matching account, fee and
sequence effects; an included failure still rolls back the operation body.

The same bounded cases run through the [RPC close path](rpc.md) and
[snapshot restore, replay and fork](snapshots.md). Retained fee metadata must
preserve sponsor counters and signer slots; altered history rejects without
replacing the current state. These are consistency checks against the recorded
native transitions, not external ledger authentication.

This bounded support is included in the bundled Protocol 28/29 profiles.
Sponsored [account entries](#sponsored-account-entry-candidate), ordinary
account [liabilities](#account-liabilities-candidate) and
[sponsored preauth cleanup](#sponsored-preauth-cleanup-candidate) have separate
qualifications below. Wider persistent-signer sponsorship combinations remain
under implementation; the cases above do not establish those variants.

## Sponsored preauth cleanup candidate

The bundled application path qualifies matching preauth signers sponsored by one
distinct external account, with a fee-bump inner source, outer payer, distinct
operation source or aliased source/payer. The alias case consumes its separate
matching inner and outer keys. Both protocol profiles preserve the original
signed envelope, fee payer and proof domains; restoration success and included
body failure match actual Core account, fee, sequence and wire metadata. Cleanup
releases the owner's subentry and sponsored count together with the external
sponsor's obligation. Operation-body rollback cannot resurrect the keys or their
sponsorship obligations; unrelated preauth keys remain present.

These cases also qualify the [RPC close path](rpc.md), pending and applied
[snapshots, historical replay and forks](snapshots.md). Native proof v2 derives
exactly the required external sponsors from original role accounts and signing
domains, then replays their complete account transition chain. Missing,
duplicated or unrelated contexts, changed counters and omitted phases reject
atomically as `INVALID_SNAPSHOT`, retaining the underlying diagnostic cause.
JavaScript transports contexts and checks structure; it does not select signers
or calculate cleanup obligations. Native proof v1 keeps its existing bounds.

The candidate also qualifies two distinct external sponsors for the separate
inner and outer matching keys of one aliased source/payer account. Each
sponsor's context and obligation is checked independently. Further Core-backed
cases qualify the outer payer sponsoring the inner source's key, the inner
source sponsoring the outer payer's key, and either account sponsoring a
distinct operation source's key. These preserve complete account phases, failed
body rollback, [RPC history](rpc.md), and
[snapshot restore, replay and forks](snapshots.md). Role-only histories whose
separate reservation and cleanup phases exceed v1's bound use Native proof v3;
it derives the matching role sponsorship and replays every transition with a
separate fixed bound. Existing v1 and external-context v2 limits are unchanged.
Forged counters, missing phases, wrong contexts and mismatched proof formats
remain rejected.

Two-owner and three-owner matrices additionally qualify distinct inner-source
and outer-payer accounts, with a distinct operation-source account in the
three-owner case. Each owner has one matching preauth key under its own external
sponsor and a disabled master key; inner and outer proof domains stay separate.
Restoration success and included body failure preserve every owner and sponsor
account, fee, sequence and cleanup phase against Core. The [RPC history](rpc.md)
and [snapshot, replay and fork](snapshots.md) checks reject omitted sponsor
phases, changed original contexts and wrong obligation counters independently
for all two or three sponsors.

This bounded support is included in the bundled profiles. The
[combined charged-account matrix](#combined-charged-account-state-candidate)
qualifies the same source/payer with both entry sponsorship and liabilities.
Other role and policy combinations remain unqualified; these bounded matrices do
not establish all
[reserve lifecycles](accounts.md#import-captured-native-account-state).

## Sponsored account-entry candidate

The bundled profiles also qualify a captured account entry sponsored by one
external account. Actual Core setup creates the entry with native
BeginSponsoring/CreateAccount/EndSponsoring operations; no counter is
fabricated. Fee-bump inner source, outer payer, distinct operation source and
aliased source/payer cases run on both protocols, with restoration success and
included body failure. Direct and [RPC application](rpc.md) retain the original
envelope, complete account state, two sponsored reserve units, entry sponsor,
fee payer, sequence clock, refund and operation rollback effects.

The native account guard rejects self-sponsorship, missing sponsorship extension
layers and inconsistent owned reserve units. A promoted entry extension without
a sponsor remains valid after revocation. An unchanged external sponsor need not
be fabricated into a partial capture. These native fixture controls do not
certify complete ledger consistency or authorize changing sponsor obligations.

Pending/applied [snapshot restore, export, fork and replay](snapshots.md)
preserve the same histories. Removing a retained entry sponsor or altering
sponsored units in fee metadata or a read-only operation-account context rejects
as `INVALID_SNAPSHOT` without replacing current state. These are
recorded-history consistency checks, not external ledger authentication.

This bounded support is included in the bundled profiles. The
[combined charged-account matrix](#combined-charged-account-state-candidate)
also qualifies entry sponsorship, matching preauth cleanup and buying or selling
liabilities together for an aliased source/payer. Other signer policies and
further role or sponsor combinations remain unqualified; the bounded matrices do
not establish the complete reserve lifecycle.

## Account liabilities candidate

The bundled application path preserves nonnegative buying and selling
liabilities in
[captured native account state](accounts.md#import-captured-native-account-state).
Native fee affordability subtracts the configured reserve and selling
liabilities from the payer's balance. Buying liabilities are retained without
being treated as an outgoing fee. Sequence promotion and refunds preserve both
fields; explicit [authorization bypass](authorization.md) does not bypass the
balance check.

Qualified Ed25519 master-account cases cover ordinary sources and complete
fee-bump envelopes with liabilities in the inner source, outer payer, distinct
operation source or aliased source/payer. Successful restoration and included
operation failure run through direct application and the
[RPC close path](rpc.md). Exact Core results, account/fee/sequence effects and
refund metadata match;
[snapshot restoration, historical replay and forks](snapshots.md) preserve the
liabilities. History with a lost liability field rejects atomically, including a
read-only operation account's complete retained authorization prestate. A
distinct master payer's extension remains unchanged because it consumes no
sequence; the inner source receives the native sequence metadata. This does not
add offer creation or trading to the
[Classic operation subset](accounts.md#create-an-account-with-an-actual-classic-transaction).

The separate unsponsored preauth matrix covers liability-bearing inner sources,
outer payers, distinct operation sources and aliased source/payers on both
protocols, with restoration success and included operation failure. Matching
preauth keys are consumed in their original inner/outer domains before the body,
including on failure; liabilities remain intact. A payer can consume a matching
key without consuming a sequence. Exact Core account and wire phases, direct/RPC
application, refund and rollback effects, snapshots, historical proofs and forks
are qualified against the original signed envelopes. Missing, extra or forged
cleanup history and lost liability fields reject atomically. An unrelated
preauth key remains present.

This bounded support is included in the bundled profiles. Negative liability
fields reject. [Sponsored account entries](#sponsored-account-entry-candidate)
have a separate master-account qualification. The
[combined charged-account matrix](#combined-charged-account-state-candidate)
qualifies liabilities with entry sponsorship and
[sponsored preauth cleanup](#sponsored-preauth-cleanup-candidate) for the same
source/payer. Other weighted, Hash-X, signed-payload and role combinations
remain unqualified; these matrices do not prove every signer policy or contract
effect.

## Combined charged-account state candidate

The private candidate qualifies one aliased fee-bump source/payer with a native
account entry sponsored by A, matching inner and outer preauth keys sponsored by
distinct B, and real buying or selling liabilities. Actual Core setup creates
the sponsored entry, trustline and offer before configuring the keys and
disabling the master key. The original target envelope uses the matching preauth
domains without an Ed25519 substitute.

Restoration success and included body failure preserve all three accounts,
liabilities, flags, thresholds and the entry sponsor descriptor. Matching
cleanup reduces the owner's subentries and sponsored units from four to two. B
releases its two signer obligations while A retains the two account-entry units.
Direct application and the [RPC close path](rpc.md) match Core's complete
account XDR, fees, sequence clock, refunds, rollback and wire phases on both
profiles. [Snapshots, history, replay and forks](snapshots.md) retain those
exact changes; entry-unit, liability, signer-sponsor and cleanup-phase forgeries
reject without replacing live state. Unchanged entry sponsor A needs no
signer-cleanup phase.

This is account-state preservation qualification for these envelopes. Other
roles, signing policies, asset-operation sequences and later-submission cases
remain unqualified. These bounded cases are included in the bundled profiles.

## Valid post-removal authorization candidate

A separate bundled-profile qualification exercises a real later transaction
after [sponsored preauth cleanup](#sponsored-preauth-cleanup-candidate). The
same source/payer has disabled master weight, two matching sponsored preauth
keys and an unrelated unsponsored Ed25519 key. An included write failure
consumes both matching keys and releases their sponsor obligations, while the
unrelated key remains. A later restoration signed by that surviving key in both
fee-bump domains succeeds with the next sequence, without replacing any account
fixture.

Direct and [RPC application](rpc.md) match the two actual Core applications on
each protocol, including full account XDR, results, fees, sequence, refunds and
rollback. [Snapshot restore, export, fork and replay](snapshots.md) preserve the
post-failure authority and the successful follow-up. Missing cleanup phases,
wrong sponsor contexts and counter forgeries still reject atomically.

Core transaction admission returned `TRY_AGAIN_LATER` for the repeated first
envelope. RPC retained-history deduplication separately returned `DUPLICATE`
without applying or charging it again. These are different APIs; this check does
not qualify the complete
[pending queue lifecycle](rpc.md#understand-closure-and-pending-batches). Other
failure stages and signing policies remain outside this bounded matrix. The
qualified behavior is included in the bundled profiles.

## Simulate, sign, validate and apply restoration

Transaction simulation follows the RPC estimation phase. Restoration reads the
read-write footprint; TTL extension reads the read-only footprint. It can return
an estimate when the unused lane is populated, a selected key is duplicated or
an extension exceeds the submission TTL ceiling. The estimate does not grant
admission or application: those phases still validate the original envelope and
all resource limits.

When TTL-extension preflight reads expired persistent entries, it estimates the
extension against an auto-restored snapshot and returns `restorePreamble` with
the separate restoration's transaction data and minimum resource fee. These are
two independent estimates: simulation neither restores nor extends storage,
charges fees or grants application. Restore and submit the original extension
through their normal
[validation and application phases](#distinguish-rejection-from-included-failure)
when exercising that workflow. The
[direct storage fixture controls](storage.md#choose-simulation-or-application)
retain their own expiry checks.

Storage transaction preflight returns reconstructed transaction data and a
quote, without synthesizing ledger changes in `effects` or `changes`. Use the
[direct storage fixture controls](storage.md#choose-simulation-or-application)
when a test needs predicted storage effects under their explicit key/TTL checks.

This complete helper accepts compiled contract Wasm, archives the installed
code, simulates a restore envelope, explicitly signs the prepared transaction
and applies it. The native SDK `Account`, `Operation`, `SorobanDataBuilder` and
`TransactionBuilder` construct the envelope; Env does not silently sign it. The
helper deliberately leaves RPC unbound.

<!-- deno-check -->

```ts
import { Env } from "@colibri/test-tooling/env";
import {
  Account,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";

export async function checkRestoreTransaction(wasm: Uint8Array): Promise<void> {
  const env = await Env.create({ seed: "restore-transaction" });
  try {
    const alice = await env.accounts.create({
      name: "alice",
      balanceStroops: 100_000_000n,
    });
    const code = await env.contracts.install(wasm);
    const key = xdr.LedgerKey.contractCode(
      new xdr.LedgerKeyContractCode({ hash: code }),
    );
    const [live] = await env.storage.inspect([key]);
    if (live.state !== "live" || live.liveUntilLedger === undefined) {
      throw new Error("Expected live contract code");
    }
    await env.testing.ledger.set({ sequence: live.liveUntilLedger + 1 });
    await env.testing.storage.sweepExpired({ keys: [key] });

    const account = await env.accounts.get(alice.address);
    if (account?.data.type !== "account") {
      throw new Error("Missing fixture account");
    }
    const sourceSequence = account.data.value.seqNum.toString();
    const unsigned = new TransactionBuilder(
      new Account(alice.address, sourceSequence),
      {
        fee: "100",
        networkPassphrase: env.networkPassphrase,
      },
    )
      .addOperation(Operation.restoreFootprint({}))
      .setSorobanData(new SorobanDataBuilder().setReadWrite([key]).build())
      .setTimeout(0)
      .build();
    const simulation = await env.transactions.simulate(unsigned.toEnvelope());

    const transaction = new TransactionBuilder(
      new Account(alice.address, sourceSequence),
      {
        fee: (100n + simulation.resourceFee).toString(),
        networkPassphrase: env.networkPassphrase,
      },
    )
      .addOperation(Operation.restoreFootprint({}))
      .setSorobanData(simulation.transactionData)
      .setTimeout(0)
      .build();
    transaction.sign(alice.keypair);

    const admission = await env.transactions.validate(transaction.toEnvelope());
    if (!admission.accepted) throw new Error("Transaction admission rejected");
    const result = await env.transactions.apply(transaction.toEnvelope());
    if (result.phase === "rejected") {
      throw new Error("Application revalidation rejected");
    }
    if (!result.success) throw new Error("Included restore operation failed");
    if (result.fees.charged <= 0n) {
      throw new Error("Expected a modeled fee charge");
    }
    console.log(result.transactionResult, result.effects, result.fees);
    console.log(await env.accounts.get(alice.address));
  } finally {
    await env.dispose();
  }
}
```

The fixture account starts at its current ledger shifted left 32 bits; direct
code installation and maintenance do not consume its transaction sequence. A
later transaction must use the updated account sequence. Through
[RPC](sdk-integration.md#simulate-sign-submit-and-close), fetch the current
source with `model.server.getAccount(address)` and use the SDK's ordinary
simulation/assembly flow.

`simulate` does not check the envelope signature or settle fees. Its options are
`authMode` (`record`, `record_allow_nonroot`, or `enforce`) and
`useUpgradedAuth`. Address authorization still requires the
[appropriate explicit signing](authorization.md#verify-or-narrowly-mock-authorization).
Invocation preserves automatic-restoration indices in the simulated footprint; a
selectable separate-restore preamble is not implemented.

## Distinguish rejection from included failure

`env.transactions.validate(envelope, context)` forwards the selected phase to
the pinned host. The default `"direct"` checks the current world ledger;
`"admission"` and `"collection"` check the next logical ledger used by
[RPC closure](rpc.md#understand-closure-and-pending-batches). Successful
collection validation also returns `collectable`, the separate native nomination
predicate. None of these validation phases reserves fees, advances the ledger or
guarantees later application. `apply` revalidates at the current application
ledger. The explicit [timeout policy](controls.md) independently determines
whether local wall time enforces signed time bounds.

| Call/result                                 | Meaning                                                                                                                           |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `validate`: `accepted: true`                | Current-state admission succeeded without reservation or mutation. Apply revalidates.                                             |
| `validate`: `accepted: false`               | Rejection with `transactionResult` and diagnostics; no state change.                                                              |
| `apply`: `phase: "rejected"`                | Revalidation rejected; no fee, sequence or storage commit.                                                                        |
| `apply`: `phase: "applied", success: true`  | Supported operation effects and fee/sequence settlement committed.                                                                |
| `apply`: `phase: "applied", success: false` | Included operation failed; operation effects roll back while modeled fee/sequence effects remain.                                 |
| Thrown error                                | Invalid/unsupported input or an infrastructure failure; inspect the [typed error](../../../reference/errors/test-tooling-env.md). |

An applied restore or extension has no contract return value. Check `phase`,
`success` and `operationResult`, not the presence of `returnValue`. `effects`
describes storage transitions; `events` contains contract events.
`txChangesBefore` and `txChangesAfter` expose sequence/fee reservation and
refund changes separately from operation `changes`. When the operation changes
its payer, the refund’s prior state is the operation’s resulting account.
[RPC snapshots](rpc.md#snapshots-and-lifecycle) validate this complete state
chain, including the zero-refund case. Refunds settle per modeled transaction;
Core P28/P29 settles Soroban refunds after the transaction set, so this does not
claim equivalence for several interacting transactions in one ledger.

Failed direct [host/storage calls](storage.md#snapshots-and-failure-assertions)
have a different boundary: they have no implicit payer and leave the world
unchanged. A previously successful `validate` is not a reservation or a
guarantee that a later apply will succeed.

## Read the fee basis

For an original [Soroban fee-bump envelope](#fee-bump-validation-candidate),
Core's resource-bandwidth check and fee calculation count the signed inner v1
transaction, including its inner signatures. The outer payer signatures are
still verified, and the full original wrapper remains the submission and history
identity. An outer wrapper exceeding the inner byte ceiling does not by itself
prove a resource-limit rejection. Do not strip signatures or unwrap the
transaction to change its validation result.

All amounts are stroops represented by exact `bigint` values.

- Simulation returns `resourceFee` and `quote`. The quote retains
  `rawMinimumResourceFee`, the final `minimumResourceFee` and any explicitly
  named `adjustments`. Both quote fields use the pinned simulation helper's
  default safety allowances for instructions, envelope size and refundable fees.
  Transaction preflight preserves that helper quote without an application-fee
  correction. The
  [direct storage fixture controls](storage.md#choose-simulation-or-application)
  separately expose their named restore disk-read correction; their
  `rawMinimumResourceFee` precedes that correction. Neither value is an account
  debit or an unpadded estimate.
- An applied receipt returns `fees`: `inclusionBid`, `inclusionCharged`,
  `resourceAllowance`, `nonRefundable`, `refundableConsumed`, `rent`, `refunded`
  and final `charged`. The basis is `"declared-resources-actual-envelope"`.
- The Rust implementation calculates resources and rent from declared resources,
  actual envelope size and operation effects. Unused refundable allowance
  returns to the payer’s current post-operation account, preserving host changes
  to its balance and subentry count. If that account cannot receive the full
  refund because its balance plus native buying liabilities would exceed
  `INT64_MAX`, the refund is zero: the included operation and sequence effects
  remain, and `charged` includes the unrefunded amount. This is separate from
  the inclusion fee and consumed resource costs. An included failure restores
  the reserved pre-operation state before refunding unused allowance. Deleting
  or shrinking contract data does not retroactively refund previously paid
  storage rent.

The
[pinned upstream adjustment policy](https://github.com/stellar/rs-soroban-env/blob/ff6ae01b3465ac44185d2824876491e62c9a4cc4/soroban-simulation/src/simulation.rs#L342)
provides an allowance for estimation differences. It does not guarantee that a
transaction will succeed after the ledger, configuration or contract state
changes. Actual application fees use the submitted declaration and actual
execution; they are not the simulation quote copied into a balance change.

The model's base inclusion fee defaults to `100n` and is configurable through
[`testing.network.configure({ base_fee })`](storage.md#configure-ttl-rent-and-resource-inputs).
Queue bid ordering is scripted; there is no surge-pricing model. Fixture
accounts use an explicit `"zero-fixture"` reserve policy. Unsupported
liabilities, sponsorship or signer configurations reject rather than receiving
an approximate reserve calculation.

The default cost inputs are synthetic. Importing
[captured configuration](storage.md#configure-ttl-rent-and-resource-inputs) can
align a bounded comparison's cost/rent inputs, but does not make the entire
transaction model canonical Core. Keep
[differential validation](fidelity.md#differential-validation-with-quickstart)
for financial or ledger correctness assertions.

## Supported envelope subset

Use a v1 envelope with one `InvokeHostFunction`, `RestoreFootprint` or
`ExtendFootprintTTL` operation. The transaction source pays the fee and owns the
sequence; an explicit operation source retains its own authorization rules.
Supported Ed25519 master and weighted signer proofs are checked against both
roles. Time bounds follow the [timeout policy](#transaction-timeout-policy).
Invocation requires G-address sources and no memo. Restore and extension allow
G-address or M-address sources and valid native SDK memos. The original signed
M-address and its ID remain in the envelope, while account lookup, fee
settlement and sequence history use the underlying G-account. Different muxed
IDs do not create distinct ledger accounts or independent signing requirements.

The bundled profiles also support PreconditionsV2 (including extra signers) and
[fee-bump application](#fee-bump-validation-candidate), preserving the full
signed wrapper, both authorization domains, settlement and snapshot/history
evidence. Native admission for these envelopes requires complete captured
Soroban resource configuration; a synthetic fee quote is not a substitute.
General Classic execution and fee-bump simulation remain unsupported.
Source-envelope verification and
[host address authorization](authorization.md#verify-or-narrowly-mock-authorization)
remain distinct checks. Snapshot restoration must preserve both source sequence
and authorization nonce state.

The Rust bridge admits trustline footprint keys using the pinned Core validity
rules: non-native valid assets and a holder distinct from the issuer. The
upstream host applies signed SAC trust, mint and transfer, including holder
authorization, balances and host reserve checks. The holder can be its own
source and fee payer: a successful trustline increments its subentry count, and
later signed transactions may use that same account. Native SAC transfers also
retain the payer’s host balance changes before its unused resource allowance is
refunded. The bounded signer, sponsorship and liability qualifications above do
not establish every SAC combination. Direct host calls retain their separate
[fixture/execution boundary](assets.md#know-which-layer-applies-each-change).

Native and issued asset-preimage deployment uses the upstream host through the
[signed SAC client flow](assets.md#deploy-through-a-signed-colibri-client). The
Rust bridge supplies the pinned Core legacy `CreateContract` asset-code
admission check: ASCII alphanumeric codes with trailing zero padding, 1–4 bytes
for AlphaNum4 and 5–12 for AlphaNum12. P28/P29 Core rejects malformed legacy
asset preimages before inclusion with outer `txFAILED`, while leaving the inner
invoke-host-function result at its default success arm with a zero hash. The
model preserves that observed result; the outer failure determines rejection,
with no fee or sequence change. `CreateContractV2` has no equivalent Core
pre-check, so host validation occurs during execution and an included failure
can charge fees and consume sequence. This does not implement Classic
`ChangeTrust`, payments or asset issuance operations.

The [configured size limits](storage.md#configure-ttl-rent-and-resource-inputs)
measure different objects. Upload validation checks raw Wasm bytes, while
application also checks the full encoded contract-code ledger entry. A raw
payload at the upload ceiling can therefore be admitted and then fail the entry
ceiling during execution. That included failure retains its canonical fee and
sequence effects and rolls back code/storage; it is not an admission rejection.

Raw contract uploads exceeding the selected
[configuration's contract-size limit](storage.md#configure-ttl-rent-and-resource-inputs)
are rejected before inclusion, after source and operation authorization checks.
The native validator preserves Core's outer `txFAILED` and untouched inner
success arm with a zero hash. The outer failure determines rejection; no upload
executes, fee is charged or sequence is consumed.

`apply` executes at the current
[Env clock](controls.md#control-time-and-budgets-explicitly); it does not close
a canonical ledger. Use
[`RpcModel.close()`](sdk-integration.md#simulate-sign-submit-and-close) when a
client test needs queued inclusion and ingestion. Use
[world snapshots](snapshots.md#reset-and-fork-a-world) or
[model snapshots](rpc.md#snapshots-and-lifecycle) according to which layer owns
your test state.

## Transaction timeout policy

[Env](../env.md) defaults to `enforceTimeout: false`. Rust bypasses both
transaction `minTime` and `maxTime` regardless of their values, including
expired, future or contradictory bounds. Signed XDR and signature verification
remain unchanged; this is not an envelope rewrite. Normal Colibri positive
[transaction timeouts](../../../core/transaction-config.md) therefore work.

For local expiry tests, opt in at creation:

<!-- deno-check -->

```ts
import { Env } from "@colibri/test-tooling/env";

const env = await Env.create({ enforceTimeout: true });
try {
  // Build and sign transactions normally; validate/apply enforce their time bounds.
} finally {
  await env.dispose();
}
```

TypeScript samples local Unix seconds with `Math.floor(Date.now() / 1000)` for
every validation and application. Rust compares the original bounds: `minTime`
is inclusive, and a nonzero `maxTime` is inclusive; zero `maxTime` is unbounded.
A future minimum produces `txTooEarly`; an expired maximum produces `txTooLate`.
Both are admission rejections with zero fees and no sequence or operation
mutations. Application samples again, including after a transaction waits in the
[RPC model queue](rpc.md); earlier successful validation cannot freeze validity.
[Simulation](#simulate-sign-validate-and-apply-restoration) remains
execution-only and ignores transaction time bounds even with enforcement
enabled.

This is an explicit test policy. The real network checks ledger close time;
changing Env's [ledger timestamp](controls.md) does not change this local clock.
Use [native Core](native-core.md) for canonical ledger-close-time validation.
The flag is retained by [snapshots, forks and reset](snapshots.md), but
restoring state never rewinds the local clock. Enforced expiry checks can
therefore change when replayed later. [Authorization expiry](authorization.md)
and [storage TTL](storage.md) continue to use their existing host ledger rules.
PreconditionsV2 retain their native non-authentication checks, independently of
this timeout policy. Both bundled Protocol 28 and 29 profiles retain this ABI 7
timeout policy in bridge ABI 9; older artifacts are rejected before a world is
initialized. Snapshots still require the exact engine hash.

## Separate transaction and operation sources

For the supported single-operation Soroban envelope, the transaction source owns
its sequence and fee debit. An omitted operation source uses that account; an
explicit operation source retains its own authorization thresholds and becomes
the host's effective source. The original envelope must prove both roles; a
shared key may satisfy both only according to each account's signing state. The
[authorization policies](authorization.md) keep envelope enforcement separate
from contract authorization. A missing operation account with valid
future-account proof may pass admission and fail application with `opNoAccount`,
consuming the payer's sequence and actual fee while rolling back operation
effects. A missing proof rejects before those mutations. The
[RPC snapshot checks](rpc.md#snapshots-and-lifecycle) retain each role's
original account state across later fixture changes. Restore/extension sources
may be muxed; invocation sources may not. The bounded V2 and Soroban fee-bump
application paths retain their separate checks; see
[fidelity limits](fidelity.md).
