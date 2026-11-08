import {
  assert,
  assertEquals,
  assertNotStrictEquals,
  assertRejects,
  assertStrictEquals,
} from "@std/assert";
import { nativeToScVal } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { currentEngine, Env } from "@colibri/test-tooling/env";
import * as ERROR from "@colibri/test-tooling/env";
import { host28Engine, supportedEngines } from "@/mod.ts";
import manifest from "@/engines/host-28-0-2.json" with { type: "json" };

const { describe, it } = recordColibriTests(import.meta.url);
const fixture = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
const u32 = (value: number) => nativeToScVal(value, { type: "u32" });

async function deploy(env: Env): Promise<string> {
  const code = await env.contracts.install(fixture);
  return (await env.contracts.deploy({ code })).address;
}

async function digest(bytes: Uint8Array): Promise<string> {
  const result = new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes.slice().buffer),
  );
  return Array.from(result, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

interface LazyReport {
  beforeLoad: number;
  afterLoad: number;
  callsToFetch: number;
  protocol: number;
  byteLength: number;
  freshBuffers: boolean;
  retainedByte: number;
  error?: string;
}

async function inspectLazyLoad(): Promise<LazyReport> {
  // A fresh isolate avoids an earlier test's module or decompression cache.
  // The observer measures decompression/runtime fetch, not Deno's module reads.
  const source = `
    const NativeDecompression = globalThis.DecompressionStream;
    let count = 0;
    let callsToFetch = 0;
    globalThis.DecompressionStream = class extends NativeDecompression {
      constructor(format) { count += 1; super(format); }
    };
    globalThis.fetch = () => { callsToFetch += 1; throw new Error("Unexpected runtime fetch"); };
    try {
      const { host28Engine } = await import(${
    JSON.stringify(import.meta.resolve("@/mod.ts"))
  });
      const beforeLoad = count;
      const [first, second] = await Promise.all([host28Engine.load(), host28Engine.load()]);
      first[0] = 255;
      const third = await host28Engine.load();
      postMessage({ beforeLoad, afterLoad: count, callsToFetch,
        protocol: host28Engine.protocol, byteLength: third.length,
        freshBuffers: first.buffer !== second.buffer && second.buffer !== third.buffer,
        retainedByte: third[0] });
    } catch (error) { postMessage({ error: String(error?.stack ?? error) }); }
  `;
  const url = URL.createObjectURL(
    new Blob([source], { type: "text/javascript" }),
  );
  const worker = new Worker(url, {
    type: "module",
    name: "historical-catalog-load",
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<LazyReport>((resolve, reject) => {
      timeout = setTimeout(
        () => reject(new Error("Historical loader worker timed out")),
        15000,
      );
      worker.onmessage = (event: MessageEvent<LazyReport>) => {
        if (event.data.error) reject(new Error(event.data.error));
        else resolve(event.data);
      };
      worker.onerror = (event) => {
        event.preventDefault();
        reject(new Error(event.message));
      };
    });
  } finally {
    clearTimeout(timeout);
    worker.terminate();
    URL.revokeObjectURL(url);
  }
}

describe("Historical engine catalog protocol boundaries", () => {
  it("exports only the qualified P28 profile with an immutable release-pinned tuple", () => {
    assertEquals(Object.keys(supportedEngines), ["host-28.0.2"]);
    assertStrictEquals(supportedEngines["host-28.0.2"], host28Engine);
    assertEquals(supportedEngines["host-27.0.0"], undefined);
    assertEquals(supportedEngines[currentEngine.id], undefined);
    assertEquals({
      id: host28Engine.id,
      protocol: host28Engine.protocol,
      host: host28Engine.host,
      simulation: host28Engine.simulation,
      xdr: host28Engine.xdr,
      interpreter: host28Engine.interpreter,
      bridgeVersion: host28Engine.bridgeVersion,
      costModel: host28Engine.costModel,
      sha256: host28Engine.sha256,
      wasmBytes: host28Engine.wasmBytes,
    }, {
      id: "host-28.0.2",
      protocol: 28,
      host: "28.0.2",
      simulation: "28.0.2",
      xdr: "28.0.0",
      interpreter: "0.31.1-soroban.20.0.1",
      bridgeVersion: 9,
      costModel: "configurable-v1",
      sha256:
        "5308bc55a40a08a5bcf0ba3407c40873ca2ccc18dac6bf900a331428ba80a278",
      wasmBytes: 7600634,
    });
    assertEquals(manifest.sha256, host28Engine.sha256);
    assertEquals(manifest.byteLength, host28Engine.wasmBytes);
    assertEquals(
      manifest.engine,
      "host-28.0.2-simulation-28.0.2-xdr-28.0.0-test-ledger-v5",
    );
    assertEquals(manifest.snapshotSchema, 3);
    assert(Object.isFrozen(host28Engine));
    assert(Object.isFrozen(supportedEngines));
    assertEquals(Reflect.set(host28Engine, "protocol", 29), false);
    assertEquals(
      Reflect.set(supportedEngines, "host-27.0.0", host28Engine),
      false,
    );
    assertEquals(
      Reflect.deleteProperty(supportedEngines, host28Engine.id),
      false,
    );
  });

  it("defers decompression until selected and shares no mutable bytes from its cached payload", async () => {
    assertEquals(await inspectLazyLoad(), {
      beforeLoad: 0,
      afterLoad: 1,
      callsToFetch: 0,
      protocol: 28,
      byteLength: host28Engine.wasmBytes,
      freshBuffers: true,
      retainedByte: 0,
    });
  });

  it("loads integrity-pinned independent copies and rejects corrupted historical bytes", async () => {
    const [first, second] = await Promise.all([
      host28Engine.load(),
      host28Engine.load(),
    ]);
    assertNotStrictEquals(first.buffer, second.buffer);
    assertEquals(await digest(first), manifest.sha256);
    assertEquals(first.length, manifest.byteLength);
    first[0] ^= 0xff;
    const third = await host28Engine.load();
    assertEquals(second, third);
    assertEquals(await digest(third), host28Engine.sha256);
    const failure = await assertRejects(() =>
      Env.create({ profile: host28Engine, wasm: first })
    );
    assert(failure instanceof ERROR.EnvError);
    assertEquals(failure.code, ERROR.Code.ENGINE);
    await Env.use({ profile: host28Engine, wasm: second }, (env) => {
      assertEquals(env.ledger.info().protocol, 28);
      assertEquals(env.inspect().engine.sha256, manifest.sha256);
    });
  });

  it("deploys actual guest WASM through public Env and keeps historical protocol fixed", async () => {
    await Env.use(
      { profile: host28Engine, seed: "catalog-execution" },
      async (env) => {
        const contract = await deploy(env);
        const receipt = await env.contracts.invoke({
          contract,
          method: "put",
          args: [u32(28)],
        });
        assertEquals(receipt.value, 28);
        assertEquals(receipt.events.length, 1);
        assert(receipt.instructions > 0);
        assertEquals(
          (await env.contracts.invoke({ contract, method: "get" })).value,
          28,
        );
        const before = await env.snapshots.capture();
        await assertRejects(() => env.ledger.upgrade(29), ERROR.Unsupported);
        assertEquals(env.ledger.info().protocol, 28);
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
      },
    );
  });

  it("rejects P28/P29 snapshot exchange in both directions without changing either world", async () => {
    const options = {
      seed: "catalog-snapshot",
      networkPassphrase: "Catalog profile boundary",
    };
    await Env.use(
      { ...options, profile: host28Engine },
      (historical) =>
        Env.use({ ...options, profile: currentEngine }, async (current) => {
          const [oldContract, newContract] = await Promise.all([
            deploy(historical),
            deploy(current),
          ]);
          await Promise.all([
            historical.contracts.invoke({
              contract: oldContract,
              method: "put",
              args: [u32(28)],
            }),
            current.contracts.invoke({
              contract: newContract,
              method: "put",
              args: [u32(29)],
            }),
          ]);
          const [oldSnapshot, newSnapshot] = await Promise.all([
            historical.snapshots.capture(),
            current.snapshots.capture(),
          ]);
          for (
            const [env, foreign, before] of [
              [historical, newSnapshot, oldSnapshot],
              [current, oldSnapshot, newSnapshot],
            ] as const
          ) {
            for (
              const operation of [
                () => env.snapshots.import(foreign.bytes),
                () => env.snapshots.restore(foreign),
                () => env.snapshots.fork(foreign),
              ]
            ) {
              const failure = await assertRejects(operation);
              assert(failure instanceof ERROR.EnvError);
              assertEquals(failure.code, ERROR.Code.SNAPSHOT);
              assertEquals((await env.snapshots.capture()).bytes, before.bytes);
            }
          }
          assertEquals(
            (await historical.contracts.invoke({
              contract: oldContract,
              method: "get",
            })).value,
            28,
          );
          assertEquals(
            (await current.contracts.invoke({
              contract: newContract,
              method: "get",
            })).value,
            29,
          );
        }),
    );
  });

  it("isolates current and historical storage, controls and lifecycle under concurrent calls", async () => {
    const options = {
      seed: "catalog-isolation",
      networkPassphrase: "Catalog concurrent worlds",
    };
    await Env.use(
      { ...options, profile: host28Engine },
      (historical) =>
        Env.use({ ...options, profile: currentEngine }, async (current) => {
          const [oldContract, newContract] = await Promise.all([
            deploy(historical),
            deploy(current),
          ]);
          assertEquals(
            oldContract,
            newContract,
            "Matching fixture identities make shared-state leaks observable",
          );
          for (let round = 0; round < 4; round++) {
            const oldValue = 280 + round;
            const newValue = 290 + round;
            await Promise.all([
              historical.contracts.invoke({
                contract: oldContract,
                method: "put",
                args: [u32(oldValue)],
              }),
              current.contracts.invoke({
                contract: newContract,
                method: "put",
                args: [u32(newValue)],
              }),
            ]);
            const [oldRead, newRead] = await Promise.all([
              historical.contracts.invoke({
                contract: oldContract,
                method: "get",
              }),
              current.contracts.invoke({
                contract: newContract,
                method: "get",
              }),
            ]);
            assertEquals(oldRead.value, oldValue);
            assertEquals(newRead.value, newValue);
          }
          await Promise.all([
            historical.testing.ledger.set({
              sequence: 128,
              timestamp: 9007199254741028n,
            }),
            current.testing.ledger.set({
              sequence: 129,
              timestamp: 9007199254741029n,
            }),
          ]);
          assertEquals(historical.ledger.info(), {
            sequence: 128,
            timestamp: 9007199254741028n,
            protocol: 28,
          });
          assertEquals(current.ledger.info(), {
            sequence: 129,
            timestamp: 9007199254741029n,
            protocol: 29,
          });
          const currentBefore = await current.snapshots.capture();
          await historical.reset();
          assertEquals(
            (await current.snapshots.capture()).bytes,
            currentBefore.bytes,
          );
          await historical.dispose();
          assertEquals(
            (await current.contracts.invoke({
              contract: newContract,
              method: "get",
            })).value,
            293,
          );
        }),
    );
  });

  it("refuses a historical descriptor that falsely advertises the current protocol", async () => {
    const failure = await assertRejects(() =>
      Env.create({
        profile: { ...host28Engine, protocol: currentEngine.protocol },
      })
    );
    assert(failure instanceof ERROR.EnvError);
    assertEquals(failure.code, ERROR.Code.ENGINE);
    assertEquals(host28Engine.protocol, 28);
  });
});
