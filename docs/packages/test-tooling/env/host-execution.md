# Install, deploy and invoke a contract

[Env overview](../env.md) ·
[Env API](https://jsr.io/@colibri/test-tooling/doc/env).

Use the direct host API when envelope construction, submission and fee
settlement are outside the assertion. This complete test helper accepts **your
compiled contract bytes**. Its example contract exports `put(value: u32) -> u32`
and `get() -> u32`, and does not require authorization for those methods. Change
the method names and XDR argument types to match your contract's ABI. Compile
the contract for a protocol supported by the
[selected engine](../../test-ledger-engines.md#choose-a-profile).

<!-- deno-check -->

```ts
import { Env } from "@colibri/test-tooling/env";
import { nativeToScVal } from "stellar-sdk";

export async function checkStorage(wasm: Uint8Array): Promise<void> {
  const env = await Env.create({ seed: "storage-case" });
  try {
    const alice = await env.accounts.create({
      name: "alice",
      balanceStroops: 100_000_000n,
    });
    const code = await env.contracts.install(wasm);
    const contract = await env.contracts.deploy({
      code,
      source: alice.address,
    });
    await env.contracts.invoke({
      contract: contract.address,
      method: "put",
      source: alice.address,
      args: [nativeToScVal(42, { type: "u32" })],
    });
    const result = await env.contracts.invoke({
      contract: contract.address,
      method: "get",
    });
    if (result.value !== 42) throw new Error("Unexpected contract result");
    console.log(result.events, result.instructions, result.memory);
  } finally {
    await env.dispose();
  }
}
```

Load the bytes using your runner's filesystem or asset loader, then call
`checkStorage(bytes)`. Only that loading step needs filesystem or HTTP access;
the environment itself does not contact an external ledger. Bytes passed to
`install` are **guest contract Wasm**, distinct from the host engine that
executes them.

The [account guide](accounts.md#register-a-public-account) explains fixture
funding, deterministic identities and explicit signers.

An invocation returns decoded `value`, exact raw `valueXdr`, authorization,
contract events, diagnostics, resource measurements, storage effects and a rent
calculation. Direct calls have `settlement: { kind: "none" }`; they do not debit
an implicit payer. The host owns contract execution and rollback. An
unsuccessful invocation does not commit its storage changes. A simulation
returns the host's predicted result and authorization requirements without
committing the simulated writes. See the
[resource and fee boundary](fidelity.md#resources-and-fees) before treating a
measurement as a network fee estimate.
