# Test Tooling

Use [`StellarTestLedger`](test-tooling/environment.md) to test an application in
memory with the embedded Rust Testkit. For a client that expects
[RPC](test-tooling/ledger-rpc.md), call
[`startStellarTestLedger()`](test-tooling/environment.md#server-options) and
pass its [network configuration](../core/network.md#custom-configuration) to the
client. The listener runs on Node or Deno. The
[direct ledger](test-tooling/ledger-standalone.md) also runs in browsers.

Use [`Quickstart`](test-tooling/quick-start.md) to start Stellar Core and its
services in Docker. See the
[version 3 migration](../getting-started/compatibility.md#test-tooling-30-migration)
for the Docker class and type renames.

```sh
deno add jsr:@colibri/test-tooling
```

## Stellar Test Ledger

- [Test a Stellar client in memory](test-tooling/environment.md) to run a
  payment through a Colibri pipeline and save a transaction queue to disk.
- [Submit a transaction directly](test-tooling/ledger-standalone.md) to build
  and sign a classic payment without a listener.
- [Build and load a custom ledger Wasm](test-tooling/ledger-wasm.md) to run a
  local Rust build alongside the packaged engine.
- [Test RPC and pagination](test-tooling/ledger-rpc.md) to follow a cursor and
  test a lost response.
- [Advance virtual time](test-tooling/ledger-time.md) to move the clock or close
  a fixed number of ledgers.
- [Fork a ledger](test-tooling/ledger-forks.md) to give a branch its own RPC
  endpoint.
- [Set fees and limits](test-tooling/ledger-settings.md) to load network cost
  settings and exercise surge pricing.
- [Archive and restore state](test-tooling/ledger-storage.md) to restore a
  contract instance with a signed transaction.

## Docker Quickstart

- [Start a local container](test-tooling/quick-start.md) and connect a client to
  its RPC.
- [Images, networks, and services](test-tooling/networks-services.md)
- [Persistence and container reuse](test-tooling/lifecycle.md)
- [Docker configuration and logging](test-tooling/configuration.md)

See the [API and error reference](../reference/README.md) for exact exported
symbols and complete error contexts.

## Execution evidence

[Record test evidence](test-tooling/recorder.md) covers contract and pipeline
observation, per-file journals, JSON/HTML artifacts and transaction profiling.
Use `/recorder/deno` with Deno BDD or `/recorder/node` with Node's native test
runner. Both share the same recorder settings and artifact/report formats;
neither requires Docker.

For a custom runner or an existing in-memory report, use
[programmatic rendering and summaries](test-tooling/recorder.md#render-and-summarize-reports-programmatically)
through the portable `/recorder/report` entrypoint.
