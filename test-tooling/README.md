# @colibri/test-tooling

Test a Stellar client with the
[in-memory ledger](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/environment),
run
[Stellar Quickstart in Docker](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/quick-start)
or
[record test evidence](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/recorder).

**Upgrading from 2.x** — Change `new StellarTestLedger(options)` to
`new Quickstart(options)` for Docker. The
[3.0 migration](https://fifo-docs.gitbook.io/colibri/getting-started/compatibility#test-tooling-30-migration)
lists the renamed types. Existing Docker options and lifecycle methods are
unchanged. The new `StellarTestLedger` has asynchronous factories and uses the
packaged Rust Testkit Wasm.

<a href="https://jsr.io/@colibri/test-tooling">
  <img src="https://jsr.io/badges/@colibri/test-tooling" alt="JSR @colibri/test-tooling" />
</a>
<a href="https://jsr.io/@colibri/test-tooling">
  <img src="https://jsr.io/badges/@colibri/test-tooling/total-downloads" alt="JSR total downloads for @colibri/test-tooling" />
</a>

## Installation

```sh
# Deno
deno add jsr:@colibri/test-tooling

# npm project
npx jsr add --dev @colibri/test-tooling
```

Use Stellar JavaScript SDK `>=17.2.1 <18` for SDK operations. Use 17.5.0 when
decoding Protocol 30 Core ledger headers with millisecond close times. The
[compatibility guide](https://fifo-docs.gitbook.io/colibri/getting-started/compatibility)
covers the supported runtimes and dependency versions.

## Use a ledger directly

The [portable entry point](https://jsr.io/@colibri/test-tooling/doc/env) works
in Deno, Node and browser bundles. The SDK loads
[stellar-test-ledger.wasm](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/generated/stellar-test-ledger.wasm)
on first use. It is generated from
[Colibri Rust](https://github.com/fazzatti/colibri-rust/tree/v1.1.0/stellar-colibri-testkit)
using
[stellar-colibri-testkit 1.1.0](https://crates.io/crates/stellar-colibri-testkit/1.1.0)
with the `env` feature. You can
[verify the checksums](https://github.com/fazzatti/colibri/tree/main/test-tooling/env/generated)
without installing Rust.
[Browser bundles](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/ledger-wasm#locate-and-verify-the-packaged-file)
must serve the Wasm asset.

Use disposable keys only. The optional Wasm includes a dependency affected by
[RUSTSEC-2026-0387](https://rustsec.org/advisories/RUSTSEC-2026-0387.html). Keep
production secrets and sensitive test data out of the ledger.

```ts
import { StellarTestLedger } from "@colibri/test-tooling/env";

using ledger = await StellarTestLedger.create({
  sequence: 40,
  timestamp: 1_700_000_000,
});
using later = ledger.fork();
later.advanceTime(3600n);
later.closeLedger();
console.log(ledger.rpc("getLatestLedger").sequence); // 40
console.log(later.rpc("getLatestLedger").sequence); // 41
```

Use `free()` in a `finally` block when the runtime or bundler lacks `using`.
[Sign a payment directly](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/ledger-standalone),
[advance time](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/ledger-time),
[change network settings and fees](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/ledger-settings)
or
[restore an archived contract instance](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/ledger-storage).
The `testnet` and `mainnet` presets copy settings onto an empty local ledger.
They use the standalone signing domain by default.

## Use your own Wasm

Pass trusted Wasm bytes or a compiled `WebAssembly.Module` to select a build for
this ledger. The packaged engine remains available to other tests. The
[build guide](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/ledger-wasm)
covers the Rust toolchain, wasm-bindgen interface and browser loading.

<!-- deno-check -->

```ts
import { readFile } from "node:fs/promises";
import { StellarTestLedger } from "@colibri/test-tooling/env";

const wasm = await readFile("./dist/stellar_colibri_env_bg.wasm");
using ledger = await StellarTestLedger.create({ wasm });
using replay = await StellarTestLedger.restore(ledger.snapshot(), { wasm });
console.log(replay.rpc("getVersionInfo"));
```

A fork uses its parent's build. A snapshot saves only state. For RPC, pass
`startStellarTestLedger({ wasm })` or
`startStellarTestLedger({ snapshot, wasm })`. See the
[custom ledger example](https://github.com/fazzatti/colibri/blob/main/_tools/testkit/examples/custom.ts).

## Test a client in memory

Use the [loopback server](https://jsr.io/@colibri/test-tooling/doc/env/server)
in Node or Deno. Install `@colibri/core` for the client APIs in this example.
The returned configuration works with a normal Colibri pipeline. The
[complete payment example](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/environment#pay-an-account-through-rpc)
also checks the transaction receipt and destination balance.

```ts
import { initializeWithFriendbot, LocalSigner } from "@colibri/core";
import { startStellarTestLedger } from "@colibri/test-tooling/env/server";

const local = await startStellarTestLedger({ preset: "testnet" });
try {
  const { ledger, networkConfig } = local;
  const account = LocalSigner.generateRandom().publicKey();
  await initializeWithFriendbot(
    networkConfig.friendbotUrl,
    account,
    networkConfig,
  );
  console.log(networkConfig.rpcUrl, ledger.balance(account));
} finally {
  await local.close();
}
```

A free port on `127.0.0.1` is selected automatically. Grant loopback network
access in Deno. Both
[RPC and Friendbot](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/ledger-rpc)
share `local.ledger`. Horizon is unavailable. Pass `{ ledger: branch }` to
[serve a fork](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/ledger-forks)
that stays usable after the listener closes. Pass `{ snapshot: json }` to start
a private copy of a
[saved queue](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/environment#save-a-queue-and-compare-clearing-prices).

The [package root](https://jsr.io/@colibri/test-tooling/doc) also exports
`StellarTestLedger`, `startStellarTestLedger` and
[`Quickstart`](https://jsr.io/@colibri/test-tooling/doc/quickstart). Use the
portable subpath for browser bundles.

## Quickstart requirements

- A reachable Docker daemon such as Docker Desktop or OrbStack
- Permission to pull the `stellar/quickstart` image
- An environment where local Docker-backed integration tests are allowed to run

## Start Docker Quickstart

```ts
import { Quickstart } from "jsr:@colibri/test-tooling";

const ledger = new Quickstart();

try {
  await ledger.start();

  const details = await ledger.getNetworkDetails();
  console.log(details.rpcUrl);
} finally {
  await ledger.stop();
  await ledger.destroy();
}
```

By default, `Quickstart` starts a local standalone Quickstart container with:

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
import { Quickstart, QuickstartImageTags } from "jsr:@colibri/test-tooling";

const ledger = new Quickstart({
  containerImageVersion: QuickstartImageTags.TESTING,
});
```

For pinned builds or older tag shapes, pass the tag directly:

```ts
const ledger = new Quickstart({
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
  Quickstart,
  QuickstartServices,
} from "jsr:@colibri/test-tooling";

const ledger = new Quickstart({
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
import { Quickstart, QuickstartServices } from "jsr:@colibri/test-tooling";

const ledger = new Quickstart({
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
import { Quickstart, QuickstartStorageModes } from "jsr:@colibri/test-tooling";

const ledger = new Quickstart({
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
import { Quickstart } from "jsr:@colibri/test-tooling";

const ledger = new Quickstart({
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

`Quickstart` resolves Docker in this order:

1. Explicit `dockerOptions`
2. Explicit `dockerSocketPath`
3. `DOCKER_HOST`
4. Auto-detected local sockets such as `/var/run/docker.sock` and OrbStack

Example with an explicit socket:

```ts
const ledger = new Quickstart({
  dockerSocketPath: "/var/run/docker.sock",
});
```

You can also provide explicit Dockerode connection options:

```ts
const ledger = new Quickstart({
  dockerOptions: {
    socketPath: "/var/run/docker.sock",
  },
});
```

## Quickstart options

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

## Quickstart API summary

- `new Quickstart(options)` creates a quickstart ledger manager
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

const ledger = new Quickstart({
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

Recorder artifact validation reports malformed manifest JSON as `TTO_REC_002`.
Captured callbacks and factories await native promises and custom thenables;
rejections remain visible without changing the caller's error. HTML profiling
keeps malformed fee measurements out of numeric sorting, filters and statistics
while retaining the original evidence.
