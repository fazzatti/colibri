import {
  Account,
  hash,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
} from "stellar-sdk";
import { Buffer } from "node:buffer";
const network =
  "Colibri envelope authorization fixture ; never a public network";
const source = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(11));
const payer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(12));
const tx = new TransactionBuilder(new Account(source.publicKey(), "8"), {
  fee: "100",
  networkPassphrase: network,
})
  .addOperation(Operation.restoreFootprint({}))
  .setSorobanData(new SorobanDataBuilder().setResourceFee("0").build())
  .setTimeout(0).build();
tx.sign(source);
const outer = TransactionBuilder.buildFeeBumpTransaction(
  payer,
  "200",
  tx,
  network,
);
outer.sign(payer);
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const fixture = {
  format: "colibri-env-envelope-signature-fixture-v1",
  scope:
    "Independent SDK signing/hash vectors only; no transaction application or protocol-valid resource assertion",
  generator:
    "_internal/env-engine/scripts/generate-envelope-signatures.ts, cached pinned SDK workspace",
  network,
  networkIdHex: hex(hash(Buffer.from(network))),
  sourcePublicKeyHex: hex(source.rawPublicKey()),
  payerPublicKeyHex: hex(payer.rawPublicKey()),
  ordinary: {
    envelopeHex: hex(tx.toEnvelope().toXDR()),
    hashHex: hex(tx.hash()),
  },
  feeBump: {
    envelopeHex: hex(outer.toEnvelope().toXDR()),
    hashHex: hex(outer.hash()),
  },
};
await Deno.writeTextFile(
  new URL("../fixtures/envelope-signatures.json", import.meta.url),
  JSON.stringify(fixture, null, 2) + "\n",
);
console.log(
  JSON.stringify({
    ordinaryHash: fixture.ordinary.hashHex,
    feeBumpHash: fixture.feeBump.hashHex,
  }),
);
