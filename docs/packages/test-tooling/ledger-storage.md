# Archive and restore contract state

[Stellar Test Ledger](environment.md) ·
[Install Test Tooling](../../getting-started/installation.md#set-up-the-ledger)

Contract code and persistent contract data remain retrievable after expiry
through `archivedEntry`. The [RPC](ledger-rpc.md) method `getLedgerEntries` only
returns live data. Temporary data disappears on expiry. The last live ledger is
inclusive, so an entry with a TTL of 47 is still available in ledger 47 and
moves out of the live set on the next close.

## Restore an expired contract instance through RPC

Run this example with Node or Deno and loopback access. Use a disposable
account. The first [local server](environment.md#server-options) deploys the
native asset contract using the Stellar SDK. A read-only simulation identifies
the contract data key. The second server starts with the same signing domain. It
receives the contract instance with a deliberately short lifetime so the test
only needs three [ledger closes](ledger-time.md). The example needs no separate
contract Wasm or public account.

<!-- deno-check -->

```typescript
import { startStellarTestLedger } from "@colibri/test-tooling/env/server";
import {
  Asset,
  Keypair,
  Operation,
  rpc,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "npm:@stellar/stellar-sdk@^17.2.1";

const owner = Keypair.random();
const address = owner.publicKey();
await using origin = await startStellarTestLedger({
  preset: "testnet",
  sequence: 40,
});
origin.ledger.fund(address);
const client = new rpc.Server(origin.networkConfig.rpcUrl, { allowHttp: true });
const options = {
  fee: "100",
  networkPassphrase: origin.networkConfig.networkPassphrase,
};
const draft = new TransactionBuilder(await client.getAccount(address), options)
  .addOperation(Operation.createStellarAssetContract({ asset: Asset.native() }))
  .setTimeout(0).build();
const change = origin.ledger.simulate(draft).stateChanges?.find(({ key }) =>
  xdr.LedgerKey.fromXdr(key, "base64").type === "contractData"
);
if (!change) throw new Error("Missing asset contract instance.");
const deployment = await client.prepareTransaction(draft);
deployment.sign(owner);
const receipt = origin.ledger.execute(deployment);
const entry = origin.ledger.entry(change.key);
if (receipt.status !== "SUCCESS" || !entry) {
  throw new Error("Deployment failed.");
}

// Give this copy of the instance a short lifetime.
await using local = await startStellarTestLedger({
  preset: "testnet",
  sequence: 45,
});
const { ledger } = local;
ledger.fund(address);
ledger.putEntry(entry, 47);
ledger.advanceLedgers(2);
if (!ledger.entry(change.key)) {
  throw new Error("The entry must still be live in ledger 47.");
}
ledger.closeLedger();
if (ledger.entry(change.key) || !ledger.archivedEntry(change.key)) {
  throw new Error("Expected the entry to be archived in ledger 48.");
}

const server = new rpc.Server(local.networkConfig.rpcUrl, { allowHttp: true });
const target = xdr.LedgerKey.fromXdr(change.key, "base64");
const footprint = new SorobanDataBuilder().setReadWrite([target]).build();
const restore = new TransactionBuilder(
  await server.getAccount(address),
  options,
)
  .setSorobanData(footprint)
  .addOperation(Operation.restoreFootprint({})).setTimeout(0).build();
const prepared = await server.prepareTransaction(restore);
prepared.sign(owner);
const { hash } = await server.sendTransaction(prepared);
const result = await server.getTransaction(hash);
const [live] = (await server.getLedgerEntries(target)).entries;
if (
  result.status !== "SUCCESS" || !live?.liveUntilLedgerSeq ||
  live.liveUntilLedgerSeq <= result.ledger || ledger.archivedEntry(change.key)
) {
  throw new Error("The restore did not renew the entry.");
}
console.log(
  "Restored in ledger",
  result.ledger,
  "live through",
  live.liveUntilLedgerSeq,
);
```

The instance becomes unavailable in ledger 48. The SDK prepares and signs a
`restoreFootprint` operation whose read-write footprint includes that exact key.
In this example auto-close confirms it in ledger 49. Check both the new
`liveUntilLedgerSeq` and the disappearance of the archived copy. The scoped
servers release both ledgers when the example finishes.

## Supply the right XDR

| Method                               | Input and observable effect                                                                                                  |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `entry(key)`                         | A base64 `LedgerKey`. Returns a complete base64 `LedgerEntry` or `undefined`.                                                |
| `putEntry(entry, liveUntil?)`        | A complete `LedgerEntry`. Provide the last live ledger for expiring Soroban state. Omit the TTL for a classic account.       |
| `putEntryWithTtl(entry, ttl)`        | A complete entry and its matching TTL entry for exact fixture replay. A mismatched pair is rejected.                         |
| `putArchivedEntry(entry, liveUntil)` | An expired persistent entry or code entry and its historical last live sequence. Skips the wait for expiry in fixture setup. |
| `archivedEntry(key)`                 | Read retained code or persistent data by key while keeping it archived.                                                      |

The raw [RPC entry response](ledger-rpc.md#supported-methods) separates
`LedgerEntryData`, `extXdr`, `lastModifiedLedgerSeq` and the TTL. Passing the
data field alone to `putEntry` loses the wrapper. Prefer the output of `entry`
for a direct copy between ledgers. Fixture insertion bypasses normal transaction
processing. Exercise the SDK transaction path when testing fees, authorization
or the result metadata.

## Rewind a test or restore a key

A [snapshot](environment.md#save-and-restore-state) reopens the entire ledger at
the saved point. Use [a fork](ledger-forks.md) to compare two recovery paths
from the same expired state. A signed restore changes just the targeted
footprint and charges the resource fee according to the
[active settings](ledger-settings.md). Check the simulated footprint and payer
balance if preparation fails. An expired temporary key must be created again.

[Portable ledger API](https://jsr.io/@colibri/test-tooling/doc/env) ·
[Loopback server API](https://jsr.io/@colibri/test-tooling/doc/env/server)
