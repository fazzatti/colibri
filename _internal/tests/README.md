# Repository test infrastructure

This directory is not part of any published Colibri package.

## Runtime prerequisite

Use **Deno 2.9.6**, matching `.github/workflows/deno.yml`, for repository tests
and coverage aggregation. Deno 2.7.11 remains in the supported consumer
compatibility matrix, but its coverage instrumentation reports unreachable
whitespace before `finally` and injected decorator helpers as application gaps.
The React DOM harness rejects Deno 2.6: its CommonJS global/timer behavior can
stall `act()` until a session expires and produce a misleading authentication
failure. Check `deno --version` before rerunning. Release/declaration tooling
has its own Deno 2.9.6 requirement documented under `_tools/releases/`.

After a complete unit/integration run, generate the aggregate LCOV and run
`deno task check:coverage` to require 100% line, branch and function coverage.
The gate rejects missing or inconsistent counters; `deno task check:crap` also
checks attribution against the production function inventory. CI enforces both,
and Codecov requires 100% project and patch coverage with zero tolerance.
Unit-only profiles intentionally omit paths exercised by integration tests.

```sh
deno task test
deno coverage --lcov --output=coverage.lcov coverage
deno task check:coverage
deno task check:crap
```

## Quickstart diagnostics

Run the WebAuth lifecycle or Core SDEX suite with
`COLIBRI_TEST_QUICKSTART_DIAGNOSTICS=1` to include Quickstart service logs and
the actual Docker image ID in test output. CI enables this and uploads
`webauth-quickstart-diagnostics` and `core-quickstart-diagnostics` even when
their suites fail, before container cleanup can erase the evidence. SDEX also
records the final container state before stopping it, including the exit status
and Docker's OOM flag. The WebAuth suite currently uses the mutable
`nightly-next` tag for its protocol 28 fixtures; compare image IDs and the
service versions in these logs when investigating intermittent RPC failures.
Challenge-recording errors include the RPC's simulation ledger. SDEX uses the
mutable `testing` tag. Diagnostics do not retry transactions or challenges, or
relax any assertions.

## Mainnet archive integrations

The CAP-67 and RPC Streamer integration suites read real Mainnet events and
historical ledgers. They use `mainnet-archive-config.ts`, not a public provider
catalog. Override its endpoints with:

- `COLIBRI_TEST_MAINNET_RPC_URL`: live Mainnet Stellar RPC endpoint.
- `COLIBRI_TEST_MAINNET_ARCHIVE_RPC_URL`: archive RPC endpoint supporting the
  historical ledger/event ranges asserted by the suites.

The defaults retain the existing public Lightsail endpoints used by these tests.
Endpoint availability, retention and rate limits remain external test
dependencies; these tests are required and do not silently skip or switch
providers on failure. Run the RPC Streamer integrations serially, as in CI, to
avoid concurrent requests overwhelming the shared public archive endpoint.

RPC Streamer archive `getLedgers` and `getEvents` reads retry HTTP 429, 502, 503
and 504 at most twice, after one and two seconds. Each retry repeats the same
request before any record is delivered. Exhaustion preserves the provider error;
other errors, parsing, handlers and assertions are never retried. This policy
belongs to repository tests and does not change the published streamer's
behavior.

These settings do not change the public `NetworkConfig.MainNet()` default, which
remains `https://mainnet.sorobanrpc.com`.

## Build Verification public sources

The external Build Verification shard fetches pinned GitHub commit archives and
release assets in `build-verification/src/public-sources.integration.test.ts`.
CI passes its existing read-only job token as `COLIBRI_TEST_GITHUB_TOKEN` to
that shard, and the tests supply it explicitly through the verifier's
`githubToken` and GitHub provider's `token` options. Local runs can set the same
environment variable to avoid sharing GitHub's anonymous API quota.

The provider sends authorization only to `api.github.com` and drops it on
cross-host redirects. The token stays on the host and is not passed into the
build container. Download failures print the error code, redacted URL and HTTP
status, then rethrow the original error. All immutable revision, hash and build
assertions remain required.

