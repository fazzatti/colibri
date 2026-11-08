/** Exact task1112 fixture byte/count boundaries; authority is tested separately against Core. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { Keypair, xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Env } from "@/env/env.ts";
import { b64, hex } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import * as ERROR from "@/env/error.ts";
import type { AccountSigningState } from "@/env/accounts/types.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
assert(root, "Qualified private engines required");
const boundaries = [0, 1, 2, 254, 255] as const;
const signers = Array.from({ length: 21 }, (_, i) => ({
  key: xdr.SignerKey.signerKeyTypeEd25519(
    Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(101 + i)).rawPublicKey(),
  ),
  weight: 1,
}));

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
  describe(`Native signing fixture boundaries P${protocol}`, () => {
    it("round trips every master and low/medium/high byte boundary through construction and configuration", async () => {
      await Env.use({ profile }, async (env) => {
        for (const masterWeight of boundaries) {
          for (let i = 0; i < boundaries.length; i++) {
            const state: AccountSigningState = {
              masterWeight,
              thresholds: {
                low: boundaries[i],
                medium: boundaries[(i + 1) % boundaries.length],
                high: boundaries[(i + 2) % boundaries.length],
              },
              signers: [],
            };
            const owner = await env.accounts.create({
              balanceStroops: 100n,
              sequence: 47n,
              signing: state,
            });
            const created = await env.accounts.get(owner.address);
            assert(created?.data.type === "account");
            assertEquals(
              created.data.value.thresholds.toBytes(),
              new Uint8Array([
                masterWeight,
                state.thresholds.low,
                state.thresholds.medium,
                state.thresholds.high,
              ]),
            );
            const changed = {
              ...state,
              thresholds: {
                low: state.thresholds.high,
                medium: state.thresholds.low,
                high: state.thresholds.medium,
              },
            };
            await env.accounts.configureSigning(owner.address, changed);
            const configured = await env.accounts.get(owner.address);
            assert(configured?.data.type === "account");
            const expected = created.toXdrObject();
            assert(expected.data.type === 0);
            expected.data.account.thresholds = new Uint8Array([
              masterWeight,
              changed.thresholds.low,
              changed.thresholds.medium,
              changed.thresholds.high,
            ]);
            assertEquals(
              configured.toXDR(),
              xdr.LedgerEntry.fromXdrObject(expected).toXDR(),
            );
          }
        }
        const snapshot = await env.snapshots.capture();
        const restored = await Env.create({ profile });
        try {
          await restored.snapshots.restore(snapshot);
          assertEquals(
            (await restored.snapshots.capture()).bytes,
            snapshot.bytes,
          );
        } finally {
          await restored.dispose();
        }
      });
    });
    it("retains exact counts zero/one/twenty and rejects twenty-one unique keys atomically", async () => {
      await Env.use({ profile }, async (env) => {
        const owner = await env.accounts.create({
          balanceStroops: 100n,
          sequence: 47n,
        });
        const state = (count: number): AccountSigningState => ({
          masterWeight: 0,
          thresholds: { low: 1, medium: 2, high: 3 },
          signers: signers.slice(0, count).toReversed(),
        });
        for (const count of [0, 1, 20, 0]) {
          await env.accounts.configureSigning(owner.address, state(count));
          const entry = await env.accounts.get(owner.address);
          assert(entry?.data.type === "account");
          assertEquals(entry.data.value.signers.length, count);
          assertEquals(entry.data.value.numSubEntries, count);
          assertEquals(
            entry.data.value.signers.map((s) => hex(s.key.toXDR())),
            signers.slice(0, count).map((s) => hex(s.key.toXDR())).sort(),
          );
          assertEquals(entry.data.value.seqNum, 47n);
          assertEquals(entry.data.value.balance, 100n);
        }
        const before = await env.snapshots.capture();
        await assertRejects(
          () => env.accounts.configureSigning(owner.address, state(21)),
          ERROR.EnvError,
        );
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
      });
    });
  });
}
