# Test a Stellar client in memory

[Testing tools](../test-tooling.md)

Start a fresh Protocol 30 ledger in the same process as your client. Soroban
contracts execute in the Rust host bundled as Wasm. Classic operations, ledger
closes, queueing, fees, entry expiry and RPC use the local ledger model. You can
submit a transaction through a Colibri pipeline and inspect its effects
directly. [Docker Quickstart](quick-start.md) remains available for comparison
with Stellar Core, Horizon or a specific container image.

[Install Test Tooling](../../getting-started/installation.md#set-up-the-ledger)
and choose the interface the test needs. If you used `new StellarTestLedger()`
for Docker,
[migrate to `new Quickstart()`](../../getting-started/compatibility.md#test-tooling-30-migration).

| Import                                                                                    | When to use it                                                                                              |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| [`@colibri/test-tooling/env`](https://jsr.io/@colibri/test-tooling/doc/env)               | A [standalone ledger](ledger-standalone.md) or a browser bundle. No listener or Docker daemon.              |
| [`@colibri/test-tooling/env/server`](https://jsr.io/@colibri/test-tooling/doc/env/server) | Node or Deno clients expecting a local [network configuration](../../core/network.md#custom-configuration). |
| [`@colibri/test-tooling`](https://jsr.io/@colibri/test-tooling/doc)                       | Both ledger APIs plus the [Docker harness](quick-start.md) in a server-side test.                           |

The SDK ships
[stellar-test-ledger.wasm](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/generated/stellar-test-ledger.wasm),
generated from
[Colibri Rust](https://github.com/fazzatti/colibri-rust/tree/v1.1.0/stellar-colibri-testkit)
using the published
[stellar-colibri-testkit 1.1.0](https://crates.io/crates/stellar-colibri-testkit/1.1.0)
with its `env` feature. The first `create` or `restore` loads the file
asynchronously. Subsequent ledgers share the compiled module and keep
independent state. No local Rust toolchain is needed. See
[how the runtime locates the file](ledger-wasm.md#locate-and-verify-the-packaged-file)
when bundling a browser test.

**Use disposable keys only.** The optional Wasm contains a dependency affected
by [RUSTSEC-2026-0387](https://rustsec.org/advisories/RUSTSEC-2026-0387.html).
Keep production secrets and sensitive data out of test fixtures and snapshots.

## Choose a workflow

- [Submit a transaction directly](ledger-standalone.md) to build and sign a
  classic payment without a listener.
- [Build and load a custom ledger Wasm](ledger-wasm.md) to select a compatible
  engine for a test.
- [Test RPC and pagination](ledger-rpc.md) to follow a cursor and test a lost
  response.
- [Advance virtual time](ledger-time.md) to move the clock or close a fixed
  number of ledgers.
- [Fork a ledger](ledger-forks.md) to give a branch its own RPC endpoint.
- [Set fees and limits](ledger-settings.md) to load network cost settings and
  exercise surge pricing.
- [Archive and restore state](ledger-storage.md) to restore a contract instance
  with a signed transaction.

The [payment](#pay-an-account-through-rpc) and
[queue replay](#save-a-queue-and-compare-clearing-prices) below use the Stellar
SDK with Deno's `npm:` import syntax. In an npm project import
`@stellar/stellar-sdk` by its package name. The examples assume that
[Colibri packages](../../getting-started/installation.md) are installed.

## Pay an account through RPC

Import [`startStellarTestLedger`](#server-options) from
`@colibri/test-tooling/env/server` in a Node or Deno test. It listens on
`127.0.0.1` and chooses a free port. Its
[`networkConfig`](../../core/network.md#custom-configuration) includes the local
RPC and [Friendbot](../../core/tools/friendbot.md) endpoints. Pass it to the
[classic payment pipeline](../../core/pipelines/classic-transaction.md) you
already use. The only network permission this example needs is loopback.

The test uses fresh [local signers](../../core/signer/local-signer.md). The
[transaction configuration](../../core/transaction-config.md) allows a fee of
100 stroops. The recipient's starting balance comes from the direct
[`fund`](#ledger-controls) call. An increase of 32,500,000 stroops confirms that
the signed payment moved 3.25 XLM.

<!-- deno-check -->

```typescript
import {
  createClassicTransactionPipeline,
  initializeWithFriendbot,
  LocalSigner,
} from "@colibri/core";
import { startStellarTestLedger } from "@colibri/test-tooling/env/server";
import { Asset, Operation } from "npm:@stellar/stellar-sdk@^17.2.1";

const local = await startStellarTestLedger({ preset: "testnet" });
try {
  const { ledger, networkConfig } = local;
  const sender = LocalSigner.generateRandom();
  const destination = LocalSigner.generateRandom().publicKey();
  await initializeWithFriendbot(
    networkConfig.friendbotUrl,
    sender.publicKey(),
    networkConfig,
  );
  const before = ledger.fund(destination);
  const pay = createClassicTransactionPipeline({ networkConfig });
  const result = await pay({
    operations: [Operation.payment({
      destination,
      asset: Asset.native(),
      amount: "3.25",
    })],
    config: {
      source: sender.publicKey(),
      signers: [sender],
      fee: "100",
      timeout: 60,
    },
  });
  if (
    ledger.receipt(result.hash)?.status !== "SUCCESS" ||
    ledger.balance(destination) !== before + 32_500_000n
  ) {
    throw new Error("The payment did not settle in the local ledger.");
  }
  console.log("Paid 3.25 XLM in ledger", result.ledger);
} finally {
  await local.close();
}
```

The output includes the sequence of the ledger that confirmed the payment. The
`finally` block stops the [server](#server-options) and releases its ledger even
if an assertion fails.

## Save a queue and compare clearing prices

Import [`StellarTestLedger`](#ledger-controls) from `@colibri/test-tooling/env`
when the test needs no listener. This example limits a ledger to a single
classic operation. It queues bids of 200 and 500 stroops and writes a
[snapshot](#save-and-restore-state) before closing any ledger. The higher bid
wins. When the second ledger closes without competition, the deferred
transaction pays the base fee. The [fork](ledger-forks.md) uses a different
[base fee](ledger-settings.md#inclusion-and-surge-pricing).

The file example uses Node's filesystem API. Grant access to the temporary
directory when running it in Deno. It requires no network access.

<!-- deno-check -->

```typescript
import { StellarTestLedger } from "@colibri/test-tooling/env";
import {
  Account,
  Asset,
  Keypair,
  Operation,
  TransactionBuilder,
  xdr,
} from "npm:@stellar/stellar-sdk@^17.2.1";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = await mkdtemp(join(tmpdir(), "colibri-"));
const ledger = await StellarTestLedger.create({
  preset: "mainnet",
  mode: "manual",
  timestamp: 1_700_000_000,
  sequence: 50,
  surge: { classicOperations: 1 },
});
try {
  const destination = Keypair.random().publicKey();
  const before = ledger.fund(destination);
  for (const fee of ["200", "500"]) {
    const payer = Keypair.random();
    ledger.fund(payer.publicKey());
    const account = new Account(payer.publicKey(), (50n << 32n).toString());
    const payment = new TransactionBuilder(account, {
      fee,
      networkPassphrase: ledger.config.passphrase,
    }).addOperation(
      Operation.payment({ asset: Asset.native(), destination, amount: "1" }),
    )
      .setTimeout(0).build();
    payment.sign(payer);
    if (ledger.submit(payment.toXDR()).status !== "PENDING") {
      throw new Error("Bid rejected");
    }
  }
  const path = join(dir, "pending.json");
  await writeFile(path, ledger.snapshot(), { flag: "wx", mode: 0o600 });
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
      ledger.pending.length !== 2 || ledger.balance(destination) !== before ||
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
  ledger.free();
  await rm(dir, { recursive: true });
}
```

The first payment costs 500 stroops. The second costs 100 stroops on the
restored ledger and 150 on the fork. The original still has both signed
envelopes waiting for a close.

## Server options

`startStellarTestLedger()` returns the [ledger](#ledger-controls), a
[`NetworkConfig`](../../core/network.md#custom-configuration) and an idempotent
`close()` method. Supply `port` to request a specific loopback port. Omit it
when running tests in parallel. With `mode: "manual"`, submitters wait for a
close. Either close the ledger from the test or use `ledgerIntervalMs` to
schedule closes, including empty ones. A timer tick advances virtual time by
`closeSeconds`. Set a timer if a client waits for a later ledger even when
nobody submits a transaction.

By default, accepted envelopes trigger a close and idle ledgers stay still. In
manual mode, start the client operation before closing the ledger. Awaiting
finality before the close can leave the client waiting.

Pass [`wasm`](ledger-wasm.md#reuse-a-module-with-snapshots-and-rpc) to create or
restore with a custom build. A caller-owned ledger already has its engine.

With [an existing ledger or fork](ledger-forks.md), pass `{ ledger }`. `close()`
stops the timer and listener and leaves the supplied ledger usable. The caller
must eventually free it. The server owns any ledger it creates or
[restores](#save-and-restore-state) itself. `await using` or a `finally` block
guarantees cleanup even when the test fails. `port` ranges from 0 through
65,535. `ledgerIntervalMs` accepts integers from 1 through 2,147,483,647.
[The timer](ledger-time.md#choose-the-unit-and-the-clock) and queued
[transaction mode](ledger-settings.md#inclusion-and-surge-pricing) are
independent controls.

The [local network configuration](../../core/network.md#custom-configuration)
points `rpcUrl` and `archiveRpcUrl` to the same local `/rpc` endpoint.
[`friendbotUrl`](../../core/tools/friendbot.md) ends in `/friendbot`.
`allowHttp` is true for this loopback connection. The
[retention window](ledger-rpc.md#continue-a-page-through-a-different-interface)
bounds historical queries.

## Ledger controls

[`StellarTestLedger.create()`](https://jsr.io/@colibri/test-tooling/doc/env/~/StellarTestLedger)
starts with standalone settings. The [network presets](ledger-settings.md)
`testnet` and `mainnet` copy protocol parameters, including the cost model,
limits and [archival policy](ledger-storage.md). They start with empty
application state and a standalone signing domain. No request is sent to a
public chain. There are no validators, peer network, Horizon service or public
account history.

- Use `fund(address)` for the configured
  [Friendbot](../../core/tools/friendbot.md) amount or
  `createAccount(address, stroops)` for an explicit `bigint` balance.
  `balance(address)` returns stroops, or `undefined` for an absent account.
  [Read live and archived entries](ledger-storage.md#supply-the-right-xdr) by
  key.
- [Preview, queue or execute an envelope](ledger-standalone.md#interpret-the-result)
  with `simulate`, `submit` or `execute`. All accept native SDK transactions and
  base64 XDR. Keep the hash for `receipt` and `hostMetrics`.
- [Advance time or close ledgers](ledger-time.md) using `advanceTime`,
  `advanceLedgers` and `closeLedger`. `header` returns the current base64 ledger
  header. Read `rpc("getLatestLedger")` for the latest closed sequence.
- [Set fees](ledger-settings.md#inclusion-and-surge-pricing) with `setBaseFee`
  and `setFees`.
  [Import settings](ledger-settings.md#copy-configuration-between-ledgers) with
  `settingsRequest`, `loadSettings` and `configure`.
- [Call RPC directly or handle Fetch requests](ledger-rpc.md) using `rpc` and
  `handle`. Use [`failNext`](ledger-rpc.md#failures-and-retries) to exercise
  retries when a request or response is lost.

## Save and restore state

`snapshot()` returns versioned JSON. It contains ledger settings, entries,
pending signed envelopes and retained history. Store only trusted test fixtures.
Signer secret keys are not required to replay a pending envelope.
`StellarTestLedger.restore(json)` reads a saved ledger. `fork()` returns an
independent ledger immediately. Release each direct ledger with `free()` or a
scoped `using` declaration. See [serving a fork](ledger-forks.md) for the
lifetime of a caller-owned handle.

To serve the saved state over RPC, pass `{ snapshot: json }` to
[`startStellarTestLedger`](#server-options). Choose a new port and timer if
needed. The snapshot contains all ledger settings, so supply overrides after
restoration. The format is shared with Rust Testkit. A snapshot contains no
executable code. To restore with a particular build, pass
`StellarTestLedger.restore(json, { wasm })` or
`startStellarTestLedger({ snapshot: json, wasm })`.

## Troubleshooting

See the
[environment error reference](../../reference/errors/test-tooling-env.md) for
structured fields and codes.

- `TTO_ENV_001` indicates an invalid setting, port or integer range. Use port
  zero for automatic allocation.
- `TTO_ENV_002` reports a host failure. Check XDR encoding, signing domain,
  snapshot version and whether a transaction is still waiting for inclusion.
- `TTO_ENV_003` carries the numeric JSON-RPC error in `rpcCode`. A submitted
  transaction can also produce a failed [receipt](#ledger-controls).
- `TTO_ENV_004` means the ledger was released. A fork has its own lifetime.
- `TTO_ENV_005` wraps a listener startup failure. Check the cause for a busy
  port. A failed timer stops itself and reports the error when you close.
