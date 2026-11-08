/** New signing fixtures reject invalid numbers and counter edits atomically. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { Keypair, xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Env } from "@/env/env.ts";
import type { AccountSigningState } from "@/env/accounts/types.ts";
import { b64 } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import * as ERROR from "@/env/error.ts";
const { describe, it } = recordColibriTests(import.meta.url);
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
assert(root, "Qualified private engines required");
const signer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(211));
const state = (): AccountSigningState => ({
  masterWeight: 1,
  thresholds: { low: 1, medium: 2, high: 3 },
  signers: [{
    key: xdr.SignerKey.signerKeyTypeEd25519(signer.rawPublicKey()),
    weight: 1,
  }],
});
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
  describe(`Signing fixture numeric/counter boundaries P${protocol}`, () => {
    it("rejects negative, overflow and malformed numeric fields without allocating an identity or changing the world", async () => {
      await Env.use(
        { profile, seed: "signing bounds identity continuity" },
        async (env) => {
          const owner = await env.accounts.create({
            balanceStroops: 100_000_000n,
          });
          const before = await env.snapshots.capture();
          for (
            const field of [
              "masterWeight",
              "low",
              "medium",
              "high",
              "signer",
            ] as const
          ) {
            for (
              const invalid of [
                -1,
                256,
                1.5,
                NaN,
                Infinity,
                "1",
                null,
                undefined,
                ...(field === "signer" ? [0] : []),
              ]
            ) {
              const input = state();
              if (field === "masterWeight") {
                input.masterWeight = invalid as number;
              } else if (field === "signer") {
                input.signers[0].weight = invalid as number;
              } else input.thresholds[field] = invalid as number;
              await assertRejects(
                () => env.accounts.configureSigning(owner.address, input),
                ERROR.InvalidArgument,
              );
              await assertRejects(() =>
                env.accounts.create({
                  balanceStroops: 100_000_000n,
                  signing: input,
                }), ERROR.InvalidArgument);
              assertEquals((await env.snapshots.capture()).bytes, before.bytes);
            }
          }
          const other = await Env.create({ profile });
          try {
            await other.snapshots.restore(before);
            const expected = await other.accounts.create({
              balanceStroops: 100_000_000n,
            });
            const actual = await env.accounts.create({
              balanceStroops: 100_000_000n,
            });
            assertEquals(actual.address, expected.address);
          } finally {
            await other.dispose();
          }
        },
      );
    });
    for (
      const boundary of [
        "subentry-overflow",
        "missing-signer-subentry",
        "sponsoring-overflow",
      ] as const
    ) {
      it(`rejects ${boundary} during a new signing edit without publishing a partial account`, async () => {
        await Env.use({ profile }, async (env) => {
          const owner = await env.accounts.create({
            balanceStroops: 100_000_000n,
          });
          const original = await env.accounts.get(owner.address);
          assert(original?.data.type === "account");
          const object = original.toXdrObject();
          assert(object.data.type === 0);
          if (boundary === "subentry-overflow") {
            object.data.account.numSubEntries = 0x7fffffff;
          }
          if (boundary === "missing-signer-subentry") {
            object.data.account.signers = [
              new xdr.Signer({ key: state().signers[0].key, weight: 1 })
                .toXdrObject(),
            ];
          }
          if (boundary === "sponsoring-overflow") {
            object.data.account.ext = xdr.AccountEntryExt.fromXdrObject({
              v: 1,
              v1: {
                liabilities: { buying: 0n, selling: 0n },
                ext: {
                  v: 2,
                  v2: {
                    numSponsored: 0,
                    numSponsoring: 0xffffffff,
                    signerSponsoringIDs: [],
                    ext: { v: 0 },
                  },
                },
              },
            }).toXdrObject();
          }
          // The explicit captured-state API preserves partial historical fields.
          // That is distinct from permitting an impossible new signing edit.
          const captured = xdr.LedgerEntry.fromXdrObject(object);
          await env.accounts.import(captured, { onExists: "replace" });
          const before = await env.snapshots.capture();
          const fragment = boundary === "subentry-overflow"
            ? "fixture subentry overflow"
            : boundary === "missing-signer-subentry"
            ? "inconsistent existing fixture signer state"
            : "fixture sponsorship counter overflow";
          await assertRejects(
            () => env.accounts.configureSigning(owner.address, state()),
            ERROR.BridgeFailure,
            fragment,
          );
          assertEquals((await env.snapshots.capture()).bytes, before.bytes);
          assertEquals(
            (await env.accounts.get(owner.address))?.toXDR(),
            captured.toXDR(),
          );
          await env.accounts.import(original, { onExists: "replace" });
          await env.accounts.configureSigning(owner.address, state());
          const recovered = await env.accounts.get(owner.address);
          assert(recovered?.data.type === "account");
          assertEquals(recovered.data.value.numSubEntries, 1);
          assertEquals(
            recovered.data.value.signers[0].key.toXDR(),
            state().signers[0].key.toXDR(),
          );
        });
      });
    }
  });
}
