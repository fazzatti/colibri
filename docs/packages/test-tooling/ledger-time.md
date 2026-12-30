# Advance virtual time

[Stellar Test Ledger](environment.md) ·
[Install Test Tooling](../../getting-started/installation.md#set-up-the-ledger)

Use `advanceTime` to move past a transaction's time bound without applying the
queue. Use `advanceLedgers` when the behavior depends on ledger sequence, such
as [contract state expiry](ledger-storage.md). Both operations are synchronous
after [the Wasm ledger](environment.md#ledger-controls) has loaded.

## Jump an hour and close four ledgers

This example pins the starting timestamp in Unix seconds. It checks the last
closed ledger before and after the jump through [RPC](ledger-rpc.md). Run it in
a TypeScript runtime with explicit resource management or a bundler that
transpiles `using`.

<!-- deno-check -->

```typescript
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
```

The clock reaches 1,700,003,600 after the jump. The last closed header still
describes ledger 40. Four closes at seven seconds per ledger add 28 seconds. The
output is `Closed ledger 44 at 1700003628`. Read the current sequence with
`getLatestLedger`. The `config.sequence` field describes the initial ledger.

## Choose the unit and the clock

| Control                 | Effect                                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `timestamp`             | Starting Unix seconds. Defaults to the current wall time. Pin it for repeatable tests.                                   |
| `sequence`              | First closed ledger. Defaults to 1.                                                                                      |
| `closeSeconds`          | Virtual seconds added per close. Defaults to 5.                                                                          |
| `advanceTime(seconds)`  | Add a nonnegative `bigint` number of seconds. The return value is the new virtual time.                                  |
| `advanceLedgers(count)` | Close an unsigned 32-bit number of ledgers, applying eligible transactions along the way. Returns the new sequence.      |
| `closeLedger()`         | Close once and return the included [receipts](ledger-standalone.md#interpret-the-result), including failed transactions. |

A [server timer](environment.md#server-options) uses real milliseconds. With
`ledgerIntervalMs: 200` and `closeSeconds: 5`, each tick advances the ledger by
five virtual seconds. A slow test runner can delay the next tick. Use explicit
closes for assertions about exact time or inclusion order.

SDK builders can compute time bounds from the host clock. A fixed, historical
ledger needs explicit bounds in the same time frame. Use `setTimeout(0)` only
when the fixture intentionally has no upper time bound. Always use disposable
keys.

The scoped ledger releases its handle automatically. For code without `using`,
call [`free()`](environment.md#save-and-restore-state) in a `finally` block. An
invalid integer raises a [configuration error](environment.md#troubleshooting)
before the change is applied.

[Portable ledger API](https://jsr.io/@colibri/test-tooling/doc/env)
