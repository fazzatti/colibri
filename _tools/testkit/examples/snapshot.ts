import { StellarTestLedger } from "@colibri/test-tooling/env";
import {
  Account,
  Asset,
  Keypair,
  Operation,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = await mkdtemp(join(tmpdir(), "colibri-"));
const env = await StellarTestLedger.create({
  preset: "mainnet",
  mode: "manual",
  timestamp: 1_700_000_000,
  sequence: 50,
  surge: { classicOperations: 1 },
});
try {
  const destination = Keypair.random().publicKey();
  const before = env.fund(destination);
  for (const fee of ["200", "500"]) {
    const payer = Keypair.random();
    env.fund(payer.publicKey());
    const account = new Account(payer.publicKey(), (50n << 32n).toString());
    const payment = new TransactionBuilder(account, {
      fee,
      networkPassphrase: env.config.passphrase,
    }).addOperation(
      Operation.payment({ asset: Asset.native(), destination, amount: "1" }),
    )
      .setTimeout(0).build();
    payment.sign(payer);
    if (env.submit(payment.toXDR()).status !== "PENDING") {
      throw new Error("Bid rejected");
    }
  }
  const path = join(dir, "pending.json");
  await writeFile(path, env.snapshot(), { flag: "wx", mode: 0o600 });
  const saved = await StellarTestLedger.restore(await readFile(path, "utf8"));
  const later = saved.fork();
  try {
    const [winner] = saved.closeLedger();
    const price =
      xdr.TransactionResult.fromXdr(winner.resultXdr, "base64").feeCharged;
    if (
      winner.status !== "SUCCESS" || price !== 500n ||
      saved.pending.length !== 1
    ) {
      throw new Error("Unexpected clearing price or queue");
    }
    const [next] = saved.closeLedger();
    const nextPrice =
      xdr.TransactionResult.fromXdr(next.resultXdr, "base64").feeCharged;
    if (
      next.status !== "SUCCESS" || nextPrice !== 100n ||
      saved.balance(destination) !== before + 20_000_000n
    ) {
      throw new Error("The deferred payment did not settle at the base fee");
    }
    later.advanceTime(60n);
    later.setFees({ base: 150 });
    later.closeLedger();
    const [deferred] = later.closeLedger();
    if (
      xdr.TransactionResult.fromXdr(deferred.resultXdr, "base64").feeCharged !==
        150n ||
      env.pending.length !== 2 || env.balance(destination) !== before ||
      saved.fees.base !== 100
    ) throw new Error("Unexpected fee or state shared across forks");
    console.log(
      "Cleared at 500 stroops. The deferred bid paid 100 in the saved ledger and 150 in the fork.",
    );
  } finally {
    later.free();
    saved.free();
  }
} finally {
  env.free();
  await rm(dir, { recursive: true });
}
