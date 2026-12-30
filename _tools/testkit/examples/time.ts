import { StellarTestLedger } from "@colibri/test-tooling/env";

using ledger = await StellarTestLedger.create({
  sequence: 40,
  timestamp: 1_700_000_000,
  closeSeconds: 7,
});
const before = ledger.rpc("getLatestLedger");
const advanced = ledger.advanceTime(3600n);
const afterJump = ledger.rpc("getLatestLedger");
if (advanced !== 1_700_003_600n || afterJump.id !== before.id) {
  throw new Error("A time jump should leave the last closed ledger unchanged.");
}
ledger.advanceLedgers(4);
const tip = ledger.rpc("getLatestLedger");
if (tip.sequence !== 44 || tip.closeTime !== "1700003628") {
  throw new Error("Expected four seven-second closes after the jump.");
}
console.log("Closed ledger", tip.sequence, "at", tip.closeTime);
