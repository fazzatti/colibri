# Simulate, sign, submit and close

Start with the [ordinary Colibri flow](../env.md#use-ordinary-colibri-clients).
Use this guide when your application builds transactions with the native Stellar
SDK directly.

Install [Test Tooling](../env.md#install-and-choose-a-runtime) and the
compatible
[Stellar SDK](../../../getting-started/installation.md#stellar-sdk-dependency).
The complete helper below accepts your compiled contract Wasm. Its example ABI
is `put(value: u32) -> u32` without address authorization, as in the
[direct invocation example](host-execution.md#install-deploy-and-invoke-a-contract).

`model.server` is a native SDK `rpc.Server` with an instance-local in-memory
transport. It does not patch global HTTP behavior or start a listener.

<!-- deno-check -->

```ts
import { Env } from "@colibri/test-tooling/env";
import { RpcModel } from "@colibri/test-tooling/env/rpc";
import { Contract, nativeToScVal, rpc, TransactionBuilder } from "stellar-sdk";

export async function checkTransaction(wasm: Uint8Array): Promise<void> {
  const env = await Env.create({ seed: "rpc-case" });
  const model = new RpcModel(env);
  try {
    const alice = await env.accounts.create({
      name: "alice",
      balanceStroops: 100_000_000n,
    });
    const code = await env.contracts.install(wasm);
    const deployed = await env.contracts.deploy({
      code,
      source: alice.address,
    });
    const source = await model.server.getAccount(alice.address);
    const unsigned = new TransactionBuilder(source, {
      fee: "100",
      networkPassphrase: env.networkPassphrase,
    }).addOperation(
      new Contract(deployed.address).call(
        "put",
        nativeToScVal(42, { type: "u32" }),
      ),
    ).setTimeout(0).build();

    const simulation = await model.server.simulateTransaction(unsigned);
    if (!rpc.Api.isSimulationSuccess(simulation)) {
      throw new Error("The contract did not simulate successfully");
    }
    const transaction = rpc.assembleTransaction(unsigned, simulation).build();
    transaction.sign(alice.keypair);
    const submitted = await model.server.sendTransaction(transaction);
    if (submitted.status !== "PENDING") {
      throw new Error(`Unexpected submission status: ${submitted.status}`);
    }

    const close = await model.close();
    const result = await model.server.getTransaction(submitted.hash);
    if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new Error("The submitted transaction did not succeed");
    }
    console.log(result.returnValue, close.chargedFees, close.fidelity);
  } finally {
    await model.dispose();
  }
}
```

`autoClose` defaults to `false`. A successful submission queues work; the test
must call `model.close()` to apply it. Included supported envelopes settle
account fees and source sequence in the Rust world; `chargedFees: true` records
that model behavior. If a test specifically needs automatic closure after each
accepted submission, opt in with `new RpcModel(env, { autoClose: true })`. After
constructing a model, `env.rpc` returns that same owner and `env.networkConfig`
binds its server. Constructing another model for the world rejects, including
after the lazy Env connection has already been accessed.

The example uses unbounded time bounds (`setTimeout(0)`) for an isolated
fixture. Finite bounds are also accepted under the explicit
[timeout policy](transactions.md#transaction-timeout-policy): bypassed by
default, or checked against local time with `enforceTimeout: true`. Do not copy
the fixture's bounds or seed-derived signer into a production transaction flow.
Methods requiring address authorization additionally need explicit
[authorization signing](authorization.md#verify-or-narrowly-mock-authorization)
before submission.
