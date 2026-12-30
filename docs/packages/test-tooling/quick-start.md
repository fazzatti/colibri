# Start Docker Quickstart

[Test Tooling overview](../test-tooling.md)

The [Quickstart API](https://jsr.io/@colibri/test-tooling/doc/quickstart)
controls the Docker harness. If you previously used the Docker class named
`StellarTestLedger`, see the
[version 3 migration](../../getting-started/compatibility.md#test-tooling-30-migration).
For a ledger that runs in the same process as your tests, see
[Stellar Test Ledger](environment.md).

## Quick Start

Save this complete script as `ledger.ts`, ensure Docker is running, and execute
`deno run -A ledger.ts`. Broad permissions are for host-side Docker discovery,
container operations and HTTP readiness checks.

<!-- deno-check -->

```typescript
import { Quickstart } from "@colibri/test-tooling";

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

By default, [`Quickstart`](../test-tooling.md) starts a local standalone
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
[`getNetworkDetails()`](networks-services.md) returns the selected service URLs
and passphrase; it does not create or fund a transaction signer for you.

Use unique `containerName` values when running independent suites concurrently.
Read [lifecycle and reuse](lifecycle.md) before attaching to an existing ledger.
