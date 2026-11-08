import { assertEquals, assertRejects } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Contract, NetworkConfig } from "@colibri/core";
import { Env } from "@colibri/test-tooling/env";
import { RpcModel } from "@colibri/test-tooling/env/rpc";
import { nativeToScVal, scValToNative } from "stellar-sdk";

const { describe, it, observer } = recordColibriTests(import.meta.url);
const fixture = () =>
  Deno.readFile(
    new URL(
      "../../../_internal/env-engine/fixtures/contract.wasm",
      import.meta.url,
    ),
  );

describe("Portable Env through actual Colibri clients", () => {
  it("uploads, deploys and invokes real WASM through the injected SDK server", async () => {
    const env = await Env.create({ seed: "colibri-client" });
    const model = new RpcModel(env, { autoClose: true });
    try {
      const alice = await env.accounts.create({
        name: "alice",
        balanceStroops: 100_0000000n,
      });
      const signer = alice.signer;
      const networkConfig = NetworkConfig.CustomNet(
        model.getNetworkConfiguration(),
      );
      const config = {
        source: signer.publicKey(),
        fee: "100" as const,
        timeout: 0,
        signers: [signer],
      };
      const client = observer.attach(
        new Contract({
          networkConfig,
          rpc: model.server,
          contractConfig: { wasm: await fixture() },
        }),
        { name: "portable-wasm-client" },
      );
      await client.loadSpecFromWasm();
      await client.uploadWasm(config);
      await client.deploy({ config, salt: new Uint8Array(32).fill(1) });
      const receipt = await client.invoke({
        method: "put",
        methodArgs: { value: 7 },
        config,
      });
      assertEquals(scValToNative(receipt.returnValue!), 7);
      assertEquals(await client.read({ method: "get" }), 7);
      const rediscovered = new Contract({
        networkConfig,
        rpc: model.server,
        contractConfig: { contractId: client.getContractId() },
      });
      await rediscovered.loadSpecFromNetwork();
      assertEquals(await rediscovered.read({ method: "get" }), 7);
      assertEquals(rediscovered.getWasmHash(), client.getWasmHash());
      signer.destroy();
    } finally {
      await model.dispose();
    }
  });

  it("signs a distinct account's auth without bypassing stored business roles", async () => {
    const env = await Env.create({ seed: "colibri-auth" });
    const model = new RpcModel(env, { autoClose: true });
    try {
      const source = await env.accounts.create({
        name: "source",
        balanceStroops: 100_0000000n,
      });
      const admin = await env.accounts.create({
        name: "admin",
        balanceStroops: 100_0000000n,
      });
      const deployed = await env.contracts.deploy({
        code: await env.contracts.install(await fixture()),
      });
      const sourceSigner = source.signer;
      const adminSigner = admin.signer;
      const networkConfig = NetworkConfig.CustomNet(
        model.getNetworkConfiguration(),
      );
      const client = new Contract({
        networkConfig,
        rpc: model.server,
        contractConfig: { contractId: deployed.address },
      });
      await client.loadSpecFromNetwork();
      const config = {
        source: sourceSigner.publicKey(),
        fee: "100" as const,
        timeout: 0,
        signers: [sourceSigner, adminSigner],
      };
      await client.invoke({
        method: "init_admin",
        methodArgs: { owner: admin.address },
        config,
      });
      const accepted = await client.invoke({
        method: "admin_put",
        methodArgs: { owner: admin.address, value: 42 },
        config,
      });
      assertEquals(scValToNative(accepted.returnValue!), 42);
      const before = env.storage.digest();
      await assertRejects(() =>
        client.invoke({
          method: "admin_put",
          methodArgs: { owner: source.address, value: 99 },
          config,
        })
      );
      assertEquals(env.storage.digest(), before);
      await assertRejects(() =>
        client.invoke({
          method: "auth_put",
          methodArgs: { owner: admin.address, value: 99 },
          config: { ...config, signers: [sourceSigner] },
        })
      );
      assertEquals(await client.read({ method: "get" }), 42);
      sourceSigner.destroy();
      adminSigner.destroy();
    } finally {
      await model.dispose();
    }
  });

  it("keeps concurrent deterministic worlds isolated and replays a snapshot", async () => {
    const bytes = await fixture();
    const [left, right] = await Promise.all([
      Env.create({ seed: "parallel" }),
      Env.create({ seed: "parallel" }),
    ]);
    try {
      const [leftCode, rightCode] = await Promise.all([
        left.contracts.install(bytes),
        right.contracts.install(bytes),
      ]);
      const [a, b] = await Promise.all([
        left.contracts.deploy({ code: leftCode }),
        right.contracts.deploy({ code: rightCode }),
      ]);
      assertEquals(a.address, b.address);
      const snapshot = await left.snapshots.capture();
      await left.contracts.invoke({
        contract: a.address,
        method: "put",
        args: [nativeToScVal(55, { type: "u32" })],
      });
      assertEquals(
        (await right.contracts.invoke({ contract: b.address, method: "get" }))
          .value,
        0,
      );
      const first = await left.contracts.invoke({
        contract: a.address,
        method: "random",
      });
      await left.snapshots.restore(snapshot);
      assertEquals(
        (await left.contracts.invoke({ contract: a.address, method: "get" }))
          .value,
        0,
      );
      await left.snapshots.restore(snapshot);
      await left.contracts.invoke({
        contract: a.address,
        method: "put",
        args: [nativeToScVal(55, { type: "u32" })],
      });
      assertEquals(
        (await left.contracts.invoke({ contract: a.address, method: "random" }))
          .value,
        first.value,
      );
    } finally {
      await Promise.all([left.dispose(), right.dispose()]);
    }
  });
});
