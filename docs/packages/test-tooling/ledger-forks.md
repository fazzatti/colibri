# Fork a ledger and connect a client

[Stellar Test Ledger](environment.md) ·
[Install Test Tooling](../../getting-started/installation.md#set-up-the-ledger)

A fork starts with the current accounts, contract state, archived entries,
pending transactions, settings and retained history. Use it to try a different
[base fee](ledger-settings.md) or advance [time](ledger-time.md) while the
original stays available. A fork copies ledger state. It has no listener, timer
or connection to a public network.

## Give a fork its own RPC endpoint

Run this example in Node or Deno with loopback access. Here the transaction
client is the Stellar SDK's `rpc.Server`. A Colibri
[pipeline](../../core/pipelines/classic-transaction.md) accepts the same
[`networkConfig`](../../core/network.md#custom-configuration). Use a disposable
account for the funded fixture.

<!-- deno-check -->

```typescript
import {
  startStellarTestLedger,
  StellarTestLedger,
} from "@colibri/test-tooling";
import { Keypair, rpc } from "npm:@stellar/stellar-sdk@^17.2.1";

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
```

The SDK sees the funded account and the header of ledger 3 with a base fee of
300 stroops. The original remains at ledger 1 with a fee of 100. The inner
`await using` closes the HTTP listener before either ledger is released. For
manual cleanup, await [`close()`](environment.md#server-options) on each
listener and then call `free()` on each caller-owned ledger. Closing the parent
leaves existing forks usable.

## Reopen the same state later

Use [`snapshot()`](environment.md#save-and-restore-state) when a separate test,
process or machine needs the checkpoint. The
[file example](environment.md#save-a-queue-and-compare-clearing-prices) saves a
pending queue, reopens it, then compares independent clearing prices.

A local [server](environment.md#server-options) accepts a fresh configuration,
`{ ledger: branch }` or `{ snapshot: json }`. Supplying overlapping sources
raises [`TTO_ENV_001`](environment.md#troubleshooting). A snapshot starts a
private copy. Serving a caller-owned ledger exposes further direct changes to
that exact ledger while the listener is running. Avoid multiple timers on the
same handle.

[Server API](https://jsr.io/@colibri/test-tooling/doc/env/server)
