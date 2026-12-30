import {
  Asset,
  Keypair,
  Operation,
  rpc,
  TransactionBuilder,
} from "stellar-sdk";
import {
  type RunningStellarTestLedger,
  startStellarTestLedger,
} from "@colibri/test-tooling/env/server";

/** Populate the live endpoint independently from the historical recordings. */
async function seedPayment(live: RunningStellarTestLedger) {
  const writer = Keypair.random(), reader = Keypair.random();
  for (const k of [writer, reader]) live.ledger.fund(k.publicKey());
  const liveRpc = new rpc.Server(live.networkConfig.rpcUrl, {
    allowHttp: true,
  });
  const payment = new TransactionBuilder(
    await liveRpc.getAccount(writer.publicKey()),
    { fee: "100", networkPassphrase: live.networkConfig.networkPassphrase },
  ).addOperation(
    Operation.payment({
      asset: Asset.native(),
      destination: reader.publicKey(),
      amount: "5",
    }),
  ).setTimeout(0).build();
  payment.sign(writer);
  if (live.ledger.execute(payment.toXDR()).status !== "SUCCESS") {
    throw Error("Could not seed the latest local ledger");
  }
}

/** Use a fresh ledger per existing suite. The live Testnet already has a native asset contract. */
export async function startClientNetwork(
  preset: "quickstart" | "testnet" | "mainnet",
  ledgerIntervalMs?: number,
) {
  const local = await startStellarTestLedger({
    preset,
    ledgerIntervalMs,
    sequence: preset === "mainnet" ? 61_000_000 : 100,
    closeSeconds: 1,
    timestamp: Math.floor(Date.now() / 1000) - (preset === "mainnet" ? 0 : 60),
  });
  try {
    local.ledger.advanceLedgers(4);
    if (preset === "mainnet") await seedPayment(local);
    if (preset === "testnet") {
      const payer = Keypair.random();
      local.ledger.fund(payer.publicKey());
      const { rpcUrl, networkPassphrase, allowHttp } = local.networkConfig;
      const client = new rpc.Server(rpcUrl, { allowHttp });
      const tx = new TransactionBuilder(
        await client.getAccount(payer.publicKey()),
        { fee: "10000", networkPassphrase },
      )
        .addOperation(
          Operation.createStellarAssetContract({ asset: Asset.native() }),
        ).setTimeout(0).build();
      const prepared = await client.prepareTransaction(tx);
      prepared.sign(payer);
      if (local.ledger.execute(prepared.toXDR()).status !== "SUCCESS") {
        throw new Error("Native SAC setup failed");
      }
    }
    return local;
  } catch (error) {
    await local.close();
    throw error;
  }
}
