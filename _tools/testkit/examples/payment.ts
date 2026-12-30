import {
  createClassicTransactionPipeline,
  initializeWithFriendbot,
  LocalSigner,
} from "@colibri/core";
import { startStellarTestLedger } from "@colibri/test-tooling/env/server";
import { Asset, Operation } from "stellar-sdk";

const local = await startStellarTestLedger({ preset: "testnet" });
try {
  const { ledger, networkConfig } = local;
  const sender = LocalSigner.generateRandom();
  const destination = LocalSigner.generateRandom().publicKey();
  await initializeWithFriendbot(
    networkConfig.friendbotUrl,
    sender.publicKey(),
    networkConfig,
  );
  const before = ledger.fund(destination);
  const pay = createClassicTransactionPipeline({ networkConfig });
  const result = await pay({
    operations: [Operation.payment({
      destination,
      asset: Asset.native(),
      amount: "3.25",
    })],
    config: {
      source: sender.publicKey(),
      signers: [sender],
      fee: "100",
      timeout: 60,
    },
  });
  if (
    ledger.receipt(result.hash)?.status !== "SUCCESS" ||
    ledger.balance(destination) !== before + 32_500_000n
  ) {
    throw new Error("The payment did not settle in the local ledger.");
  }
  console.log("Paid 3.25 XLM in ledger", result.ledger);
} finally {
  await local.close();
}
