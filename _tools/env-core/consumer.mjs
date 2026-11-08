// Run from an installed package-consumer tree, with explicit approved native inputs.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { CoreEnv } from "@colibri/test-tooling/env/core";
import { Asset, Keypair, Operation } from "@stellar/stellar-sdk";

const manifest = JSON.parse(
  await readFile(process.env.COLIBRI_CORE_MANIFEST, "utf8"),
);
const env = await CoreEnv.create({
  binary: process.env.COLIBRI_CORE_BINARY,
  manifest,
  protocolVersion: manifest.protocols[0],
});
let fork;
try {
  const a = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(121));
  const b = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(122));
  await env.createAccount(a);
  await env.createAccount(b);
  const tx = env.build(a, [
    Operation.payment({
      destination: b.publicKey(),
      asset: Asset.native(),
      amount: "1.2345678",
    }),
  ]);
  assert.equal((await env.server.sendTransaction(tx)).status, "PENDING");
  await env.close();
  const result = await env.server.getTransaction(
    Buffer.from(tx.hash()).toString("hex"),
  );
  assert.equal(result.status, "SUCCESS");
  assert.equal(env.account(b.publicKey()).balance, 1012345678n);
  fork = await env.fork();
  assert.equal(fork.latest().id, env.latest().id);
  const before = env.latest().sequence;
  await Promise.all([fork.close(), fork.close()]);
  assert.equal(fork.latest().sequence, before + 2);
  assert.equal(env.latest().sequence, before);
  console.log(JSON.stringify({
    node: process.version,
    core: env.version,
    qualification: manifest.provenance.qualification,
    amountStroops: "12345678",
    applied: result.status,
    ledgerHash: env.latest().id,
    forkMatchedBeforeAdvance: true,
    independentConcurrentCloses: true,
  }));
} finally {
  await fork?.dispose();
  await env.dispose();
}
