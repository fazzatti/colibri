# Exercise clients through local RPC

`RpcModel` connects normal Stellar SDK and Colibri calls to an in-process
[Env](../env.md). Simulation and contract execution use the real host.
Submission, ledger closure, transaction status, retention and failure injection
are an explicit deterministic model. Read the [fidelity boundary](fidelity.md)
before asserting canonical network behavior. Supported transactions settle
[modeled payer fees](transactions.md#read-the-fee-basis) using Rust algorithms.

For normal Colibri client tests, start with
[`env.networkConfig`](../env.md#use-ordinary-colibri-clients). It binds one lazy
model whose convenience default is `autoClose: true`; `env.rpc` exposes that
controller for explicit closure, faults and snapshots. The separate constructor
in the
[SDK integration guide](sdk-integration.md#simulate-sign-submit-and-close) is
useful when the test wants manual closure and owns the model directly. Both use
the same execution and transport implementation.

API references: [`/env/rpc`](https://jsr.io/@colibri/test-tooling/doc/env/rpc)
and [`/env/rpc/node`](https://jsr.io/@colibri/test-tooling/doc/env/rpc/node).

## Inject the server into Colibri

A [NetworkConfig](../../../core/network.md) can carry an instance-local RPC
connection as well as the network identity and optional service URLs.
`env.networkConfig` already binds its owned model server, so
[ordinary Colibri clients](../env.md#use-ordinary-colibri-clients) need only
that configuration. An explicit client `rpc` option takes precedence over the
bound connection.

The complete helper below preserves manual `RpcModel` injection: it constructs a
URL-based configuration from the model's network details, passes `model.server`
explicitly, and returns a
[Contract client](../../../core/contract/configuration.md) for an existing
contract.

<!-- deno-check -->

```ts
import { Contract, type ContractId, NetworkConfig } from "@colibri/core";
import type { RpcModel } from "@colibri/test-tooling/env/rpc";

export function localContract(
  model: RpcModel,
  contractId: ContractId,
): Contract {
  return new Contract({
    networkConfig: NetworkConfig.CustomNet(model.getNetworkConfiguration()),
    rpc: model.server,
    contractConfig: { contractId },
  });
}
```

Use the client's normal
[read and invoke methods](../../../core/contract/invocation.md). Named arguments
need a loaded
[contract specification](../../../core/contract/deployment.md#loadspecfromnetwork);
raw calls accept encoded values. Colibri write flows that poll for inclusion
need the model to close while the flow is running, or need `autoClose: true` for
that test. Finite time bounds follow the explicit
[timeout policy](transactions.md#transaction-timeout-policy). Signing remains
explicit through [TransactionConfig](../../../core/transaction-config.md).

The same injection seam is available on the
[read](../../../core/pipelines/read-from-contract.md) and
[invoke](../../../core/pipelines/invoke-contract.md) pipelines. A URL-only
client instead needs the [HTTP facade](#exercise-the-http-boundary).

For a complete client test, use the
[Env introduction](../env.md#use-ordinary-colibri-clients) and its bound
`env.networkConfig`.

The
[execution recorder](../recorder/observation.md#observe-clients-and-pipelines)
can observe this client without replacing its callable pipelines or changing
submission and signing behavior.

The same simulation/assembly/sign/send flow supports `RestoreFootprint` and
`ExtendFootprintTTL`. Use the native SDK operation with a read-write restore
footprint or read-only extension footprint;
[the transaction guide](transactions.md#simulate-sign-validate-and-apply-restoration)
shows complete envelope construction. Successful storage operations have no
contract return value. Invocation preserves automatic-restoration indices; no
selectable separate-restore-preamble mode is exposed.

## Exercise the HTTP boundary

Use the optional local listener when the consumer constructs its own SDK server
from a URL. The listener uses Node APIs supported by Node and Deno; importing
`/env/rpc` alone does not start it. The complete script below starts an empty
world, makes a real loopback HTTP health request and cleans up both resources.
Deno needs loopback network permission; the listener does not require an
external Stellar network.

<!-- deno-check -->

```ts
import { Env } from "@colibri/test-tooling/env";
import { RpcModel } from "@colibri/test-tooling/env/rpc";
import { serveRpc } from "@colibri/test-tooling/env/rpc/node";
import { rpc } from "stellar-sdk";

const model = new RpcModel(await Env.create({ seed: "http-case" }));
try {
  const listener = await serveRpc(model, { port: 0 });
  try {
    const server = new rpc.Server(listener.url, { allowHttp: true });
    console.log(await server.getHealth());
    console.log(model.getNetworkConfiguration(listener.url));
  } finally {
    await listener.close();
  }
} finally {
  await model.dispose();
}
```

The returned network configuration has the same common passphrase, `rpcUrl` and
`allowHttp` fields used by the [Quickstart harness](../quick-start.md). It does
not invent Horizon, Friendbot, Lab or archive URLs. An Env account fixture is
not a Friendbot endpoint.

For another HTTP server, route a Web `Request` to `model.handle(request)` or
`createRpcHandler(model, options)`. The handler supports JSON-RPC over POST and
CORS preflight, with a default 2 MiB request-body limit. Set `allowOrigin` and
`maxRequestBytes` on `createRpcHandler` when your test needs narrower CORS or a
different explicit bound. Credentials are not enabled by the default `"*"`
origin policy. Preflight permits `content-type` and the stock SDK's
`x-client-name` and `x-client-version` request headers.

Browser pages and Workers can use the in-memory server or portable handler. They
cannot open a listening TCP socket. An HTTP browser test needs a local Node/Deno
listener supplied by the test runner, and its page origin must satisfy the
handler's CORS policy. Keep the native Core and listener subpaths out of a
browser import graph.

## Understand closure and pending batches

The [Env-owned connection](../env.md#use-ordinary-colibri-clients) defaults to
automatic closure after each accepted submission. Set its `rpc.autoClose` to
false, or use the separately owned [RpcModel](sdk-integration.md), to submit
without immediately applying. Then call `close()` explicitly; there is no
background timer and polling does not advance the ledger. Client methods that
wait for inclusion need closure to happen while they are running.

Each close attempts up to `maxTransactions` queued envelopes, default 100.
Overflow stays queued for another close without resubmission. Each source has
one pending slot. Profiles advertising `native-rpc-pending-v1` use Rust's
[signed-envelope identity and fee-bump rules](transactions.md#fee-bump-validation-candidate)
to distinguish exact retries from altered signatures and to replace that slot
only after the required tenfold inclusion-fee rate, proofs and full-bid payer
commitments pass. Replacement is atomic and does not charge or consume sequence.
Historical profiles without this capability retain their explicit replacement
restriction. A queued acknowledgement is `PENDING`, while `getTransaction` has
no result yet and reports `NOT_FOUND`.

This is the scripted pool's native admission boundary, not the separate full
Core queue's capacity, eviction, bans or aging lifecycle. Retained-history
idempotency remains a model guarantee: a lost acknowledgement followed by an
exact retry cannot apply or charge a retained transaction twice. Pending and
applied [snapshots](#snapshots-and-lifecycle) preserve that distinction.

Selection and execution both follow descending inclusion bid, then transaction
hash. This is a deterministic testing policy. The count limit does not add up
ledger-wide resources, and filling it does not raise inclusion charges. The
receipt's `modelClearingBid` is informational. Read the detailed
[ledger-assembly rules](fidelity.md#ledger-assembly-ordering-and-congestion-rules)
and [fee boundaries](fidelity.md#fee-refund-and-reserve-rules) before using a
batch to assert network behavior.

## Script failure and ingestion cases

The model defaults to 100 transactions per close, a retained query window of 16
ledgers, and at most 1,024 closed but uningested ledgers. Configure these
separately when queue, retention or paused-ingestion behavior matters.
`maxBacklogLedgers` accepts an integer from 1 through 1,000,000. This example
reaches that bound, verifies the typed rejection and resumes ingestion:

<!-- deno-check -->

```ts
import { Env } from "@colibri/test-tooling/env";
import { ERROR_TTO_RPC, RpcModel } from "@colibri/test-tooling/env/rpc";

const model = new RpcModel(await Env.create({ seed: "fault-case" }), {
  maxTransactions: 2,
  retentionLedgers: 8,
  maxBacklogLedgers: 2,
});
try {
  model.testing.faults.next("sendTransaction", "busy");
  model.testing.faults.next("getTransaction", "transport", 2);
  model.testing.ingestion.pause();
  await model.close();
  await model.close();
  let rejected = false;
  try {
    await model.close();
  } catch (error) {
    if (!(error instanceof ERROR_TTO_RPC.INGESTION_BACKLOG_LIMIT)) throw error;
    rejected = true;
  }
  if (!rejected) throw new Error("Expected the ingestion backlog limit");
  model.testing.ingestion.resume();
  await model.close();
} finally {
  await model.dispose();
}
```

`faults.next(method, kind, count)` affects the specified number of future method
calls. Choose `transport` for a transport failure, `rpc` for an RPC error,
`busy` for a rejected submission, or `dropAfterAccept` for a lost response after
the model has accepted the envelope. The last two apply only to
`sendTransaction`. Acceptance is not confirmation: after a lost response, a
client can query by the known transaction hash before deciding whether to retry.

Paused ingestion holds the query watermark behind closed model ledgers. The
retention window bounds ingested query history; `maxBacklogLedgers` separately
bounds unseen closed ledgers. At that limit, `close()` rejects with
`ERROR_TTO_RPC.INGESTION_BACKLOG_LIMIT` (`TTO_RPC_014`) before changing the Env
clock, storage, pending queue, account sequences or history. It does not discard
unseen ledgers. Resume ingestion to expose the backlog, prune expired query
history and release capacity. The bound counts closed ledgers; it does not limit
bytes or the pending-transaction queue.

With `autoClose: true`, a submission that would exceed the backlog limit rejects
and does not retain its new envelope. That differs from an injected
`dropAfterAccept`, where the envelope has already been accepted. Cursors operate
on retained data and are exclusive. Use documented retention failures in tests
rather than assuming the model is an archive provider. These controls are
[test doubles for client behavior](fidelity.md#rpc-retention-and-failure-injection),
not a consensus or production throughput model.

The model does not retain historical ledger-entry views. `getLedgerEntries`
rejects while ingestion is behind the current host state, so a client cannot
mistake current entries for an older ingested snapshot.

## Native mixed-ledger close candidate

The current private candidate installs complete pinned settings and native
planner inputs when creating a fresh world.
`planning_origin: "local-fixture-v1"` identifies its synthetic local predecessor
chain. The operation limit comes from the retained Mainnet ledger 65073731
header (1,000 operations); Core's local builder defaults supply 2 MiB per phase
and one to four parallel stages. These are recorded inputs, not a prediction of
a live network's winning set. Successful closes advance the local commitment,
and snapshots preserve its continuity. Explicit clock or signature-domain edits
reanchor that local fixture identity.

Profiles advertising `native-ledger-batch-v1` also accept explicit
`classic_planning_context`, `parallel_planning_context` and complete matching
native network settings for reference comparisons. Supplying either context
leaves the automatic local chain: callers must then provide the next actual
context themselves. A local fixture commitment is never a Core ledger-header
hash or a capture certificate. Rust selects Classic/Soroban components,
constructs stages and application order, collects all fees, applies bodies and
finally delivers refunds. The scripted `maxTransactions` auction does not run on
this route. Native worlds reject nondefault `maxTransactions` values; the
normalized legacy value 100 survives in options for snapshot compatibility and
does not constrain native selection. The synthetic SDK header reports the native
operation limit while retaining its explicit synthetic fidelity label. Missing
capability or context fails closed; this candidate is not yet adopted by the
bundled default engines.

Submission reserves full bids separately within the Classic and Soroban pending
phases. Two distinct sources sharing a payer can therefore both receive
`PENDING` when each phase's commitment fits, even if the combined bids do not.
The [native mixed-ledger close](#native-mixed-ledger-close-candidate) then checks
aggregate affordability across phases. It can reject the Soroban candidate
because of an earlier Classic commitment, including a Classic candidate that
capacity defers. Admission does not debit fees or consume sequence, and
`PENDING` does not guarantee selection. Same-phase aggregation, replacement
discounts and [signer validation](authorization.md) remain enforced.

Selection uses the [inclusion bid](transactions.md#read-the-fee-basis), not the
total submitted fee. A Soroban resource allowance is subtracted once before
comparing rates; a fee-bump candidate uses the outer bid and the wrapper's
operation count. For example, an ordinary candidate with a 1,000,000-stroop
resource allowance and a 100-stroop inclusion bid loses to a competing
101-stroop inclusion bid, even when the latter's total fee is much smaller.
The same comparison preserves the fractional rate of a 201-stroop fee-bump
inclusion bid across two counted operations. Matched P28/P29 Core and public
RPC cases retain these outcomes with reversed submission order, unchanged
signed envelopes and no fee or sequence effect on the deferred candidate.
These cases establish this priority rule, not every tie or packing variant.

`close({ timestamp, nativeMetadata: { feeEvents, diagnostics,
sorobanFeeExtension } })`
optionally retains those native observations. All flags default false, as in
Core configuration; they do not change fees, authorization or execution.
`nativeLedger` reports native component base fees, transaction-set XDR/hash,
selected resource totals, rejection reasons and the actual fee-pool **delta**.
This is not a complete canonical ledger header or a prediction of a live
network's winning set. Node-local stage limits/seeds remain explicit policy.

Mixed history retains the complete native batch packet. Wire results preserve
native V4 metadata, including separate post-set refund semantics; internal proof
bindings are omitted from RPC responses. Restore checks native whole-set replay,
exact row/event projections, the owned packet digest and all account phases
against the recorded native commit chain, including unchanged authorization
accounts. A self-consistent alternate packet cannot replace the original commit.
These are logical consistency checks, not externally authenticated provenance.
Task1116's broader native Soroban queue rebuild remains a separate fail-closed
boundary. The private candidate matches the original P28/P29 congestion-fee
scenario through native RPC closure: the selected competitor pays 10,424
stroops, the capacity-deferred target pays nothing, and its distinct signed
recovery succeeds after the resource-limit upgrade. The comparison also checks
exact transaction-set bytes/hash, full metadata and snapshot replay. This is
bounded scenario evidence; full mixed-set acceptance and bundled-engine adoption
remain under qualification.

## Snapshots and lifecycle

Each retained transaction or shared native Classic batch references the exact
[account-history commit](snapshots.md#reset-and-fork-a-world) produced by its
application. Validation follows every native account fee, operation and refund
phase, including the native batch's all-fees-first order, and checks payer and
operation-source authorization witnesses at their original account state.
Explicit fixture and direct host edits remain separate commits in that same
history. Missing, duplicate, reordered or inconsistent bindings reject before
restoring state. Query retention trims only the no-longer-referenced history
prefix. This checks logical consistency with the native snapshot; it is not an
independently authenticated network ledger or provenance certificate. New
ordinary transaction commits additionally bind the exact original envelope,
including signatures, to the owning journal. Re-signing changed conditions or
substituting different proof bytes cannot rewrite that retained receipt. Native
proof verification and fee/account transition checks remain separate and are
still required. Legacy non-V2 journal records retain their existing
compatibility; V2 history without identity evidence fails closed. These are
[logical snapshot consistency checks](snapshots.md), not an independently signed
ledger certificate.

Classic creation pending records include a `classic-admission-v1` native frame
when the profile declares `native-admission-v1`. Rust replays the original
admission context, checks the original wire binding and source-sequence context,
and leaves current admissibility to ledger close. Snapshot validation therefore
preserves valid V2 jumps and queue entries invalidated by later fixture or
configuration changes; it does not use a hardcoded `+1` rule or certify current
permissions. Snapshot validation preserves exact engine-hash compatibility, with
no implicit migration from another artifact. The Soroban subset retains its
separate existing snapshot rules.

Capture a model snapshot when testing retries or event ingestion. It includes
the [Env snapshot](snapshots.md#reset-and-fork-a-world), normalized options,
pending envelopes, retained ledgers, faults and ingestion watermark. Rust-owned
source sequences, payer balances and archive state are in the Env snapshot. The
current RPC and host snapshot schemas are 4; the outer Env container and native
engine packet remain schema 3. All previous unpublished snapshot schemas are
rejected without implicit migration; regenerate fixtures from their original
inputs. Snapshots retain full TTL/configuration ledger records and distinguish
supplied configuration metadata from values-only fixture metadata. The snapshot
owns its data; subsequent option or fork mutations do not alter the parent
snapshot or model. Restored backlog must fit the model's configured bound. Use
`env.snapshots.capture()` after binding to capture this complete state through
the Env API, or the model API below for its structured snapshot.

`env.reset()` resets host state and clears the bound model's pending queue,
query history, faults and paused ingestion. Restoring a host-only snapshot
captured before binding does the same clearing, reanchoring at the restored
ledger. Both retain the existing live server and network-configuration identity.
Restoring a full model snapshot restores its queue/query/control state instead.
Forks receive independent connection identities; snapshots do not serialize
server objects or signer authority.

Retention and backlog options bound counts. The outer RPC snapshot currently has
no aggregate byte-size cap, and the pending queue has no configured capacity
limit. The host component's 24 MiB snapshot bound does not bound the full RPC
snapshot. Keep fixture payloads and retained model history appropriately sized;
there is no automatic byte-based eviction of model receipts or pending
envelopes.

<!-- deno-check -->

```ts
import { Env } from "@colibri/test-tooling/env";
import { RpcModel } from "@colibri/test-tooling/env/rpc";

const model = new RpcModel(await Env.create({ seed: "model-snapshot" }));
try {
  const baseline = await model.snapshots.capture();
  const child = await model.snapshots.fork();
  try {
    await child.close();
  } finally {
    await child.dispose();
  }
  await model.snapshots.restore(baseline);
} finally {
  await model.dispose();
}
```

`RpcModel` is the environment's sole model owner. Dispose through
`env.dispose()` or `model.dispose()`; the owner drains its serialized work and
releases the host, and repeated disposal is safe. A listener has a separate
lifetime and must also be closed. Do not share one Env between models. Async
model mutations serialize so concurrent closes produce distinct ledger advances;
independent test worlds remain the clearer choice for parallel test cases.

After binding, signed state transitions enter through the model: public
`env.transactions.apply` rejects, while pure simulation/validation and payerless
direct host calls remain available. Replacing an existing account fixture may
change its balance but must preserve its sequence. These restrictions keep
retained transaction records consistent with snapshot state without silently
clearing history.

## Supported surface and failure handling

The model implements `getHealth`, `getNetwork`, `getVersionInfo`,
`getLatestLedger`, `getLedgerEntries`, `simulateTransaction`, `sendTransaction`,
`getTransaction`, `getTransactions` and `getEvents`. Query responses expose the
modeled retention range. `getLedgers` and `getFeeStats` reject: canonical ledger
history and fee-statistics services are outside this model. Read
`env.ledger.info()` for the
[direct host clock](controls.md#control-time-and-budgets-explicitly). RpcModel
timestamps must fit the JavaScript Date range, from 0 through 8,640,000,000,000
seconds; the direct Env clock supports the full unsigned 64-bit range. An
explicit `close({ timestamp })` must advance the model clock. The bound Env's
public `testing.ledger.set` rejects; it cannot silently rebase the model's
retained state.

For supported account, signature, sequence, balance and inclusion-fee admission
errors, `sendTransaction` returns `ERROR` with an `errorResultXdr` whose
`feeCharged` field contains the declared resource fee plus the configured base
inclusion fee. This follows Core's validation response convention; it is not an
account debit and can differ from the submitted bid. Admission rejection leaves
balance, sequence and contract state unchanged. The direct
[transaction validation receipt](transactions.md#distinguish-rejection-from-included-failure)
continues to report zero settled fees. Other unsupported admission rules still
require the [native Core provider](native-core.md).

`getLedgerEntries` projects the exact Rust-owned entry bytes and metadata. Live
Soroban entries include their actual `liveUntilLedgerSeq`. Expired persistent
entries remain readable before and after a deterministic archive sweep, with
`liveUntilLedgerSeq: 0`; their data, extension and last-modified ledger stay
intact. Expired temporary and missing entries are omitted. This matches the
source-defined query contract of the pinned RPC provider; an archived response
does not mean the entry can execute without restoration. See
[storage inspection and restoration](storage.md) for the underlying states.

A standalone `TTL` key rejects the whole request with JSON-RPC `-32602`
(`TTO_RPC_002`) and `ledger ttl entries cannot be queried directly`, matching
the pinned RPC parameter rule. Core's typed
[`LedgerEntries` reader](../../../core/ledger-entries.md) rejects those keys
locally with `LDE_012`. The model adds its typed `data.code`; the pinned source
establishes the native error code/message, not complete error-object identity.

Loaded `ConfigSetting` entries use the same query projection. Supplying full
`ledgerEntries` preserves their exact data, extension and last-modified ledger.
Loading setting values alone creates explicitly labeled fixture metadata at the
current ledger with extension zero. Synthetic configuration has no stored
settings dataset, so those keys are omitted. See
[configuration metadata](storage.md#configure-ttl-rent-and-resource-inputs).
Direct `env.storage.entries()` retains its
[live-only storage contract](failures.md#failures-and-next-steps).

The raw response preserves `extXdr`. The native SDK 17.2.1 parsed response drops
that field, so compare raw RPC responses when asserting extension XDR bytes; SDK
and Colibri readers still expose the key, data, last-modified ledger and
optional live-until ledger.

`getLatestLedger` exists so normal SDK and Colibri clients can obtain the model
sequence and supported ledger information, including when computing
[authorization expiry](../../../core/authorization.md). Its header and empty
close metadata are **synthetic**. Unsupported fee, state and consensus fields
are zero placeholders. Its domain-separated ID is a model identifier, not a
canonical ledger-header hash. The raw response labels this as
`fidelity: "synthetic-model-header"`; use the `"model-ledger-header"` capability
when a test requires this surface. Do not use it to validate header hashes,
consensus values, ledger-close parsing or canonical apply metadata.

Soroban transactions contain one `InvokeHostFunction`, `RestoreFootprint` or
`ExtendFootprintTTL` operation with valid proofs for its payer and any explicit
operation source. Rust applies declared resources, archive/TTL effects and
modeled fee settlement. Restore/extension permit muxed sources, retaining their
original signed envelope while queue identity, fee effects and sequence history
use the underlying G-account. Invocation sources must be unmuxed. The Soroban
path does not accept general Classic operations, fee-bump envelopes or
PreconditionsV2. Finite bounds follow the
[timeout policy](transactions.md#transaction-timeout-policy). Invocation
requires no memo; storage operations accept valid native memos. The
[complete envelope subset](transactions.md#supported-envelope-subset) also
describes payer restrictions. Fixed configurable inclusion fees and the
zero-reserve fixture policy are
[model rules](transactions.md#read-the-fee-basis), not full Core fee/reserve or
surge processing. Consult the
[API reference](https://jsr.io/@colibri/test-tooling/doc/env/rpc) for the exact
method and argument limits.

Separately, `account-creation-v1` profiles accept Classic `CreateAccount` and
its begin/end sponsorship operations through the same submission/status
transport. This native Rust path preserves supported V0/V1/muxed/fee-bump
envelopes, operation sources, V2 preconditions, actual funding/reserves and
canonical metadata. See
[account creation](accounts.md#create-an-account-with-an-actual-classic-transaction).
Profiles also advertising `native-set-options-v1` accept
[SetOptions](accounts.md#change-signers-and-thresholds-with-setoptions),
including its actual HIGH-threshold and native signer/reserve transitions.
Ordinary scripted closes retain an individual replay witness with its fee
changes; explicit native planning closes retain a batch witness instead. It has
no Soroban resource declaration or settlement. Its current-state collection
recheck can exclude a previously pending transaction without charge or a
fabricated failed inclusion; next-ledger-start sequences can remain pending
until collectable. Whole-set planning, aggregate shared-payer selection and
network queue lifecycle are separate unimplemented boundaries. The optional
[explicit envelope policy](transactions.md#classic-account-creation-uses-the-normal-rpc-path)
never changes those fee/balance rules.

Keep transport/RPC rejection, host execution failure, `PENDING`, `NOT_FOUND` and
successful inclusion distinct in assertions. Attach the
[execution recorder](../recorder.md) to a Colibri client or pipeline when those
decisions need reviewable evidence.

### Transaction metadata phases

Normal `getTransaction` and `getTransactions` responses use the same metadata
projection. For supported P28/P29 transactions, the source-account `STATE`
starts after the Rust fee reservation and before sequence consumption. The later
refund is outside the RPC transaction metadata, matching Core's separate
`postTxApplyFeeProcessing` phase. The retained model snapshot keeps the original
pre-reservation and refund-account witness, so strict balance, sequence and
refund validation is preserved. If the host changes the payer, validation
follows its operation `STATE`/`UPDATED` pair before the refund witness, rather
than requiring the refund to start from the pre-operation account. This also
checks operation continuity when the unused refund is zero. Snapshot receipt
metadata is an internal witness and must not be presented as an unmodified
native RPC response.

For Soroban transactions, this projection includes its modeled resource-fee
breakdown in the v1 Soroban metadata extension and omits node-optional
transaction fee events. A native Core node can omit that extension or enable
transaction fee events through its own metadata settings. Keep those
presentation settings separate from exact result, account-transition,
charged-fee and contract-event comparisons;
[native Classic event emission](native-core.md#choose-classic-event-emission) is
an explicit Core-node option. The retained snapshot continues to validate the
complete modeled fee breakdown and account chain.

Included failures emit no operation metadata or contract-event group. Explicit
restoration projects the exact resulting TTL and restored entry from Rust
effects. Explicit extension emits `STATE` and `UPDATED` for the retained TTL
record, including its own last-modified ledger and extension; unchanged contract
code/data records are omitted. The test vectors retain exact native single-entry
restore and code-extension metadata. Cross-key metadata ordering is a
deterministic model convention; Core's parallel map iteration does not define
the same order. Invocation forwards exact operation-change XDR from the Rust
integration. It includes TTL creation, extension and deletion, and preserves
`RESTORED` before `UPDATED` or `REMOVED` when a contract changes an entry that
was restored in that invocation. Rust retains the intermediate restoration
records separately from the final [storage effects](storage.md), including the
different metadata rules for expired resident entries and physical archives.
Failed execution or insufficient refundable fees discard operation records
together with the staged writes. TypeScript decodes these records without
recalculating TTLs or reconstructing restoration history.

The [transaction receipt](transactions.md) exposes these records in `changes`.
Complete metadata still includes the explicitly modeled account phases above,
host diagnostics and deterministic cross-key ordering; it is not a promise of
byte-identical output from every Core or RPC build. Keep the exact
[engine profile and configuration](fidelity.md) aligned for comparisons.

## Simulate, sign, submit and close

For the complete native SDK flow, continue with
[SDK integration](sdk-integration.md#simulate-sign-submit-and-close). The model
uses that same simulation and submission boundary for ordinary Colibri clients.

## Native creation batches

[Profiles](../env.md) with the `native-creation-batch-v1` capability can use
explicit `classic_planning_context` through the
[network fixture controls](controls.md). The control supplies last-closed ledger
sequence, predecessor hash, Classic operation and byte allowances, and a
node-local comparator seed. These manually declared inputs are separate from
[captured Soroban settings](controls.md); supplying them does not certify a
[canonical ledger](native-core.md). Unsupported profiles reject the control.

In this creation-only mode, [Rust transaction application](transactions.md)
selects the original pending envelopes, derives the component base fee and
collects every selected fee before applying any operation. `RpcModel.close()`
advances the ledger once and commits host state, queue and history atomically.
Capacity-deferred work retains its original envelope without fee or sequence
effects. The old `maxTransactions` count does not truncate this native plan or
establish a congestion price; `modelClearingBid` is null. The returned
`nativeCreation` reports the derived component fee, operation/byte usage and
transaction-set hash. That hash is not a canonical ledger hash or
[fee-statistics service](fidelity.md).

[Snapshot export, import, restore and fork](snapshots.md) retain one complete
batch proof per ledger and bind each transaction row to it. Native replay
rederives selection, fees and exact results/metadata from the supplied original
context. It proves consistency, not historical provenance. After closing,
refresh `classic_planning_context` with the next actual header/node inputs
before another native close. A stale context fails; a synthetic RPC header ID is
not a native predecessor hash. Setting the control to null restores the existing
scripted selection policy.

This candidate boundary currently supports
[CreateAccount and its sponsorship subset](accounts.md), plus
[SetOptions](accounts.md#change-signers-and-thresholds-with-setoptions) on
profiles advertising its separate capability. A mixed/Soroban pending snapshot
in native creation mode fails explicitly; it does not silently fall back to the
count selector. Existing scripted-mode [Soroban behavior](transactions.md)
remains separate. Complete mixed-phase planning, final profile distribution and
full Core differential qualification remain outside this bounded capability
claim.

The complete example below declares a manual fixture context and uses normal
[SDK submission](sdk-integration.md). Replace the zero fixture predecessor with
the actual native header input when performing a
[Core comparison](native-core.md).

<!-- deno-check -->

```ts
import { type EngineProfile, Env } from "@colibri/test-tooling/env";
import type { CloseReceipt } from "@colibri/test-tooling/env/rpc";
import { Keypair, Operation, TransactionBuilder } from "stellar-sdk";

export async function closeCreationFixture(
  profile: EngineProfile,
): Promise<CloseReceipt> {
  const env = await Env.create({
    profile,
    seed: "explicit native creation",
    rpc: { autoClose: false },
  });
  try {
    const payer = await env.accounts.create({ balanceStroops: 1_000_000_000n });
    await env.testing.network.configure({
      classic_planning_context: {
        ledger_sequence: env.ledger.info().sequence,
        maximum_operations: 2,
        maximum_bytes: 2_097_152,
        previous_hash: Array(32).fill(0),
        comparison_seed: Array(8).fill(7),
      },
    });
    const destination = Keypair.fromRawEd25519Seed(
      new Uint8Array(32).fill(141),
    );
    const transaction = new TransactionBuilder(
      await env.rpc.server.getAccount(payer.address),
      { fee: "1000", networkPassphrase: env.networkPassphrase },
    )
      .addOperation(
        Operation.createAccount({
          destination: destination.publicKey(),
          startingBalance: "1",
        }),
      )
      .setTimeout(0).build();
    transaction.sign(payer.keypair);
    await env.rpc.server.sendTransaction(transaction);
    return await env.rpc.close();
  } finally {
    await env.dispose();
  }
}
```
