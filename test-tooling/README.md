# @colibri/test-tooling

> ENV feature checkpoint (2026-11-08): current native edits and new tests are uncompiled/unrun. Bundled engines retain their earlier qualified source; see the [checkpoint status](../docs/packages/test-tooling/env.md#env-development-checkpoint--2026-11-08) for open qualification work. This branch is not a release.

This release requires Stellar SDK `>=17.2.1 <18`. See the
[Core 3 and SDK migration guide](https://fifo-docs.gitbook.io/colibri/getting-started/compatibility#core-30-and-sdk-1721-migration)
for affected package versions, corrected codecs and preserved cursor behavior.

Package releases follow Colibri's
[compatibility and independent release policy](https://fifo-docs.gitbook.io/colibri/getting-started/compatibility).
The Quickstart harness runs on Deno with Docker. The portable Env and RPC model
run in Deno, Node and browser tests without Docker. The independent execution
recorder supports Deno and Node/npm through dedicated runner adapters.

Test infrastructure helpers for Colibri packages.

Choose the in-process `Env` for contract behavior, `RpcModel` for deterministic
SDK/client tests, an optional verified native `CoreEnv` for canonical
transaction application, or `StellarTestLedger` for Docker-backed Stellar
Quickstart service integration.

<a href="https://jsr.io/@colibri/test-tooling">
  <img src="https://jsr.io/badges/@colibri/test-tooling" alt="JSR @colibri/test-tooling" />
</a>
<a href="https://jsr.io/@colibri/test-tooling">
  <img src="https://jsr.io/badges/@colibri/test-tooling/total-downloads" alt="JSR total downloads for @colibri/test-tooling" />
</a>

## Installation

```bash
deno add jsr:@colibri/test-tooling
```

## In-process contract tests

Import the portable `/env` subpath. It executes actual contract Wasm through a
pinned Rust Soroban host and interpreter compiled to Wasm. The default engine is
included with the main package and loads on first use; no external ledger or
runtime engine download is needed.

Fresh worlds also load complete versioned resource settings offline. The
[resource configuration guide](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/storage#configure-ttl-rent-and-resource-inputs)
explains the pinned Mainnet-derived inputs, explicit replacement, fixture
metadata and separate scoped execution budgets. These defaults do not clone a
network ledger or relax authentication policies.

The complete helper below accepts your compiled guest Wasm with
`put(value: u32) -> u32` and `get() -> u32`, with no separate address
authorization. It uses normal Colibri account, signer and Contract APIs. Install
`@colibri/core` alongside this package for the client imports.

<!-- deno-check -->

```ts
import { Contract } from "@colibri/core";
import { Env } from "@colibri/test-tooling/env";

export async function checkEnvClient(wasm: Uint8Array): Promise<void> {
  const env = await Env.create({ seed: "ordinary-client" });
  try {
    const alice = await env.accounts.create({
      name: "alice",
      balanceStroops: 100_000_000n,
    });
    const config = {
      source: alice.account.address(),
      fee: "100" as const,
      timeout: 0,
      signers: [alice.signer],
    };
    const client = new Contract({
      networkConfig: env.networkConfig,
      contractConfig: { wasm },
    });
    await client.loadSpecFromWasm();
    await client.uploadWasm(config);
    await client.deploy({ config, salt: new Uint8Array(32).fill(1) });
    await client.invoke({ method: "put", methodArgs: { value: 42 }, config });
    if (await client.read({ method: "get" }) !== 42) {
      throw new Error("Unexpected Colibri read result");
    }
  } finally {
    await env.dispose();
  }
}
```

Load your application's Wasm with its normal file or asset loader, then call
`checkEnvClient(bytes)` from a test. `env.networkConfig` binds a native SDK
server to the world's in-memory RPC model. The client uses its ordinary
simulate/sign/submit/wait pipeline; no external RPC service or HTTP listener is
needed. The Env-owned model closes accepted submissions automatically by
default.

Env ignores transaction time bounds by default, so ordinary positive `timeout`
values work without changing the signed envelope. Opt in with
`Env.create({ enforceTimeout: true })` to check `minTime`/`maxTime` against the
local wall clock at validation and application. This is a test policy; Core uses
ledger close time. Simulation, authorization expiry and TTL are unaffected. See
[transaction timeout policy](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/transactions#transaction-timeout-policy).

Engines advertising `explicit-policy-v1` also accept
`Env.create({ auth: { envelope: "bypass" } })`. The default is `"enforce"`. This
explicit test exception skips envelope signature/weight checks, including inner
and outer fee-bump proofs. Account existence, transaction shape, sequence, other
preconditions, fees, balances, reserves and rollback still run. Contract
authorization defaults independently to `"enforce"`. The optional
`auth.contract: "bypass"` requires an engine advertising the separate contract
policy capability; both bundled P28/P29 engines advertise it, but contract
authorization remains enforced unless explicitly bypassed at creation.
`env.auth`, native receipt packets and retained Classic model receipts identify
the policy outside canonical XDR. Bypassed proof decisions are never labeled
verified. Reset/fork preserve the policy, and snapshot import/restore rejects a
different policy. Engines without the selected policy reject a bypass request
explicitly.

Bundled P28/P29 profiles exercise both policies independently, including
weighted G-address and real custom-account contract checks. Contract bypass does
not waive source/operation/V2 extra-signer or outer/inner envelope proofs;
envelope bypass does not waive contract nonce, expiry or custom-account checks.
Failed signing does not enable either policy. Both policies default to
enforcing; see the
[authorization guide](../docs/packages/test-tooling/env/authorization.md).

The enforcing engine checks current envelope and operation authority before an
operation-specific capability error. Valid or explicitly bypassed proofs still
encounter the existing capability guard; see
[transaction authorization ordering](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/transactions#creation-time-authorization-policies).

Engines exposing `native-signing-fixture-v1` support native
master/threshold/signer construction through `accounts.create({ signing, ... })`
and the explicit `accounts.configureSigning(address, state)` fixture edit. These
synthetic edits preserve unrelated native account fields and do not execute
SetOptions or establish reserve affordability. Older engines reject the new
options rather than ignoring them. See
[account signing fixtures](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/accounts#configure-signing-authority-for-a-fixture).

Generated fixtures include a normal Colibri `NativeAccount` with an explicit
test signer. Its `keypair` is the native SDK keypair; its `signer` is the
Colibri LocalSigner ready for transaction configuration and shared with
`account.signer()`. Generated and registered fixture addresses use Colibri's
`Ed25519PublicKey` type and work directly with issuer/source fields without
casts; see the
[account guide](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/accounts).
Funding inserts fixture state and does not debit a Classic funding account.
Public-address registration returns an unsigned account; attach an externally
held signer explicitly. See the
[account guide](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/accounts)
and
[reusable client example](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/colibri-clients).

The [Env guide](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env)
teaches this flow first, then SDK integration and finer controls. Actual
contract execution comes from the pinned upstream Rust Soroban host. Colibri
supplies the storage/transaction bridge and TypeScript test controls; the
portable engine is not full Stellar Core. Consult the
[fidelity matrix](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/fidelity)
for each assertion boundary.

`env.assets.deploySAC(asset)` deploys a native SDK `Asset`'s built-in SAC
through the actual host. It returns the contract address without implicit
trustlines, minting or fee settlement; repeat deployment preserves the host's
error. The
[asset guide](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/assets)
uses real signatures for direct SAC trust/mint/transfer and normal Colibri asset
clients for reads.
[Signed SAC deployment](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/assets#deploy-through-a-signed-colibri-client)
also works through `StellarAssetContract.deploy`, with normal payer signatures,
sequence changes and fee settlement. A holder may pay for its own signed SAC
trustline; later transactions accept that account’s subentries, and refunds
preserve host balance changes to the payer. Other asset writes retain the
portable
[transaction model's footprint restrictions](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/transactions#supported-envelope-subset).

[Retained invocation history](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/failures#failures-and-next-steps)
keeps the newest suffix within both `maxHistoryEntries` (default 1,000) and a 2
MiB JSON limit. Larger successful events remain available in their invocation
receipt; history pruning keeps
[snapshots](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/snapshots#reset-and-fork-a-world)
of the host state restorable within their 24 MiB envelope limit. Once RPC is
bound, Env snapshots also include the model's pending/query/control state; that
outer model snapshot has count-based retention but no aggregate byte cap.

The
[in-process guide](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env)
covers complete invocation, snapshot/fork/reset, ledger controls, scoped budget
limits and real or explicitly mocked authorization. The
[storage guide](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/storage)
covers expiry, deterministic archival, restore/extension, rent and captured
configuration. The
[transaction guide](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/transactions)
covers full-envelope simulation, validation, application and payer settlement.
See the [`/env` API](https://jsr.io/@colibri/test-tooling/doc/env) for exact
types.

Use the separate `RpcModel` constructor from `/env/rpc` when the test explicitly
owns model behavior or injects its native SDK `.server`. This constructor
defaults to manual closure: submissions queue until `model.close()`, and
`autoClose: true` is opt-in. There is one model owner per Env. The optional
`/env/rpc/node` listener exposes a loopback HTTP URL for clients that need
transport-level tests. The portable `/env/rpc` handler also accepts Web
`Request` objects without starting a server. A model owns and disposes its Env;
listeners have separate cleanup.

Accessing `env.networkConfig`, `env.rpc` or a separate model binds RPC.
Afterwards the raw public ledger setter rejects; advance through model closure
or restore state explicitly. Reset and host-only restoration clear/reanchor
derived model state while retaining the live connection. Full bound snapshots
restore both layers, and forks have independent connection identities.

RPC ledger-entry reads preserve native data and metadata. Expired persistent
entries remain readable with TTL zero before and after a deterministic archive
sweep; expired temporary and missing entries are omitted. Direct
`env.storage.entries()` stays live-only. The
[RPC query guide](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/rpc)
explains the standalone TTL rejection and configuration records. Full supplied
configuration ledger records preserve their metadata; values-only loading marks
metadata as a fixture at the current ledger.

See the
[RPC guide](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/rpc)
and [`/env/rpc` API](https://jsr.io/@colibri/test-tooling/doc/env/rpc). Contract
execution is real. The supported Soroban envelope model commits archive/TTL,
sequence and payer debit/refund effects with Rust fee/rent algorithms.
Invocation transaction metadata also carries exact Rust operation-change XDR,
including intermediate restoration records and TTL changes; see the
[metadata phases](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/rpc#transaction-metadata-phases).
Ordinary RPC-owned account commits bind the exact applied envelope, including
signatures, to retained history. A newly signed replacement cannot rewrite an
existing receipt; valid new transactions and snapshot restore/forks remain
supported. Legacy non-V2 records keep their previous compatibility, while V2
history requires identity evidence. This is logical consistency, not an
independently authenticated ledger certificate; see the
[snapshot contract](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/snapshots).

The private `native-ledger-batch-v1` candidate also connects explicit native
mixed-set planning to RPC close and snapshot/history; see the
[mixed-ledger contract](../docs/packages/test-tooling/env/rpc.md#native-mixed-ledger-close-candidate).
It preserves native fee collection, application and post-set refunds. Bundled
engine adoption and full congestion-fee qualification remain pending.

Direct host/storage calls have no implicit payer. The inclusion base fee
defaults to 100 stroops, Soroban envelope admission uses a zero-reserve fixture
policy, and queue ordering is scripted by default. This default does not
simulate congestion or surge pricing; ordinary fees, resource accounting,
transaction execution and unrelated error injection retain their documented
behavior. Direct host SAC calls retain their own host checks. Profiles with
`account-creation-v1` also submit actual Classic CreateAccount and begin/end
sponsorship operations through normal SDK/Colibri RPC clients. This separate
Rust path applies native funding, configured reserve, inclusion, sequence and
rollback rules, without Soroban execution or resource charges. See the
[account creation guide](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/accounts#create-an-account-with-an-actual-classic-transaction).
Bundled P28/P29 profiles additionally advertising `native-set-options-v1` accept
[actual SetOptions](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/accounts#change-signers-and-thresholds-with-setoptions)
through the normal Classic/RPC workflow, with native HIGH-threshold, fee,
signer/reserve and snapshot-replay checks. Older bundled profiles fail closed;
synthetic signing fixtures do not provide this transaction capability. The local
Soroban fee-bump validation candidate preserves the complete signed outer and
inner envelopes for Rust proof and fee-rule decisions. This bounded support is
included in the bundled profiles. Its direct application path separates outer
payer debit/refund from inner source sequence and retains the complete nested
result; the fee-bump signer-mechanism matrix covers unsponsored, ordered
Ed25519, preauth, Hash-X or signed-payload signers without liabilities. Soroban
fee-bump simulation remains unsupported. The local RPC candidate retains the
complete wrapper and separate historical account roles. Profiles advertising
`native-rpc-pending-v1` additionally use Rust source-slot identity, tenfold
replacement-rate and full-bid commitment checks through normal RPC submission;
see the
[pending boundary](../docs/packages/test-tooling/env/rpc.md#understand-closure-and-pending-batches).
Full queue capacity, eviction, bans and aging remain separate requirements. Pure
validation is not a reservation or application grant. See the
[transaction boundary](../docs/packages/test-tooling/env/transactions.md#fee-bump-validation-candidate).
The separate
[persistent sponsorship candidate](../docs/packages/test-tooling/env/transactions.md#persistent-sponsorship-candidate)
preserves existing sponsored-signer slots and sponsorship counters for ordinary
Ed25519 fee-source accounts through direct/RPC application and snapshots. The
[account liabilities candidate](../docs/packages/test-tooling/env/transactions.md#account-liabilities-candidate)
also preserves captured buying/selling liabilities for qualified ordinary and
fee-bump master-account roles, including distinct operation sources and aliased
payers. The unsponsored liability/preauth matrix additionally qualifies matching
one-time cleanup, exact Core fees/account phases, included failure and rollback,
direct/RPC history, snapshots, forks and forged-history rejection on both
protocols. The separate
[sponsored preauth candidate](../docs/packages/test-tooling/env/transactions.md#sponsored-preauth-cleanup-candidate)
qualifies matching keys under one external sponsor across inner, outer,
operation-source and aliased-source/payer roles, including failed bodies,
owner/sponsor obligations, snapshots and rejected forged history. The separate
[sponsored account-entry candidate](../docs/packages/test-tooling/env/transactions.md#sponsored-account-entry-candidate)
qualifies actual Core-created entries across the same four master-account roles,
two-unit reserve ownership, fee/sequence/rollback effects, direct/RPC snapshots,
forks, replay and forged sponsor/counter rejection on both protocols. The
[sponsored preauth candidate](../docs/packages/test-tooling/env/transactions.md#sponsored-preauth-cleanup-candidate)
also qualifies two distinct external sponsors for one owner's separate inner and
outer keys, and sponsorship between the inner source, outer payer and distinct
operation source. Complete Native history replay and forged-history rejection
remain enforced. Separate two-owner and three-owner cases also qualify distinct
inner-source, outer-payer and operation-source preauth owners, each with its own
external sponsor and disabled master key, on success and included body failure.
Independent sponsor-context and counter forgeries reject through RPC snapshot
restore. The
[combined charged-account matrix](../docs/packages/test-tooling/env/transactions.md#combined-charged-account-state-candidate)
also qualifies the same source/payer with entry sponsorship under A, matching
inner/outer preauth keys under distinct B and real buying or selling
liabilities. Cleanup releases only the key obligations while preserving entry
sponsorship, liabilities, fees, sequence, refunds and rollback through
direct/RPC history and snapshots. Other role/policy combinations and additional
failure variants remain unqualified. The separate
[valid post-removal candidate](../docs/packages/test-tooling/env/transactions.md#valid-post-removal-authorization-candidate)
qualifies an included failure consuming two sponsored preauth keys followed by
successful authorization from a surviving unsponsored Ed25519 key, with the same
source/payer and disabled master weight. Direct/RPC snapshot restore and replay
preserve actual authority without replacing account fixtures. Core admission and
RPC history deduplication are checked at their separate APIs; complete canonical
queue qualification remains open. Bundled defaults are unchanged.

Candidate profiles declaring `native-creation-batch-v1` additionally accept
explicit manual header/node inputs for creation-only operation/byte selection,
derived component fees, one atomic close and shared batch snapshot replay. The
[native creation batch guide](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/rpc#native-creation-batches)
describes the required context refresh, artificial count-control distinction and
profile limitations. Mixed/Soroban snapshots in that explicit mode fail rather
than fall back; the default scripted mode retains its existing behavior. These
manual inputs and replay checks do not establish a canonical ledger or live
network selection. General Classic operations, complete transaction-set and
consensus rules remain outside this portable public subset. The
[fidelity matrix](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/fidelity)
explains each boundary and the Quickstart differential-validation workflow.

For canonical apply tests, `/env/core` manages an isolated native subprocess
from a supplied version/hash/platform-pinned executable. There is no bundled
qualified current Core binary or automatic download. Read the
[native Core guide](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/native-core)
before selecting that provider.

Optional older profiles live in
[`@colibri/test-ledger-engines`](https://jsr.io/@colibri/test-ledger-engines).
The catalog is an explicit supported set. Lazy loading does not eliminate the
installed size of either package, and snapshots do not migrate across engine
profiles or incompatible snapshot schemas. ABI5 worlds retain exact TTL and
configuration ledger records alongside archive and payer state in schema-3
snapshots. Every previous unpublished snapshot schema is rejected; there is no
implicit migration.

The current binary bridge revision is 6. It preserves complete large error
messages in typed UTF-8 payloads with bounded metadata; existing error classes
and small messages are unchanged. Revision 5 engine profiles remain supported.
Older clients reject revision 6 profiles, and snapshots still require the exact
original engine hash. See
[failure handling](https://github.com/fazzatti/colibri/blob/main/docs/packages/test-tooling/env/failures.md).

### Validate a Colibri checkout

From the repository root, run the focused Env and historical-catalog suite:

```sh
deno task test:env
```

It exercises the bundled Wasm engines, local RPC boundaries and controlled
native-process fixtures. Loopback sockets must be available; Docker and a native
Core executable are not required. Controlled process fixtures do not establish
canonical Core behavior.

For a deliberately provisioned native executable, set `COLIBRI_CORE_BINARY` and
`COLIBRI_CORE_MANIFEST`, then run `deno task test:env:core`. The
[native qualification guide](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/native-core#supply-a-qualified-executable)
describes the manifest and qualification limits. That separate suite runs an
actual isolated Core process.

For native Classic operation and fee events, select
`CoreEnv.create({ ...options, emitClassicEvents: true })`. An explicit `false`
disables emission; omission preserves the executable default. Replay and
physical snapshots retain the choice. See the complete
[Classic event example](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/native-core#choose-classic-event-emission).

Native `CoreEnv.submit(envelopeXdr)` forwards original signed wire input to Core
for protocol and signature validation, including decodable operation parameters
that SDK builders refuse. Rejected inputs remain rejected in replay and physical
snapshots. See the complete
[raw signed XDR example](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/native-core#submit-original-signed-xdr).

Native default closes adapt to Core's explicit pre-application clock rejection;
they do not promise deterministic fixture time. Explicit timestamps and replay
remain strict. See the
[native clock behavior](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/native-core#canonical-transactions-and-explicit-closure).

For settled native worlds, `CoreEnv.captureState()` and `CoreEnv.fromState()`
capture and restore physical Core databases/buckets plus observed SDK history
without replaying transactions. Pending transactions and unapplied upgrades are
rejected. These snapshots exclude external RPC services and active process
timers; see
[physical Core state](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/native-core#capture-physical-core-state)
for the format, limits, failure behavior and complete example. Qualified native
worlds restore the captured ledger and owned history exactly and remain
isolated. Their `capabilities.deterministicSnapshotBytes` is `false`:
re-execution can change diagnostic timings and physical process state. Use
[portable logical snapshots](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/snapshots#reset-and-fork-a-world)
when the test requires byte-identical logical replay.

## Quickstart requirements

- A reachable Docker daemon such as Docker Desktop or OrbStack
- Permission to pull the `stellar/quickstart` image
- An environment where local Docker-backed integration tests are allowed to run

## Quick Start

```ts
import { StellarTestLedger } from "jsr:@colibri/test-tooling";

const ledger = new StellarTestLedger();

try {
  await ledger.start();

  const details = await ledger.getNetworkDetails();
  console.log(details.rpcUrl);
} finally {
  await ledger.stop();
  await ledger.destroy();
}
```

By default, `StellarTestLedger` starts a local standalone Quickstart container
with:

- `containerImageVersion: "latest"`
- `network: NetworkEnv.LOCAL`
- `limits: ResourceLimits.TESTNET`
- `enabledServices: ["core", "horizon", "rpc"]`
- ephemeral storage

`start()` waits only for the services implied by the selected network and
enabled services. For the default local setup, that means Horizon, Soroban RPC,
and Friendbot are ready before `start()` resolves.

## Image Variants

Use `containerImageVersion` for any Quickstart tag string.

For the common moving tags, use `QuickstartImageTags`:

```ts
import {
  QuickstartImageTags,
  StellarTestLedger,
} from "jsr:@colibri/test-tooling";

const ledger = new StellarTestLedger({
  containerImageVersion: QuickstartImageTags.TESTING,
});
```

For pinned builds or older tag shapes, pass the tag directly:

```ts
const ledger = new StellarTestLedger({
  containerImageVersion: "v632-b942.1-testing",
});
```

This package intentionally does not allow-list all tag formats. Quickstart
publishes moving aliases, immutable build tags, and may introduce new tag shapes
over time.

## Network Variants

Quickstart network mode is selected with `network`:

```ts
import {
  NetworkEnv,
  QuickstartServices,
  StellarTestLedger,
} from "jsr:@colibri/test-tooling";

const ledger = new StellarTestLedger({
  network: NetworkEnv.TESTNET,
  enabledServices: [
    QuickstartServices.HORIZON,
    QuickstartServices.RPC,
    QuickstartServices.LAB,
  ] as const,
});
```

Supported network modes:

- `NetworkEnv.LOCAL`: fastest and best for deterministic tests
- `NetworkEnv.TESTNET`: supported, but startup can take longer because
  Quickstart must sync external network state
- `NetworkEnv.FUTURENET`: supported, but startup can also take longer for the
  same reason

`limits` only applies to `NetworkEnv.LOCAL`.

## Service Variants

Use `enabledServices` to control the Quickstart `--enable` set:

```ts
import {
  QuickstartServices,
  StellarTestLedger,
} from "jsr:@colibri/test-tooling";

const ledger = new StellarTestLedger({
  enabledServices: [
    QuickstartServices.RPC,
    QuickstartServices.GALEXIE,
  ] as const,
});

await ledger.start();
const details = await ledger.getNetworkDetails();

console.log(details.rpcUrl);
console.log(details.horizonUrl);
console.log(details.friendbotUrl);
console.log(details.ledgerMetaUrl);
```

The returned `getNetworkDetails()` shape follows the selected network and
service tuple. To keep the narrowest TypeScript type, pass `enabledServices` as
`const`.

Quickstart service URLs are exposed through published HTTP ports, so
`getNetworkDetails()` always includes `allowHttp: true`.

Examples:

- Local default services return `horizonUrl`, `rpcUrl`, and `friendbotUrl`
- Local `enabledServices: [QuickstartServices.RPC] as const` returns
  `horizonUrl`, `rpcUrl`, and `friendbotUrl`
- Local
  `enabledServices: [QuickstartServices.RPC, QuickstartServices.GALEXIE]
  as const`
  also returns `ledgerMetaUrl`
- Futurenet `enabledServices: [QuickstartServices.LAB] as const` returns
  `labUrl`, `transactionsExplorerUrl`, and `friendbotUrl`

Notes:

- `QuickstartServices.GALEXIE` is local-only
- `QuickstartServices.GALEXIE` must be paired with `QuickstartServices.RPC`
- core-only service selections are rejected because this harness resolves the
  Quickstart HTTP surface, not raw Stellar Core admin ports

## Stellar Lab And Ledger Meta

When Lab is enabled, `getNetworkDetails()` includes:

- `labUrl`
- `transactionsExplorerUrl`

When Galexie is enabled on local mode, `getNetworkDetails()` includes:

- `ledgerMetaUrl`

## Persistent Mode

Use `storage` to switch from the default ephemeral container to a mounted
persistent volume:

```ts
import {
  QuickstartStorageModes,
  StellarTestLedger,
} from "jsr:@colibri/test-tooling";

const ledger = new StellarTestLedger({
  storage: {
    mode: QuickstartStorageModes.PERSISTENT,
    hostPath: "/absolute/path/to/stellar-data",
  },
});
```

Persistent mode mounts `hostPath` into `/opt/stellar`.

Use it carefully:

- Quickstart's on-disk layout can change between image releases
- first-time initialization of an empty persistent directory can be more
  operationally sensitive than ephemeral mode
- pinned image tags are safer than moving tags when reusing persistent data

## Reusing An Existing Container

If you already have a matching quickstart container running, you can attach to
it by name instead of starting a new one:

```ts
import { StellarTestLedger } from "jsr:@colibri/test-tooling";

const ledger = new StellarTestLedger({
  containerName: "colibri-stellar-test-ledger",
  useRunningLedger: true,
});

await ledger.start();
const details = await ledger.getNetworkDetails();
console.log(details.horizonUrl);
```

When `useRunningLedger` is enabled:

- `start()` fails if the named container does not exist, is not running, or uses
  a different image
- `stop()` and `destroy()` become no-ops so the harness does not shut down or
  delete a container it did not create

## Docker Configuration

`StellarTestLedger` resolves Docker in this order:

1. Explicit `dockerOptions`
2. Explicit `dockerSocketPath`
3. `DOCKER_HOST`
4. Auto-detected local sockets such as `/var/run/docker.sock` and OrbStack

Example with an explicit socket:

```ts
const ledger = new StellarTestLedger({
  dockerSocketPath: "/var/run/docker.sock",
});
```

You can also provide explicit Dockerode connection options:

```ts
const ledger = new StellarTestLedger({
  dockerOptions: {
    socketPath: "/var/run/docker.sock",
  },
});
```

## Options

- `containerName` controls the Docker container name used for create/reuse
- `containerImageName` and `containerImageVersion` select the Quickstart image
- `network` selects local, testnet, or futurenet mode
- `limits` selects the local standalone resource profile
- `enabledServices` controls the Quickstart `--enable` list
- `storage` switches between ephemeral and persistent mode
- `useRunningLedger` attaches to an existing named container instead of creating
  one
- `dockerOptions` and `dockerSocketPath` override Docker endpoint discovery
- `emitContainerLogs` forwards container stdout/stderr into the configured
  logger
- `logger` accepts a custom logger with `trace`, `debug`, `info`, `warn`, and
  `error` methods
- `logLevel` configures the built-in fallback logger and is ignored when
  `logger` is provided

## API Summary

- `new StellarTestLedger(options)` creates a quickstart ledger manager
- `ledger.start(omitPull?)` starts or reuses the Docker container and waits
  until the requested services are ready
- `ledger.getNetworkDetails()` returns the plain service payload for the running
  ledger
- `ledger.getNetworkConfiguration()` is an alias of `getNetworkDetails()`
- `ledger.getContainer()` returns the Dockerode container instance
- `ledger.getContainerIpAddress()` returns the container IP reported by Docker
- `ledger.stop()` stops the tracked container without deleting it
- `ledger.destroy()` removes the tracked container with Docker's volume-removal
  option; it does not delete the host directory used for persistent bind storage

## Custom Logging

If you want to integrate with your own logger, pass a `LoggerLike`
implementation:

```ts
const logger = {
  trace: (...msg: unknown[]) => console.debug("[ledger:trace]", ...msg),
  debug: (...msg: unknown[]) => console.debug("[ledger:debug]", ...msg),
  info: (...msg: unknown[]) => console.info("[ledger:info]", ...msg),
  warn: (...msg: unknown[]) => console.warn("[ledger:warn]", ...msg),
  error: (...msg: unknown[]) => console.error("[ledger:error]", ...msg),
};

const ledger = new StellarTestLedger({
  logger,
  emitContainerLogs: true,
});
```

## Errors

The package standardizes its runtime failures with quickstart-specific error
subclasses exported from the package root:

- `INVALID_CONFIGURATION`
- `DOCKER_CONFIGURATION_ERROR`
- `CONTAINER_ERROR`
- `IMAGE_ERROR`
- `READINESS_ERROR`

These errors include stable codes, a source of
`@colibri/test-tooling/quickstart`, and metadata with the original cause and
structured payload.

## Test execution recorder

Use `@colibri/test-tooling/recorder/deno` or `/recorder/node` to configure a
`TestRecorder` for Deno or Node, then `recorder.recordTests(import.meta.url)`
for familiar BDD helpers and an `observer`. Attach it to contract clients or
classic/Soroban pipelines to collect results, authorization details and optional
timings/resource/fee profiling.

```ts
import { TestRecorder } from "@colibri/test-tooling/recorder/deno";

export const recorder = new TestRecorder({
  capture: "details",
  events: "full",
  profiling: { timings: true, resources: true, fees: true },
  output: {
    json: { directory: "./artifacts/colibri" },
    html: true,
    summary: true,
  },
});
```

```sh
deno run -A jsr:@colibri/test-tooling/recorder/cli run \
  --config=tests/recording.ts -- -A --parallel tests
```

The runner writes JSON and a standalone HTML report even when tests fail. The
report opens on Summary with expandable context/file rows. Evidence uses a file
sidebar, inline suite rows and distinct test icons. Call stages, inputs/results,
authorization and events have keyboard-accessible tabs below the overview and
measurements. Clear context sits beside the breadcrumb; hash copy feedback stays
beside the clicked button. Profiling starts with individual pipeline calls and
shows timing, resources, fees, event counts and ledger changes together, with
sortable measurement columns and min/max filters. Optional comparison groups
expose their keys, sample counts and constituent calls. Breadcrumbs, offline
links and browser Back preserve context; test, pipeline and chain outcomes
remain distinct. Recorder imports are independent of Docker. Memory-only
recording uses `ExecutionRecorder` from `/recorder`; portable rendering uses
`/recorder/report`.

**Observer API:** `create(factory, options?)`,
`attach(clientOrPipeline, options?)`, `capture(callback, options?)`,
`log(message, data?)`, `flush()`. `recorder.report()` returns a defensive
in-memory snapshot. Capture is observational: client identities, returned values
and thrown errors are preserved.

See [Record test evidence](../docs/packages/test-tooling/recorder.md) for setup,
configuration, aggregation, HTML navigation, profiling units and observation
limits.

### Node / npm

Install with `npx jsr add @colibri/test-tooling`. Import `TestRecorder` from
`@colibri/test-tooling/recorder/node` on Node 22.12+ (or Node 24). The same
configuration, observer, profiling and report APIs work with native `node:test`.
It supplies `beforeAll`/`afterAll` plus Node's `before`/`after` aliases; native
Node test options, concurrency, skips, TODOs and callback-style tests remain
owned by Node. It does not require a Deno installation.

The shared CLI exports `main(args)`, so an npm script can use a small ESM entry
file (`recorder.mjs`):

```js
import { main } from "@colibri/test-tooling/recorder/cli";
process.exitCode = await main(process.argv.slice(2));
```

```sh
node recorder.mjs run --config=tests/recording.mjs -- tests/token.test.mjs
node recorder.mjs aggregate artifacts/colibri/<run-id> --html
```

Use `/recorder/node` in `recording.mjs`; keep the configuration shown above.
Arguments after `--` are native Node runner arguments. The CLI owns reporter
output and uses separate test-file workers; watch mode and disabled file
isolation are rejected. JSON/HTML generation, summary-only temporary output,
per-worker journals and final test-result reconciliation match the Deno
workflow. This adapter targets `node:test`; Jest and Vitest have different
lifecycle APIs. See the
[Node walkthrough](../docs/packages/test-tooling/recorder.md#node-and-npm) for a
complete file layout.

### Colibri repository suite

From a Colibri checkout, normal `test`, `test:unit`, `test:integration`, and
`test:file` tasks do not record evidence. Use
`deno task test:record <test-paths>` to collect evidence and automatically
generate JSON/HTML. Recording must happen during execution; aggregation only
rebuilds previously captured evidence. The shared configuration and CI artifact
workflow are described in
[`_internal/tests/README.md`](../_internal/tests/README.md).

Recorder artifact validation reports malformed manifest JSON as `TTO_REC_002`.
Captured callbacks and factories await native promises and custom thenables;
rejections remain visible without changing the caller's error. HTML profiling
keeps malformed fee measurements out of numeric sorting, filters and statistics
while retaining the original evidence.

The optional
[native standalone test runtime](../docs/packages/test-tooling/env/native-core.md#opt-into-the-standalone-test-runtime)
is selected by `CoreExecutableManifest.testRuntime`. A qualified patched Core
binary can hold idle ledger time and verify exact restored query state. Stock
binaries retain their existing behavior. This adds no bundled executable, full
RPC service, browser support or cross-revision database conversion.

With the declared standalone runtime, `CoreEnv.readLedgerEntries(keys)` reads
exact resident ledger entries and standalone TTL records at one closed ledger,
including after physical restoration. See the
[native entry inspection guide](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/native-core#inspect-exact-resident-entries-and-ttl-records)
for ordering, limits and the distinction from archive/RPC queries.

`CoreEnv.upgrade({ configUpgradeSetKey })` schedules an already stored Soroban
configuration upgrade through Core's native validation and ledger close. See
[canonical configuration upgrades](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/native-core#canonical-transactions-and-explicit-closure).

`CoreEnv.inspectStorage(keys)` distinguishes live, expired resident, archived
and missing entries through actual Core queries. Archived records carry no
invented prior TTL. The qualified facade supports ordinary Colibri contract and
other ledger-entry reads; simulation and event queries remain unsupported. See
[native storage inspection](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/native-core#inspect-resident-and-archived-storage).

The opt-in
[local overlay runtime](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/native-core#opt-into-the-local-overlay-runtime)
uses `testRuntime: "colibri-overlay-v1"` with a qualified executable. It owns a
loopback validator and reader, applies real signed Core ledger messages, and
waits for matching application and metadata before returning from a close.
Physical restoration preserves exact ledger time and independent forks. The
bounded facade still excludes native simulation and event indexing.

Native executable manifests may pin companion library filenames and hashes.
[Private library staging and offline caches](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/native-core#include-pinned-companion-libraries)
verify and copy the entire bundle before startup, with child-only loader paths
and library identities included in snapshot compatibility. No executable or
library is downloaded automatically.

Native Core tests can opt into an
[owned upstream RPC service](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/native-core#own-stellar-rpc-and-its-captive-core)
with a separately pinned executable. CoreEnv then owns ingestion, preflight,
captive Core and coordinated physical snapshots. This mode needs the qualified
local overlay runtime and remains separate from the portable Env engine.

[Explicit native fixture revisions](../docs/packages/test-tooling/env/native-core.md#restore-an-explicit-fixture-revision)
use `CoreFixtureEnv` and `CoreFixtureSnapshot` to restore a qualified synthetic
checkpoint without advancing ledger sequence or time. Parent snapshots preserve
original history; actual later Core closes remain separate. The importer
requires pinned Core/RPC executables. The fixture producer remains experimental
and is not an arbitrary native account, configuration or authorization editor.

### Native fixture producer and controls

The Protocol 29
[native fixture API](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/native-core#native-fixture-producer-and-controls)
now exposes direct host calls with signed authorization or exact one-call mocks,
new funded public-address accounts, and selective archive/restore maintenance.
These operations return independent snapshots without fees, source-sequence
consumption or hidden ledger/time advancement. They require explicitly pinned
Core test extensions. Real signed transaction application remains a separate
step.

New native fixture accounts use the captured ledger's canonical starting
sequence unless an explicit override is supplied. See the
[native account fixture](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/native-core#native-fixture-producer-and-controls)
for sequence derivation and the distinction from transaction execution.

The focused functional path passes actual Core/RPC and ordinary Colibri reads,
then signed application and exact snapshot/history restoration. This is a
working API-review milestone, not full native parity or release qualification.
See the
[native guide](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/env/native-core#native-fixture-producer-and-controls)
for read-set, runtime and capability boundaries. The workspace's
[portable functional demo](../_tools/env-core/README.md#functional-api-review)
also passes as a combined executable flow.
