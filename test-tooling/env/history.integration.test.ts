import { assert, assertEquals } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Env, nativeToScVal } from "@/env/env.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const wasm = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/storage-delete/contract.wasm",
    ),
  ),
);

describe("Env snapshot history capacity", () => {
  it("keeps large successful event results while retaining round-trippable snapshots", async () => {
    const env = await Env.create();
    let fork: Env | undefined;
    try {
      const contract = await env.contracts.deploy({
        code: await env.contracts.install(wasm),
      });
      const emit = (size: number) =>
        env.contracts.invoke({
          contract: contract.address,
          method: "emit",
          args: [nativeToScVal(new Uint8Array(size))],
        });
      for (let index = 0; index < 20; index++) {
        const receipt = await emit(1024 * 1024);
        assertEquals(receipt.events.length, 1);
      }
      assertEquals(env.inspect().history.length, 1);
      const snapshot = await env.snapshots.capture();
      assert(snapshot.bytes.length < 24 * 1024 * 1024);
      const imported = await env.snapshots.import(snapshot.bytes);
      await env.snapshots.restore(imported);
      assertEquals((await env.snapshots.capture()).bytes, snapshot.bytes);
      fork = await env.snapshots.fork(snapshot);
      assertEquals((await fork.snapshots.capture()).bytes, snapshot.bytes);

      const oversized = await emit(2 * 1024 * 1024);
      assertEquals(oversized.events.length, 1);
      assertEquals(env.inspect().history, []);
      const withoutHistory = await env.snapshots.capture();
      await env.snapshots.restore(
        await env.snapshots.import(withoutHistory.bytes),
      );
      await env.testing.ledger.set({ sequence: 99 });
      await emit(1024);
      await env.testing.ledger.set({ sequence: 98 });
      await emit(1024);
      assertEquals(env.inspect().history.map((row) => row.sequence), [99, 98]);
      await env.snapshots.restore(await env.snapshots.capture());
      assertEquals(fork.inspect().history.length, 1);
    } finally {
      await fork?.dispose();
      await env.dispose();
    }
  });
});
