import { assert, assertEquals } from "@std/assert";
import { describe, it } from "@std/testing/bdd";
import { Buffer } from "node:buffer";
import { wasmSha256 } from "../../test-tooling/env/generated/abi.ts";
import release from "./testkit-release.json" with { type: "json" };

describe("published Testkit bindings", () => {
  it("ships the pinned Wasm and maps each ledger export into the TypeScript implementation", async () => {
    const dir = new URL("../../test-tooling/env/generated/", import.meta.url);
    const bytes = await Deno.readFile(new URL("stellar-test-ledger.wasm", dir));
    const provenance = await Deno.readTextFile(new URL("README.md", dir));
    assert(
      provenance.includes(
        "https://crates.io/crates/stellar-colibri-testkit/1.1.0",
      ),
    );
    for (const pin of Object.values(release)) assert(provenance.includes(pin));
    assertEquals(wasmSha256, release.wasm);
    const checksum = await crypto.subtle.digest("SHA-256", bytes);
    assertEquals(Buffer.from(checksum).toString("hex"), release.wasm);
    const module = await WebAssembly.compile(bytes);
    const functions = WebAssembly.Module.exports(module)
      .filter(({ name, kind }) =>
        kind === "function" && name.includes("webenv_")
      )
      .map(({ name }) => name).sort();
    const source = await Deno.readTextFile(
      new URL("../../test-tooling/env/ledger.ts", import.meta.url),
    );
    const calls = new Set(
      Array.from(
        source.matchAll(/\bhost\.api\.((?:__wbg_)?webenv_\w+)\s*\(/g),
        ([, name]) => name,
      ),
    );
    assert(functions.length > 0);
    assertEquals([...calls].sort(), functions);
  });

  it("uses the tagged guest and its exact Rust source for host metering", async () => {
    // A compiler or source change can affect host budgets even with the same ABI.
    for (
      const [path, expected] of [
        [
          "contracts/testkit-counter/src/lib.rs",
          "08336bf7eb8cfb117d8ce9c6bae7062ed75726eaa4f08b6f7159df98060a5c74",
        ],
        [
          "tests/compiled-contracts/testkit-counter.wasm",
          "d968511e368613355c0e8aea2ad419c6bea98b35b03dd89955190a134d8b900a",
        ],
      ]
    ) {
      const bytes = await Deno.readFile(
        new URL("../../_internal/" + path, import.meta.url),
      );
      const hash = await crypto.subtle.digest("SHA-256", bytes);
      assertEquals(Buffer.from(hash).toString("hex"), expected, path);
    }
  });
});
