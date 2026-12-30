import { startStellarTestLedger } from "@colibri/test-tooling/env/server";
import {
  Asset,
  Keypair,
  Operation,
  rpc,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";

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
