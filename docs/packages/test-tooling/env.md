# Test contracts in process

Env is an in-memory Stellar test environment for TypeScript and JavaScript.
Create funded test accounts, deploy your actual contract Wasm, and use ordinary
Colibri clients to invoke and read it. Each environment owns its state and needs
no Docker, external Stellar network or RPC service.

The pinned upstream Rust Soroban host and interpreter execute the contract,
enforce host authorization and meter resources. Colibri's Rust integration
manages stored state and the supported transaction subset; TypeScript supplies
accounts, scoped controls, snapshots and an in-memory RPC connection. This
portable engine is not full Stellar Core. Use it for Soroban contract and client
behavior within the [supported fidelity boundary](env/fidelity.md); use
[native Core](env/native-core.md) or [Quickstart](quick-start.md) when the
assertion needs canonical transaction rules or the full service stack.

API reference:
[`@colibri/test-tooling/env`](https://jsr.io/@colibri/test-tooling/doc/env).

## ENV development checkpoint — 2026-11-08

This feature branch contains partial implementation for the in-process Env,
canonical transaction planning, settlement, RPC history and snapshots. It is a
development checkpoint, not a release or a claim of complete network parity.

The latest native Rust event-construction and metadata test boundaries and their
new regression tests have **not been compiled or executed**. Earlier native
coverage does not qualify this changed source. The bundled P28/P29 engine
payloads remain the previously qualified versions; they have not been rebuilt
from, or replaced with, this branch's current native source.

Remaining work includes current native and consumer qualification, original
transaction-planning/Core comparison variants, strict coverage reconciliation,
and qualified engine integration followed by normal-path checks. CI and Codecov
have not verified this checkpoint. Existing runtime, authentication and resource
policies remain unchanged.

Portable fixture provenance omits machine-specific capture paths. Recorded
transaction, ledger, result and event bytes remain unchanged; affected full-file
fixture hash assertions pin the normalized files. See the
[engine development workflow](../../../_internal/env-engine/README.md) and the
[Core comparison workflow](../../../_tools/env-core/README.md) for prerequisites.

## Install and choose a runtime

```sh
deno add jsr:@colibri/test-tooling jsr:@colibri/core
deno add --unscoped npm:@stellar/stellar-sdk@^17.2.1
```

For npm, install with `npx jsr add @colibri/test-tooling @colibri/core`. Import
the `/env` subpath in Deno, Node or browser code. The package root contains the
separate [Quickstart harness](quick-start.md); it is not the portable
entrypoint.

The examples use Deno's `stellar-sdk` alias created by `--unscoped`. In a Node
or browser-bundler project, install the compatible `@stellar/stellar-sdk`
dependency and import those SDK names from `"@stellar/stellar-sdk"` instead. See
the
[shared SDK requirements](../../getting-started/installation.md#stellar-sdk-dependency).

The default engine is pinned by the installed package release. It loads on first
use; it is still part of the main package's installation. Optional
[historical engines](../test-ledger-engines.md) have a separate package. No
engine is downloaded by a floating `latest` selector at runtime.

The supported JavaScript SDK and runtime floors are described in
[compatibility](../../getting-started/compatibility.md). Browser applications
must allow WebAssembly compilation under their content security policy. Put long
or CPU-heavy tests in a Worker so synchronous host execution does not block the
page. Creating multiple environments does not automatically schedule work on
multiple threads.

## Use ordinary Colibri clients

`env.networkConfig` is a native Colibri
[`NetworkConfig`](../../core/network.md#bind-an-existing-rpc-client) bound to
this world's SDK server. Pass it to a normal `Contract` or pipeline without also
supplying `rpc`. Signing remains explicit through the normal transaction
configuration.

This complete helper accepts guest Wasm with `put(value: u32) -> u32` and
`get() -> u32`. Those methods do not require separate address authorization. It
uploads, deploys, invokes and reads through the client's existing pipelines:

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

The generated fixture's `account` is a normal `NativeAccount` explicitly
configured with its test signer. Its original SDK `signer` and public `address`
remain available. No client silently discovers a signing key.

The connection is lazy: accessing `env.networkConfig` or `env.rpc` binds the
world's sole model. It starts no HTTP listener. The Env-owned model defaults to
`autoClose: true`, allowing normal submit-and-wait pipelines to complete. For
explicit closure, create the Env with `rpc: { autoClose: false }` and drive
`env.rpc.close()` from the test. A separately constructed
[`RpcModel`](env/sdk-integration.md#simulate-sign-submit-and-close) defaults to
manual closure and becomes that same world's sole owner; do not create a second
model.

The example's unbounded `timeout: 0` belongs to this isolated transaction model.
Supported submissions verify the source signature and settle modeled fees;
[other transaction shapes](env/transactions.md#supported-envelope-subset) are
rejected. Required address authorization still needs its own explicit signer.

Load your compiled Wasm with your runner's filesystem or asset loader, then call
`checkEnvClient(bytes)` from a test. The helper is complete; its only
application-supplied input is that guest contract. A successful run uploads,
deploys, writes `42`, reads `42` through Colibri, and disposes the environment
even if an assertion fails. The [richer client example](env/colibri-clients.md)
shows two cases sharing a deployed baseline.

The client follows its normal simulate, sign, submit and wait pipeline. Its
[NetworkConfig](../../core/network.md#bind-an-existing-rpc-client) carries a
bound SDK server whose transport dispatches requests into this Env's
[RPC model](env/rpc.md). No HTTP listener or global fetch patch is involved. A
URL-only consumer can instead use the optional
[local HTTP facade](env/rpc.md#exercise-the-http-boundary).

## Continue with Colibri

- [Reuse a deployed client between cases](env/colibri-clients.md) — restore a
  baseline and continue through the same client.
- [Accounts and explicit signers](env/accounts.md) — create fixtures or register
  a public account and attach your signer.
- [Native and issued assets](env/assets.md) — exercise real SAC behavior and
  ordinary Colibri asset reads.
- [Stellar SDK integration](env/sdk-integration.md) — build, simulate, sign and
  submit an envelope directly when your application uses the SDK.

## Install, deploy and invoke a contract

The [direct host guide](env/host-execution.md) skips the client/envelope
lifecycle when the assertion is specifically about host execution, return
values, events or storage effects. Direct calls have no implicit fee payer.

## Register a public account

The [account guide](env/accounts.md#register-a-public-account) shows
public-address registration and explicit signer attachment. Fixture insertion
does not perform a Classic funding transaction.

## Reset and fork a world

Use [snapshots and lifecycle](env/snapshots.md) to restore a baseline, export or
import state, fork independent tests, and preserve a bound client's connection.

## Control time and budgets explicitly

[Ledger and budget controls](env/controls.md) change the test clock and
execution limits. [Storage lifecycle](env/storage.md) covers TTL, archive,
restoration and network configuration; these controls do not change the compiled
protocol.

## Verify or narrowly mock authorization

The [authorization guide](env/authorization.md) starts with real host
verification, then explains scoped expectations.

### Impersonate one fixture account

[Account impersonation](env/authorization.md#impersonate-one-fixture-account)
replaces one direct-host authorization expectation without manufacturing a
signer or bypassing ordinary RPC envelope signatures.

## Failures and next steps

- [Apply signed Soroban transactions](env/transactions.md) explains admission,
  included failure, fee reservation and refund for the supported subset.
- [Control RPC and transport](env/rpc.md) covers SDK injection, an optional HTTP
  listener, queue/failure controls, retention and metadata.
- [Inspect failures and capacity](env/failures.md) explains typed errors,
  diagnostics and snapshot/history bounds.
- [Choose the execution boundary](env/fidelity.md) records upstream Rust, custom
  Rust and TypeScript responsibilities and what comparisons with Quickstart
  establish.
- [Run native Core](env/native-core.md) uses a separately supplied executable
  for canonical application; it is a different runtime from portable Env.
