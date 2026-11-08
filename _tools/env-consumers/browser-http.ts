/** Real browser HTTP consumer using only portable client imports. */
import { Contract, LocalSigner, NetworkConfig } from "@colibri/core";
import { createClassicTransactionPipeline } from "@colibri/core/classic-transaction";
import { Keypair, Operation, rpc, scValToNative } from "stellar-sdk";

/** Disposable isolated account supplied by the local test harness. */
export interface BrowserHttpFixture {
  rpcUrl: string;
  networkPassphrase: string;
  sourceSeed: number[];
}

/** Exercise SDK headers and complete Colibri calls across the browser CORS boundary. */
export async function runBrowserHttpConsumer(
  guestWasm: Uint8Array,
  fixture: BrowserHttpFixture,
) {
  const server = new rpc.Server(fixture.rpcUrl, { allowHttp: true });
  if ((await server.getHealth()).status !== "healthy") {
    throw new Error("BROWSER_HTTP_HEALTH");
  }
  const signer = LocalSigner.fromKeypair(
    Keypair.fromRawEd25519Seed(new Uint8Array(fixture.sourceSeed)),
  );
  try {
    const client = new Contract({
      networkConfig: NetworkConfig.CustomNet({
        rpcUrl: fixture.rpcUrl,
        networkPassphrase: fixture.networkPassphrase,
        allowHttp: true,
      }),
      contractConfig: { wasm: guestWasm },
    });
    const config = {
      source: signer.publicKey(),
      fee: "100" as const,
      timeout: 0,
      signers: [signer],
    };
    await client.loadSpecFromWasm();
    await client.uploadWasm(config);
    await client.deploy({ config, salt: new Uint8Array(32).fill(29) });
    const result = await client.invoke({
      method: "put",
      methodArgs: { value: 1234 },
      config,
    });
    if (
      scValToNative(result.returnValue!) !== 1234 ||
      await client.read({ method: "get" }) !== 1234 ||
      (await server.getTransaction(result.hash)).status !== "SUCCESS"
    ) throw new Error("BROWSER_HTTP_CONTRACT_RESULT");
    const events = await server.getEvents({
      startLedger: result.ledger,
      filters: [{ type: "contract", contractIds: [client.getContractId()] }],
    });
    if (
      events.events.length !== 1 ||
      scValToNative(events.events[0].value) !== 1234
    ) throw new Error("BROWSER_HTTP_EVENT_RESULT");
    const latest = await server.getLatestLedger();
    const destination = Keypair.fromRawEd25519Seed(
      new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode("Classic creation:" + signer.publicKey()),
        ),
      ),
    );
    const creation = await createClassicTransactionPipeline({
      networkConfig: NetworkConfig.CustomNet({
        rpcUrl: fixture.rpcUrl,
        networkPassphrase: fixture.networkPassphrase,
        allowHttp: true,
      }),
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
      (await server.getAccount(destination.publicKey())).sequenceNumber() !==
        String(BigInt(latest.sequence + 1) << 32n)
    ) {
      throw new Error("BROWSER_HTTP_CLASSIC_CREATION_RESULT");
    }
    return {
      contractId: client.getContractId(),
      transactionHash: result.hash,
      checks: [
        "Native SDK cross-origin headers pass real browser preflight",
        "Colibri uploads, deploys, invokes and reads actual WASM over HTTP",
        "Native SDK decodes transaction status and host events over HTTP",
        "Classic creation and canonical starting sequence through cross-origin Colibri/SDK HTTP",
      ],
    };
  } finally {
    signer.destroy();
  }
}
