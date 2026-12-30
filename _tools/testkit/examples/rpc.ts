import { StellarTestLedger } from "@colibri/test-tooling/env";

using ledger = await StellarTestLedger.create({ history: 8, sequence: 40 });
ledger.advanceLedgers(3);
const first = ledger.rpc("getLedgers", {
  startLedger: 41,
  pagination: { limit: 1 },
});
const request = new Request("http://127.0.0.1/rpc", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 42,
    method: "getLedgers",
    params: { pagination: { cursor: first.cursor, limit: 2 } },
  }),
});
const response = await ledger.handle(request);
const { id, result } = await response.json();
if (
  !response.ok || id !== 42 || first.ledgers[0].sequence !== 41 ||
  result.ledgers[0].sequence !== 42 || result.ledgers[1].sequence !== 43
) {
  throw new Error("The pages disagree about the ledger range.");
}
console.log("Latest ledger", result.latestLedger);
