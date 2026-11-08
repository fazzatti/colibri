# Env package consumers

These fixtures exercise the public Env and RPC entrypoints with actual Colibri
clients and callable pipelines. They execute the retained contract WASM using
the Rust host engine. They do not submit public-network transactions.

`smoke.ts` is shared by the Deno, installed npm, browser and module Worker
lanes. It uploads and deploys WASM through `Contract`, reads and writes state,
discovers the ABI and ledger data through RPC, signs a separate account's
authorization, rejects missing authorization and invalid stored roles, restores
an exported RPC snapshot, replays events and mutates an independent fork. It
also checks a u64 value beyond JavaScript's safe integer range, the explicit RPC
timestamp range, and a reset followed by deterministic redeployment.

The separate `bound-network.ts` flow runs after the explicit-RPC flow in every
lane. It passes only `env.networkConfig` to normal `Contract` clients and uses
the generated fixture's `account.signer()`. It uploads, deploys, invokes and
reads real guest state; exports, imports and restores a complete Env snapshot
without replacing an existing client connection; and checks that a fork has a
separate network identity, independent state and independent disposal. No manual
`RpcModel` construction or per-client `rpc` override is used by this flow.

Each lane executes both the release-pinned current engine and the explicitly
selected `host28Engine` from the optional historical package. Historical tests
reject a silent profile fallback and exercise the same client assertions.

Package integration tests live in
`test-tooling/env/consumers/*.integration.test.ts`, use the repository recorder
adapter and contribute ordinary package coverage. This tooling's cross-runtime
consumer runs are separate compatibility evidence, not coverage padding.

`compatibility.ts` composes the same fixtures into the existing generic lanes.
The Deno runner uses its isolated selected-SDK source graph. Installed Node and
JSR-declaration lanes compile and execute both profiles plus real loopback HTTP
with the lane's existing SDK, TypeScript and Node selection. Browser lanes run
the complete main-thread and module Worker flows after their existing browser
setup, reusing the installed Playwright package without another installation.
The original consumer inventory and assertions remain unchanged, and any Env
failure propagates through the lane's existing command failure handling.

`account-creation.ts` runs the normal callable Colibri Classic pipeline and
original SDK envelopes on both profiles in every portable lane. It checks
funding and fixed-base inclusion charges, ledger-derived native initialization,
subsequent signing by the new account, non-Soroban metadata, multi-operation
rollback and exact snapshot/fork/reset isolation. Node HTTP and browser/Worker
cross-origin flows also create an account through unchanged clients. These are
runtime compatibility checks; the separate permanent Core comparison matrix
remains necessary for protocol parity.

## Deno source-package consumer

From the repository root, using its exact CI runtime:

```sh
deno run --cached-only --no-lock --allow-read --allow-write=/tmp --allow-env \
  _tools/env-consumers/run-deno.ts /tmp/env-deno-result.json
deno test --cached-only --no-lock --allow-read --allow-env --allow-net=127.0.0.1 \
  test-tooling/env/consumers
```

## Scoped installed artifacts

Preparation uses the existing repository dnt source-copy and import-map tools.
It builds unpublished private npm artifacts for Core, the
Env/RPC/native-provider entries of Test Tooling, and the optional
historical-engine package. The Test Tooling artifact deliberately contains only
those entrypoints: this checks the Env distribution graph, not the entire
package or JSR's hosted tarball generation. The manifest records the selected
scope and versions. SDK and Convee retain their normal shared package
identities.

Use an already installed supported Node runtime and cached dependencies. These
commands require no global installation or publishing. npm runs offline with
lifecycle scripts disabled; a missing cached package is a failure to resolve,
not permission to install new tooling.

```sh
deno run --cached-only --no-lock -A _tools/env-consumers/prepare.ts \
  /tmp/env-consumer-artifacts
deno run --cached-only --no-lock -A _tools/env-consumers/run-node.ts \
  /tmp/env-consumer-artifacts /absolute/path/to/node /absolute/path/to/npm
```

Set `PATH` to the same Node installation for dnt's npm subprocess during
preparation. If the npm cache has the exact Convee tarball but lacks usable
registry metadata, pass that already cached tarball as the second preparation
argument. Its version stays pinned to 2.4.1 and installed consumers retain a
single shared Convee package; this does not authorize a download or source swap.
The installed consumer uses TypeScript 5.9.3 and 6.0.3 in strict mode, runs on
the explicitly selected Node executable and exercises the installed loopback
HTTP entrypoint with unchanged Colibri and SDK clients. It then bundles the
portable consumer with esbuild 0.28.2. The ESM artifact disables dnt's default
Node import-meta ponyfill so the portable graph needs no Node polyfills.
Installed profile metadata, dependency manifests and third-party notices are
verified byte-for-byte against their recorded hashes. It retains package
manifests, lockfiles, compiler/subprocess output and a structured execution
receipt in the selected directory. It does not alter the repository consumer
inventory or the existing compatibility gate.

For pre-adoption qualification, an optional third preparation argument names a
completed run containing `artifacts-p28` and `artifacts-p29`. Preparation checks
each manifest, compressed payload and WASM hash, then overlays only the private
source copy's engine modules/manifests. The package manifest records those exact
inputs. Workspace/public distribution artifacts remain unchanged; no fallback
engine is selected when a candidate is missing or invalid.

## Real browser and Worker execution

The runner uses Playwright 1.61.0 and already cached Chromium, Firefox and
WebKit. It starts one loopback static server, executes the complete
installed-package bundle in each browser's main thread and in a fresh module
Worker, and then starts a separate loopback RPC origin. The second flow uses
unchanged SDK headers and Colibri clients to upload, deploy, invoke and read the
contract over actual cross-origin HTTP in the main thread and another module
Worker. Every account is disposable and confined to the local model. This
regression covers browser preflight, which in-memory adapter injection bypasses.
The runner closes browsers, terminates Workers and shuts down both listeners. It
never runs a browser installation command. Missing engines and page/Worker
errors fail the run.

```sh
deno run --no-lock --cached-only --allow-read --allow-write=/tmp \
  --allow-env --allow-sys --allow-run --allow-net=127.0.0.1 \
  _tools/env-consumers/run-browsers.ts \
  /tmp/env-consumer-artifacts/consumer/browser.js \
  /tmp/env-consumer-artifacts/contract.wasm /tmp/env-browser-results.json
```

Allow the host's actual temporary directory for browser profiles where it lies
outside `/tmp`. Receipts include exact browser versions, both execution results
and bundle/guest hashes. This full consumer path is stronger evidence than the
earlier low-level WASM packet replay; it still does not establish canonical Core
transaction behavior, real consensus, or fee charging by the bounded RPC model.
