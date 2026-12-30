# Testing the Colibri clients with Rust Testkit

Start in the workspace root with Deno 2.9.6. The checked-in Wasm runs without
Rust, Docker or an external Stellar service. Deno may download dependencies on
first use. Use disposable accounts only. The
[environment guide](../../docs/packages/test-tooling/environment.md) describes
the security advisory, ledger settings and limitations.

## Run the examples

Run these [TypeScript examples](examples/) from the repository root. The
[direct API](../../docs/packages/test-tooling/ledger-standalone.md) needs no
listener. Only the file example needs write access. Use the same Deno version as
the workspace and install dependencies before an offline run.

```sh
deno run --allow-read=test-tooling/env/generated/stellar-test-ledger.wasm _tools/testkit/examples/time.ts
deno run --allow-read=test-tooling/env/generated/stellar-test-ledger.wasm _tools/testkit/examples/settings.ts
deno run --allow-read=test-tooling/env/generated/stellar-test-ledger.wasm _tools/testkit/examples/rpc.ts
deno run --allow-env --allow-read _tools/testkit/examples/standalone.ts
deno run --allow-env --allow-read --allow-write _tools/testkit/examples/snapshot.ts
deno run --allow-net=127.0.0.1 --allow-read --allow-env --allow-sys _tools/testkit/examples/custom.ts
deno run --allow-net=127.0.0.1 --allow-read --allow-env --allow-sys _tools/testkit/examples/payment.ts
deno run --allow-net=127.0.0.1 --allow-read --allow-env --allow-sys _tools/testkit/examples/fork.ts
deno run --allow-net=127.0.0.1 --allow-read --allow-env --allow-sys _tools/testkit/examples/archive.ts
```

- [Time](examples/time.ts) jumps the clock and checks exact close times.
- [Settings](examples/settings.ts) copies cost parameters and overrides rates.
- [RPC](examples/rpc.ts) resumes an in-process page through a Fetch request.
- [Direct transaction](examples/standalone.ts) signs and queues a payment.
- [Snapshot](examples/snapshot.ts) writes and removes a temporary file and
  compares surge pricing on a fork.
- [Custom Wasm](examples/custom.ts) accepts a wasm-bindgen output path after the
  script name. Without an argument it uses the packaged file as input. Compare a
  direct ledger with a restored copy served over RPC. See the
  [Rust build instructions](../../docs/packages/test-tooling/ledger-wasm.md).
- [Payment](examples/payment.ts) uses Colibri and checks the receipt and
  balance.
- [Fork](examples/fork.ts) exposes a caller-owned branch to the SDK over RPC.
- [Archival](examples/archive.ts) expires a contract instance and submits a
  signed restore through RPC.

The [installed consumer tests](../consumers/fixtures.ts) run every example with
Deno and packaged Node builds. Chromium, Firefox and WebKit also run the
portable examples.

## Add a client test

Keep the test in its original package. Use
[`clientLedger`](../../_internal/tests/testkit/ledger.ts) for Docker-based
setup, [`clientTestnet`](../../_internal/tests/testkit/testnet.ts) for Testnet
and [the Mainnet fixture](../../_internal/tests/testkit/mainnet.ts) for archive
reads. Include the file in [clients.json](clients.json). New cases in a listed
file run twice automatically. Share the same setup contract, SDK calls, inputs
and assertions. Keep the choice of backend in the fixtures. Never branch on
`--testkit` inside a client test.

If the behavior requires a Docker daemon, a public source download, Horizon or
an unrelated non-ledger system, separate it from portable scenarios and document
the reason in [inventory.ts](inventory.ts). Keep both a recorded test and a live
local variant when a parser regression requires specific historical bytes. For
example,
[the transaction stream suite](../../rpc-streamer/src/variants/transaction/index.integration.test.ts)
also reads locally produced transactions, ledgers and events through RPC. The
[shared RPC contract](../../test-tooling/quickstart/rpc.integration.test.ts)
compares SDK-visible behavior for all twelve implemented methods on both
backends.

## Run the existing client tests

```sh
deno task test:env
deno task test:env:builds
deno task test:env:tooling
deno task test:architecture
deno test -A test-tooling/env
```

The architecture test verifies that each workspace integration file appears in
the client inventory or has an independent test assignment. The tooling tests
verify endpoint selection, recorded history, the Wasm digest and export
inventory, report separation and cleanup after failures. The full workspace task
also runs these checks. When using `--junit-path=tests.xml`, the original report
keeps its name. The ledger clients, verifier and tooling write
`tests.ledger-clients.xml`, `tests.ledger-builds.xml` and
`tests.ledger-tooling.xml` respectively.

