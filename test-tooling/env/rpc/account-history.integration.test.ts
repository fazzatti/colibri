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
import { rpcOwnerAccess } from "@/env/world/port.ts";
import { RpcModel } from "@/env/rpc/index.ts";
import * as ERROR from "@/env/rpc/error.ts";
import type { RpcSnapshot } from "@/env/rpc/types.ts";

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
const signers = [61, 62].map((seed) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(seed))
).sort((a, b) => hex(a.rawPublicKey()).localeCompare(hex(b.rawPublicKey())));

async function submit(model: RpcModel, owner: string, keys: Keypair[]) {
  const build = async (data: xdr.SorobanTransactionData) => {
    const tx = new TransactionBuilder(await model.server.getAccount(owner), {
      networkPassphrase: model.env.networkPassphrase,
      fee: String(data.resourceFee + 100n),
    }).addOperation(Operation.restoreFootprint({})).setSorobanData(data)
      .setTimeout(0).build();
    tx.sign(...keys);
    return tx;
  };
  const draft = await build(
    new SorobanDataBuilder().setResourceFee(1000n).build(),
  );
  const original = await model.env.transactions.validate(
    draft.toEnvelope(),
    "admission",
  );
  const quote = await model.env.transactions.simulate(draft.toEnvelope());
  const tx = await build(quote.transactionData);
  const checked = await model.env.transactions.validate(
    tx.toEnvelope(),
    "admission",
  );
  // These are synthetic history fixtures, not immutable Core witnesses. Keep
  // their signatures/actors and history assertions, using current native resource
  // estimates instead of obsolete hard-coded declarations and fee allowance.
  console.log(
    "account-history-native-quote",
    JSON.stringify({
      originalAccepted: original.accepted,
      originalResult: original.accepted
        ? null
        : original.transactionResult.toXDR("base64"),
      quote: quote.resourceFee.toString(),
      resources: quote.transactionData.toXDR("base64"),
      quotedAccepted: checked.accepted,
      quotedResult: checked.accepted
        ? null
        : checked.transactionResult.toXDR("base64"),
    }),
  );
  assert(
    checked.accepted,
    "Native simulation fixture must pass normal signed admission",
  );
  assertEquals((await model.server.sendTransaction(tx)).status, "PENDING");
}
async function rejectUnchanged(
  model: RpcModel,
  before: RpcSnapshot,
  bad: RpcSnapshot,
) {
  await assertRejects(
    () => model.snapshots.restore(bad),
    ERROR.INVALID_SNAPSHOT,
  );
  assertEquals(await model.snapshots.capture(), before);
}

