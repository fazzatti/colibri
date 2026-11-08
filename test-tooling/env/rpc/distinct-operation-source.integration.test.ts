import { assert, assertEquals, assertRejects } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { host28Engine } from "@colibri/test-ledger-engines";
import { Env } from "@/env/env.ts";
import { b64, hex } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import { RpcModel } from "@/env/rpc/index.ts";
import * as ERROR from "@/env/rpc/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const privateRoot = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const profiles = privateRoot
  ? await Promise.all(
    ([[28, "28.0.2"], [29, "29.0.1"]] as const).map(
      async ([protocol, version]) => {
        const stem = `${privateRoot}/artifacts-p${protocol}/host-${
          version.replaceAll(".", "-")
        }`;
        const manifest = JSON.parse(
          await Deno.readTextFile(`${stem}.json`),
        ) as EngineManifest;
        assertEquals(manifest.protocol, protocol);
        assertEquals(manifest.host, version);
        const compressed = await Deno.readFile(`${stem}.wasm.gz`);
        return createEngineProfile(manifest, () =>
          Promise.resolve(b64(compressed)));
      },
    ),
  )
  : [host28Engine, currentEngine];
const signers = [71, 72].map((n) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n))
).sort((a, b) => hex(a.rawPublicKey()).localeCompare(hex(b.rawPublicKey())));
async function transaction(model: RpcModel, payer: string, actor: string) {
  const build = async (data: xdr.SorobanTransactionData) =>
    new TransactionBuilder(await model.server.getAccount(payer), {
      networkPassphrase: model.env.networkPassphrase,
      fee: String(data.resourceFee + 100n),
    }).addOperation(Operation.restoreFootprint({ source: actor }))
      .setSorobanData(data).setTimeout(0).build();
  const draft = await build(
    new SorobanDataBuilder().setResourceFee(1000n).build(),
  );
  const quote = await model.env.transactions.simulate(draft.toEnvelope());
  // This synthetic authorization fixture must first satisfy current resource
  // rules. Preserve its payer, operation source and callers' exact signers;
  // an obsolete fixed allowance would mask the authorization outcome.
  return await build(quote.transactionData);
}
async function account(env: Env, address: string) {
  const entry = await env.accounts.get(address);
  assert(entry?.data.type === "account");
  return entry;
}
async function persist(model: RpcModel) {
  const snapshot = await model.snapshots.capture();
  await model.snapshots.restore(
    await model.snapshots.import(await model.snapshots.export(snapshot)),
  );
  assertEquals(await model.snapshots.capture(), snapshot);
  const fork = await model.snapshots.fork();
  try {
    assertEquals(await fork.snapshots.capture(), snapshot);
  } finally {
    await fork.dispose();
  }
  return snapshot;
}

