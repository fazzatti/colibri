import { assertEquals, assertRejects } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Contract, NetworkConfig } from "@colibri/core";
import { Env } from "@colibri/test-tooling/env";
import { RpcModel } from "@colibri/test-tooling/env/rpc";
import { serveRpc } from "@colibri/test-tooling/env/rpc/node";
import { rpc, scValToNative } from "stellar-sdk";

const { describe, it, observer } = recordColibriTests(import.meta.url);

describe("Portable Env through real loopback HTTP", () => {
  it("runs an unmodified Colibri network client and cleans up its local server", async () => {
    const env = await Env.create({ seed: "http-consumer" });
    const model = new RpcModel(env, { autoClose: true });
    const http = await serveRpc(model, { port: 0 });
    try {
      const fixture = await Deno.readFile(
        new URL(
          "../../../_internal/env-engine/fixtures/contract.wasm",
          import.meta.url,
        ),
      );
      const alice = await env.accounts.create({
        name: "source",
        balanceStroops: 100_0000000n,
      });
      const signer = alice.signer;
      const networkConfig = NetworkConfig.CustomNet(
        model.getNetworkConfiguration(http.url),
      );
      // Omit rpc injection: Contract builds the unchanged Stellar SDK HTTP client.
      const client = observer.attach(
        new Contract({ networkConfig, contractConfig: { wasm: fixture } }),
        { name: "loopback-client" },
      );
      const config = {
        source: signer.publicKey(),
        fee: "100" as const,
        timeout: 0,
        signers: [signer],
      };
      await client.loadSpecFromWasm();
      await client.uploadWasm(config);
      await client.deploy({ config, salt: new Uint8Array(32).fill(2) });
      const receipt = await client.invoke({
        method: "put",
        methodArgs: { value: 123 },
        config,
      });
      assertEquals(scValToNative(receipt.returnValue!), 123);
      assertEquals(await client.read({ method: "get" }), 123);
      const sdk = new rpc.Server(http.url, { allowHttp: true });
      assertEquals((await sdk.getTransaction(receipt.hash)).status, "SUCCESS");
      const events = await sdk.getEvents({
        startLedger: receipt.ledger,
        filters: [{ type: "contract", contractIds: [client.getContractId()] }],
      });
      assertEquals(events.events.length, 1);
      assertEquals(scValToNative(events.events[0].value), 123);
      const request = await fetch(http.url, { method: "OPTIONS" });
      assertEquals(request.status, 204);
      await request.body?.cancel();
      signer.destroy();
    } finally {
      await http.close();
      await model.dispose();
    }
    await assertRejects(() => fetch(http.url));
  });
});
