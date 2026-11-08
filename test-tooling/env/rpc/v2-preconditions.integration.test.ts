import { assert, assertEquals, assertRejects } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Keypair,
  Operation,
  SorobanDataBuilder,
  Transaction,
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
import * as RPC_ERROR from "@/env/rpc/error.ts";
import type { AccountFixture } from "@/env/accounts/types.ts";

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

const extra = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(217));
async function entry(env: Env, owner: string) {
  const account = await env.accounts.get(owner);
  assert(account?.data.type === "account");
  return account;
}
async function signed(
  model: RpcModel,
  owner: AccountFixture,
  proposed?: bigint,
  maximum = 0,
  proof = true,
  fee = "1100",
) {
  const before = await entry(model.env, owner.address);
  assert(before.data.type === "account");
  const built = new TransactionBuilder(
    new Account(owner.address, before.data.value.seqNum.toString()),
    {
      networkPassphrase: model.env.networkPassphrase,
      fee,
    },
  ).addOperation(Operation.restoreFootprint({})).setSorobanData(
    new SorobanDataBuilder().setResourceFee(1000n).build(),
  ).setTimeout(0).build().toEnvelope().toXdrObject();
  assert(built.type === 2);
  built.v1.tx.seqNum = proposed ?? before.data.value.seqNum + 1n;
  built.v1.tx.cond = {
    type: 2,
    v2: {
      timeBounds: null,
      ledgerBounds: maximum ? { minLedger: 0, maxLedger: maximum } : null,
      minSeqNum: 0n,
      minSeqAge: 0n,
      minSeqLedgerGap: 0,
      extraSigners: [{ type: 0, ed25519: extra.rawPublicKey() }],
    },
  };
  const tx = new Transaction(
    xdr.TransactionEnvelope.fromXdrObject(built),
    model.env.networkPassphrase,
  );
  tx.sign(owner.keypair, ...(proof ? [extra] : []));
  return tx;
}
async function persist(model: RpcModel) {
  const snap = await model.snapshots.capture();
  await model.snapshots.restore(
    await model.snapshots.import(await model.snapshots.export(snap)),
  );
  assertEquals(await model.snapshots.capture(), snap);
  const fork = await model.snapshots.fork();
  try {
    assertEquals(await fork.snapshots.capture(), snap);
  } finally {
    await fork.dispose();
  }
  return snap;
}
describe("Original Soroban V2 RPC phases and retained history", () => {
  for (const profile of profiles) {
    it(`P${profile.protocol} retains a native noncollectable Soroban sequence without fees and revalidates it before the next close`, async () => {
      const env = await Env.create({ profile, seed: "v2-native-nomination" });
      try {
        const initial = env.ledger.info().sequence;
        const reserved = BigInt(initial + 1) << 32n;
        // An explicit account fixture for the native nomination boundary, not
        // a claim that canonical ledger history created this sequence.
        const owner = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
          sequence: reserved - 1n,
        });
        const model = new RpcModel(env, { autoClose: false });
        const tx = await signed(model, owner, reserved);
        const before = (await entry(env, owner.address)).toXDR();
        const sent = await model.server.sendTransaction(tx);
        assertEquals(sent.status, "PENDING");
        const first = await model.close();
        assertEquals(first.included, []);
        assertEquals(first.remaining, [sent.hash]);
        assertEquals((await entry(env, owner.address)).toXDR(), before);
        await persist(model);
        const second = await model.close();
        assertEquals(second.included, []);
        assertEquals(second.remaining, []);
        assertEquals((await entry(env, owner.address)).toXDR(), before);
        const snapshot = await persist(model);
        assertEquals(
          snapshot.ledgers.flatMap((ledger) => ledger.transactions),
          [],
        );
        assertEquals(
          (await model.server.getTransaction(sent.hash)).status,
          "NOT_FOUND",
        );
      } finally {
        await env.dispose();
      }
    });

    it(`P${profile.protocol} applies minimum-sequence jumps with extra proofs and binds signed conditions through snapshots`, async () => {
      const env = await Env.create({ profile, seed: "v2-jump-history" });
      try {
        const payer = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
          sequence: 0n,
        });
        const model = new RpcModel(env, { autoClose: false });
        for (const proposed of [5n, 10n]) {
          const before = await entry(env, payer.address);
          assert(before.data.type === "account");
          const tx = await signed(model, payer, proposed);
          const bytes = tx.toXDR();
          const invalid = await signed(model, payer, proposed, 0, false);
          const pristine = await model.snapshots.capture();
          const rejected = await model.server.sendTransaction(invalid);
          assertEquals(rejected.status, "ERROR");
          assert(rejected.errorResult);
          assertEquals(rejected.errorResult.result.type, "txBadAuth");
          assertEquals(rejected.errorResult.feeCharged, 1100n);
          assertEquals(await model.snapshots.capture(), pristine);
          const sent = await model.server.sendTransaction(tx);
          assertEquals(sent.status, "PENDING");
          await persist(model);
          const closed = await model.close();
          assertEquals(closed.included, [sent.hash]);
          const snapshot = await persist(model);
          const row = snapshot.ledgers.at(-1)!.transactions[0];
          assertEquals(row.envelopeXdr, bytes);
          assertEquals(row.status, "SUCCESS");
          const after = await entry(env, payer.address);
          assert(after.data.type === "account");
          const result = xdr.TransactionResult.fromXDR(row.resultXdr, "base64");
          assertEquals(after.data.value.seqNum, proposed);
          assertEquals(
            after.data.value.balance,
            before.data.value.balance - result.feeCharged,
          );
          // A valid new proof for changed V2 conditions must not rewrite committed history.
          const alternate = tx.toEnvelope().toXdrObject();
          assert(alternate.type === 2 && alternate.v1.tx.cond.type === 2);
          alternate.v1.tx.cond.v2!.minSeqAge = 1n;
          alternate.v1.signatures = [];
          const replacement = new Transaction(
            xdr.TransactionEnvelope.fromXdrObject(alternate),
            env.networkPassphrase,
          );
          replacement.sign(payer.keypair, extra);
          const forged = structuredClone(snapshot),
            changed = forged.ledgers.at(-1)!.transactions[0];
          changed.envelopeXdr = replacement.toXDR();
          changed.txHash = hex(replacement.hash());
          await assertRejects(
            () => model.snapshots.restore(forged),
            RPC_ERROR.INVALID_SNAPSHOT,
            "original account commit identity",
          );
          assertEquals(await model.snapshots.capture(), snapshot);
        }
      } finally {
        await env.dispose();
      }
    });
    it(`P${profile.protocol} evicts a capacity-deferred expired V2 envelope without fee, sequence or fabricated inclusion`, async () => {
      const env = await Env.create({ profile, seed: "v2-collection-expiry" });
      try {
        const payer = await env.accounts.create({
            balanceStroops: 1_000_000_000n,
            sequence: 0n,
          }),
          other = await env.accounts.create({
            balanceStroops: 1_000_000_000n,
            sequence: 0n,
          });
        const model = new RpcModel(env, {
          autoClose: false,
          maxTransactions: 1,
        });
        const initial = env.ledger.info().sequence;
        const target = await signed(model, payer, 5n, initial + 2),
          competitor = await signed(model, other, undefined, 0, true, "1200");
        const before = await entry(env, payer.address);
        const low = await model.server.sendTransaction(target),
          high = await model.server.sendTransaction(competitor);
        assertEquals([low.status, high.status], ["PENDING", "PENDING"]);
        const first = await model.close();
        assertEquals(first.included, [high.hash]);
        assertEquals(first.remaining, [low.hash]);
        await persist(model);
        const next = await model.close();
        assertEquals(next.included, []);
        assertEquals(next.remaining, []);
        const snapshot = await persist(model);
        assertEquals(snapshot.ledgers.at(-1)!.transactions, []);
        assertEquals((await entry(env, payer.address)).toXDR(), before.toXDR());
        assertEquals(
          (await model.server.getTransaction(low.hash)).status,
          "NOT_FOUND",
        );
      } finally {
        await env.dispose();
      }
    });
    it(`P${profile.protocol} revalidates current authorization before collecting an admitted V2 envelope`, async () => {
      const env = await Env.create({ profile, seed: "v2-collection-auth" });
      try {
        const payer = await env.accounts.create({
            balanceStroops: 1_000_000_000n,
            sequence: 0n,
          }),
          model = new RpcModel(env, { autoClose: false });
        const tx = await signed(model, payer, 7n),
          sent = await model.server.sendTransaction(tx);
        assertEquals(sent.status, "PENDING");
        const current = (await entry(env, payer.address)).toXdrObject();
        assert(current.data.type === 0);
        current.data.account!.thresholds = new Uint8Array([1, 2, 2, 2]);
        await env.accounts.import(xdr.LedgerEntry.fromXdrObject(current), {
          onExists: "replace",
        });
        const before = await entry(env, payer.address);
        const closed = await model.close();
        assertEquals(closed.included, []);
        assertEquals(closed.remaining, []);
        assertEquals((await entry(env, payer.address)).toXDR(), before.toXDR());
        assertEquals(
          (await model.server.getTransaction(sent.hash)).status,
          "NOT_FOUND",
        );
        await persist(model);
      } finally {
        await env.dispose();
      }
    });
  }
});