## Whole-suite execution evidence

`deno task test`, `test:unit`, `test:integration`, and `test:file` run ordinary
Deno tests without recorder output. Existing coverage settings are independent.
Every package BDD file calls `recordColibriTests(import.meta.url)`; without the
recorder CLI's environment, that adapter delegates to standard BDD helpers and
its observers do nothing. No package runtime imports this test fixture.

Use `test:record` when you want transaction evidence. Recording must be enabled
while tests execute; aggregation cannot reconstruct an unrecorded run.

```sh
# Normal tests, without recorder artifacts:
deno task test:unit
deno task test:file core/contract/index.unit.test.ts

# Explicit recording; the CLI runs tests and generates reports in one command:
deno task test:record --ignore='_*/'

# Record one file or only unit tests:
deno task test:record core/contract/index.unit.test.ts
deno task test:record --parallel --ignore='_*/' --ignore='**/*.integration.test.ts'
```

Full-suite recorded runs above are serial: the Mainnet archive suites share a
provider that rate-limits concurrent requests. Use parallelism only for a
selection that tolerates it. Recorded runs print
`artifacts/colibri/<run-id>/report.html`. The adjacent JSON, runner results and
runtime journals retain machine-readable evidence. Test assertions and runner
exit codes are preserved. The profile contains observed pipeline executions;
tests of isolated helpers still appear as tests, without invented
transaction/resource measurements. Static factories that execute before
returning a client have only their caller/test boundary available until that
returned client is attached. Explicit `observer.log` adds evidence; ordinary
console output remains in the test runner log.

The shared settings capture detailed parameters/results, authorization trees
without signatures, stage timings, simulated resource budgets and available
fees. Edit this single fixture to change the repository's recording verbosity.
Recorded timings include observer overhead; this report is diagnostic evidence,
not an uninstrumented performance benchmark.

Normal pull-request CI does not record evidence. To request a report, run CI
manually with **record_evidence** enabled. That run records every package and
all three build-verification shards. Each recording job uploads
`test-evidence-<shard>` even after a test failure. The `test evidence` job
publishes `colibri-test-evidence` containing a combined `report.html`,
`report.json` and `sources.json`. Missing shards and partial runs stay visible;
the merger never treats missing evidence as a passing test. Downloaded shard
artifacts can be rebuilt without executing tests:

```sh
deno task test:record:merge artifacts/colibri-shards artifacts/colibri-report
```

Keep one downloaded artifact per child directory in `colibri-shards`. Duplicate
run IDs are rejected. `test:recorder-tooling` guards adoption and CI shard
coverage; `test:browser-runner` exercises the report in Chromium.

## Parallel test isolation

Deno parallel test workers share the OS working directory. Never call
`Deno.chdir()` or `process.chdir()` inside package tests. For relative-path CLI
unit tests, stub that worker's `process.cwd()`; for a real CLI subprocess, set
`Deno.Command`'s `cwd` explicitly. This prevents child processes inheriting
another test's temporary directory just before it is deleted. Browser fixtures
also write screenshots into their own `Deno.makeTempDir()` directory.

## Protocol 28 wire compatibility

`deno task build:protocol-28-fixture` builds the isolated
`_internal/contracts/protocol-28-compatibility` crate and records six actual
Rust-emitted event values in `protocol-28-events.json`, the compiled Wasm and
generated client. Use Rust 1.96.0, Stellar CLI 26.1.0 and the fixture's locked
Soroban SDK 28.0.0 dependencies. The isolated workspace preserves older contract
fixtures and their SDK pins. `deno task check:protocol-28-fixture` rebuilds and
compares all artifacts without replacing them.

The JSON records provenance, Wasm SHA-256, event order and XDR hex. Core tests
use these independent bytes to verify sparse/dense data, normalized Option
fields, generated factories and shared-prefix Transfer/MuxedTransfer ambiguity.

## Shared ledger scenario capabilities

