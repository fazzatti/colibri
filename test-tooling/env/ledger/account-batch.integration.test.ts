/** Public batch/account boundaries. These synthetic fixtures do not add Core parity claims. */
import { assert, assertEquals } from "@std/assert";
import { Keypair, Operation, TransactionBuilder } from "stellar-sdk";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { nativeAccount } from "colibri-internal/tests/env/account-world.ts";
import { Env } from "@/env/env.ts";
import { b64, hex } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import type { EngineProfile } from "@/env/engine/types.ts";
import { RpcModel } from "@/env/rpc/index.ts";

const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const profiles = root
  ? await Promise.all(([[28, "28-0-2"], [29, "29-0-1"]] as const).map(
    async ([protocol, version]) => {
      const stem = `${root}/artifacts-p${protocol}/host-${version}`;
      const manifest = JSON.parse(
        await Deno.readTextFile(stem + ".json"),
      ) as EngineManifest;
      assertEquals(manifest.protocol, protocol);
      const bytes = await Deno.readFile(stem + ".wasm.gz");
      return createEngineProfile(manifest, () => Promise.resolve(b64(bytes)));
    },
  ))
  : [host28Engine, currentEngine];

async function fixture(profile: EngineProfile) {
  const env = await Env.create({
    profile,
    seed: "native-account-batch-boundaries",
  });
  try {
    const first = await env.accounts.create({
      name: "first",
      balanceStroops: 1_000_000_000n,
    });
    const second = await env.accounts.create({
      name: "second",
      balanceStroops: 1_000_000_000n,
    });
    const payer = await env.accounts.create({
      name: "payer",
      balanceStroops: 1_000_000_000n,
    });
    await env.testing.network.configure({
      base_fee: 100n,
      base_reserve: 5_000_000n,
      classic_planning_context: {
        ledger_sequence: env.ledger.info().sequence,
        maximum_operations: 4,
        maximum_bytes: 2 * 1024 * 1024,
        previous_hash: Array(32).fill(0),
        comparison_seed: Array(8).fill(7),
      },
      parallel_planning_context: {
        minimum_stages: 1,
        maximum_stages: 4,
        byte_allowance: 2 * 1024 * 1024,
        hash_key: Array(16).fill(0),
        comparison_seed: Array(8).fill(7),
      },
    });
    const model = new RpcModel(env, { autoClose: false });
    return { env, model, first, second, payer };
  } catch (cause) {
    await env.dispose();
    throw cause;
  }
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const destination = (seed: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(seed)).publicKey();
async function creation(f: Fixture, source: Fixture["first"], seed: number) {
  const tx = new TransactionBuilder(
    await f.model.server.getAccount(source.address),
    {
      fee: "1000",
      networkPassphrase: f.env.networkPassphrase,
    },
  ).addOperation(
    Operation.createAccount({
      destination: destination(seed),
      startingBalance: "1",
    }),
  ).setTimeout(0).build();
  tx.sign(source.keypair);
  return tx;
}
function wrap(
  f: Fixture,
  inner: Awaited<ReturnType<typeof creation>>,
  baseFee: string,
) {
  const tx = TransactionBuilder.buildFeeBumpTransaction(
    f.payer.keypair,
    baseFee,
    inner,
    f.env.networkPassphrase,
  );
  tx.sign(f.payer.keypair);
  return tx;
}
async function roundTrip(f: Fixture) {
  const saved = await f.model.snapshots.capture();
  await f.model.snapshots.restore(
    await f.model.snapshots.import(await f.model.snapshots.export(saved)),
  );
  assertEquals(await f.model.snapshots.capture(), saved);
  const fork = await f.model.snapshots.fork();
  try {
    assertEquals(await fork.snapshots.capture(), saved);
  } finally {
    await fork.dispose();
  }
}

const { describe, it } = recordColibriTests(import.meta.url);
for (const profile of profiles) {
  describe(`Native mixed batch account boundaries P${profile.protocol}`, () => {
    it("replaces one source slot without altering the unrelated signed pending slot", async () => {
      const f = await fixture(profile);
      try {
        const original = await creation(f, f.first, 176);
        const unrelated = await creation(f, f.second, 177);
        const replacement = wrap(f, original, "10000");
        for (const tx of [original, unrelated]) {
          assertEquals(
            (await f.model.server.sendTransaction(tx)).status,
            "PENDING",
          );
        }
        const queued = await f.model.snapshots.capture();
        assertEquals(queued.pending.length, 2);
        assertEquals(
          (await f.model.server.sendTransaction(replacement)).status,
          "PENDING",
        );
        const replaced = await f.model.snapshots.capture();
        assertEquals(replaced.pending.length, 2);
        assertEquals(replaced.pending[0].hash, hex(replacement.hash()));
        assertEquals(replaced.pending[1], queued.pending[1]);
        assertEquals(replaced.pending[1].envelope, unrelated.toXDR());
        const payerBefore = await nativeAccount(f.env, f.payer.address);
        const closed = await f.model.close();
        assertEquals(
          [...closed.included].sort(),
          [hex(replacement.hash()), hex(unrelated.hash())].sort(),
        );
        assertEquals(closed.remaining, []);
        assert(closed.nativeLedger);
        assertEquals(closed.nativeLedger.rejected, []);
        assertEquals(
          (await f.model.server.getTransaction(hex(original.hash()))).status,
          "NOT_FOUND",
        );
        const receipt = await f.model.server.getTransaction(
          hex(replacement.hash()),
        );
        assert(receipt.status === "SUCCESS");
        assertEquals(receipt.resultXdr.feeCharged, 200n);
        assertEquals(
          (await nativeAccount(f.env, f.payer.address)).balance,
          payerBefore.balance - 200n,
        );
        assertEquals(
          (await nativeAccount(f.env, f.payer.address)).seqNum,
          payerBefore.seqNum,
        );
        for (const seed of [176, 177]) {
          assertEquals(
            (await nativeAccount(f.env, destination(seed))).balance,
            10_000_000n,
          );
        }
        await roundTrip(f);
        assertEquals(
          (await f.model.server.sendTransaction(replacement)).status,
          "DUPLICATE",
        );
        assertEquals(
          (await f.model.server.sendTransaction(unrelated)).status,
          "DUPLICATE",
        );
      } finally {
        await f.model.dispose();
      }
    });

    it("binds a newly created account's absent prestate through mixed-batch restore and fork", async () => {
      const f = await fixture(profile);
      try {
        const tx = await creation(f, f.first, 178);
        assertEquals(await f.env.accounts.get(destination(178)), undefined);
        const before = await nativeAccount(f.env, f.first.address);
        assertEquals(
          (await f.model.server.sendTransaction(tx)).status,
          "PENDING",
        );
        const closed = await f.model.close();
        assert(closed.nativeLedger);
        assertEquals(closed.included, [hex(tx.hash())]);
        const after = await nativeAccount(f.env, f.first.address);
        assertEquals(after.seqNum, before.seqNum + 1n);
        assertEquals(after.balance, before.balance - 10_000_100n);
        const created = await nativeAccount(f.env, destination(178));
        assertEquals(created.balance, 10_000_000n);
        assertEquals(created.seqNum, BigInt(closed.ledger) << 32n);
        await roundTrip(f);
        assertEquals(await nativeAccount(f.env, destination(178)), created);
      } finally {
        await f.model.dispose();
      }
    });

    it("revalidates aggregate full bids at close without inventing an application result or debit", async () => {
      const f = await fixture(profile);
      try {
        const candidates = [
          wrap(f, await creation(f, f.first, 179), "5000000"),
          wrap(f, await creation(f, f.second, 180), "5000000"),
        ];
        for (const tx of candidates) {
          assertEquals(tx.fee, "10000000");
          assertEquals(
            (await f.model.server.sendTransaction(tx)).status,
            "PENDING",
          );
        }
        // Explicit fixture change between admission and collection: each full
        // bid fits the 15M available balance, while both original bids do not.
        await f.env.accounts.register({
          address: f.payer.address,
          balanceStroops: 25_000_000n,
          onExists: "replace",
        });
        const before = await Promise.all(
          [f.first, f.second, f.payer].map((a) =>
            f.env.accounts.get(a.address)
          ),
        );
        const closed = await f.model.close();
        assert(closed.nativeLedger);
        assertEquals(closed.included, []);
        assertEquals(closed.remaining, []);
        assertEquals(closed.nativeLedger.feePoolDelta, "0");
        assertEquals(
          closed.nativeLedger.rejected,
          candidates.map((tx) => ({
            hash: hex(tx.hash()),
            reason: "shared-payer-balance",
          })),
        );
        for (let i = 0; i < before.length; i++) {
          assertEquals(
            (await f.env.accounts.get([f.first, f.second, f.payer][i].address))
              ?.toXDR(),
            before[i]?.toXDR(),
          );
        }
        for (const seed of [179, 180]) {
          assertEquals(await f.env.accounts.get(destination(seed)), undefined);
        }
        for (const tx of candidates) {
          assertEquals(
            (await f.model.server.getTransaction(hex(tx.hash()))).status,
            "NOT_FOUND",
          );
        }
        await roundTrip(f);
      } finally {
        await f.model.dispose();
      }
    });
  });
}
