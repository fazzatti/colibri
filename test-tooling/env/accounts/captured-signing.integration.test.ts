/** Captured signing state keeps historical weights but rejects impossible local structure. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { Keypair, xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Env } from "@/env/env.ts";
import { b64 } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import * as ERROR from "@/env/error.ts";
const { describe, it } = recordColibriTests(import.meta.url);
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
assert(root, "Qualified private engines required");
const keys = [211, 212].map((n) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n))
);
for (const [protocol, version] of [[28, "28-0-2"], [29, "29-0-1"]] as const) {
  const stem = `${root}/artifacts-p${protocol}/host-${version}`;
  const manifest = JSON.parse(
    await Deno.readTextFile(stem + ".json"),
  ) as EngineManifest;
  const compressed = await Deno.readFile(stem + ".wasm.gz");
  const profile = createEngineProfile(
    manifest,
    () => Promise.resolve(b64(compressed)),
  );
  describe(`Captured signing structure P${protocol}`, () => {
    for (
      const invalid of ["duplicate", "unsorted", "sponsor vector"] as const
    ) {
      it(`rejects ${invalid} atomically before importing captured authority`, async () => {
        await Env.use({ profile }, async (env) => {
          const owner = await env.accounts.create({
            balanceStroops: 100_000_000n,
            signing: {
              masterWeight: 0,
              thresholds: { low: 1, medium: 2, high: 3 },
              signers: keys.map((key) => ({
                key: xdr.SignerKey.signerKeyTypeEd25519(key.rawPublicKey()),
                weight: 1,
              })),
            },
          });
          const entry = await env.accounts.get(owner.address);
          assert(entry?.data.type === "account");
          const object = entry.toXdrObject();
          assert(object.data.type === 0);
          if (invalid === "duplicate") {
            object.data.account.signers[1] = object.data.account.signers[0];
          } else if (invalid === "unsorted") {
            object.data.account.signers.reverse();
          } else {object.data.account.ext = xdr.AccountEntryExt.fromXdrObject({
              v: 1,
              v1: {
                liabilities: { buying: 0n, selling: 0n },
                ext: {
                  v: 2,
                  v2: {
                    numSponsored: 0,
                    numSponsoring: 0,
                    signerSponsoringIDs: [],
                    ext: { v: 0 },
                  },
                },
              },
            }).toXdrObject();}
          const malformed = xdr.LedgerEntry.fromXdrObject(object);
          const original = malformed.toXDR();
          const before = await env.snapshots.capture();
          await assertRejects(
            () => env.accounts.import(malformed, { onExists: "replace" }),
            ERROR.BridgeFailure,
            "signer",
          );
          assertEquals(malformed.toXDR(), original);
          assertEquals((await env.snapshots.capture()).bytes, before.bytes);
          assertEquals(
            (await env.accounts.get(owner.address))?.toXDR(),
            entry.toXDR(),
          );
        });
      });
    }
    it("preserves exact historical zero and u32 weights through import and snapshot restore", async () => {
      await Env.use({ profile }, async (env) => {
        const owner = await env.accounts.create({
          balanceStroops: 100_000_000n,
        });
        const entry = await env.accounts.get(owner.address);
        assert(entry?.data.type === "account");
        for (const weight of [0, 256, 0xffffffff]) {
          const object = entry.toXdrObject();
          assert(object.data.type === 0);
          object.data.account.numSubEntries = 1;
          object.data.account.signers = [
            new xdr.Signer({
              key: xdr.SignerKey.signerKeyTypeEd25519(keys[0].rawPublicKey()),
              weight,
            }).toXdrObject(),
          ];
          const captured = xdr.LedgerEntry.fromXdrObject(object);
          await env.accounts.import(captured, { onExists: "replace" });
          assertEquals(
            (await env.accounts.get(owner.address))?.toXDR(),
            captured.toXDR(),
          );
          const snapshot = await env.snapshots.capture();
          await Env.use({ profile }, async (other) => {
            await other.snapshots.restore(snapshot);
            assertEquals(
              (await other.accounts.get(owner.address))?.toXDR(),
              captured.toXDR(),
            );
          });
        }
      });
    });
  });
}
