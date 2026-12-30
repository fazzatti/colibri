// Run in a browser against the Wasm from the installed package. Exercise a
// caller-managed streaming compile as well as the SDK's own asset loader.
import { StellarTestLedger } from "@colibri/test-tooling/env";

const wasm = await WebAssembly.compileStreaming(fetch("/custom.wasm"));
using ledger = await StellarTestLedger.create({ wasm, sequence: 55 });
using copy = await StellarTestLedger.restore(ledger.snapshot(), { wasm });
copy.advanceLedgers(1);
if (
  copy.rpc("getLatestLedger").sequence !== 56 ||
  ledger.rpc("getLatestLedger").sequence !== 55
) {
  throw new Error("Browser ledgers unexpectedly shared state.");
}
