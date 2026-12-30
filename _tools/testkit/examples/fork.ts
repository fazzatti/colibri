import {
  startStellarTestLedger,
  StellarTestLedger,
} from "@colibri/test-tooling";
import { Keypair, rpc } from "stellar-sdk";

const account = Keypair.random().publicKey();
using base = await StellarTestLedger.create({ preset: "testnet" });
const opening = base.fund(account);
using branch = base.fork();
branch.setBaseFee(300);
branch.advanceLedgers(2);
{
  await using running = await startStellarTestLedger({ ledger: branch });
  const { networkConfig } = running;
  const client = new rpc.Server(networkConfig.rpcUrl, {
    allowHttp: networkConfig.allowHttp,
  });
  const latest = await client.getLatestLedger();
  if (
    latest.sequence !== 3 || latest.headerXdr.baseFee !== 300 ||
    (await client.getAccount(account)).accountId() !== account
  ) {
    throw new Error("RPC did not see the prepared fork.");
  }
}
if (
  base.rpc("getLatestLedger").sequence !== 1 || base.fees.base !== 100 ||
  branch.balance(account) !== opening
) {
  throw new Error("Listener shutdown changed the caller-owned ledgers.");
}
console.log("Original fee", base.fees.base, "fork fee", branch.fees.base);