describe("Distinct operation sources through public RPC and retained native history", () => {
  for (const profile of profiles) {
    it(`P${profile.protocol} restores an ordinary same-source receipt without a distinct-account witness`, async () => {
      const env = await Env.create({
        profile,
        seed: "ordinary-receipt-proof-context",
      });
      try {
        const payer = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
          sequence: 0n,
        });
        const model = new RpcModel(env, { autoClose: false });
        const tx = await transaction(model, payer.address, payer.address);
        tx.sign(payer.keypair);
        const sent = await model.server.sendTransaction(tx);
        assertEquals(sent.status, "PENDING");
        await model.close();
        const before = await model.snapshots.capture(),
          wire = await model.server.getTransaction(sent.hash);
        assertEquals(
          before.ledgers[0].transactions[0].operationAuthorization,
          undefined,
        );
        const payerBefore = await account(env, payer.address);
        await persist(model);
        assertEquals(await model.snapshots.capture(), before);
        const restored = await model.server.getTransaction(sent.hash);
        assert(wire.status === "SUCCESS" && restored.status === "SUCCESS");
        assertEquals(restored.envelopeXdr.toXDR("base64"), tx.toXDR());
        assertEquals(restored.resultXdr.toXDR(), wire.resultXdr.toXDR());
        assertEquals(
          (await account(env, payer.address)).toXDR(),
          payerBefore.toXDR(),
        );
      } finally {
        await env.dispose();
      }
    });

    it(`P${profile.protocol} enforces separate weighted operation proof and retains its historical authority`, async () => {
      const env = await Env.create({ profile, seed: "distinct-rpc-authority" });
      try {
        const payer = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
          sequence: 0n,
        });
        const actor = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
          sequence: 0n,
        });
        const configured = (await account(env, actor.address)).toXdrObject();
        assert(configured.data.type === 0);
        configured.data.account.thresholds = new Uint8Array([0, 2, 2, 2]);
        configured.data.account.numSubEntries = 2;
        configured.data.account.signers = signers.map((key) =>
          new xdr.Signer({
            key: xdr.SignerKey.signerKeyTypeEd25519(key.rawPublicKey()),
            weight: 1,
          }).toXdrObject()
        );
        await env.accounts.import(xdr.LedgerEntry.fromXdrObject(configured), {
          onExists: "replace",
        });
        const model = new RpcModel(env, { autoClose: false }),
          baseline = await model.snapshots.capture();
        for (
          const [keys, expected] of [[signers, "txBadAuth"], [
            [payer.keypair],
            "opBadAuth",
          ], [[payer.keypair, signers[0]], "opBadAuth"]] as const
        ) {
          const tx = await transaction(model, payer.address, actor.address);
          tx.sign(...keys);
          const sent = await model.server.sendTransaction(tx);
          assertEquals(sent.status, "ERROR");
          const result = sent.errorResult?.result;
          assert(result);
          if (expected === "txBadAuth") assertEquals(result.type, "txBadAuth");
          else {
            assert(result.type === "txFailed");
            assertEquals(result.value.map((v) => v.type), ["opBadAuth"]);
          }
          assertEquals(await model.snapshots.capture(), baseline);
        }
        const before = await account(env, payer.address),
          actorBefore = await account(env, actor.address);
        const tx = await transaction(model, payer.address, actor.address);
        tx.sign(payer.keypair, ...signers);
        const submitted = await model.server.sendTransaction(tx);
        assertEquals(submitted.status, "PENDING");
        await model.close();
        const snapshot = await persist(model),
          row = snapshot.ledgers[0].transactions[0];
        assertEquals(row.status, "SUCCESS");
        assertEquals(row.operationAuthorization, {
          version: 1,
          prestate: actorBefore.toXDR("base64"),
        });
        assert(Number.isSafeInteger(row.accountCommit));
        const result = xdr.TransactionResult.fromXDR(row.resultXdr, "base64"),
          after = await account(env, payer.address);
        assert(before.data.type === "account" && after.data.type === "account");
        assertEquals(after.data.value.seqNum, before.data.value.seqNum + 1n);
        assertEquals(
          after.data.value.balance,
          before.data.value.balance - result.feeCharged,
        );
        assertEquals(
          (await account(env, actor.address)).toXDR("base64"),
          actorBefore.toXDR("base64"),
        );
        const wire = await model.server.getTransaction(submitted.hash);
        assertEquals(Object.hasOwn(wire, "operationAuthorization"), false);
        assertEquals(Object.hasOwn(wire, "accountCommit"), false);
        // The historical proof remains valid even though these two signatures
        // no longer reach the operation account's current threshold.
        const changed = actorBefore.toXdrObject();
        assert(changed.data.type === 0);
        changed.data.account.thresholds = new Uint8Array([0, 3, 3, 3]);
        await env.accounts.import(xdr.LedgerEntry.fromXdrObject(changed), {
          onExists: "replace",
        });
        const retained = await persist(model),
          forged = structuredClone(retained);
        forged.ledgers[0].transactions[0].operationAuthorization!.prestate =
          (await account(env, actor.address)).toXDR("base64");
        await assertRejects(
          () => model.snapshots.restore(forged),
          ERROR.INVALID_SNAPSHOT,
        );
        assertEquals(await model.snapshots.capture(), retained);
      } finally {
        await env.dispose();
      }
    });
    it(`P${profile.protocol} distinguishes absent-account admission from opNoAccount and preserves historical absence`, async () => {
      const env = await Env.create({ profile, seed: "distinct-rpc-absence" });
      try {
        const payer = await env.accounts.create({
            balanceStroops: 1_000_000_000n,
            sequence: 0n,
          }),
          ghost = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(73));
        const model = new RpcModel(env, { autoClose: false }),
          baseline = await model.snapshots.capture();
        const unsignedActor = await transaction(
          model,
          payer.address,
          ghost.publicKey(),
        );
        unsignedActor.sign(payer.keypair);
        const rejected = await model.server.sendTransaction(unsignedActor);
        assertEquals(rejected.status, "ERROR");
        assert(rejected.errorResult?.result.type === "txFailed");
        assertEquals(rejected.errorResult.result.value.map((v) => v.type), [
          "opBadAuth",
        ]);
        assertEquals(await model.snapshots.capture(), baseline);
        const before = await account(env, payer.address),
          tx = await transaction(model, payer.address, ghost.publicKey());
        tx.sign(payer.keypair, ghost);
        assertEquals(
          (await model.server.sendTransaction(tx)).status,
          "PENDING",
        );
        await model.close();
        const snapshot = await persist(model),
          row = snapshot.ledgers[0].transactions[0];
        assertEquals(row.status, "FAILED");
        assertEquals(row.operationAuthorization, {
          version: 1,
          prestate: null,
        });
        const result = xdr.TransactionResult.fromXDR(row.resultXdr, "base64");
        assert(result.result.type === "txFailed");
        assertEquals(result.result.value.map((v) => v.type), ["opNoAccount"]);
        const after = await account(env, payer.address);
        assert(before.data.type === "account" && after.data.type === "account");
        assertEquals(after.data.value.seqNum, before.data.value.seqNum + 1n);
        assertEquals(
          after.data.value.balance,
          before.data.value.balance - result.feeCharged,
        );
        assertEquals(await env.accounts.get(ghost.publicKey()), undefined);
        await env.accounts.register({
          address: ghost.publicKey(),
          balanceStroops: 100_000_000n,
          sequence: 0n,
        });
        const retained = await persist(model),
          forged = structuredClone(retained);
        forged.ledgers[0].transactions[0].operationAuthorization!.prestate =
          (await account(env, ghost.publicKey())).toXDR("base64");
        await assertRejects(
          () => model.snapshots.restore(forged),
          ERROR.INVALID_SNAPSHOT,
        );
        assertEquals(await model.snapshots.capture(), retained);
      } finally {
        await env.dispose();
      }
    });
  }
});