describe("RPC receipts remain bound to native account commits", () => {
  for (const profile of profiles) {
    it(`P${profile.protocol} retains original authority across direct signer edits and rejects forged history bindings`, async () => {
      const env = await Env.create({ profile, seed: "rpc-account-bindings" });
      try {
        const owner = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
          sequence: 0n,
        });
        const model = new RpcModel(env, { autoClose: false });
        await submit(model, owner.address, [owner.keypair]);
        await model.close();
        const original = await env.accounts.get(owner.address);
        assert(original?.data.type === "account");
        const wire = original.toXdrObject();
        assert(wire.data.type === 0);
        wire.data.account.thresholds = new Uint8Array([0, 2, 2, 2]);
        wire.data.account.numSubEntries = 2;
        wire.data.account.signers = signers.map((key) =>
          new xdr.Signer({
            key: xdr.SignerKey.signerKeyTypeEd25519(key.rawPublicKey()),
            weight: 1,
          }).toXdrObject()
        );
        // Preserve sequence/timing extensions while adding unsponsored signer slots.
        assert(
          wire.data.account.ext.v === 1 && wire.data.account.ext.v1.ext.v === 2,
        );
        wire.data.account.ext.v1.ext.v2.signerSponsoringIDs = [null, null];
        await env.accounts.import(xdr.LedgerEntry.fromXdrObject(wire), {
          onExists: "replace",
        });
        await submit(model, owner.address, signers);
        await model.close();
        const snapshot = await model.snapshots.capture();
        assertEquals(snapshot.schema, 4);
        assertEquals(snapshot.ledgers.map((l) => l.transactions[0].status), [
          "SUCCESS",
          "SUCCESS",
        ]);
        assertEquals(
          snapshot.ledgers.map((l) => l.transactions[0].accountCommit),
          [1, 3],
        );
        const history = env[rpcOwnerAccess]().world.accountHistory!.read()!;
        assertEquals(history.commits.map((c) => c.kind), [
          "rpc-soroban",
          "direct",
          "rpc-soroban",
        ]);
        const decoded = await model.snapshots.import(
          await model.snapshots.export(snapshot),
        );
        await model.snapshots.restore(decoded);
        assertEquals(await model.snapshots.capture(), snapshot);
        const fork = await model.snapshots.fork();
        try {
          assertEquals(await fork.snapshots.capture(), snapshot);
        } finally {
          await fork.dispose();
        }
        for (const id of [undefined, 2, 3]) {
          const bad = structuredClone(snapshot);
          bad.ledgers[0].transactions[0].accountCommit = id;
          await rejectUnchanged(model, snapshot, bad);
        }
        // Keep the receipt's local fee conservation and signing identity intact,
        // but disconnect every account phase from the actual native commit.
        const bad = structuredClone(snapshot),
          row = bad.ledgers[0].transactions[0];
        const meta = xdr.TransactionMeta.fromXDR(row.resultMetaXdr, "base64");
        assert(meta.type === "v4");
        const forged = meta.value.toXdrObject();
        for (
          const changes of [
            forged.txChangesBefore,
            ...forged.operations.map((op) => op.changes),
            forged.txChangesAfter,
          ]
        ) {
          for (const change of changes) {
            if (change.type === 3 && change.state.data.type === 0) {
              change.state.data.account.balance += 10n;
            }
            if (change.type === 1 && change.updated.data.type === 0) {
              change.updated.data.account.balance += 10n;
            }
          }
        }
        row.resultMetaXdr = b64(
          xdr.TransactionMeta.v4(xdr.TransactionMetaV4.fromXdrObject(forged))
            .toXDR(),
        );
        await rejectUnchanged(model, snapshot, bad);
      } finally {
        await env.dispose();
      }
    });

    it(`P${profile.protocol} trims only unreferenced commits and rolls back a failure after native application`, async () => {
      const env = await Env.create({ profile, seed: "rpc-account-retention" });
      try {
        const owner = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
          sequence: 0n,
        });
        const model = new RpcModel(env, {
          autoClose: false,
          retentionLedgers: 1,
        });
        await submit(model, owner.address, [owner.keypair]);
        await model.close();
        const entry = await env.accounts.get(owner.address);
        assert(entry?.data.type === "account");
        const changed = entry.toXdrObject();
        assert(changed.data.type === 0);
        changed.data.account.balance += 100n;
        await env.accounts.import(xdr.LedgerEntry.fromXdrObject(changed), {
          onExists: "replace",
        });
        await submit(model, owner.address, [owner.keypair]);
        await model.close();
        const snapshot = await model.snapshots.capture(),
          world = env[rpcOwnerAccess]().world;
        assertEquals(snapshot.ledgers.length, 1);
        assertEquals(snapshot.ledgers[0].transactions[0].accountCommit, 3);
        assertEquals(world.accountHistory!.read()!.base, 2);
        await model.snapshots.restore(
          await model.snapshots.import(await model.snapshots.export(snapshot)),
        );
        const orphan = structuredClone(snapshot);
        orphan.ledgers[0].transactions = [];
        orphan.ledgers[0].events = [];
        await rejectUnchanged(model, snapshot, orphan);
        await submit(model, owner.address, [owner.keypair]);
        const before = await model.snapshots.capture(),
          apply = world.transactions.apply;
        world.transactions.apply = async (...args) => {
          await apply(...args);
          throw new Error("after-native-commit");
        };
        try {
          await assertRejects(() => model.close(), ERROR.INTERNAL_FAILURE);
        } finally {
          world.transactions.apply = apply;
        }
        assertEquals(await model.snapshots.capture(), before);
        await model.close();
        const final = await model.snapshots.capture();
        assertEquals(final.ledgers[0].transactions[0].accountCommit, 4);
        assertEquals(world.accountHistory!.read()!.head, 4);
        await model.snapshots.export(final);
      } finally {
        await env.dispose();
      }
    });
  }
});
