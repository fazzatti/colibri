import { StellarTestLedger } from "@colibri/test-tooling/env";

using template = await StellarTestLedger.create({ preset: "mainnet" });
using ledger = await StellarTestLedger.create({
  preset: "testnet",
  passphrase: "Local fee experiments",
});
template.setFees({ instructions: 83 });
const request = ledger.settingsRequest();
const data = template.rpc("getLedgerEntries", request);
ledger.loadSettings(data);
if (
  ledger.fees.instructions !== 83 ||
  ledger.config.passphrase !== "Local fee experiments"
) {
  throw new Error(
    "Expected copied cost settings and the original signing domain.",
  );
}
using expensive = ledger.fork();
expensive.setBaseFee(300);
expensive.setFees({ writeKib: ledger.fees.writeKib * 2 });
console.log("Inclusion floor", ledger.fees.base, "fork", expensive.fees.base);
console.log(
  "Write cost per KiB",
  ledger.fees.writeKib,
  "fork",
  expensive.fees.writeKib,
);
