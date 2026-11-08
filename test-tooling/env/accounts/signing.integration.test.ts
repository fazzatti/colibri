/** Task1112 native signing fixture construction, revocation and live authorization. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { Env } from "@/env/env.ts";
import { b64, hex } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  type EngineManifest,
} from "@/env/engine/profiles.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
assert(root, "This regression requires the qualified private engines");
const guest = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
import type { AccountSigningState } from "@/env/accounts/types.ts";
import * as ERROR from "@/env/error.ts";

const keys = [221, 222, 223].map((n) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n))
);
const signing = (weight = 1): AccountSigningState => ({
  masterWeight: 0,
  thresholds: { low: 1, medium: 2, high: 3 },
  signers: keys.map((key) => ({
    key: xdr.SignerKey.signerKeyTypeEd25519(key.rawPublicKey()),
    weight,
  })),
});
async function native(env: Env, address: string) {
  const entry = await env.accounts.get(address);
  assert(entry?.data.type === "account");
  return { entry, account: entry.data.value };
}
async function prepared(env: Env, address: string, proofs: readonly Keypair[]) {
  const entry = await native(env, address);
  const sequence = entry.account.seqNum;
  const builder = () =>
    new TransactionBuilder(new Account(address, sequence.toString()), {
      networkPassphrase: env.networkPassphrase,
      fee: "100",
    }).addOperation(Operation.uploadContractWasm({ wasm: guest })).setTimeout(
      0,
    );
  const before = await env.snapshots.capture();
  const sim = await env.transactions.simulate(builder().build().toEnvelope());
  assertEquals((await env.snapshots.capture()).bytes, before.bytes);
  const tx = builder().setSorobanData(
    new SorobanDataBuilder(sim.transactionData).setResourceFee(
      (sim.resourceFee + 1_000_000n).toString(),
    ).build(),
  ).build();
  tx.sign(...proofs);
  return tx;
}
for (const [protocol, version] of [[28, "28.0.2"], [29, "29.0.1"]] as const) {
  const stem = `${root}/artifacts-p${protocol}/host-${
    version.replaceAll(".", "-")
  }`;
  const manifest = JSON.parse(await Deno.readTextFile(`${stem}.json`)) as
    & EngineManifest
    & { contractAuthPolicy?: string };
  assertEquals(manifest.protocol, protocol);
  assertEquals(manifest.host, version);
  assertEquals(manifest.contractAuthPolicy, "explicit-policy-v1");
  const compressed = await Deno.readFile(`${stem}.wasm.gz`);
  const profile = createEngineProfile(
    manifest,
    () => Promise.resolve(b64(compressed)),
  );

  describe(`Native signing fixtures P${protocol}`, () => {
    it("omitted signing retains simple account defaults and public-only registration", async () => {
      await Env.use({ profile }, async (env) => {
        const owner = await env.accounts.create({ balanceStroops: 100n });
        const state = await native(env, owner.address);
        assertEquals(
          state.account.thresholds.toBytes(),
          new Uint8Array([1, 0, 0, 0]),
        );
        assertEquals(state.account.signers, []);
        assertEquals(state.account.numSubEntries, 0);
        const registered = await env.accounts.register({
          address: keys[0].publicKey(),
          balanceStroops: 100n,
        });
        assertEquals("keypair" in registered, false);
        assertEquals("signer" in registered, false);
      });
    });
    it("constructs all four native signer types in canonical order without credentials", async () => {
      await Env.use({ profile }, async (env) => {
        const values = [
          {
            key: xdr.SignerKey.signerKeyTypeHashX(new Uint8Array(32).fill(81)),
            weight: 255,
          },
          {
            key: xdr.SignerKey.signerKeyTypeEd25519(keys[0].rawPublicKey()),
            weight: 2,
          },
          {
            key: xdr.SignerKey.signerKeyTypeEd25519SignedPayload(
              new xdr.SignerKeyEd25519SignedPayload({
                ed25519: keys[1].rawPublicKey(),
                payload: new Uint8Array([1, 2, 3]),
              }),
            ),
            weight: 254,
          },
          {
            key: xdr.SignerKey.signerKeyTypePreAuthTx(
              new Uint8Array(32).fill(82),
            ),
            weight: 1,
          },
        ];
        const fixture = await env.accounts.register({
          address: keys[2].publicKey(),
          balanceStroops: 1n,
          signing: {
            masterWeight: 0,
            thresholds: { low: 1, medium: 2, high: 255 },
            signers: values,
          },
        });
        const entry = await native(env, fixture.address);
        assertEquals(
          entry.account.signers.map((s) => hex(s.key.toXDR())),
          values.map((s) => hex(s.key.toXDR())).sort(),
        );
        assertEquals(entry.account.numSubEntries, 4);
        assertEquals(
          entry.account.thresholds.toBytes(),
          new Uint8Array([0, 1, 2, 255]),
        );
        assertEquals(entry.account.balance, 1n);
        assertEquals("keypair" in fixture, false);
      });
    });
    it("rejects invalid fixture construction atomically and leaves the next generated identity unchanged", async () => {
      await Env.use(
        { profile, seed: "invalid signing fixture" },
        async (env) => {
          const owner = await env.accounts.create({ balanceStroops: 100n });
          const before = await env.snapshots.capture();
          const invalid = [{
            ...signing(),
            signers: [signing().signers[0], signing().signers[0]],
          }, {
            ...signing(),
            signers: [{
              key: xdr.SignerKey.signerKeyTypeEd25519(
                owner.keypair.rawPublicKey(),
              ),
              weight: 1,
            }],
          }, {
            ...signing(),
            signers: [{
              key: xdr.SignerKey.signerKeyTypeEd25519SignedPayload(
                new xdr.SignerKeyEd25519SignedPayload({
                  ed25519: keys[0].rawPublicKey(),
                  payload: new Uint8Array(),
                }),
              ),
              weight: 1,
            }],
          }];
          for (const state of invalid) {
            await assertRejects(
              () => env.accounts.configureSigning(owner.address, state),
              ERROR.EnvError,
            );
            assertEquals((await env.snapshots.capture()).bytes, before.bytes);
          }
          await assertRejects(
            () => env.accounts.configureSigning(keys[0].publicKey(), signing()),
            ERROR.EnvError,
          );
          assertEquals((await env.snapshots.capture()).bytes, before.bytes);
          await assertRejects(() =>
            env.accounts.create({
              balanceStroops: 100n,
              signing: { ...signing(), masterWeight: 256 },
            }), ERROR.InvalidArgument);
          assertEquals((await env.snapshots.capture()).bytes, before.bytes);
          const fork = await Env.create({ profile });
          try {
            await fork.snapshots.restore(before);
            const expected = await fork.accounts.create({
              balanceStroops: 100n,
            });
            const actual = await env.accounts.create({ balanceStroops: 100n });
            assertEquals(actual.address, expected.address);
          } finally {
            await fork.dispose();
          }
        },
      );
    });
    it("retains omitted replacement state and persists explicit edits through snapshots and forks", async () => {
      await Env.use({ profile, seed: "signing edits" }, async (env) => {
        const owner = await env.accounts.create({
          name: "owner",
          balanceStroops: 100n,
          sequence: 47n,
          signing: signing(),
        });
        const original = await native(env, owner.address);
        await env.accounts.create({
          name: "owner",
          balanceStroops: 200n,
          onExists: "replace",
        });
        const replaced = await native(env, owner.address);
        assertEquals(replaced.account.signers, original.account.signers);
        assertEquals(
          replaced.account.thresholds,
          original.account.thresholds,
        );
        assertEquals(replaced.account.seqNum, 47n);
        const next = { ...signing(2), signers: signing(2).signers.slice(1) };
        await env.accounts.configureSigning(owner.address, next);
        const updated = await native(env, owner.address);
        assertEquals(updated.account.numSubEntries, 2);
        assertEquals(updated.account.balance, 200n);
        assertEquals(updated.account.seqNum, 47n);
        const snap = await env.snapshots.capture();
        const fork = await Env.create({ profile });
        try {
          await fork.snapshots.restore(snap);
          assertEquals(
            (await native(fork, owner.address)).entry.toXDR(),
            updated.entry.toXDR(),
          );
          await fork.accounts.configureSigning(owner.address, {
            masterWeight: 1,
            thresholds: { low: 0, medium: 0, high: 0 },
            signers: [],
          });
          assertEquals(
            (await native(env, owner.address)).entry.toXDR(),
            updated.entry.toXDR(),
          );
        } finally {
          await fork.dispose();
        }
        assertEquals(
          new TextDecoder().decode(snap.bytes).includes(owner.keypair.secret()),
          false,
        );
      });
    });
    for (
      const variant of [
        "revocation",
        "threshold raise",
        "master disable",
      ] as const
    ) {
      it(`rechecks ${variant} after successful validation without consuming rejected effects`, async () => {
        await Env.use({ profile }, async (env) => {
          const initial: AccountSigningState = variant === "master disable"
            ? {
              masterWeight: 1,
              thresholds: { low: 1, medium: 1, high: 1 },
              signers: [],
            }
            : variant === "threshold raise"
            ? { ...signing(), thresholds: { low: 1, medium: 1, high: 3 } }
            : signing();
          const owner = await env.accounts.create({
            balanceStroops: 1000_0000000n,
            signing: initial,
          });
          const tx = await prepared(
            env,
            owner.address,
            variant === "master disable"
              ? [owner.keypair]
              : variant === "threshold raise"
              ? [keys[0]]
              : [keys[0], keys[1]],
          );
          const original = tx.toEnvelope().toXDR("base64");
          const baseline = await env.snapshots.capture();
          assertEquals(
            (await env.transactions.validate(tx.toEnvelope())).accepted,
            true,
          );
          assertEquals((await env.snapshots.capture()).bytes, baseline.bytes);
          const changed: AccountSigningState = variant === "master disable"
            ? { ...initial, masterWeight: 0 }
            : variant === "threshold raise"
            ? { ...initial, thresholds: { low: 1, medium: 2, high: 3 } }
            : {
              ...initial,
              signers: initial.signers.filter((_, index) => index !== 1),
            };
          await env.accounts.configureSigning(owner.address, changed);
          const before = await env.snapshots.capture();
          const result = await env.transactions.apply(tx.toEnvelope());
          assertEquals(result.phase, "rejected");
          assertEquals(tx.toEnvelope().toXDR("base64"), original);
          assertEquals((await env.snapshots.capture()).bytes, before.bytes);
          if (variant === "master disable") {
            assertEquals(result.transactionResult.result.type, "txBadAuth");
          } else {
            const rejected = result.transactionResult.result;
            assert(rejected.type === "txFailed");
            assertEquals(rejected.value[0].type, "opBadAuth");
          }
          await env.accounts.configureSigning(owner.address, initial);
          const preApply = await native(env, owner.address);
          const applied = await env.transactions.apply(tx.toEnvelope());
          assert(applied.phase === "applied" && applied.success);
          const after = await native(env, owner.address);
          assertEquals(
            after.account.seqNum,
            preApply.account.seqNum + 1n,
          );
          assertEquals(
            after.account.balance,
            preApply.account.balance - applied.fees.charged,
          );
          assert(applied.fees.charged > 0n);
        });
      });
    }
  });
}
