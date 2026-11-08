# Reuse a deployed Colibri client between cases

After the [first Env test](../env.md#use-ordinary-colibri-clients), capture a
baseline after deployment. Restoring it lets the same ordinary
[Contract client](../../../core/contract.md) run another case against the same
address and connection.

The complete helper below accepts your compiled contract with
`put(value: u32) -> u32` and `get() -> u32`, with no separate address
authorization for these methods. It writes through Colibri, restores the whole
bound world, then uses the same client again.
[Snapshots](snapshots.md#reset-and-fork-a-world) restore both the host and the
RPC model, including account sequence and retained transaction status.

<!-- deno-check -->

```ts
import { Contract } from "@colibri/core";
import { Env } from "@colibri/test-tooling/env";

export async function checkReusableClient(wasm: Uint8Array): Promise<void> {
  const env = await Env.create({ seed: "reusable-client" });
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
    await client.deploy({ config, salt: new Uint8Array(32).fill(2) });
    await client.invoke({ method: "put", methodArgs: { value: 7 }, config });
    const baseline = await env.snapshots.capture();

    await client.invoke({ method: "put", methodArgs: { value: 42 }, config });
    if (await client.read({ method: "get" }) !== 42) {
      throw new Error("The first case did not commit its write");
    }
    await env.snapshots.restore(baseline);
    if (await client.read({ method: "get" }) !== 7) {
      throw new Error("Restoration did not recover the baseline");
    }
    await client.invoke({ method: "put", methodArgs: { value: 9 }, config });
    if (await client.read({ method: "get" }) !== 9) {
      throw new Error("The existing client did not work after restoration");
    }
  } finally {
    await env.dispose();
  }
}
```

Ordinary positive [transaction timeouts](../../../core/transaction-config.md)
work because Env bypasses transaction time bounds by default.
`Env.create({ enforceTimeout: true })` checks them against the local wall clock;
see the [timeout policy](transactions.md#transaction-timeout-policy). Use
[native Core](native-core.md) when ledger-close-time validity is the assertion.

The [transaction configuration](../../../core/transaction-config.md) still names
the source and signer explicitly. A restored sequence is fetched by the client's
normal pipeline. Funding is
[fixture insertion](accounts.md#register-a-public-account), and supported
submissions apply the [modeled fees](transactions.md#read-the-fee-basis).

Use a separate Env or [snapshot fork](snapshots.md#reset-and-fork-a-world) for
each parallel test. Do not restore shared mutable state while another test uses
it. For an externally held signer,
[register its public account](accounts.md#register-a-public-account), then
attach that signer explicitly.

Continue with [asset clients](assets.md),
[real authorization](authorization.md#verify-or-narrowly-mock-authorization), or
[native SDK integration](sdk-integration.md#simulate-sign-submit-and-close). For
transport failures, delayed ingestion and explicit ledger closure, use the
[RPC controller](rpc.md).
