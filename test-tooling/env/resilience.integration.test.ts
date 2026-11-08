import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { stub } from "@std/testing/mock";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Address,
  b64,
  Env,
  hex,
  nativeToScVal,
  sha,
  unb64,
} from "@/env/env.ts";
import * as ERROR from "@/env/error.ts";
import { pack, type Packet, unpack } from "@/env/engine/wire.ts";
import { HostEnv } from "@/env/world/host-env.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const wasm = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);

describe("Env validation and lifecycle failure recovery", () => {
  it("enforces supplied auth during simulation without consuming its nonce", async () => {
    const env = await Env.create();
    try {
      const account = await env.accounts.create({
        balanceStroops: 1000000000n,
      });
      const contract = await env.contracts.deploy({
        code: await env.contracts.install(wasm),
      });
      const call = {
        contract: contract.address,
        method: "auth_put",
        args: [
          Address.fromString(account.address).toScVal(),
          nativeToScVal(17, { type: "u32" }),
        ],
      };
      const recording = await env.contracts.simulate(call);
      const signed = await env.testing.auth.sign(
        recording.auth[0],
        account.keypair,
        110,
      );
      const before = await env.snapshots.capture();
      assertEquals(
        (await env.contracts.simulate({ ...call, auth: [signed] })).value,
        17,
      );
      assertEquals((await env.snapshots.capture()).bytes, before.bytes);
      assertEquals(
        (await env.contracts.invoke({ ...call, auth: [signed] })).value,
        17,
      );
      await assertRejects(
        () => env.contracts.invoke({ ...call, auth: [signed] }),
        ERROR.HostExecutionError,
      );
    } finally {
      await env.dispose();
    }
  });

  it("rejects mismatched ledger keys through import and fork before allocating a usable child", async () => {
    const env = await Env.create();
    try {
      await env.accounts.create({ name: "first", balanceStroops: 1n });
      await env.accounts.create({ name: "second", balanceStroops: 2n });
      const before = await env.snapshots.capture();
      const envelope = JSON.parse(new TextDecoder().decode(before.bytes));
      const state = unpack(unb64(envelope.payload.engine)) as Packet<
        { entries: { value: number }[] }
      >;
      assertEquals(state.meta.entries.length, 2);
      state.meta.entries[0].value = state.meta.entries[1].value;
      envelope.payload.engine = b64(pack(state.meta, state.blobs));
      const encoder = new TextEncoder();
      envelope.digest = hex(
        sha(encoder.encode(JSON.stringify(envelope.payload))),
      );
      const invalid = { bytes: encoder.encode(JSON.stringify(envelope)) };
      await assertRejects(
        () => env.snapshots.import(invalid.bytes),
        ERROR.SnapshotError,
      );
      await assertRejects(
        () => env.snapshots.fork(invalid),
        ERROR.SnapshotError,
      );
      assertEquals((await env.snapshots.capture()).bytes, before.bytes);
    } finally {
      await env.dispose();
    }
  });

  it("disposes a successfully allocated child if its subsequent restore fails", async () => {
    const parent = await Env.create();
    let child: HostEnv | undefined;
    const originalCreate = HostEnv.create.bind(HostEnv);
    const failure = new ERROR.SnapshotError("Injected child restore failure");
    // Fork allocation belongs to the raw host; inject failure after its real
    // allocation so the public facade still proves cleanup and parent atomicity.
    const create = stub(HostEnv, "create", async (options) => {
      child = await originalCreate(options);
      child.snapshots.restore = () => Promise.reject(failure);
      return child;
    });
    try {
      const before = await parent.snapshots.capture();
      const thrown = await assertRejects(
        () => parent.snapshots.fork(before),
        ERROR.SnapshotError,
      );
      assertStrictEquals(thrown, failure);
      assert(child);
      assertThrows(() => child!.inspect(), ERROR.Disposed);
      assertEquals((await parent.snapshots.capture()).bytes, before.bytes);
    } finally {
      create.restore();
      await child?.dispose();
      await parent.dispose();
    }
  });
});
