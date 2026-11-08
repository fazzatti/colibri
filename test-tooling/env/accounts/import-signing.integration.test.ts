/** Exact native account identity across generated, imported and public registration fixtures. */
import { assert, assertEquals, assertRejects } from "@std/assert";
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
assert(root, "Qualified private engine root is required");
for (const [protocol, version] of [[28, "28-0-2"], [29, "29-0-1"]] as const) {
  const stem = `${root}/artifacts-p${protocol}/host-${version}`;
  const manifest = JSON.parse(await Deno.readTextFile(stem + ".json")) as
    & EngineManifest
    & { accountSigning?: string };
  assertEquals(manifest.accountSigning, "native-signing-fixture-v1");
  const zipped = await Deno.readFile(stem + ".wasm.gz");
  const profile = createEngineProfile(
    manifest,
    () => Promise.resolve(b64(zipped)),
  );
  describe(`Native account import bytes P${protocol}`, () => {
    it("matches generated/read/registered native bytes and rejects duplicate import without mutation", async () => {
      await Env.use({ profile }, async (env) => {
        const owner = await env.accounts.create({
          balanceStroops: 123n,
          sequence: 47n,
        });
        const entry = await env.accounts.get(owner.address);
        assert(entry?.data.type === "account");
        const original = entry.toXDR();
        const before = await env.snapshots.capture();
        await assertRejects(
          () => env.accounts.import(entry),
          ERROR.InvalidArgument,
          "Account import already exists",
        );
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
        const imported = await env.accounts.import(entry, {
          onExists: "replace",
        });
        assertEquals(imported.address, owner.address);
        assertEquals("keypair" in imported, false);
        assertEquals("signer" in imported, false);
        assertEquals(
          (await env.accounts.get(owner.address))?.toXDR(),
          original,
        );
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
        await Env.use({ profile }, async (other) => {
          const registered = await other.accounts.register({
            address: owner.address,
            balanceStroops: 123n,
            sequence: 47n,
          });
          assertEquals("keypair" in registered, false);
          assertEquals("signer" in registered, false);
          assertEquals(
            (await other.accounts.get(owner.address))?.toXDR(),
            original,
          );
        });
      });
    });
  });
}
