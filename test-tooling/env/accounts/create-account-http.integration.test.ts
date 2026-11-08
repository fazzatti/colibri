import { assert, assertEquals, assertRejects } from "@std/assert";
import { Keypair, Operation, rpc, TransactionBuilder } from "stellar-sdk";
import { NetworkConfig } from "@colibri/core/network";
import { createClassicTransactionPipeline } from "@colibri/core/classic-transaction";
import { serveRpc } from "@colibri/test-tooling/env/rpc/node";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  createAccountEnv,
  nativeAccount,
} from "colibri-internal/tests/env/account-world.ts";

const { describe, it } = recordColibriTests(import.meta.url);

describe("account creation through the optional real loopback HTTP facade", () => {
  it("C25 uses unchanged Colibri and SDK HTTP clients, subsequent account signing and strict rejection, then closes its listener", async () => {
    const env = await createAccountEnv("HTTP account creation");
    const listener = await serveRpc(env.rpc, {
      hostname: "127.0.0.1",
      port: 0,
    });
    try {
      const source = await env.accounts.create({
        balanceStroops: 1_000_000_000n,
      });
      const child = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(223));
      const destination = Keypair.fromRawEd25519Seed(
        new Uint8Array(32).fill(224),
      );
      const networkConfig = NetworkConfig.CustomNet(
        env.rpc.getNetworkConfiguration(listener.url),
      );
      const send = createClassicTransactionPipeline({ networkConfig });
      const result = await send({
        operations: [
          Operation.createAccount({
            destination: child.publicKey(),
            startingBalance: "3",
          }),
        ],
        config: {
          source: source.address,
          fee: "100",
          timeout: 0,
          signers: [source.signer],
        },
      });
      assertEquals(result.feeCharged, 100n);
      assertEquals(result.operations[0].result.type, "createAccountSuccess");
      const server = new rpc.Server(listener.url, { allowHttp: true });
      assertEquals(
        (await server.getAccount(child.publicKey())).sequenceNumber(),
        String(101n << 32n),
      );
      const transaction = new TransactionBuilder(
        await server.getAccount(child.publicKey()),
        { fee: "100", networkPassphrase: env.networkPassphrase },
      )
        .addOperation(
          Operation.createAccount({
            destination: destination.publicKey(),
            startingBalance: "1",
          }),
        ).setTimeout(0).build();
      transaction.sign(child);
      const sent = await server.sendTransaction(transaction);
      assertEquals(sent.status, "PENDING");
      const receipt = await server.getTransaction(sent.hash);
      assert(receipt.status === "SUCCESS");
      assertEquals(receipt.resultXdr.feeCharged, 100n);
      assertEquals(
        (await nativeAccount(env, child.publicKey())).balance,
        19_999_900n,
      );
      assertEquals(
        (await nativeAccount(env, destination.publicKey())).seqNum,
        102n << 32n,
      );
      const before = await env.snapshots.capture();
      const unsigned = new TransactionBuilder(
        await server.getAccount(source.address),
        { fee: "100", networkPassphrase: env.networkPassphrase },
      )
        .addOperation(
          Operation.createAccount({
            destination: Keypair.fromRawEd25519Seed(
              new Uint8Array(32).fill(225),
            ).publicKey(),
            startingBalance: "1",
          }),
        ).setTimeout(0).build();
      const rejected = await server.sendTransaction(unsigned);
      assertEquals(rejected.status, "ERROR");
      assertEquals(rejected.errorResult?.result.type, "txBadAuth");
      assertEquals(await env.snapshots.capture(), before);
      const cors = await fetch(listener.url, {
        method: "OPTIONS",
        headers: { origin: "http://example.invalid" },
      });
      assertEquals(cors.status, 204);
      assertEquals(cors.headers.get("access-control-allow-origin"), "*");
    } finally {
      await listener.close();
      await env.dispose();
    }
    await assertRejects(() => fetch(listener.url));
  });
});
