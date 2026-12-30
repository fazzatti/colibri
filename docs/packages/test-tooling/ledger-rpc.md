# Test RPC clients and pagination

[Stellar Test Ledger](environment.md) ·
[Install Test Tooling](../../getting-started/installation.md#set-up-the-ledger)

Use `ledger.rpc(method, params)` for raw JSON results. Use
`ledger.handle(request)` for Fetch API requests and responses without a
listener. To exercise an SDK's HTTP transport and XDR decoding,
[start a loopback server](environment.md#server-options) and pass its
[network configuration](../../core/network.md#custom-configuration) to the
client. All three paths can use the same state.

## Continue a page through a different interface

The first page uses a typed method on the [direct ledger](ledger-standalone.md).
The next page sends the returned cursor in a Fetch request. The URL identifies
the path for `handle`. No request leaves the process.

<!-- deno-check -->

```typescript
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
```

The first page contains ledger 41. The Fetch response contains ledgers 42 and 43
with the same JSON-RPC ID as the request. Pass the cursor back unchanged instead
of computing one from the final sequence. An expired range can cause an
[RPC error](environment.md#troubleshooting). Recheck `getHealth` for the oldest
available ledger. `history` defaults to 1,024 closed ledgers. It also limits
[receipt](ledger-standalone.md#interpret-the-result) lookups and events.

## Supported methods

| Methods                                                | What to assert                                                                                                                                           |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getHealth`, `getNetwork`, `getVersionInfo`            | Retained range, passphrase, protocol and local runtime identity. The version describes the simulator.                                                    |
| `getLatestLedger`, `getLedgers`                        | Sequence, close time, header and close metadata. [A clock jump](ledger-time.md) becomes visible after a close.                                           |
| `getLedgerEntries`                                     | Live keys with entry data, modification sequence and optional TTL. [Archived entries](ledger-storage.md) are omitted.                                    |
| `simulateTransaction`                                  | Soroban preflight, authorizations, resource estimate and proposed state changes.                                                                         |
| `sendTransaction`, `getTransaction`, `getTransactions` | Admission, final results and paged history. An unknown or pending hash returns `NOT_FOUND`.                                                              |
| `getEvents`                                            | Filtered events, their topics, XDR values and cursor. See [RPC Streamer](../rpc-streamer.md).                                                            |
| `getFeeStats`                                          | Classic and Soroban inclusion fee samples. Inspect [the charged fee](environment.md#save-a-queue-and-compare-clearing-prices) in the transaction result. |

The
[typed method map](https://jsr.io/@colibri/test-tooling/doc/env/~/LedgerRpcResponses)
describes raw JSON. The SDK's `rpc.Server` decodes objects and can omit raw
fields. Use a compatible
[SDK version](../../getting-started/compatibility.md#test-tooling-30-migration)
when comparing with [Docker Quickstart](quick-start.md).

## Failures and retries

Call `failNext()` to lose a request before processing. `failNext(true)` loses
the response after processing. In the second case the transaction may already be
included. Query its hash before retrying. If you resend, reuse the original
signed envelope to test duplicate detection. A failed admission and an included
transaction whose execution failed have
[different observable results](ledger-standalone.md#interpret-the-result).

The [server](environment.md#server-options) serves JSON-RPC over `POST /rpc` and
[Friendbot](../../core/tools/friendbot.md) at `/friendbot`. The maximum request
body is 16 MiB. Oversized requests return HTTP 413. Keep the listener bound to
loopback and close it after the test. For browsers call the direct
[portable API](https://jsr.io/@colibri/test-tooling/doc/env) and let your
bundler handle `using`, or explicitly call `free()`.
