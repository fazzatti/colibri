import { StellarTestLedger } from "@colibri/test-tooling/env";
import {
  Account,
  Asset,
  Keypair,
  Operation,
  TransactionBuilder,
} from "stellar-sdk";

using ledger = await StellarTestLedger.create({ sequence: 50, mode: "manual" });
const sender = Keypair.random();
const destination = Keypair.random().publicKey();
ledger.fund(sender.publicKey());
const initial = ledger.fund(destination);
const source = new Account(sender.publicKey(), (50n << 32n).toString());
const payment = new TransactionBuilder(source, {
  fee: "100",
  networkPassphrase: ledger.config.passphrase,
}).addOperation(Operation.payment({
  destination,
  asset: Asset.native(),
  amount: "2.5",
})).setTimeout(0).build();
payment.sign(sender);
const admission = ledger.submit(payment);
if (
  admission.status !== "PENDING" ||
  ledger.receipt(admission.hash) !== undefined ||
  ledger.balance(destination) !== initial
) {
  throw new Error("Expected an unapplied payment in the queue.");
}
ledger.closeLedger();
const receipt = ledger.receipt(admission.hash);
if (
  receipt?.status !== "SUCCESS" ||
  ledger.balance(destination) !== initial + 25_000_000n
) {
  throw new Error("Unexpected payment outcome.");
}
console.log(receipt.status, "in ledger", receipt.ledger);
