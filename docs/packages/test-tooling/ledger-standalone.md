# Submit a signed transaction without a server

[Stellar Test Ledger](environment.md) ·
[Install Test Tooling](../../getting-started/installation.md#set-up-the-ledger)

Import the [portable entry point](https://jsr.io/@colibri/test-tooling/doc/env)
for a browser bundle or a test that needs no TCP listener. The ledger loads the
[packaged Wasm](ledger-wasm.md#locate-and-verify-the-packaged-file) on first
use. You can [provide your own build](ledger-wasm.md) per ledger. The example
imports the Stellar JavaScript SDK separately to construct and sign the payment.
Use disposable keys.

## Inspect the queue before closing

The example creates fresh accounts at sequence 50. The initial Stellar account
sequence is the creation ledger sequence shifted left by 32 bits. This shortcut
applies to these new accounts only. For an existing account use
[the SDK's `getAccount` through RPC](ledger-forks.md#give-a-fork-its-own-rpc-endpoint).
A single XLM is 10,000,000 stroops. The SDK's payment amount is a decimal XLM
string. The ledger reports balances as integer stroops.

<!-- deno-check -->

```typescript
import { StellarTestLedger } from "@colibri/test-tooling/env";
import {
  Account,
  Asset,
  Keypair,
  Operation,
  TransactionBuilder,
} from "npm:@stellar/stellar-sdk@^17.2.1";

using ledger = await StellarTestLedger.create({ sequence: 50, mode: "manual" });
const sender = Keypair.random();
const destination = Keypair.random().publicKey();
ledger.fund(sender.publicKey());
const initial = ledger.fund(destination);
const source = new Account(sender.publicKey(), (50n << 32n).toString());
const payment = new TransactionBuilder(source, {
  fee: "100",
  networkPassphrase: ledger.config.passphrase,
}).addOperation(Operation.payment({
  destination,
  asset: Asset.native(),
  amount: "2.5",
})).setTimeout(0).build();
payment.sign(sender);
const admission = ledger.submit(payment);
if (
  admission.status !== "PENDING" ||
  ledger.receipt(admission.hash) !== undefined ||
  ledger.balance(destination) !== initial
) {
  throw new Error("Expected an unapplied payment in the queue.");
}
ledger.closeLedger();
const receipt = ledger.receipt(admission.hash);
if (
  receipt?.status !== "SUCCESS" ||
  ledger.balance(destination) !== initial + 25_000_000n
) {
  throw new Error("Unexpected payment outcome.");
}
console.log(receipt.status, "in ledger", receipt.ledger);
```

The output is `SUCCESS in ledger 51`. The transaction object and its base64
`toXDR()` output are both valid inputs. The scoped ledger is freed on exit. If
the runtime lacks `using`, release the ledger with `free()` in `finally`.

## Interpret the result

- `simulate(draft)` runs a read-only Soroban preflight. Inspect `error` before
  reading `transactionData`, `minResourceFee`, `cost`, `stateChanges` and
  authorization entries. The [restoration example](ledger-storage.md) uses the
  returned keys and the SDK's `prepareTransaction` before signing.
- `submit(signed)` reports admission. A `PENDING` response carries the hash. A
  `DUPLICATE` may already have a receipt. `TRY_AGAIN_LATER` means the client
  should retry after capacity becomes available. `ERROR` can include a base64
  `errorResultXdr`. Inspect the result before retrying.
- `pending` returns signed envelopes awaiting a close. Use `manual()` to queue
  subsequent submissions and `manual(false)` to resume closing on admission.
  `closeLedger()` applies the queue subject to
  [surge limits](ledger-settings.md#inclusion-and-surge-pricing).
- `execute(signed)` attempts immediate execution, including in manual mode. It
  can raise a [host error](environment.md#troubleshooting) if the envelope
  cannot be included. Use `submit` when the test expects deferred inclusion.
- `receipt(hash)` returns `undefined` for a pending, unknown or evicted hash. An
  included transaction has status `SUCCESS` or `FAILED`. Decode `resultXdr` for
  fees and operation results, `resultMetaXdr` for ledger changes and `events`
  for emitted XDR. [RPC pagination](ledger-rpc.md) is limited by the retained
  history window.

For a Colibri client that manages assembling and submitting transactions,
[pass the local network configuration to the payment pipeline](environment.md#pay-an-account-through-rpc).
