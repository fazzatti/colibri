import { assert, assertEquals } from "@std/assert";
import {
  Account,
  type Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Env } from "@/env/env.ts";
import { b64 } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  type EngineManifest,
} from "@/env/engine/profiles.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
assert(root, "Qualified private engines required");
const guest = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
const signing = (masterWeight = 1) => ({
  masterWeight,
  thresholds: { low: 1, medium: 1, high: 1 },
  signers: [],
});
async function account(env: Env, address: string) {
  const entry = await env.accounts.get(address);
  assert(entry?.data.type === "account");
  return entry.data.value;
}
async function prepared(env: Env, address: string, proofs: readonly Keypair[]) {
  const native = await account(env, address);
  const build = () =>
    new TransactionBuilder(new Account(address, native.seqNum.toString()), {
      networkPassphrase: env.networkPassphrase,
      fee: "100",
    }).addOperation(Operation.uploadContractWasm({ wasm: guest })).setTimeout(
      0,
    );
  const before = await env.snapshots.capture();
  const sim = await env.transactions.simulate(build().build().toEnvelope());
  assertEquals((await env.snapshots.capture()).bytes, before.bytes);
  const tx = build().setSorobanData(
    new SorobanDataBuilder(sim.transactionData)
      .setResourceFee((sim.resourceFee + 1_000_000n).toString()).build(),
  ).build();
  if (proofs.length) tx.sign(...proofs);
  return tx;
}
for (const [protocol, version] of [[28, "28-0-2"], [29, "29-0-1"]] as const) {
  const stem = `${root}/artifacts-p${protocol}/host-${version}`;
  const manifest = JSON.parse(
    await Deno.readTextFile(stem + ".json"),
  ) as EngineManifest;
  assertEquals(manifest.protocol, protocol);
  const compressed = await Deno.readFile(stem + ".wasm.gz");
  const profile = createEngineProfile(
    manifest,
    () => Promise.resolve(b64(compressed)),
  );
  describe(`Independent native authorization P${protocol}`, () => {
    it("C10/I08 never shares cached authority or consumed sequence between concurrent worlds and snapshot forks", async () => {
      const options = {
        profile,
        seed: "task1112 independent signing worlds",
        enforceTimeout: false,
      };
      const [left, right] = await Promise.all([
        Env.create(options),
        Env.create(options),
      ]);
      let fork: Env | undefined;
      try {
        const [a, b] = await Promise.all(
          [left, right].map((env) =>
            env.accounts.create({
              name: "owner",
              balanceStroops: 1_000_000_000n,
              signing: signing(),
            })
          ),
        );
        assertEquals(a.address, b.address);
        assertEquals(
          (await account(left, a.address)).toXDR(),
          (await account(right, b.address)).toXDR(),
        );
        const tx = await prepared(left, a.address, [a.keypair]);
        const bytes = tx.toEnvelope().toXDR();
        const baseline = await Promise.all(
          [left, right].map((env) => env.snapshots.capture()),
        );
        const persisted = await left.snapshots.import(
          await left.snapshots.export(baseline[0]),
        );
        fork = await left.snapshots.fork(persisted);
        assertEquals((await fork.snapshots.capture()).bytes, baseline[0].bytes);
        const accepted = await Promise.all(
          [left, right, fork].map((env) =>
            env.transactions.validate(tx.toEnvelope())
          ),
        );
        assertEquals(accepted.map((r) => r.accepted), [true, true, true]);
        for (const [index, env] of [left, right].entries()) {
          assertEquals(
            (await env.snapshots.capture()).bytes,
            baseline[index].bytes,
          );
        }
        await left.accounts.configureSigning(a.address, signing(0));
        const revoked = await left.snapshots.capture();
        for (let repeat = 0; repeat < 3; repeat++) {
          const decisions = await Promise.all(
            [left, right, fork].map((env) =>
              env.transactions.validate(tx.toEnvelope())
            ),
          );
          assertEquals(decisions.map((r) => r.accepted), [false, true, true]);
          assertEquals((await left.snapshots.capture()).bytes, revoked.bytes);
          assertEquals(
            (await right.snapshots.capture()).bytes,
            baseline[1].bytes,
          );
          assertEquals(
            (await fork.snapshots.capture()).bytes,
            baseline[0].bytes,
          );
        }
        const refused = await left.transactions.apply(tx.toEnvelope());
        assert(refused.phase === "rejected");
        assertEquals(refused.transactionResult.result.type, "txBadAuth");
        assertEquals((await left.snapshots.capture()).bytes, revoked.bytes);
        const applied = await right.transactions.apply(tx.toEnvelope());
        assert(applied.phase === "applied" && applied.success);
        await left.accounts.configureSigning(a.address, signing());
        const decisions = await Promise.all(
          [left, right, fork].map((env) =>
            env.transactions.validate(tx.toEnvelope())
          ),
        );
        assertEquals(decisions.map((r) => r.accepted), [true, false, true]);
        const parentBeforeForkEdit = await left.snapshots.capture();
        await fork.accounts.configureSigning(a.address, signing(0));
        assertEquals(
          (await fork.transactions.validate(tx.toEnvelope())).accepted,
          false,
        );
        assertEquals(
          (await left.transactions.validate(tx.toEnvelope())).accepted,
          true,
        );
        assertEquals(
          (await left.snapshots.capture()).bytes,
          parentBeforeForkEdit.bytes,
        );
        await fork.snapshots.restore(persisted);
        assertEquals(
          (await fork.transactions.validate(tx.toEnvelope())).accepted,
          true,
        );
        const recovered = await left.transactions.apply(tx.toEnvelope());
        assert(recovered.phase === "applied" && recovered.success);
        assertEquals(
          (await account(left, a.address)).toXDR(),
          (await account(right, b.address)).toXDR(),
        );
        assertEquals(tx.toEnvelope().toXDR(), bytes);
      } finally {
        await fork?.dispose();
        await Promise.all([left.dispose(), right.dispose()]);
      }
    });
    it("D04 validation and real simulation retain a matching one-time signer until application", async () => {
      await Env.use({ profile, enforceTimeout: false }, async (env) => {
        const owner = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
        });
        const tx = await prepared(env, owner.address, []);
        const original = tx.toEnvelope().toXDR();
        await env.accounts.configureSigning(owner.address, {
          ...signing(0),
          signers: [{
            key: xdr.SignerKey.signerKeyTypePreAuthTx(tx.hash()),
            weight: 1,
          }],
        });
        const before = await env.snapshots.capture();
        const native = await account(env, owner.address);
        assertEquals(native.signers.length, 1);
        for (let repeat = 0; repeat < 3; repeat++) {
          assertEquals(
            (await env.transactions.validate(tx.toEnvelope())).accepted,
            true,
          );
          assertEquals((await env.snapshots.capture()).bytes, before.bytes);
          const sim = await env.transactions.simulate(tx.toEnvelope());
          assert(sim.transactionData.toXDR().length > 0);
          assert(sim.effects.length > 0);
          assertEquals((await env.snapshots.capture()).bytes, before.bytes);
          assertEquals(
            (await account(env, owner.address)).signers,
            native.signers,
          );
        }
        const applied = await env.transactions.apply(tx.toEnvelope());
        assert(applied.phase === "applied" && applied.success);
        const after = await account(env, owner.address);
        assertEquals(after.signers, []);
        assertEquals(after.numSubEntries, native.numSubEntries - 1);
        assertEquals(after.seqNum, native.seqNum + 1n);
        assertEquals(after.balance, native.balance - applied.fees.charged);
        assert(applied.fees.charged > 0n);
        assertEquals(tx.toEnvelope().toXDR(), original);
        const spent = await env.snapshots.capture();
        const persisted = await env.snapshots.import(
          await env.snapshots.export(spent),
        );
        const fork = await env.snapshots.fork(persisted);
        try {
          assertEquals(
            (await account(fork, owner.address)).toXDR(),
            after.toXDR(),
          );
          assertEquals(
            (await fork.transactions.validate(tx.toEnvelope())).accepted,
            false,
          );
          assertEquals((await fork.snapshots.capture()).bytes, spent.bytes);
          assertEquals((await env.snapshots.capture()).bytes, spent.bytes);
        } finally {
          await fork.dispose();
        }
        await env.reset();
        assertEquals(await env.accounts.get(owner.address), undefined);
        await env.snapshots.restore(persisted);
        assertEquals(
          (await account(env, owner.address)).toXDR(),
          after.toXDR(),
        );
        assertEquals(
          (await env.transactions.validate(tx.toEnvelope())).accepted,
          false,
        );
        assertEquals((await env.snapshots.capture()).bytes, spent.bytes);
      });
    });
  });
}
