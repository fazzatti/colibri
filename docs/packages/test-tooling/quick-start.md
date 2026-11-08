# Start a local ledger

Quickstart runs the real Stellar Core, RPC and selected supporting services in a
Docker container. Use it for integration tests that need the service stack. The
separate [Env](env.md) runs supported contract/client tests in memory.

[Package overview](../test-tooling.md) ·
[Quickstart API](https://jsr.io/@colibri/test-tooling/doc).

Install `@colibri/test-tooling` and start a reachable Docker daemon before
running this host-side example. The selected image may need downloading; see
[Docker configuration](quickstart/configuration.md#before-running-the-examples).

## Quick Start

Save this complete script as `ledger.ts`, ensure Docker is running, and execute
`deno run -A ledger.ts`. Broad permissions are for host-side Docker discovery,
image/container operations, and HTTP readiness checks—not browser code.

<!-- deno-check -->

```typescript
import { StellarTestLedger } from "@colibri/test-tooling";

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

By default, [`StellarTestLedger`](../test-tooling.md) starts a local standalone
Quickstart container with:

- `containerImageVersion: "latest"`
- `network: NetworkEnv.LOCAL`
- `limits: ResourceLimits.TESTNET`
- `enabledServices: ["core", "horizon", "rpc"]`
- ephemeral storage

`start()` waits only for the services implied by the selected network and
enabled services. For the default local setup, that means Horizon, Soroban RPC,
and Friendbot are ready before `start()` resolves.

To use the result with Core, pass the returned network details into
[`NetworkConfig.CustomNet(details)`](../../core/network.md#custom-configuration).
Run all application work inside the `try` block before cleanup.
[`getNetworkDetails()`](quickstart/networks-services.md) returns the selected
service URLs and passphrase; it does not create or fund a transaction signer for
you.

Use unique `containerName` values when running independent suites concurrently.
Read [lifecycle and reuse](quickstart/lifecycle.md) before attaching to an
existing ledger.

## Configure your test ledger

- [Images, networks and services](quickstart/networks-services.md) — choose the
  image and network and resolve their service URLs.
- [Persistence and container reuse](quickstart/lifecycle.md) — own the lifecycle
  and clean up the right resources.
- [Docker configuration and logging](quickstart/configuration.md) — configure
  connection discovery, options, logging and typed errors.

Attach the [Recorder](recorder.md) when you need execution evidence from your
integration tests. The harness manages infrastructure; ordinary Colibri clients
still perform the application work.