The [suite list](clients.json) runs the existing test files in place with
`--testkit`. The workspace tasks `deno task test` and
`deno task test:integration` run the original suites followed by both in-memory
groups. A failing external test still allows the in-memory run and the overall
task fails. For an individual file use
`deno task test:file path/to/file.integration.test.ts`, then repeat with
`-- --testkit`. For Protocol 30 Docker ledger headers, use
[an SDK that recognizes millisecond close times](../../docs/getting-started/compatibility.md#protocol-30-ledger-headers).

If an existing lockfile pins SDK 17.2.1, keep it for minimum-version tests. To
run the full suite against Protocol 30 Docker with a fresh SDK resolution, use a
separate ignored lockfile. All groups receive the same lockfile.

```sh
mkdir -p .deno
deno task test --lock=.deno/protocol30.lock
```

To update this checkout's ignored `deno.lock` in place, save the previous
lockfile first. With Deno 2.9.6, resolve SDK 17.5.0, let Deno record any missing
test dependencies and verify the result with a frozen compile.

```sh
deno cache npm:@stellar/stellar-sdk@17.5.0
deno test --no-run -A --ignore='_*/'
deno test --frozen --no-run -A --ignore='_*/'
```

Check that `npm:@stellar/stellar-sdk@^17.2.1` resolves to `17.5.0` in the
lockfile. This keeps the workspace's declared minimum at 17.2.1.

`deno task test:env` permits connections only to IPv4 loopback during the tests.
The build-verification cases require Docker and registry access to rebuild
contracts. Their Stellar RPC still runs locally. Use
`deno task test:env --with-builds` to run both groups.

- The [network helper](../../_internal/tests/testkit/network.ts) initializes a
  fresh Testnet preset and deploys the native asset contract needed by clients.
  Quickstart clients receive a fresh local configuration. Tests that need future
  ledgers can request a timer.
- The [history helper](../../_internal/tests/testkit/archive.ts) seeds a signed
  payment for live queries on the Mainnet preset. Historical parser tests read
  seven recorded Mainnet ledgers on a separate read-only loopback endpoint. Four
  come from the existing RPC fixtures. The other three are compressed JSON
  copies of ledgers 59895694, 59895695 and 60044284 from the
  [tagged Rust fixtures](https://github.com/fazzatti/colibri-rust/tree/v1.1.0/verification/fixtures/ledgers).
  The replay service is test infrastructure. A new ledger has no Mainnet
  history.
- The [same payment](../../test-tooling/quickstart/payment.integration.test.ts)
  runs on Docker and Testkit. The
  [direct Friendbot test](../../test-tooling/env/friendbot.integration.test.ts)
  checks the local server independently. Quickstart container management stays
  in the original Docker test. SEP-1 discovery, public build sources, Docker
  execution, code generation and image rendering have independent integration
  tests.
- The [ledger tests](../../test-tooling/env/ledger.unit.test.ts) cover direct
  use and RPC, including host resource counters for the
  [counter guest](../../_internal/contracts/testkit-counter/README.md). The
  [restoration tests](../../test-tooling/env/restore.integration.test.ts) sign
  and submit restore transactions after archival under both network presets.

## Verify the Wasm

```sh
rustup target add --toolchain 1.96.0 wasm32-unknown-unknown
cargo +1.96.0 install wasm-bindgen-cli --version 0.2.131 --locked
deno task build:env --check
```

Use the reference macOS arm64 toolchain for byte-for-byte reproduction. The
build fetches the published
[stellar-colibri-testkit 1.1.0 crate](https://crates.io/crates/stellar-colibri-testkit/1.1.0)
from
[Colibri Rust](https://github.com/fazzatti/colibri-rust/tree/v1.1.0/stellar-colibri-testkit),
checks its registry checksum and source revision against
[the pins](testkit-release.json), then builds the `env` feature with the
packaged Cargo lockfile. It checks the Wasm, generated ABI and glue before
comparing
[stellar-test-ledger.wasm](../../test-tooling/env/generated/stellar-test-ledger.wasm),
its [source record](../../test-tooling/env/generated/README.md) and notices. The
temporary build directory is removed on completion.

To update the runtime, review the published release and its dependency
advisories. Update the version and digests, inspect the interface and run
`deno task build:env`. Review `test-tooling/env/generated` and repeat the
comparison and both test groups. Keep the dependency exception scoped to the
reviewed Rust Testkit release.
