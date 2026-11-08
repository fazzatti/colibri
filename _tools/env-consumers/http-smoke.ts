/** Installed Node/Deno consumer for the optional loopback HTTP facade. */
import { Contract, NetworkConfig } from "@colibri/core";
import { createClassicTransactionPipeline } from "@colibri/core/classic-transaction";
import { Env } from "@colibri/test-tooling/env";
import { RpcModel } from "@colibri/test-tooling/env/rpc";
import { serveRpc } from "@colibri/test-tooling/env/rpc/node";
import { Keypair, Operation, rpc, scValToNative } from "stellar-sdk";

/** Exercise unchanged clients across an actual ephemeral TCP listener. */
export async function runHttpConsumer(guestWasm: Uint8Array) {
  const env = await Env.create({ seed: "installed-http-consumer" });
  const model = new RpcModel(env, { autoClose: true });
  const listener = await serveRpc(model, { port: 0 });
  let receipt;
  try {
    const source = await env.accounts.create({
      name: "source",
      balanceStroops: 100_0000000n,
    });
    const signer = source.signer;
    try {
      const networkConfig = NetworkConfig.CustomNet(
        model.getNetworkConfiguration(listener.url),
      );
      const config = {
        source: signer.publicKey(),
        fee: "100" as const,
        timeout: 0,
        signers: [signer],
      };
      const client = new Contract({
        networkConfig,
        contractConfig: { wasm: guestWasm },
      });
      await client.loadSpecFromWasm();
      await client.uploadWasm(config);
      await client.deploy({ config, salt: new Uint8Array(32).fill(3) });
      const result = await client.invoke({
        method: "put",
        methodArgs: { value: 321 },
        config,
      });
      if (
        scValToNative(result.returnValue!) !== 321 ||
        await client.read({ method: "get" }) !== 321
      ) throw new Error("HTTP_CONSUMER_CONTRACT_RESULT");
      const sdk = new rpc.Server(listener.url, { allowHttp: true });
      if ((await sdk.getTransaction(result.hash)).status !== "SUCCESS") {
        throw new Error("HTTP_CONSUMER_TRANSACTION_STATUS");
      }
      const events = await sdk.getEvents({
        startLedger: result.ledger,
        filters: [{ type: "contract", contractIds: [client.getContractId()] }],
      });
      if (
        events.events.length !== 1 ||
        scValToNative(events.events[0].value) !== 321
      ) throw new Error("HTTP_CONSUMER_EVENT_RESULT");
      const latest = await sdk.getLatestLedger();
      const destination = Keypair.fromRawEd25519Seed(
        new Uint8Array(32).fill(227),
      );
      const creation = await createClassicTransactionPipeline({
        networkConfig,
      })({
        operations: [
          Operation.createAccount({
            destination: destination.publicKey(),
            startingBalance: "1",
          }),
        ],
        config: { ...config, fee: "1000" },
      });
      if (
        creation.feeCharged !== 100n ||
        (await sdk.getAccount(destination.publicKey())).sequenceNumber() !==
          String(BigInt(latest.sequence + 1) << 32n)
      ) {
        throw new Error("HTTP_CLASSIC_CREATION_RESULT");
      }
      receipt = {
        protocol: env.profile.protocol,
        engineSha256: env.profile.sha256,
        contractId: client.getContractId(),
        transactionHash: result.hash,
        checks: [
          "Colibri creates the unmodified SDK HTTP transport",
          "Actual WASM upload, deployment, invoke and read over loopback HTTP",
          "Native SDK queries successful transaction and emitted event",
          "Unmodified Colibri Classic creation transfers funding, charges inclusion and exposes ledger-derived sequence over HTTP",
          "Listener closes and rejects subsequent connections",
        ],
      };
    } finally {
      signer.destroy();
    }
  } finally {
    await listener.close();
    await model.dispose();
  }
  let closed = false;
  try {
    await fetch(listener.url);
  } catch {
    closed = true;
  }
  if (!closed) throw new Error("HTTP_CONSUMER_LISTENER_NOT_CLOSED");
  return receipt;
}
