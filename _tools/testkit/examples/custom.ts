import { readFile } from "node:fs/promises";
import { argv } from "node:process";
import { StellarTestLedger } from "@colibri/test-tooling/env";
import { startStellarTestLedger } from "@colibri/test-tooling/env/server";

// Pass the path to your wasm-bindgen output. Running the example with no
// argument exercises the same API with the installed package's Wasm file.
const path = argv[2] ?? new URL(
  "./generated/stellar-test-ledger.wasm",
  import.meta.resolve("@colibri/test-tooling/env"),
);
const bytes = await readFile(path);
using original = await StellarTestLedger.create({ wasm: bytes, sequence: 20 });
original.advanceLedgers(3);
const snapshot = original.snapshot();

// Compile once to reuse the code across independent ledger instances.
const wasm = await WebAssembly.compile(new Uint8Array(bytes));
using copy = await StellarTestLedger.restore(snapshot, { wasm });
await using server = await startStellarTestLedger({ snapshot, wasm });
copy.advanceLedgers(1);
const response = await fetch(server.networkConfig.rpcUrl, {
  method: "POST",
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLatestLedger" }),
});
const { result } = await response.json();
if (result.sequence !== 23 || copy.rpc("getLatestLedger").sequence !== 24) {
  throw new Error("Restoring a snapshot must isolate each ledger.");
}
console.log("RPC ledger", result.sequence, copy.rpc("getVersionInfo"));
