# Run a pinned native Core world

`CoreEnv` starts an isolated Stellar Core subprocess when a test needs canonical
transaction application, signatures, fees, Classic operations or ledger
metadata. It is optional native tooling for Node and Deno. It does not run in a
browser and does not replace [Env's direct host API](../env.md). The optional
[owned RPC service](#own-stellar-rpc-and-its-captive-core) adds upstream
preflight, transaction history and event queries to the same private world.

API reference:
[`@colibri/test-tooling/env/core`](https://jsr.io/@colibri/test-tooling/doc/env/core).

First install
[Test Tooling and its compatible Stellar SDK](../env.md#install-and-choose-a-runtime).
The examples below use that guide's `stellar-sdk` import alias.

## Supply a qualified executable

The package does not ship or automatically download a supported Stellar Core
executable. Supply an already provisioned binary and an explicit
`CoreExecutableManifest` with its exact version string, SHA-256, operating
system, architecture, allowed protocols and source provenance. The provider
checks that identity before using the executable. A manifest is a pin and a
local qualification record; it is not a vendor signature or proof that an
arbitrary executable is trustworthy.

There is currently no bundled qualification claim for a Core 29 executable.
Portable host-profile support does not imply native Core qualification. Test and
document the exact binary you intend to use, especially for Soroban, upgrade and
archive scenarios. A legacy or dirty local build is not silently promoted to a
current supported engine.

This complete helper accepts your verified executable path and manifest, starts
the explicitly selected protocol and prints canonical ledger information. It
does not download software or use a public network.

<!-- deno-check -->

```ts
import {
  CoreEnv,
  type CoreExecutableManifest,
} from "@colibri/test-tooling/env/core";

export async function inspectCoreWorld(
  binary: string,
  manifest: CoreExecutableManifest,
  protocolVersion: number,
): Promise<void> {
  const env = await CoreEnv.create({ binary, manifest, protocolVersion });
  try {
    console.log(await env.latest());
    console.log(env.capabilities);
  } finally {
    await env.dispose();
  }
}
```

The manifest's `protocols` is the exact allowed set; a selected version must
belong to it. `provenance.repository` is the Stellar Core source repository,
`revision` identifies the pinned source, and `qualification` records the tested
scope and known limitations. No field authorizes a runtime fallback to another
binary, protocol or downloaded release.

`cacheCoreExecutable(source, manifest, cacheDirectory)` creates a verified
offline cache from a binary you already possess. Pass `cacheDirectory` instead
of `binary` to use it. Provisioning a native executable is separate from
selecting a portable [historical host profile](../../test-ledger-engines.md).

### Include pinned companion libraries

If the [executable manifest](#supply-a-qualified-executable) declares
`libraries`, each item supplies a loader filename such as `libc++.so.1` and its
SHA-256.
[`CoreEnv.create()`](https://jsr.io/@colibri/test-tooling/doc/env/core/~/CoreEnv)
reads and verifies every dependency before starting any child, then copies the
bytes into that world's private `lib` directory. Missing or changed dependencies
reject with
[`EXECUTABLE_MISMATCH`](../../../reference/errors/test-tooling-env-core.md). The
list accepts at most 16 files and 64 MiB in total; it excludes platform system
libraries such as glibc. The manifest owner must qualify the actual target.

For an explicit `binary`, `libraryDirectory` selects the dependency source;
omitting it uses the binary's sibling `lib` directory. A world with an offline
`cacheDirectory` always uses that cache's pinned bundle. A library directory
without declared dependencies, or alongside a cache directory, rejects.

`cacheCoreExecutable(source, manifest, cacheDirectory, libraryDirectory?)`
verifies the complete bundle and publishes it atomically. Reusing a cache checks
every library again; a corrupt existing bundle is preserved and rejected. The
[physical snapshot](#capture-physical-core-state) and
[checkpoint](#checkpoints-forks-and-cleanup) identity includes these library
hashes, so restoration requires the same complete manifest.

Owned children receive a private `LD_LIBRARY_PATH` on Linux or
`DYLD_LIBRARY_PATH` on macOS. The caller's environment is unchanged. A
[fork](#checkpoints-forks-and-cleanup) stages its own verified copy; it does not
retain a dependency on the parent world's temporary directory.

From a Colibri checkout, qualify an already provisioned executable with the
separate native suite. Replace both absolute paths below with your executable
and matching manifest. Its upgrade scenario requires at least two protocol
versions in that manifest:

```sh
COLIBRI_CORE_BINARY=/absolute/path/to/stellar-core \
COLIBRI_CORE_MANIFEST=/absolute/path/to/approved-manifest.json \
deno task test:env:core
```

This runs an actual isolated Core process. The ordinary `deno task test:env`
suite uses controlled process/metadata fixtures for its native-provider tests;
passing it does not qualify a Core binary. Record the native suite's exact
manifest and supported scenarios rather than treating a legacy run as current
Core 29 evidence.

## Choose Classic event emission

[`CoreEnvOptions.emitClassicEvents`](https://jsr.io/@colibri/test-tooling/doc/env/core/~/CoreEnvOptions)
passes Core's upstream `EMIT_CLASSIC_EVENTS` node setting explicitly. Set `true`
to include native Classic operation and fee events in
[ledger metadata](#canonical-transactions-and-explicit-closure), or `false` to
disable those events. Omission leaves the selected executable's default intact.
This controls event emission; it does not change transaction signatures, reserve
checks, fees or operation execution.

This complete helper selects the setting and reads the actual closed ledger's
metadata. Supply the same
[qualified executable and manifest](#supply-a-qualified-executable) as above:

<!-- deno-check -->

```ts
import {
  CoreEnv,
  type CoreExecutableManifest,
} from "@colibri/test-tooling/env/core";

export async function inspectClassicEvents(
  binary: string,
  manifest: CoreExecutableManifest,
  protocolVersion: number,
): Promise<void> {
  const env = await CoreEnv.create({
    binary,
    manifest,
    protocolVersion,
    emitClassicEvents: true,
  });
  try {
    const ledger = await env.close(BigInt(env.latest().closeTime) + 1n);
    console.log(ledger.metadataXdr);
  } finally {
    await env.dispose();
  }
}
```

[Replay checkpoints](#checkpoints-forks-and-cleanup) and
[physical snapshots](#capture-physical-core-state) preserve an explicitly
selected `true` or `false`, including the
[overlay reader](#opt-into-the-local-overlay-runtime). Restoration uses the
captured setting rather than accepting a replacement. Older checkpoints without
the field continue to leave the executable default unchanged. These native
events do not establish Classic operation support in
[portable Env's fidelity boundary](fidelity.md).

## Opt into the standalone test runtime

A separately qualified executable may declare
`testRuntime: "colibri-standalone-v1"` in its
[executable manifest](#supply-a-qualified-executable). This extension includes
the native startup query snapshot repair and explicit standalone clock control.
It is an opt-in test build, not a claim that stock Stellar Core implements these
controls. Omit the field for a stock executable. Unknown declarations reject
before execution; the exact binary hash still has to match.

With this declaration, the provider passes the extension's explicit-clock flag
directly to the verified executable and opens its query service on loopback.
After startup and [physical restoration](#capture-physical-core-state), it reads
the genesis account at the exact ledger sequence, compares captured canonical
bytes when available, and rejects missing or mismatched query state. Readiness
never closes an extra ledger. A bounded wait allows the query snapshot to become
available without changing saved state. Missing or incompatible saved query
state rejects with
[`INVALID_CHECKPOINT`](../../../reference/errors/test-tooling-env-core.md).

The instance's `capabilities.clock` is `"explicit-ledger"` and
`capabilities.restoredQueries` is `true`. Stock instances report
`"core-virtual"` and `false`. These describe the selected, verified startup
path; they do not add [full RPC or simulation](#rpc-and-network-limits).

The controlled runtime holds time while idle and still handles I/O and due
timers. An explicit
[close timestamp](#canonical-transactions-and-explicit-closure) passes
unchanged. A default close advances exactly 1,000 seconds, with no adaptive
retry. The native extension rejects non-standalone, non-manual or non-validator
modes. A physical restart aligns held time to the saved ledger; startup fails if
that would require rewinding an already advanced clock.

Core source revision, host dependencies and SQLite schema remain part of
[executable compatibility](#supply-a-qualified-executable). The extension does
not convert databases between Core revisions, provide an external RPC snapshot,
or make a macOS build a qualified Linux build. The package still bundles and
downloads no executable; each target needs its own build and validation.

With the same
[executable environment variables](#supply-a-qualified-executable), run
`deno task test:env:core:controlled` to compare the portable and native account
lifecycle through actual Colibri clients. It checks capture, independent forks,
restoration through an existing connection, failed-restore atomicity and exact
resident contract/TTL reads after physical restoration on both pinned protocols.
It also runs permanent payer comparisons; use `deno task test:env:core:payer` to
run only those. Seven signed [Soroban transactions](transactions.md) per
protocol compare self-paid trustline creation, later holder transactions, native
payer balance changes, refunds and included failure against actual Core. Missing
capabilities or unequal results fail the suite instead of skipping the case or
selecting a different payer. The test enables Core's upstream test limits,
copies the exact cost configuration into [Env](../env.md), and explicitly sets
Core's reserve to the
[host fixture's 5,000,000 stroops](assets.md#know-which-layer-applies-each-change).
It verifies one transaction per ledger, not interacting transaction-set refund
ordering or arbitrary reserve configurations. This bounded comparison does not
qualify the complete
[contract simulation and event surface](#rpc-and-network-limits).

## Opt into the local overlay runtime

A separately qualified [executable manifest](#supply-a-qualified-executable) may
declare `testRuntime: "colibri-overlay-v1"`. This private test extension starts
two owned Core processes: a single validator and a non-validator reader, with
loopback-only peer listeners and a private network. The validator emits real
signed SCP messages; the reader applies the resulting ledger and emits its
canonical metadata. It is a test topology with one validator, not a
multi-validator consensus emulator.

[`CoreEnv.close(timestamp)`](#canonical-transactions-and-explicit-closure)
prepares the reader's next ledger time before asking the validator to close.
Completion waits for validator application, then reader metadata and matching
ledger hash, sequence, protocol and time. A clock preparation or application
failure makes the world [uncertain](#checkpoints-forks-and-cleanup). Real
process and transport timers keep running; ledger time changes only through an
explicit close. The default close advances by 1,000 seconds. Equal or earlier
times reject.

[Physical capture](#capture-physical-core-state) stops both owned processes at
the same applied ledger. It saves the validator's settled storage and the
provider's observed metadata. Restoration initializes both processes from those
same files and checks their exact ledger identity without a warm-up close.
Parent and restored child may then close at the same requested time even after
different idle delays. With [owned RPC](#own-stellar-rpc-and-its-captive-core),
capture also stops its captive process and saves its ingestion/event history.

The overlay runtime supports the same
[resident and archived entry inspection](#inspect-resident-and-archived-storage)
as the standalone extension. Its capability reports
`consensus: "single-validator-overlay"`; `fullRpc` and `simulation` remain false
unless [owned RPC](#own-stellar-rpc-and-its-captive-core) is configured.
Supplying the declaration alone cannot add these controls to a stock binary. The
[exact executable identity](#supply-a-qualified-executable) must include the
corresponding qualified patch.

## Inspect exact resident entries and TTL records

[`CoreEnv.readLedgerEntries(keys)`](https://jsr.io/@colibri/test-tooling/doc/env/core/~/CoreEnv)
requires the [standalone test runtime](#opt-into-the-standalone-test-runtime).
It returns the exact closed
[ledger](#canonical-transactions-and-explicit-closure) and detached native
entries in input order, including duplicates. It accepts up to 200 keys, uses
one request deadline, and serializes with mutations so every record comes from
the same ledger. It never advances time, restores storage or constructs missing
metadata. Malformed responses or mismatched keys fail.

This is a direct test inspection control. Ordinary
[`LedgerEntries`](../../../core/ledger-entries.md) and Stellar RPC continue to
reject standalone TTL keys. For portable worlds,
[`env.storage.inspect`](storage.md#inspect-state-without-changing-it) already
exposes each contract entry's exact retained `ttlEntry`.

The native reader queries resident storage only. A `null` means the key is not
resident; it does not establish absence from the hot archive. Expired resident
records may still be returned. Read the TTL value and compare it with the
returned ledger before treating a contract record as live. A TTL is inclusive.
For native archive state, use
[storage inspection](#inspect-resident-and-archived-storage). Deterministic
eviction and full RPC simulation remain
[separate capabilities](#rpc-and-network-limits).

This complete helper accepts an existing owned native world and a contract data
or code key created in that world. It reads the record and its exact TTL without
submitting another transaction. See
[canonical transaction setup](#canonical-transactions-and-explicit-closure) and
[physical snapshot restoration](#capture-physical-core-state) for the world
lifecycle.

<!-- deno-check -->

```ts
import type { CoreEnv, CoreLedgerKey } from "@colibri/test-tooling/env/core";
import { hash, xdr } from "stellar-sdk";

export async function inspectNativeTtl(
  env: CoreEnv,
  contractKey: CoreLedgerKey,
): Promise<void> {
  if (
    contractKey.type !== "contractData" && contractKey.type !== "contractCode"
  ) {
    throw new Error("Expected a contract storage key");
  }
  const ttlKey = xdr.LedgerKey.ttl(
    new xdr.LedgerKeyTtl({
      keyHash: hash(contractKey.toXDR()),
    }),
  );
  const result = await env.readLedgerEntries([contractKey, ttlKey]);
  const [entry, ttl] = result.entries;
  console.log(result.ledger.sequence, entry);
  if (ttl?.data.type === "ttl") {
    console.log({
      liveUntilLedger: ttl.data.value.liveUntilLedgerSeq,
      live: result.ledger.sequence <= ttl.data.value.liveUntilLedgerSeq,
      ttlLastModifiedLedger: ttl.lastModifiedLedgerSeq,
    });
  }
}
```

## Inspect resident and archived storage

[`CoreEnv.inspectStorage(keys)`](https://jsr.io/@colibri/test-tooling/doc/env/core/~/CoreEnv)
uses the qualified
[standalone query runtime](#opt-into-the-standalone-test-runtime) to distinguish
live resident, expired resident, physically archived and missing entries at one
closed ledger. Like
[exact resident reads](#inspect-exact-resident-entries-and-ttl-records), it
accepts at most 200 keys, preserves order and duplicates, copies input bytes,
and shares one deadline with its native queries. Standalone TTL keys are
rejected; use
[exact resident reads](#inspect-exact-resident-entries-and-ttl-records) for
them.

Live or expired contract entries include their exact resident `ttlEntry` and
`liveUntilLedger`. Archived entries expose the actual retained contract entry;
Core's hot archive does not supply its previous TTL record or eviction
timestamp, so neither is invented. This differs from the extra history retained
by [portable storage inspection](storage.md#inspect-state-without-changing-it).
Inspection never restores entries or forces Core's bucket eviction schedule.

<!-- deno-check -->

```ts
import type { CoreEnv, CoreLedgerKey } from "@colibri/test-tooling/env/core";

export async function inspectNativeStorage(env: CoreEnv, key: CoreLedgerKey) {
  const { ledger, entries } = await env.inspectStorage([key]);
  const view = entries[0];
  console.log(ledger.sequence, view.state);
  if (view.state !== "missing") console.log(view.entry.toXdr("base64"));
  if (view.state === "live" || view.state === "expired") {
    console.log(view.liveUntilLedger, view.ttlEntry?.toXdr("base64"));
  }
}
```

The qualified [RPC facade](#rpc-and-network-limits) also supports general ledger
entry queries from [ordinary Colibri clients](../../../core/ledger-entries.md).
It omits expired temporary entries. Persistent expired or archived entries
retain their contract data with the RPC archive marker `liveUntilLedgerSeq: 0`;
that marker is not an exact prior TTL record. Missing entries are omitted, and
standalone TTL queries remain rejected. Stock providers without the extension
retain their existing observed-account query capability.

## Canonical transactions and explicit closure

Each instance owns a unique private state directory and a local standalone
process, or the two-process
[overlay runtime](#opt-into-the-local-overlay-runtime). Use the environment's
test root account to fund fixture accounts with actual Classic transactions.
`build`, `submit` and `close` keep transaction construction, submission and
ledger closure visible to the test. No public network passphrase is accepted by
this local provider.

This complete helper accepts the same explicitly pinned options as
[`CoreEnv.create`](#supply-a-qualified-executable). It funds two deterministic
local accounts through `createAccount`, which signs a Classic create-account
transaction and closes an actual Core ledger. It then submits a payment and
checks its canonical inclusion result. These signers are local test fixtures.

<!-- deno-check -->

```ts
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import { Asset, Keypair, Operation } from "stellar-sdk";

export async function checkCorePayment(options: CoreEnvOptions): Promise<void> {
  const env = await CoreEnv.create(options);
  try {
    const sender = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(1));
    const receiver = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(2));
    await env.createAccount(sender, "100");
    await env.createAccount(receiver, "100");
    const payment = env.build(sender, [
      Operation.payment({
        destination: receiver.publicKey(),
        asset: Asset.native(),
        amount: "1.25",
      }),
    ], "100");
    const submitted = await env.submit(payment);
    if (submitted.status !== "PENDING") throw new Error("Payment not queued");
    await env.close();
    const result = env.transaction(submitted.hash);
    if (result.status !== "SUCCESS") throw new Error("Payment did not apply");
    console.log(result.feeCharged, result.resultXdr);
  } finally {
    await env.dispose();
  }
}
```

The SDK's starting-balance and payment amounts are decimal XLM strings; `fee` is
a decimal stroop string per operation. Omitting the third `build` argument uses
the base fee observed in the latest actual Core ledger, including after an
upgrade or state restoration. `createAccount` uses that same default. Explicit
bids remain unchanged: Core can reject a bid below its minimum, and a higher bid
is distinct from the eventual inclusion charge. These native conveniences submit
real Classic transactions; direct portable account fixtures remain fee-free
setup.

The qualified runtime starts with Core's genesis base reserve of 100,000,000
stroops. A base-fee upgrade does not change that reserve. Use an explicit
`upgrade({ baseReserve })` and close when a test requires another reserve
context. An included account-creation failure still consumes its canonical fee
and sequence. The convenience throws `ADMIN_FAILURE` with the original Core
transaction result in `cause`, so the rejection can be inspected.

`close(timestamp)` accepts exact Unix seconds. Without an explicit time, the
provider first requests the last close plus 1,000 seconds. The
[standalone extension](#opt-into-the-standalone-test-runtime) and
[overlay runtime](#opt-into-the-local-overlay-runtime) use that exact step; the
adaptive behavior below applies only to stock runtime mode. If Core reports that
its virtual clock has already passed that time, the provider retries with Core's
reported current second plus 1,000. Only the exact stock pre-application time
rejection, matching the requested and previous close times, is eligible. Retries
stop at the request deadline. HTTP failures, transport errors, other exceptions
and lost acknowledgements still fail closed.

Explicit timestamps, including checkpoint replay timestamps, are never adjusted.
They can be rejected by Core. Default closes after idle time and fork creation
are tested against pinned native builds, but elapsed virtual time is not
repeatable fixture time. Checkpoints record the actual canonical close timestamp
and replay requires the same ledger hash. Replay can still fail if Core's clock
has already passed a recorded timestamp; the provider does not silently alter
that timestamp or accept a different hash. Use [portable Env](../env.md) or a
qualified [standalone test runtime](#opt-into-the-standalone-test-runtime) when
exact fixture clock control is the assertion.

The pinned Core 29 manual-close endpoint refuses ledger targets above 2147483646
(INT32_MAX−1). This administrative limit is separate from the
[account initialization sequence bound](accounts.md#create-an-account-with-an-actual-classic-transaction).
Native comparisons qualify creation and subsequent signed use at heights
2147483645 and 2147483646; actual native application at INT32_MAX remains
unqualified. Synthetic header preparation does not establish replay of
intervening history.

Canonical close results and transaction records expose Core's XDR, ledger hash,
application order and charged fees. A failed transaction can charge a fee and
consume the source sequence while rolling back its failed operations. These are
[Core semantics](fidelity.md#authorization-and-atomicity), distinct from direct
host invocation and the [RPC model](rpc.md).

`upgrade` schedules supported Core administrative changes for an explicit close.
Available controls include protocol version, base fee, base reserve and
transaction-set limits. `configUpgradeSetKey` accepts canonical base64
`ConfigUpgradeSetKey` XDR referencing configuration bytes already stored by a
contract. Core checks the stored set and applies it at the next close; this
control does not upload bytes or modify configuration records directly. Read the
resulting records with
[exact entry inspection](#inspect-exact-resident-entries-and-ttl-records). An
upgrade must be supported by the same verified executable and selected manifest;
it does not swap binaries underneath a world.

Writing an upgrade set is a Soroban transaction governed by the currently active
[resource fees and limits](transactions.md#read-the-fee-basis). Both its write
declaration and complete serialized contract-data entry must fit those limits. A
larger declaration does not raise the network's write or entry-size limits; a
preparatory governance upgrade must itself fit the existing limits. These setup
transactions have their own Soroban charges.
[Classic account creation](accounts.md#create-an-account-with-an-actual-classic-transaction)
continues to use Classic inclusion fees without Soroban resource fees or rent.

### Submit original signed XDR

[`CoreEnv.submit`](https://jsr.io/@colibri/test-tooling/doc/env/core/~/CoreEnv)
accepts signed SDK transaction objects or original signed envelope XDR. For XDR,
the provider decodes the wire envelope and computes its native network-domain
identity; it sends the original bytes to Core without interpreting operation
fields through SDK builders. Core decides protocol validity and verifies
signatures. This allows negative tests for structurally decodable operations
that a high-level SDK constructor refuses, including invalid pool parameters.
Undecodable XDR still raises
[`INVALID_CONFIGURATION`](../../../reference/errors/test-tooling-env-core.md).

Large encoded envelopes use a bounded native HTTP carrier to the same owned
[Core admin route](#supply-a-qualified-executable), selected before sending the
request. Original bytes, network-domain identity and transaction history stay
intact. Request deadlines and response-size bounds still apply; a failed or
timed-out submission is never automatically replayed. See the
[mutation recovery contract](#checkpoints-forks-and-cleanup) before continuing
an uncertain world.

This helper accepts an existing [native world](#supply-a-qualified-executable)
and an application-supplied signed envelope for that world's network. It reports
the actual Core submission response and closes a ledger only after acceptance:

<!-- deno-check -->

```ts
import { CoreEnv } from "@colibri/test-tooling/env/core";

export async function submitSignedEnvelope(
  env: CoreEnv,
  envelopeXdr: string,
): Promise<void> {
  const submitted = await env.submit(envelopeXdr);
  console.log(submitted.hash, submitted.status, submitted.error);
  if (submitted.status === "PENDING") {
    await env.close(BigInt(env.latest().closeTime) + 1n);
    console.log(env.transaction(submitted.hash));
  }
}
```

An `ERROR` response is a submission rejection; it does not imply inclusion or an
account debit. Its native result XDR can retain a nominal `feeCharged` quote.
Inspect
[canonical inclusion results](#canonical-transactions-and-explicit-closure) and
fee-processing metadata to assert actual charging.
[Replay checkpoints](#checkpoints-forks-and-cleanup) and
[physical snapshots](#capture-physical-core-state) retain the original rejected
envelope and response status. They do not turn that rejection into a successful
transaction or change the wire input to fit the SDK.

## Checkpoints, forks and cleanup

Checkpoints record the verified executable identity, initial configuration and
serialized submission/close/upgrade transcript. Restoring a checkpoint creates a
new world and replays that transcript, then compares the canonical ledger hash.
It does not copy a live SQLite database or mutate a running world in place.

Equal ledger hashes do not guarantee byte-identical transaction metadata after
replay. Core emits some ledger-entry changes from process-randomized hash
containers. A native Protocol 28 SAC transfer reproduced the same ledger hash,
transaction result and contract event bytes after a physical fork, while the
account-change records appeared in a different order. The current test runtime
controls ledger time but does not capture or restore this process entropy. Keep
raw metadata equality as an explicit qualification requirement when a test needs
it; the provider does not sort or rewrite Core's output to hide a mismatch.

With [owned RPC](#own-stellar-rpc-and-its-captive-core), the captive Core also
emits diagnostic execution timings. A Protocol 29 contract replay matched the
envelope, result, ledger changes, fees and contract events, while the diagnostic
`core_metrics/invoke_time_nsecs` value differed. Upstream RPC enables those
diagnostics in its captive Core. Restoring already stored metadata preserves its
bytes; executing the transaction again can produce a different measurement.

Use `checkpoint()` to capture the replay record, `fork()` to create an
independent world from the current record, or `CoreEnv.fromCheckpoint(...)` with
explicit executable options to restore later. Replay cost grows with the
transcript. `saveCheckpoint(path)` writes the replay record as JSON. The current
provider retains its transcript and observed metadata for the world's lifetime;
it does not prune history using the
[RPC model's retention window](rpc.md#script-failure-and-ingestion-cases).
Profile-compatible [portable snapshots](snapshots.md#reset-and-fork-a-world) and
Core replay checkpoints are different formats and are not interchangeable. For
restoration without replaying past transactions, use the separate
[physical state snapshots](#capture-physical-core-state).

Always dispose the child and parent. The default cleanup stops the subprocess
and removes its isolated directory. `keepDirectory: true` intentionally retains
data and logs for diagnosis; the caller then owns that retained directory. The
startup and request timeouts bound local process operations. An error is not
permission to abandon a live process or reuse uncertain state.

If a mutation loses its acknowledgement, or close metadata is missing or
corrupt, the provider cannot safely infer whether Core applied the change. It
marks the world uncertain and rejects further reads, mutations and checkpoint
creation. Dispose it and replay a prior known checkpoint into a new world.
Cleanup remains available. The provider does not automatically retry a
transaction or ledger close whose outcome is unknown.

## Capture physical Core state

`captureState()` captures the physical storage of a settled
[`CoreEnv`](#supply-a-qualified-executable). It serializes against other
provider mutations, stops the owned Core process, copies `core.db`,
`core-misc.db`, their present SQLite sidecar files and the bucket store, then
restarts the original world and verifies its canonical ledger hash, sequence,
time, protocol and network. It closes no ledger and replays no transaction. It
also retains the [bounded SDK facade's](#rpc-and-network-limits) observed
metadata and transaction history. The executable, node configuration, process
lock and diagnostic logs are excluded.

`CoreEnv.fromState(snapshot, options)` validates the detached snapshot and exact
[executable manifest](#supply-a-qualified-executable), creates a new private
directory, restores the physical files and verifies the loaded canonical ledger
before returning. The source world and snapshot remain independent. A failed
restore disposes its newly created world. A failed capture attempts to restart
its original world; if that restart or ledger verification fails, the original
world becomes [uncertain](#checkpoints-forks-and-cleanup) and only disposal
remains available.

The JSON-safe `CoreStateSnapshot` uses format `colibri.core.state/1`. Its
physical file payloads use base64 with individual SHA-256 hashes and an overall
checksum; these detect corruption, not authenticity. It accepts at most 10,000
files and 100,000 metadata records, with a combined decoded file/metadata limit
of 128 MiB. Imports reject duplicate or unsafe paths, invalid metadata, missing
databases and incompatible executable identities before starting the restored
Core world. The schema supports the two-database Core storage layout described
above; a different layout needs explicit implementation and executable
qualification.

Physical snapshots preserve native files rather than a canonical logical dump.
Repeated execution of the same transactions can produce different file bytes:
peer ports and identities, retry timestamps, asynchronous bucket-merge progress,
debug metadata filenames, and
[RPC execution timings](#checkpoints-forks-and-cleanup) can differ independently
of the committed ledger. Native `capabilities.deterministicSnapshotBytes` is
`false`: regenerated physical files and replay metadata have no byte-equality
guarantee. The native contract is exact restoration of the captured ledger and
owned transaction/event history, with independent continued execution in each
world. This requires the
[qualified runtime](#opt-into-the-standalone-test-runtime) and, for indexed RPC
history, the [owned RPC service](#own-stellar-rpc-and-its-captive-core). Saved
metadata is restored unchanged; new execution keeps upstream diagnostics
unchanged as well. Use
[portable logical snapshots](snapshots.md#reset-and-fork-a-world) for
deterministic logical state and byte-identical replay within the same pinned
profile.

This complete helper funds a disposable account, captures settled physical state
and restores it into an independent native world. It uses the same pinned
[`CoreEnvOptions`](#supply-a-qualified-executable) as the earlier examples.

<!-- deno-check -->

```ts
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import { Keypair } from "stellar-sdk";

export async function checkPhysicalCoreState(
  options: CoreEnvOptions,
): Promise<void> {
  const original = await CoreEnv.create(options);
  let restored: CoreEnv | undefined;
  try {
    const alice = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(11));
    await original.createAccount(alice, "100");
    const snapshot = await original.captureState();
    // The caller can persist this JSON and restore it later with the same binary.
    const saved = JSON.stringify(snapshot);
    restored = await CoreEnv.fromState(JSON.parse(saved), options);
    if (restored.latest().id !== original.latest().id) {
      throw new Error("Physical restore changed the canonical ledger");
    }
    if (restored.account(alice.publicKey()).balance !== 1_000_000_000n) {
      throw new Error("Restored account balance differs");
    }
  } finally {
    await restored?.dispose();
    await original.dispose();
  }
}
```

Capture rejects provider-submitted pending or unobserved queued transactions and
an unapplied [upgrade](#canonical-transactions-and-explicit-closure). Close and
observe those mutations first. Physical files cannot preserve Core's in-memory
transaction queue, process timers or another process's state. Do not mutate the
private admin port or state directory outside the provider while capturing.

These snapshots preserve Core storage and this provider's observed SDK history.
With [owned RPC](#own-stellar-rpc-and-its-captive-core), they also include its
SQLite ingestion database, captive Core databases/buckets and local history
archive. They exclude executable files, regenerated configuration, lock files,
external services and in-memory transaction queues. Capture requires clean RPC
shutdown; a forced stop rejects the snapshot and leaves the world uncertain. The
same 128 MiB decoded aggregate limit covers all saved files and metadata.
Restoration validates the exact Core and RPC manifests before creating a world.
It does not replay transactions or close warm-up ledgers. The
[qualified clock runtime](#opt-into-the-local-overlay-runtime) restores held
time; stock Core still uses its adaptive virtual clock.

## Own Stellar RPC and its captive Core

Pass `rpc: { binary, manifest }` to
[CoreEnv.create](#supply-a-qualified-executable) when a test needs the actual
upstream RPC service. Its `CoreRpcManifest` pins the first line of
`stellar-rpc version`, SHA-256, operating system, architecture, qualified
protocols and source provenance. `provenance.repository` must be
`https://github.com/stellar/stellar-rpc`. Both binaries must qualify the
selected protocol; this does not infer compatibility from matching release
majors. This mode requires the
[overlay clock extension](#opt-into-the-local-overlay-runtime). No RPC
executable or dependency is downloaded.

The world owns a validator, metadata reader, upstream RPC service, its captive
Core process group, a loopback history listener and all their private storage.
Fresh creation closes through ledger 65 so Core can publish its genuine ledger
63 history checkpoint. Ledger 2 uses `firstCloseTime`; the remaining bootstrap
closes each advance one second. These internal closes are not user replay steps.
[Physical restoration](#capture-physical-core-state) resumes the saved ledger
without this bootstrap. The scratch path must contain no whitespace because Core
tokenizes its history command arguments without shell quoting. Existing `cp`,
`mkdir`, `gzip` and `/bin/sh` utilities are runtime dependencies; captive Core
reads the owned archive directly and does not need `curl`.

The [SDK client](#rpc-and-network-limits) forwards simulation, submission,
status, ledger, event and fee queries to upstream RPC through the world's
serialized operation queue. Direct requests report a typed
[`RPC_FAILURE`](../../../reference/errors/test-tooling-env-core.md) whose `rpc`
property retains the upstream code, message and data. Upstream JSON-RPC error
codes and data reach that client unchanged. After a
[close](#canonical-transactions-and-explicit-closure), CoreEnv waits for the
validator, reader, captive Core and RPC to agree on the applied ledger. Captive
ledger time is prepared before each close, including large fixture-time jumps.
RPC's wall-clock health latency is set to the upstream maximum duration so
historical fixture dates are usable; this is a test health setting, not a change
to transaction or host execution.

<!-- deno-check -->

```ts
import {
  CoreEnv,
  type CoreEnvOptions,
  type CoreRpcOptions,
} from "@colibri/test-tooling/env/core";

export async function checkOwnedRpc(
  options: CoreEnvOptions,
  rpc: CoreRpcOptions,
): Promise<void> {
  const world = await CoreEnv.create({ ...options, rpc });
  try {
    console.log(await world.server.getNetwork());
    console.log(await world.server.getLatestLedger());
    const saved = await world.captureState();
    const restored = await CoreEnv.fromState(saved, { ...options, rpc });
    try {
      console.log(await restored.server.getLatestLedger());
    } finally {
      await restored.dispose();
    }
  } finally {
    await world.dispose();
  }
}
```

`testingHighLimits: true` explicitly enables Core's upstream
`TESTING_SOROBAN_HIGH_LIMIT_OVERRIDE` on all owned Core processes. It defaults
to false. Use it for large synthetic fixtures, not as a claim about
public-network resource limits. [Checkpoints](#checkpoints-forks-and-cleanup)
retain this policy; restoration reuses the captured value. Normal network
configuration remains real Core ledger state and changes through
[upgrades](#canonical-transactions-and-explicit-closure). The instance
advertises `capabilities.fullRpc` and `capabilities.simulation` only when the
owned service was configured. [Physical capture](#capture-physical-core-state)
preserves its ingestion history; a transcript
[fork](#checkpoints-forks-and-cleanup) re-executes the same mutations and
validates the final ledger hash.

## RPC and network limits

Without [owned RPC](#own-stellar-rpc-and-its-captive-core), `server` is a
bounded SDK facade over the isolated process and observed Core metadata. It is
not a complete Stellar RPC installation. In particular, simulation is
unsupported in that facade; configure the owned service or construct a suitable
transaction explicitly when testing supported Core apply paths. Do not combine
results from different state snapshots or profiles and assume they represent one
coherent simulated transaction.

The facade can report health/network/version, canonical latest-ledger and
retained ledger metadata, submit transactions and query recorded transaction
results. Stock providers index observed accounts. The qualified standalone
runtime additionally supplies
[general resident and archived ledger-entry reads](#inspect-resident-and-archived-storage).
Simulation and event queries require the
[owned upstream service](#own-stellar-rpc-and-its-captive-core); the bounded
facade rejects unsupported methods.

The provider uses one standalone validator or a
[local validator and reader](#opt-into-the-local-overlay-runtime). It can expose
actual Core queue, selection and application behavior for those processes, but
it does not model multi-validator consensus, public-network load, Horizon,
Friendbot or a distributed public archive service. Use a pinned
[Quickstart environment](../quick-start.md) for those service integration paths
and the
[differential checklist](fidelity.md#differential-validation-with-quickstart) to
keep each assertion at the right boundary.

## Restore an explicit fixture revision

[`CoreFixtureEnv`](https://jsr.io/@colibri/test-tooling/doc/env/core/~/CoreFixtureEnv)
restores a synthetic native checkpoint at its saved ledger number and time. A
fixture mutation is not a network transaction or ledger close. Its new hash
therefore starts a separate revision: the checkpoint has no `metadataXdr`, while
subsequent actual Core closes retain complete metadata. Import never closes a
ledger or advances the clock. The ordinary
[`CoreEnv.fromState`](#capture-physical-core-state) format remains strict and
rejects fixture snapshots.

The explicit
[`CoreFixtureSnapshot`](https://jsr.io/@colibri/test-tooling/doc/env/core/~/CoreFixtureSnapshot)
format is `colibri.core.fixture-state/1`. It retains the complete parent
snapshot, actual checkpoint header/history XDR, subsequent actual close
metadata, exact stopped validator/captive/RPC files and a checksum. Every parent
remains immutable and independently restorable. Validation bounds the entire
ancestry to 128 MiB, 16 fixture revisions, 10,000 files and 100,000 records per
revision, rejects unsafe paths and corrupt digests, and verifies consecutive
post-checkpoint header links. Snapshots contain synthetic test identities and
should stay in private test storage.

[`createCoreFixtureSnapshot`](https://jsr.io/@colibri/test-tooling/doc/env/core/~/createCoreFixtureSnapshot)
packages files from an explicitly qualified, stopped fixture producer. It checks
integrity and lineage; it does not execute contracts, edit native databases or
create a fixture mutation. The importer then checks exact executable manifests,
starts an independent private world, and requires matching Core/RPC/captive
ledger identities before returning. Producer support remains experimental for
Protocol 29 resident contract data and TTL changes. This API does not add native
impersonation, arbitrary account/configuration editing or archived-state
mutation.

```ts
import {
  CoreFixtureEnv,
  type CoreFixtureRestoreOptions,
  type CoreFixtureSnapshot,
} from "@colibri/test-tooling/env/core";

export async function useNativeFixture(
  snapshot: CoreFixtureSnapshot,
  options: CoreFixtureRestoreOptions,
): Promise<CoreFixtureSnapshot> {
  const env = await CoreFixtureEnv.fromState(snapshot, options);
  try {
    const before = env.latest();
    const rpcHead = await env.request("getLatestLedger") as { id: string };
    if (rpcHead.id !== before.id) throw new Error("Fixture identity mismatch");
    // Only this explicit call advances the ledger and clock.
    await env.close(BigInt(before.closeTime) + 1n);
    return await env.captureState();
  } finally {
    await env.dispose();
  }
}
```

The example uses
[`CoreFixtureRestoreOptions`](https://jsr.io/@colibri/test-tooling/doc/env/core/~/CoreFixtureRestoreOptions)
with the same
[pinned Core and RPC binaries](#own-stellar-rpc-and-its-captive-core) as the
original snapshot. The
[`server`, `request`, `latest`, `close`, `captureState`, `previousState` and `dispose` methods](https://jsr.io/@colibri/test-tooling/doc/env/core/~/CoreFixtureEnv)
serialize native work, preserve upstream RPC errors and require explicit signing
and closure. A capture rejects pending transactions. An uncertain mutation
acknowledgement makes the world unusable until it is disposed and restored.
Repeated disposal is safe and awaitable; startup failure cleans only the new
world.

Historical range requests require a starting ledger strictly after the fixture
checkpoint; cursors and mixed-revision fee statistics are unsupported. Restore
the snapshot returned by
[`previousState`](https://jsr.io/@colibri/test-tooling/doc/env/core/~/CoreFixtureEnv)
in a separate world to inspect original history. The native fixture is not a
canonical history-archive checkpoint: ordinary archive catchup across its
mutation boundary is unsupported. Exact native restoration does not promise
byte-identical regeneration of execution diagnostics or process bookkeeping; use
[portable logical snapshots](snapshots.md) for deterministic logical replay.

At the synthetic checkpoint, the native SDK's
[`server.getLatestLedger`](https://jsr.io/@colibri/test-tooling/doc/env/core/~/CoreFixtureEnv)
rejects with `TTO_COR_005`, because its parser requires actual close metadata.
Use the explicit discriminated
[`latest()` result](https://jsr.io/@colibri/test-tooling/doc/env/core/~/CoreFixtureLedger)
or the revision-aware raw request instead. The ordinary SDK method works after
the next actual close. Browser/HTTP clients using the unmodified SDK have the
same checkpoint parsing constraint; this facade is not a drop-in replacement for
every standard RPC method at a synthetic head.

### Native fixture producer and controls

`produceCoreFixture(snapshot, call, options)` executes an actual Protocol 29
host function against captured Core entries and network settings. Supply native
XDR source/function values and a complete read set, including absent
dependencies. Source identity is explicit fixture impersonation, with no
envelope signature. Address authorization stays enforced: `call.auth` accepts
real signed entries, and `call.mockAuth` accepts exact one-call
address/invocation trees. They are mutually exclusive. The host checks
signatures or compares recorded trees; TypeScript captures any host-selected
mock nonce keys from Core before retrying. Other missing reads reject
publication. Restore archived inputs before invoking.

The producer stages an independent Core candidate, verifies persisted effects
after restart, and returns `{ success, changed, snapshot, result }`. Failure and
no-op calls return the unchanged parent. Changed snapshots retain ledger/time
and parent history, with no payer fee or source-sequence consumption. Restore
through [CoreFixtureEnv](#restore-an-explicit-fixture-revision) using the
original paired Core/RPC manifests. Later signed transactions use actual Core
application.

[`produceCoreAccountFixture(snapshot, { address, balanceStroops, sequence }, options)`](https://jsr.io/@colibri/test-tooling/doc/env/core/~/produceCoreAccountFixture)
creates a new public-address account through the Rust fixture constructor and
Core persistence. It rejects existing accounts; it neither generates a key nor
models a Classic funding payment. When the
[`sequence` option](https://jsr.io/@colibri/test-tooling/doc/env/core/~/CoreAccountFixtureOptions)
is omitted, the Rust initializer derives the starting sequence from the captured
ledger as `ledgerSequence << 32`, following
[canonical account initialization](accounts.md#create-a-funded-test-account). An
explicit value, including zero, remains a fixture override. The capture's ledger
and close time stay unchanged.

`produceCoreStorageFixture(snapshot, { operation, keys }, options)` accepts
`archiveExpired` or `restore` and 1–32 unique contract-data/code keys. It uses
actual Core live/hot-archive buckets at unchanged ledger/time. Expired
persistent entries archive; expired temporary entries are discarded. Restore
accepts only persistent entries and uses the captured minimum persistent TTL. A
no-op returns the parent. The result includes `changedCount`, `snapshot`, and
`settlement: { kind: "none" }`. This is explicit test maintenance, with no rent
quote, fee payer, hidden close, or invented historical TTL record.

These controls require a pinned standalone Core from the saved world's upstream
revision, with `colibri-import-delta` and `colibri-storage-fixture` extensions.
The extensions are custom test hooks, separate from upstream transaction rules.
No binary is downloaded. Current functional evidence covers Deno 2.9.6
production and Node 22 consumption through actual Core/RPC and ordinary Colibri
clients: account creation, rejected missing auth, exact mocks, signed address
auth, persistent archive/restoration, subsequent signed application and exact
restore. It does not qualify every code/trustline/SAC effect, arbitrary
account/config editing, Protocol 28 production, crash/concurrent publication or
browser support. The stopped RPC checkpoint writer uses `node:sqlite` with an
exact schema fingerprint; Node 22 needs its experimental SQLite flag.

The upstream WASM host owns execution, authorization and resource calculations.
Custom Rust owns fixture account construction. TypeScript owns captured XDR,
rollback of the temporary host world, candidate lifecycle and the guarded RPC
checkpoint envelope. Custom Core hooks use Core bucket implementations for
fixture persistence and storage maintenance. This remains unpublished test
tooling.
