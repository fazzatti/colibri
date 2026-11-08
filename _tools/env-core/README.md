# Local Core provider development

## Functional API review

[functional-demo.ts](functional-demo.ts) is a compact Colibri-first walkthrough
using the portable Env and the existing lifecycle guest WASM. From this
workspace:

```sh
deno run --cached-only --frozen --allow-read _tools/env-core/functional-demo.ts
```

It creates funded accounts and explicit configuration, uploads and deploys
through ordinary Colibri clients, invokes and reads the actual guest, reads
native SAC balances, uses scoped impersonation and signed authorization, checks
rollback, advances ledger/time, archives and restores storage, and
restores/forks a snapshot. It needs the workspace's cached dependencies and
bundled WASM; it starts no Core, Docker or external network. The combined
example passes with Deno 2.9.6 in the private functional review milestone. Its
actual run covers every check listed above; this is separate from broad release
qualification.

The walkthrough uses the portable provider. Its explicit sweep is test
maintenance and its RPC transaction application is a model. See the
[fidelity boundary](../../docs/packages/test-tooling/env/fidelity.md). The
separate
[native fixture controls](../../docs/packages/test-tooling/env/native-core.md#native-fixture-producer-and-controls)
now have a passing Protocol 29 happy path for account creation, exact mocked and
real signed authorization, persistent archive/restoration, Core/RPC client
reads, subsequent signed application and exact snapshot/history restore. Their
test extensions remain explicit; general native parity and full qualification
are not implied.

## Permanent payer regressions

The ordinary `test:env` and package integration suites include
[`payer.integration.test.ts`](../../test-tooling/env/transactions/payer.integration.test.ts)
and the RPC archive integration tests. They run actual bundled P28/P29 Wasm and
enforce self-paid trustline creation, subsequent transactions from the holder,
native payer balance conservation with zero and positive refunds, included
failure rollback, and exact snapshot replay. The unit suite also rejects stale
refund and broken operation-state witnesses. These checks do not import
[`playground.test.ts`](playground.test.ts), which remains a manual scratch file.

[`payer-parity.test.ts`](payer-parity.test.ts) applies seven identical signed
Soroban envelopes to each supported portable profile and actual native Core. It
compares canonical results/charged fees, complete native payer AccountEntry XDR,
pre-refund account state, final trustline XDR and portable snapshot restoration.
Every scenario must execute: missing capabilities, manifests, supported protocol
versions or unequal results fail instead of being skipped or changing the payer.

Supply an already qualified query/clock executable and manifest for both
P28/P29:

```sh
COLIBRI_CORE_BINARY=/absolute/stellar-core \
COLIBRI_CORE_MANIFEST=/absolute/core-manifest.json \
deno task test:env:core:payer
```

This test is also part of `test:env:core:controlled`. It starts isolated
synthetic Core worlds, uses no public network, downloads nothing, and awaits
disposal. It explicitly enables Core's upstream test-limit configuration and
loads those exact cost settings into Env; the tiny native genesis fixture
otherwise has a three-entry footprint limit. It explicitly upgrades Core's base
reserve to match Env's documented fixed host reserve of 5,000,000 stroops and
asserts equality; private Core genesis otherwise uses 100,000,000. This verifies
behavior under that shared configuration, not arbitrary reserve configurations.
There are no authorization mocks or alternate payer paths. Each comparison
closes one transaction per ledger; Core's post-transaction set refund ordering
for interacting batches is a separate assertion. The normal CI Env tests run
without a native binary; this explicit native lane requires one.

## Native reserve query comparisons

[`reserve-accounting-parity.test.ts`](reserve-accounting-parity.test.ts) tests
the private [Rust balance helpers](../../_internal/env-engine/accounting.md)
against actual Core funding and receiving boundaries. Supply the qualified Core
executable/manifest plus private native bridge binaries compiled from the exact
current source and each protocol's locked Cargo manifest:

```sh
COLIBRI_CORE_BINARY=/absolute/stellar-core \
COLIBRI_CORE_MANIFEST=/absolute/core-manifest.json \
COLIBRI_ENV_NATIVE_P28=/absolute/colibri-env-native-p28 \
COLIBRI_ENV_NATIVE_P29=/absolute/colibri-env-native-p29 \
deno task test:env:core:accounting
```

The lane requires both profiles and fails on missing inputs. It enables no
upstream high test limits. Core creates the signer, sponsored trustline and
offers used as native starting state; the excluded offer/payment setup
operations do not imply portable operation support. The query imports that
partial capture without reconstructing missing entries, preserves its exact XDR
and leaves the complete native query world unchanged. Core's reserve is
explicitly matched to the host's current fixed 5,000,000-stroop input.

For each profile, nine real signed Core transactions test one stroop below, at
and above Rust's available-balance boundaries for the sponsored owner and
sponsor, and receiving capacity for the trustline with buying liabilities. Each
case restores the same physical ledger, uses the original actor and checks
fees/sequence plus the operation result. Only one Core world runs at a time. No
public network, software download or fixture funding adjustment is used. Native
account receiving capacity at int64 bounds remains a helper test, not an actual
maximum-supply Core payment comparison.

This is component and native-state evidence. It does not qualify portable
Classic application, sponsorship transitions, full ledger invariants, queue or
planner integration, every reserve variant, WASM consumers or coverage. The
existing normal portable lane still requires no native executable. Run this
explicit development lane after building the private native candidates; do not
silently skip it or substitute the public WASM bundle for the candidate.

## Account-creation comparison files

[`account-classic-cost-parity.test.ts`](account-classic-cost-parity.test.ts),
[`account-near-limit-parity.test.ts`](account-near-limit-parity.test.ts) and
[`account-wire-boundary-parity.test.ts`](account-wire-boundary-parity.test.ts)
are opt-in source qualification lanes. They compare the
[portable Env](../../docs/packages/test-tooling/env.md) with an explicitly
qualified
[native Core runtime](../../docs/packages/test-tooling/env/native-core.md). They
are separate from the manual [`playground.test.ts`](playground.test.ts).

Each accepts one JSON configuration path after `--`. Set `synthetic: true`;
`options` supplies the exact
[`CoreEnvOptions`](https://jsr.io/@colibri/test-tooling/doc/env/core/~/CoreEnvOptions)
including the binary, manifest, protocol and existing private parent directory.
`profileManifest` and `profileWasm` select the exact matching portable engine
files; `outputPath` selects a private result file. Use absolute paths, a fresh
output location, a qualified query/clock executable, and a verified frozen lock
for the checkout's pinned dependencies. Run each selected file separately for
P28 and P29; one profile's pass does not qualify the other.

```sh
deno test --cached-only --frozen-lockfile --lock /absolute/qualification.lock.json \
  --allow-read --allow-write --allow-env --allow-run \
  --allow-net=127.0.0.1,localhost \
  _tools/env-core/account-classic-cost-parity.test.ts -- /absolute/account-p28.json
```

The cost lane constructs both protocols' inputs before starting Core. Its
`--preflight-only` and `--native-setup-check` arguments run through `deno run`
after the configuration path for serialization checks and a focused native setup
check, respectively. It uses the hash-checked cached upgrade writer and real
governance transactions to prepare the write and contract-entry limits; it
enables no high-limit override. Ordinary/wrapped Classic creation then compares
original envelopes, fees, complete metadata, account entries and snapshot
restoration under control and changed cost settings. Governance setup has its
own Soroban fees; Classic creation must have none.

The near-limit lane explicitly prepares a synthetic ledger gap, restarts the
same physical state with query snapshots enabled, and applies transactions at
2147483645 and 2147483646. This proves neither replay of the skipped history nor
application at INT32_MAX. The wire lane distinguishes native XDR parser refusal
from transaction-result rejection; admission alone does not prove application.
Missing capabilities and unequal results fail these lanes. None qualifies an
upstream RPC service, consensus, the complete package or an untested artifact.

## Native runtime development

The runtime in `test-tooling/env/core` accepts an explicit executable manifest
and an executable path or offline cache. It never downloads a binary. The pinned
[source lock](source-lock.json) is a development input, not a shipped executable
or a claim that Core 29 has passed the integration suite.

We keep upstream Core as a separately checked-out, unmodified dependency. A
development submodule can provide the same source identity if the repository
later chooses that workflow; consumers do not initialize submodules or compile
Core merely to import the portable Env. Manually copying upstream implementation
files into this package would obscure ownership and upgrades and is not used.

`verify-source.ts` checks an existing isolated checkout against the exact
release commit and every direct submodule gitlink, checks recursively
initialized pins and tracked/untracked source cleanliness, and reports available
build tools. It does not clone, fetch, switch branches or install anything:

```sh
deno run --no-config --no-lock --allow-read --allow-run _tools/env-core/verify-source.ts /absolute/core-source
```

`build.sh` requires pre-generated `configure` scripts for the pinned libsodium
and xdrpp checkouts (also gperftools on Linux). It then runs stock
`autogen.sh --skip-submodules`, `configure --disable-postgres
--disable-tests`,
and `make -j2`, with Cargo offline. It copies the result and version receipt
into the caller's output directory. No `make install`, patched Core, floating
version, silent download or system configuration change occurs. The build still
requires already available C++/Rust/autotools dependencies and cached Rust
dependencies. The isolated macOS arm64 follow-up verified bootstrap and
configure with Apple clang 21, the stock-pinned Rust 1.95.0, Automake 1.19 and
pkgconf 3.0.8. Stock Core's query parser explicitly requires Bison >=3.0.4;
installed Bison 2.3 failed that stage. GNU Bison 3.8.2 was then built from its
verified official source into the same isolated temporary prefix. These three
tools were installed only under `/tmp`, using the supported approval route,
without modifying system tools or shell configuration. Exact source URLs,
hashes, compiler/SDK versions and completed stages are retained in the
[build receipt](build-receipt.json). After an initial disk-space failure, the
unmodified source build completed successfully. Its only Cargo release-profile
variation was process-local `CARGO_PROFILE_RELEASE_DEBUG=false`: captured
compiler commands retained optimization and overflow settings while stripping
debug information. This is a local build, not an official distributed
executable. See upstream
[v29.0.0 build instructions](https://github.com/stellar/stellar-core/blob/v29.0.0/INSTALL.md).

The skip flag matters: upstream's
[default bootstrap script](https://github.com/stellar/stellar-core/blob/v29.0.0/autogen.sh)
would otherwise synchronize and initialize submodules. Dependency bootstrap is
an explicit prerequisite here; the helper fails if its generated inputs are
absent. Full signed-transaction qualification of the built executable remains
pending. Upstream names automake and pkg-config but does not pin their versions
in its installation guide. Automake generates the Makefile templates; pkg-config
resolves native dependency flags. Neither tool requires a system-wide
installation.

```sh
sh _tools/env-core/build.sh /absolute/core-source /absolute/core-build-output
```

This is source-pinned and repeatable build orchestration, not a demonstrated
bit-for-bit reproducible binary build. A release workflow must additionally pin
the compiler, Rust toolchain, operating-system SDK, transitive libraries and
builder image, retain the full receipts and verify clean rebuilt binary hashes.
Binary hashes do not authenticate a supplier or cover dynamically linked
libraries. Review provenance before adding an executable manifest to a supported
catalog. No currently supported executable catalog is supplied here.

The local Core 29 executable has SHA256
`3a7e17996a7a968baa47d30f8c712adac328c90da9c59e8fcdb741451376a262`. Startup, the
initial empty ledger, read-only SDK responses and disposal passed for protocols
28 and 29 on Deno 2.7.11 source and the final installed package on Node 22.12.0
and 24.1.0. Each runtime produced the same initial ledger hashes. These checks
did not apply signed transactions, deploy contracts, replay checkpoints or
perform protocol upgrades. The receipt identifies the exact artifact and raw
logs; it must not be read as full canonical transaction qualification.
Disposable compiler outputs were removed afterward, preserving the executable
hash, every tracked source-file hash, tools, dependency cache and logs. No owned
Core/build process remained.

Stock Core 29 embeds the p29 host at version 29.0.0, revision
`a721944b5a4ea830a4bf5c2dbb8dbe8c1e1354c5`. Keep this distinct from the portable
host 29.0.1 engine and RPC 29.0.1 reference when recording oracle comparisons.
The default build preserves each historical host's separate locked dependency
graph; the fastdev option changes that behavior and is not used here.

## Tests

The native integration suite requires a deliberately provided manifest and
binary, and at least two listed protocol versions for its upgrade scenario:

```sh
COLIBRI_CORE_BINARY=/absolute/stellar-core \
COLIBRI_CORE_MANIFEST=/absolute/approved-manifest.json \
deno task test:env:core
```

The suite covers real fees/queue competition, Classic account state and
rollback, signature/multisig checks, fee bumps, canonical metadata through the
real SDK, idle/fork clock recovery, replay/fork isolation, concurrent closes,
process cleanup and failed candidate replay. Controlled unit process fixtures
cover missing binaries, mismatches, deadlines and forced shutdown; they do not
claim Stellar execution.

The checked-in [metadata fixture](fixtures/metadata.json) was emitted by a
deliberately selected legacy `v22.4.1-dirty` executable on an isolated local
network. It supports XDR parsing tests only. That legacy fixture and the passing
legacy integration run do not qualify Core 29, official stellar-rpc, canonical
Soroban submission, network consensus or browser execution.

Fresh stock Soroban network configuration has a 2,000-byte contract limit,
3,200-byte per-transaction disk-read/write caps and 2.5 million instructions.
The provider does not silently replace these settings with Quickstart values. A
larger contract fixture requires an explicit canonical network-configuration
upgrade or a clearly identified stock testing configuration. The tiny official
584-byte `example_add_i32.wasm` fits the default configuration and is suitable
for an initial real Soroban transaction proof. The separately approved isolated
qualification now includes actual contract upload/deployment, stored
configuration upgrades, storage lifecycle and restoration on both pinned
protocols. This is qualification of the retained macOS executable, not of every
target or a full external RPC stack. See the
[native configuration control](../../docs/packages/test-tooling/env/native-core.md#canonical-transactions-and-explicit-closure).

Lifecycle notes: each world stages a verified private copy of the binary and
creates private database/bucket/config/metadata files. Default closes initially
request the previous close plus 1000 seconds. Only a matching stock
pre-application time rejection permits retry at Core's reported current second
plus 1000, bounded by the request deadline. This is not deterministic fixture
time; explicit close times and replay timestamps are never adjusted. Replay
reconstructs a new world and checks both submission outcomes and the final
canonical ledger hash. A lost mutation acknowledgement or corrupt/missing close
metadata makes a world uncertain: it rejects further snapshots and work until
disposal. A prior checkpoint can be replayed into a fresh process.
Metadata/history and transcript are retained for the world's lifetime; no
pruning/retention service is claimed.

## Standalone query and clock extension

`standalone-v1.patch` targets the source commit in `source-lock.json`. It seeds
QueryServer after full startup loading and adds `--colibri-explicit-clock` for
standalone manual validators. The clock policy preserves the upstream class
layout, holds idle time, dispatches due timers/I/O and unregisters on
destruction. The patch does not change transaction application or Soroban host
semantics.

The stock `build.sh` intentionally remains an unpatched-source build. To build
the extension, verify the pinned original source first, apply the reviewed patch
only to an explicitly owned isolated build checkout, then rebuild every affected
translation unit and link consistently. Do not apply it to a shared checkout or
use a private flag-injecting launcher as executable provenance. No helper
installs software, downloads artifacts or silently chooses a patched build.

Create the executable manifest only after qualifying the actual output. Add
`testRuntime: "colibri-standalone-v1"` and retain exact executable SHA-256,
upstream revision, patch identity, host/dependency revisions, target and tested
scope in its provenance. This extension is not an official Core release.
Qualification must include immediate saved-ledger entry reads, exact idle-time
replay, snapshots, signature/result/fee/metadata equality and independent
worlds. The provider now activates the native flag directly and validates
startup query readiness; see the
[native guide](../../docs/packages/test-tooling/env/native-core.md#opt-into-the-standalone-test-runtime).

With the qualified executable and manifest in the environment variables above,
run `deno task test:env:core:controlled` for the shared portable/native account
lifecycle comparison. The [test](world.test.ts) checks capture, independent
forks, stable client connections and failed-restore atomicity at both pinned
protocols. Keep the canonical qualification command above as a separate required
check; neither subset qualifies a complete external RPC backend.

A target's SQLite schema and RPC/captive-Core build must match its captured
state. Standalone clock qualification does not imply overlay/consensus
compatibility or zero-warmup restoration of an external RPC service. Never
downgrade a database or insert empty closes to disguise an exact-restoration
failure.

## Ordinary RPC scenario comparison

[`compare.ts`](compare.ts) exercises one unchanged shared Colibri scenario
through an existing, explicitly owned Core/RPC endpoint and a fresh portable
Env. Its caller owns fixture startup and disposal. Supply a **fresh native
ledger for each scenario**; the command rejects multiple scenario IDs rather
than reusing contract state. It neither installs nor starts a runtime:

```sh
deno run --cached-only --frozen --check --allow-read --allow-write=/absolute/results --allow-net=127.0.0.1 --allow-env _tools/env-core/compare.ts http://127.0.0.1:8003/rpc 29 sha256:EXACT_64_HEX_IMAGE_ID /absolute/results C02
```

Replace the image placeholder with the exact fixture identity verified by its
owner, create the output directory, and use the endpoint path that actually
serves RPC. The adapter requires the standalone network passphrase and validates
the reported protocol. Its deterministic root signer is only a synthetic local
fixture. Real RPC responses are retained; unsupported test controls remain
unsupported. Canonical configuration, account state and clock are captured and
replayed in Env before the same scenario body. For C06–C11, absent native
storage controls remain unsupported. The portable run uses the original bounded
storage fixture and records
`portableSetup: "original-portable-storage-fixture"`; it is not a canonical
native replay or a cross-provider pass. That fixture's maximum TTL of 512 also
falls below Core's configuration-upgrade minimum, so applying its settings to
native Core is not a supported substitute for storage controls.

Automatic native ledger streaming and portable automatic closure have different
clock/ledger origins. The comparator preserves observed differences, including
fee/balance differences; it does not normalize them into a pass. This command
does not qualify deterministic native clock controls, complete RPC snapshots or
exact Linux paired restoration.

The qualified standalone provider now exposes `readLedgerEntries` for exact
resident data/TTL/config/account inspection at one held ledger. This direct test
control preserves normal RPC TTL-key rejection. The separate `inspectStorage`
control distinguishes expired resident entries from actual hot-archive records;
it never invents an archive entry’s previous TTL. Qualified ledger-entry RPC
reads project those records without claiming full RPC support. See the
[storage guide](../../docs/packages/test-tooling/env/native-core.md#inspect-resident-and-archived-storage).
Qualify exact bytes, missing keys, duplicate ordering and reads after
capture/fork against the pinned executable on each declared protocol.

## Local overlay extension

After the [standalone patch](standalone-v1.patch), the reviewed
[`overlay-v1.patch`](overlay-v1.patch) adds `--colibri-ledger-clock` to the same
[pinned source](source-lock.json). Its clock policy separates requested ledger
time from transport timers, prepares a non-validator reader for the next exact
ledger, and permits signed SCP propagation from the private manual validator.
Both peer listeners bind loopback. The extension rejects other topologies; it is
not stock Core behavior or a network-consensus emulator. Verify both patch
hashes and apply them only in the owned build area before recompiling every
affected translation unit. The stock build helper stays unchanged.

A qualified manifest opts in with `testRuntime: "colibri-overlay-v1"`.
[`CoreEnv`](../../docs/packages/test-tooling/env/native-core.md#opt-into-the-local-overlay-runtime)
then owns the validator/reader lifecycle and independent application barriers.
The reader supplies canonical metadata and queries; it is not stellar-rpc. Run
`deno task test:env:core:overlay` with the exact executable and manifest. The
suite tests P28/P29 signed account payments, SAC creation/data/TTL, exact
restoration, delayed identical forks, stable client identity, and poisoned state
after clock/application/metadata failures. On macOS it inspects only the world's
known listening ports to confirm loopback binding.

The [RPC boundary cases](rpc-boundaries.test.ts) also use real Core, with
controlled RPC lifecycle and transport responses to inject admission, lost-reply
and shutdown failures. They verify private ownership and uncertain-state
handling; upstream RPC execution is qualified separately by the
[owned RPC suite](#owned-rpc-qualification). Their
`colibri-native-core-internal/` import alias is repository-only and does not add
package exports or expose lifecycle internals to consumers.

This patch does not select or update the embedded Soroban host graph. Record any
independently reviewed host-alignment patch and its locked dependencies in the
executable provenance. A macOS pass does not qualify Linux, a full RPC ingestion
barrier, direct fee-free fixture mutations or historical databases.

## Owned RPC qualification

The optional
[owned RPC mode](../../docs/packages/test-tooling/env/native-core.md#own-stellar-rpc-and-its-captive-core)
requires a separately pinned upstream RPC executable and the qualified Core
overlay runtime. Both artifacts remain caller-provisioned. This command runs the
checked-in lifecycle guest through actual SDK simulation and signed submission,
then verifies exact physical history/events, independent continuation, pending
capture rejection and failed-operation data/TTL rollback with charged fees:

```sh
COLIBRI_CORE_BINARY=/absolute/stellar-core \
COLIBRI_CORE_MANIFEST=/absolute/core-manifest.json \
COLIBRI_CORE_LIBRARY_DIRECTORY=/absolute/core-libraries \
COLIBRI_RPC_BINARY=/absolute/stellar-rpc \
COLIBRI_RPC_MANIFEST=/absolute/rpc-manifest.json \
deno task test:env:core:rpc
```

This explicit test enables upstream Core high limits for its synthetic contract
fixture and selects Protocol 29. It does not qualify another binary/profile or
install system utilities. Core, RPC and all test identities stay local. The
portable Env path remains independent of native process and listener imports.

## Experimental host-delta fixture work

The repository-only [host-delta adapter](experimental/README.md) executes the
pinned host against captured native state and carries standard XDR changes into
a disposable Core candidate. Its
[patch and pin manifest](experimental/manifest.json) are separate from the
qualified standalone/overlay runtime. Resident entry and TTL changes plus fresh
archive catch-up have bounded evidence; broader RPC publication and the public
archive-readiness policy remain under qualification. This does not add a public
CoreEnv control or change the default native manifest.

## Native account fixture default qualification

`account-fixture-defaults.test.ts` exercises the public
[native account fixture producer](../../docs/packages/test-tooling/env/native-core.md#native-fixture-producer-and-controls)
against a caller-supplied synthetic Protocol 29 saved ledger and qualified
standalone Core delta runtime. It checks omitted sequence, explicit zero/seven,
exact persisted account fields, unchanged source/ledger/time, duplicate
rejection and ten malformed numeric inputs. Candidate disposal is awaited. This
checks direct synthetic setup; it does not replace signed CreateAccount
transaction comparisons.

Supply one JSON configuration with `synthetic: true`, `statePath`,
`sourceAccount`, `options` (the explicit binary, manifest and owned parent
directory accepted by the producer), and `outputPath`. The existing source must
be present; deterministic fixture identities from seeds 220–222 must be absent.
Missing inputs and unsupported runtimes fail; this test neither discovers nor
downloads them.

```sh
deno test --cached-only --frozen --lock /path/to/qualification.lock \
  --config deno.json -A _tools/env-core/account-fixture-defaults.test.ts \
  -- /path/to/synthetic-fixture-config.json
```

Run it under the same owned process, disk and memory safeguards as native Core
qualification. `account-fixture-scenario.ts` exposes the reusable comparison for
other explicit local fixture runners. Its result retains native XDR and decimal
sequence values; source snapshots are preserved. Protocol 28 fixture production
is not supplied by this scenario.

## Counter-limit reference tests

[`account-counter-parity.test.ts`](account-counter-parity.test.ts) compares four
account-creation sponsorship boundaries against actual Core: raw counter
overflow, sponsoring-plus-subentries overflow, reserve-error precedence and
exact sponsoring capacity. Run the complete file separately for P28 and P29,
supplying the selected engine profile and an explicitly pinned native fixture
adapter. A missing protocol capability is a failure, not a skipped case. The
existing P29-only importer is insufficient for P28; the task-owned adapter
changes only the delta-import test hook's supported-protocol check.

The fixture first creates its funding and sponsoring accounts with actual Core
operations and normal limits. Extreme counters then require an explicitly
synthetic test revision, since creating billions of reserve entries is not a
bounded test. The observer checks wrong-ledger and stale-prior-entry rejection,
imports the exact counter entry, restarts Core and rereads it before submitting
the original signed begin/create/end transaction. It compares the public Env
result, charged fee, complete account entries, metadata and fee changes, then
checks logical snapshot restoration. This qualifies execution from the supplied
prestate; it does not claim that the synthetic counters were generated by
canonical operation history. Worlds run sequentially and await disposal. No RPC
service, public network, real key or real funds are used.

The explicit JSON configuration contains `synthetic: true`, `options` (the
native Core binary, complete manifest, selected `protocolVersion` and scratch
parent), `profileManifest`, `profileWasm`, `outputPath` and
`baselineOutputPath`. The engine profile, native manifest and selected protocol
must agree. Executables are never discovered or downloaded. From the workspace,
with those dependencies cached:

```sh
deno test --cached-only --frozen -A \
  _tools/env-core/account-counter-parity.test.ts -- /absolute/path/to/counter-config.json
```

Each result identifies its selected protocol and synthetic-prestate boundary. A
passing four-case slice is separate from complete account-creation, runtime,
repository quality and package-distribution acceptance.

## Account role and existing signer-sponsorship comparisons

[`account-role-parity.test.ts`](account-role-parity.test.ts) gives each of 144
role/counter/funding boundaries a named case per protocol. The separate
[`account-signer-sponsorship-parity.test.ts`](account-signer-sponsorship-parity.test.ts)
adds 42 cases per protocol with actual existing sponsored and unsponsored
signers. It checks all five payer/funder/sponsor equality classes, ordinary and
fee-bump envelopes, reserve and funding boundaries, success and included
rollback. Run both supported profiles explicitly using the same supplied
binary/profile configuration as the
[counter reference tests](#counter-limit-reference-tests), omitting the unused
`baselineOutputPath` field.

The signer-sponsorship fixture uses actual CreateAccount, SetOptions and
begin/end-sponsorship operations to establish two signers, a non-null signer
sponsorship descriptor and native V3 state. Only the account balance is
subsequently edited as an explicit boundary fixture. Existing counters, signer
descriptors, thresholds, extensions and the separate signer sponsor remain
byte-exact. Original signed transactions, Core outcomes, fees, complete
metadata, native account state and logical snapshot restoration must match
through the public Env path. No auth bypass, actor substitution or new
operation-support claim is implied by native fixture preparation. Each owned
world is disposed sequentially.

```sh
deno test --cached-only --frozen -A \
  _tools/env-core/account-signer-sponsorship-parity.test.ts -- /absolute/path/to/signer-config.json
```

These are account-creation dependency checks. Full envelope authorization,
sponsorship operation support, complete repository quality, runtimes and public
artifact adoption retain their separate acceptance requirements.

## Original frozen-key CreateAccount admission

[`account-freeze-admission-parity.test.ts`](account-freeze-admission-parity.test.ts)
reuses four recorded actual-Core governance/admission witnesses per P28/P29:
accepted control, frozen transaction source, frozen operation source and frozen
new-account destination. It imports exact captured configuration and account
XDR, retains original signed envelopes and compares exact rejection results plus
unchanged state. The control remains pending, without an invented application
result; pending snapshot restoration is checked separately. Imported accounts
grant no signer, and envelope authorization stays enforced.

Supply `protocol`, `profileManifest`, `profileWasm`, `corpusPath`,
`corpusSha256` and `outputPath` as explicit JSON. The corpus must identify the
pinned Core revision/binary and all 146 original observations. This test selects
exactly the four original CreateAccount witnesses for its selected protocol. Run
both supported profiles; missing inputs or cases fail rather than skip. It
neither starts a native process nor fetches live configuration.

```sh
deno test --cached-only --frozen -A \
  _tools/env-core/account-freeze-admission-parity.test.ts -- /absolute/path/to/frozen-admission-config.json
```

Admission evidence does not establish operation application, pending-state
revalidation after governance changes, fee-bump frozen-key combinations or full
network governance support. Those acceptance boundaries remain explicit.

## Frozen-key account application and fee-bump containers

[`account-freeze-application-parity.test.ts`](account-freeze-application-parity.test.ts)
adds 16 named cases per P28/P29 using fresh isolated native Core ledgers.
Existing cached governance contract bytes establish actual configuration; no
live network or software acquisition is involved. Ordinary and fee-bump
transactions retain original actors and signatures while testing frozen sources,
operation sources, destinations and the outer payer. It also tests unrelated
frozen accounts, canonical contents-hash exceptions, wrong
signed-envelope/inner-only hashes and missing signatures. The protocol exception
never enables Env's auth bypass.

Accepted transactions are actually included by Core and compared through normal
public Env submission: exact envelopes, results, charged fees, full metadata,
fee processing, all watched account entries and logical snapshot restore.
Rejected admissions must preserve state and match exact Core error XDR. Only
cross-key change-group iteration order uses the established comparator; per-key
phases, encoded fields and events remain checked.

Use the [explicit native/profile configuration](#counter-limit-reference-tests)
without `baselineOutputPath`, and require an owned `options.parentDirectory`.
Native worlds run sequentially with normal limits, explicit Classic events and
awaited disposal. The small internal governance helper preserves its original
defaults; explicit scratch/event options support this comparison only.

```sh
deno test --cached-only --frozen -A \
  _tools/env-core/account-freeze-application-parity.test.ts -- /absolute/path/to/frozen-application-config.json
```

Governance changes while a transaction is already pending, full network
configuration governance and complete authorization remain separately tracked.
This matrix alone does not complete account-creation qualification.

## Captured native congestion-price comparisons

[`account-native-batch-fee-context-parity.test.ts`](account-native-batch-fee-context-parity.test.ts)
compares a private current engine with retained actual-Core P28/P29 execution
from the native capacity-deferred fee-upgrade producer. It verifies the
reference proof and captured file hashes before using original signed
target/competing envelopes and exact account entries. It starts no Core or
external service.

Provide an absolute configuration file for each protocol:

```json
{
  "synthetic": true,
  "protocol": 28,
  "referenceDirectory": "/absolute/verified-native-fee-capture",
  "referenceProofSha256": "sha256-of-that-capture-post-run-verification-json",
  "profileManifest": "/absolute/private-profile/host-28-0-2.json",
  "profileWasm": "/absolute/private-profile/host-28-0-2.wasm.gz",
  "outputPath": "/absolute/owned-output/fee-parity-p28.json"
}
```

```sh
deno test --cached-only --frozen-lockfile --lock /absolute/qualification.lock.json -A _tools/env-core/account-native-batch-fee-context-parity.test.ts -- /absolute/fee-parity-p28.json
```

Repeat with protocol 29 and its exact profile/configuration. Missing profiles,
reference proof or cases fail. The lane compares both ordinary and fee-bump
containers: native transaction-set XDR, all result/metadata fields, fee changes,
all affected account entries, preserved pending envelope, snapshot
export/import, restore and fork execution. The competing fee must equal Core's
40,000 stroops; the former portable 200 stroops mismatch is never accepted as
equivalent. The queued target then uses the captured 137/274-stroop fee without
resubmission.

The
[native planning control](../../docs/packages/test-tooling/env/rpc.md#native-creation-batches)
uses actual captured header sequence/hash and operation allowance, plus the
pinned Core 2 MiB byte allowance. The fixture seed is explicit; distinct fee
rates and a single selected transaction per ledger do not establish equal-rate
node tie behavior or a canonical ledger commitment. Captured high-bid cases do
not qualify absent low-bid variants, live upstream RPC, governance execution,
whole-task completion or public artifact adoption.

## Original Soroban V2 admission references

[`soroban-v2-preconditions-reference.test.ts`](soroban-v2-preconditions-reference.test.ts)
records 64 original signed transactions per P28/P29 on the isolated synthetic
network `Colibri isolated original Soroban V2 reference only`. It requires the
explicit [native/profile configuration](#counter-limit-reference-tests), an
owned `options.parentDirectory`, the pinned query/clock Core binary, and
`testingHighLimits: true`. Inputs and original results are retained for every
case, including the actual admission header, all 13 required configuration
entries, the source account and application metadata when present. This is
bounded local reference evidence; raised fixture limits do not qualify normal
network limits.

The matrix covers ledger/time/sequence/age/gap conditions, one or two extra
signers, Ed25519, Hash-X and signed-payload proofs, malformed/duplicate keys,
missing/wrong/unused signatures and phase precedence. Empty-footprint restore
and TTL extension cases are supplemented with a real WASM upload. The time
controls explicitly match local time to the recorded header; the independent Env
timeout policy is not claimed to be Core's clock policy.

```sh
deno test --cached-only --frozen -A \
  _tools/env-core/soroban-v2-preconditions-reference.test.ts -- /absolute/v2-config-p28.json
```

Run both profiles. The current reference producer intentionally asserts the
public and raw-host V2 guards as red baselines. It is not a passing public V2
parity suite and must not be used to claim that implementation is complete.

The portable
[native reference fixture](../../_internal/env-engine/fixtures/soroban-v2-core-reference.json)
is a lossless hexadecimal-XDR projection of those 128 observations. Its
[permanent native test](../../_internal/env-engine/src/classic/tests/soroban_v2_core.rs)
compares the existing pure admission validator with actual Core acceptance and
exact rejection XDR/nominal fee quotes while requiring every World to remain
unchanged. Accepted admission is deliberately separate from application fees,
refunds and invocation return hashes. Missing fixture data or a missing named
case fails rather than skips.

```sh
cargo test --offline --locked --lib \
  --manifest-path _internal/env-engine/protocol-28/Cargo.toml \
  original_soroban_v2_admission_matches_core_and_never_mutates_world
```

Repeat with `protocol-29`. Normal test execution reads the checked-in fixture;
`COLIBRI_SOROBAN_V2_CORE_VECTORS` may explicitly select a newly generated local
candidate during qualification. Source and result hashes remain in fixture
provenance. No Core process is started by this native fixture test. Public
validation, queue collection, application, historical replay and snapshot
integration retain their separate acceptance requirements.

### Public replay of the exact retained witnesses

The permanent
[public Env comparison](../../test-tooling/env/transactions/v2-core-reference.integration.test.ts)
reads the hash-pinned
[complete application fixture](../../_internal/env-engine/fixtures/soroban-v2-public-core-reference.json):
124 original V2 witnesses and four ordinary controls across P28/P29. It uses
public validation and application, the original signed envelopes, all 13
captured settings, exact source accounts and recorded ledger headers. It
compares rejection quotes separately from zero actual debit, application result
bytes, charged fees and every source-entry field. Real upload state persists
between cases; created or updated code and TTL bytes are compared with Core
metadata. The test never imports Core's successful poststate to manufacture a
match.

Time-bound witnesses explicitly match only the test's local `Date.now` input to
the recorded header and use `enforceTimeout: true`. Other witnesses retain the
original timeout-bypass policy. This changes neither the operating-system clock
nor the test supervisor's resource clock. The raised native fixture limits
remain an evidence boundary.

```sh
COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT=/absolute/qualified-private-profiles \
  deno test --cached-only --frozen --allow-read --allow-env \
  test-tooling/env/transactions/v2-core-reference.integration.test.ts
```

The explicit private root contains `artifacts-p28` and `artifacts-p29`; omitting
it tests the existing bundled profiles without replacing them. A successful
private-profile comparison does not adopt those engines. An optional
`COLIBRI_V2_PUBLIC_REFERENCE_RESULTS` path records one JSONL observation per
case and requires write access only to that output. No Core process, network
service, or new reference capture runs during this replay. Retained native/Core
evidence is reused, rather than described as a fresh Core run. RPC collection
and signed snapshot-history regressions remain separate tests; this replay does
not replace them or complete the wider authorization matrix.

## Disabled-master two-of-three reference variant

The internal
[weighted-source Core/public comparator](contract-auth-weighted-source-core-parity.test.ts)
accepts an optional `signerCount: 3` in its existing explicit fixture config. It
constructs three real on-ledger Ed25519 signers with master weight0 and
thresholds `[0,1,2,2]`. The prepared variant compares all three valid pairs,
missing/unrelated/insufficient/duplicate/unused proofs, and reserve boundaries
using the same original envelopes in Core and Env. It expects13rows per
protocol: three setup observations and ten target comparisons.

The default two-signer mode retains its existing cases. This opt-in extension
has passed type/lint and input preflight; its new native Core execution remains
unqualified until that actual run passes. A public sixteen-step private-engine
regression is separate evidence and does not claim fresh Core parity. Keep
normal Core fixture prerequisites and resource guards; no native build, network
acquisition, bypass policy or default engine adoption is implied.
