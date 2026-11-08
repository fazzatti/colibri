import { assertEquals } from "@std/assert";
import { currentEngine } from "@colibri/test-tooling/env";
import { host28Engine } from "@/mod.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

const { describe, it } = recordColibriTests(import.meta.url);
async function digest(bytes: Uint8Array): Promise<string> {
  const result = new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes.slice().buffer),
  );
  return Array.from(result, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

describe("Bundled engine delivery integrity", () => {
  it("keeps bundled metadata, raw WASM, gzip and portable module payloads coherent", async () => {
    for (const profile of [host28Engine, currentEngine]) {
      const stem = profile.protocol === 28
        ? "./engines/host-28-0-2"
        : "../test-tooling/env/engine/artifacts/host-29-0-1";
      const declared = JSON.parse(
        await Deno.readTextFile(new URL(`${stem}.json`, import.meta.url)),
      );
      const raw = await Deno.readFile(new URL(`${stem}.wasm`, import.meta.url));
      const gzip = await Deno.readFile(
        new URL(`${stem}.wasm.gz`, import.meta.url),
      );
      const decompressed = new Uint8Array(
        await new Response(
          new Blob([gzip]).stream().pipeThrough(
            new DecompressionStream("gzip"),
          ),
        ).arrayBuffer(),
      );
      assertEquals(declared.protocol, profile.protocol);
      assertEquals(declared.contractAuthPolicy, "explicit-policy-v1");
      assertEquals(declared.sha256, profile.sha256);
      assertEquals(declared.byteLength, raw.length);
      assertEquals(await digest(raw), profile.sha256);
      assertEquals(decompressed, raw);
      // load() decodes the actual portable module payload, without instantiating WASM.
      assertEquals(await profile.load(), raw);
    }
  });
});
