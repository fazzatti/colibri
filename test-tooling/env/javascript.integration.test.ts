import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Env, hostFunction, nativeToScVal } from "@/env/env.ts";
import * as ERROR from "@/env/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const wasm = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);

describe("Env JavaScript caller contracts", () => {
  it("converts malformed public contract/source inputs into stable typed argument failures", async () => {
    const env = await Env.create();
    try {
      const code = await env.contracts.install(wasm);
      const before = await env.snapshots.capture();
      await assertRejects(
        () => env.contracts.invoke({ contract: "invalid", method: "get" }),
        ERROR.InvalidArgument,
      );
      await assertRejects(
        () => env.contracts.simulate({ contract: "invalid", method: "get" }),
        ERROR.InvalidArgument,
      );
      await assertRejects(
        () => env.contracts.deploy({ code, source: "invalid" }),
        ERROR.InvalidArgument,
      );
      assertThrows(
        () => hostFunction({ contract: "invalid", method: "get" }),
        ERROR.InvalidArgument,
      );
      assertEquals((await env.snapshots.capture()).bytes, before.bytes);
    } finally {
      await env.dispose();
    }
  });

  it("isolates concurrent worlds and deterministic account/contract identities", async () => {
    const worlds = await Promise.all(
      Array.from({ length: 8 }, () => Env.create({ seed: "parallel-world" })),
    );
    try {
      const results = await Promise.all(worlds.map(async (env, index) => {
        const account = await env.accounts.create({
          balanceStroops: BigInt(index),
        });
        const contract = await env.contracts.deploy({
          code: await env.contracts.install(wasm),
        });
        await env.contracts.invoke({
          contract: contract.address,
          method: "put",
          args: [nativeToScVal(index + 1, { type: "u32" })],
        });
        return {
          account: account.address,
          contract: contract.address,
          value: (await env.contracts.invoke({
            contract: contract.address,
            method: "get",
          })).value,
        };
      }));
      assertEquals(new Set(results.map((result) => result.account)).size, 1);
      assertEquals(new Set(results.map((result) => result.contract)).size, 1);
      assertEquals(results.map((result) => result.value), [
        1,
        2,
        3,
        4,
        5,
        6,
        7,
        8,
      ]);
      assert(worlds.every((env) => env.inspect().memoryBytes > 0));
    } finally {
      await Promise.all(worlds.map((env) => env.dispose()));
    }
  });
});