The [scenario contract](env-scenarios/types.ts) advertises world snapshot,
storage and direct asset fixtures independently. An adapter supplies only the
`controls.world`, `controls.storage` or `controls.assets` groups it implements.
The [Env adapter](env-scenarios/controls.ts) provides all three. The
[world isolation assertions](env-scenarios/isolation.ts) require only the world
group; a world snapshot does not imply archival inspection or direct host calls.
Absent groups produce explicit unsupported checks. Each world declares
`snapshotSemantics`: `deterministic-logical` retains exact transaction hash,
envelope, result, metadata and complete snapshot equality after replay;
`exact-native-state` requires exact restoration of the saved ledger, transaction
response, events and contract value, with later transaction history removed.
Both require simultaneous independent worlds and continued execution after
restoration. These distinct `snapshot-contract` facts prevent the comparison
harness from claiming identical replay guarantees across the two modes. Physical
Core/RPC files alone establish neither contract; actual lifecycle qualification
remains necessary.

The internal [native world adapter](env-scenarios/native-world.ts) binds a
`NativeWorldBackend` to a stable Colibri connection through the
[loopback RPC facade](env-scenarios/quickstart-transport.ts). It serializes
client requests and lifecycle changes, copies snapshot bytes, prepares a
replacement before switching an existing connection, and gives each fork an
independent connection identity. A failed preparation preserves the current
backend. A cleanup failure after switching is reported explicitly and retained
for final disposal; it does not pretend the replacement was rolled back.

The backend owns real Core/RPC processes, coherent capture and readiness checks.
It must verify ledger-entry queries as well as network and ledger hashes before
returning a restored world. The adapter never advances a ledger to conceal a
readiness failure. Its
[lifecycle tests](../../test-tooling/env/consumers/native-world.integration.test.ts)
use a controlled backend through real loopback HTTP and SDK clients. They verify
transport and ownership behavior, not Core snapshot fidelity. A qualified native
backend must pass the exact native restoration/isolation scenario before
advertising native world controls. Portable replay assertions remain unchanged
inside the deterministic logical branch.

[`env-scenarios/core-world.ts`](env-scenarios/core-world.ts) supplies
`CoreFacadeWorldBackend` for the shared `NativeFixtureWorld` lifecycle adapter.
It requires the declared standalone extension and captures physical Core storage
together with the provider's bounded metadata history. It does not run
stellar-rpc, simulate contracts or capture an external event/ingestion index.
Supported SDK calls flow through `CoreEnv.request`; unsupported methods remain
errors. The shared world wrapper preserves the SDK connection during restore,
prepares replacements before switching, and owns independent forks. Do not
advertise the complete contract scenario matrix merely because its
account/lifecycle subset passes.

Run `deno task test:env:core:controlled` with the explicitly supplied executable
and manifest described in the
[native runtime guide](../../docs/packages/test-tooling/env/native-core.md#opt-into-the-standalone-test-runtime).
The [shared comparison](../../_tools/env-core/world.test.ts) uses actual Colibri
ledger-entry clients against both pinned portable profiles and native Core.

The internal [ordinary RPC adapter](env-scenarios/rpc.ts) accepts an explicitly
owned loopback fixture, exact image identity and the standalone signature
domain. It validates the advertised protocol, funds synthetic accounts through
signed Classic transactions, reads their actual balances/sequences, and captures
the configuration/header before the shared case. It exposes no storage, asset or
world controls unless the caller supplies independently qualified
implementations.

The [comparison command](../../_tools/env-core/compare.ts) runs one unchanged
scenario against that real RPC fixture, then replays its captured configuration,
clock and account setup in a fresh portable Env. Create a fresh native fixture
for every case: replaying only account/configuration setup cannot remove old
contracts from a reused native ledger. Unsupported checks, failures and raw
observations remain explicit; the report is not a full-network parity claim.

For C06–C11, absent native storage controls remain unsupported; the portable run
uses the original bounded storage fixture, explicitly recorded in
`portableSetup`. It is not a canonical native replay or a cross-provider pass.
