import { assert, assertEquals } from "@std/assert";
import { Operation, xdr } from "stellar-sdk";
import { createClassicTransactionPipeline } from "@colibri/core/classic-transaction";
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
  describe(`Normal Colibri SetOptions workflow P${protocol}`, () => {
    it("signs and submits through the ordinary pipeline using actual resulting HIGH authority", async () => {
      await Env.use({ profile, enforceTimeout: false }, async (env) => {
        const owner = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
        });
        const initial = await env.accounts.get(owner.address);
        assert(initial?.data.type === "account");
        const before = initial.data.value;
        assertEquals(before.ext.type, "v0");
        const send = createClassicTransactionPipeline({
          networkConfig: env.networkConfig,
        });
        await send({
          operations: [
            Operation.setOptions({ masterWeight: 2, highThreshold: 2 }),
          ],
          config: {
            source: owner.address,
            fee: "1000",
            timeout: 0,
            signers: [owner.signer],
          },
        });
        const changed = await env.accounts.get(owner.address);
        assert(changed?.data.type === "account");
        assertEquals(
          changed.data.value.thresholds.toBytes(),
          new Uint8Array([2, 0, 0, 2]),
        );
        assertEquals(changed.data.value.seqNum, before.seqNum + 1n);
        assertEquals(changed.data.value.balance, before.balance - 100n);
        // Reuse the normal callable binding and the same signer; the native
        // ledger's new weight2/HIGH2 state, rather than a fixture edit, authorizes it.
        await send({
          operations: [Operation.setOptions({ medThreshold: 2 })],
          config: {
            source: owner.address,
            fee: "1000",
            timeout: 0,
            signers: [owner.signer],
          },
        });
        const final = await env.accounts.get(owner.address);
        assert(final?.data.type === "account");
        assertEquals(
          final.data.value.thresholds.toBytes(),
          new Uint8Array([2, 0, 2, 2]),
        );
        assertEquals(final.data.value.seqNum, before.seqNum + 2n);
        assertEquals(final.data.value.balance, before.balance - 200n);
        assertEquals(final.data.value.signers, before.signers);
        // P28/P29 sequence advancement canonically promotes V0 to V1/V2/V3.
        // Check the exact expected promotion and every unrelated native field,
        // rather than incorrectly requiring the old extension bytes to survive.
        const ledger = env.ledger.info();
        const expected = initial.toXdrObject();
        assert(expected.data.type === 0);
        expected.lastModifiedLedgerSeq = ledger.sequence;
        expected.data.account.balance = before.balance - 200n;
        expected.data.account.seqNum = before.seqNum + 2n;
        expected.data.account.thresholds = new Uint8Array([2, 0, 2, 2]);
        expected.data.account.ext = xdr.AccountEntryExt.fromXdrObject({
          v: 1,
          v1: {
            liabilities: { buying: 0n, selling: 0n },
            ext: {
              v: 2,
              v2: {
                numSponsored: 0,
                numSponsoring: 0,
                signerSponsoringIDs: [],
                ext: {
                  v: 3,
                  v3: {
                    ext: { v: 0 },
                    seqLedger: ledger.sequence,
                    seqTime: ledger.timestamp,
                  },
                },
              },
            },
          },
        }).toXdrObject();
        assertEquals(
          final.toXDR(),
          xdr.LedgerEntry.fromXdrObject(expected).toXDR(),
        );
      });
    });
  });
}
