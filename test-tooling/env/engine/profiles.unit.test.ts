import {
  assertEquals,
  assertNotStrictEquals,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { b64, hex, sha } from "@/env/engine/codec.ts";
import * as ERROR from "@/env/error.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
  validateProfile,
  verifyEngineBytes,
  verifyEngineMetadata,
} from "@/env/engine/profiles.ts";
import type { EngineProfile } from "@/env/types.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const bytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
const manifest: EngineManifest = {
  protocol: 29,
  host: "29.0.1",
  simulation: "29.0.1",
  xdr: "28.0.0",
  interpreter: "0.31.1-soroban.29.0.0",
  bridgeVersion: 5,
  costModel: "configurable-v1",
  sha256: hex(sha(bytes)),
  byteLength: bytes.length,
};
async function compressed(): Promise<string> {
  const stream = new Blob([bytes]).stream().pipeThrough(
    new CompressionStream("gzip"),
  );
  return b64(new Uint8Array(await new Response(stream).arrayBuffer()));
}

describe("Env pinned engine profiles", () => {
  it("loads compressed bytes lazily, shares concurrent work and returns detached copies", async () => {
    let calls = 0;
    const profile = createEngineProfile(manifest, () => {
      calls++;
      return compressed();
    });
    assertEquals(calls, 0);
    assertEquals(profile.id, "host-29.0.1");
    const [first, second] = await Promise.all([profile.load(), profile.load()]);
    assertEquals(calls, 1);
    assertEquals(first, bytes);
    assertEquals(second, bytes);
    assertNotStrictEquals(first.buffer, second.buffer);
    first.fill(255);
    assertEquals(await profile.load(), bytes);
    assertEquals(calls, 1);
  });

  it("rejects corrupt compression and retries loading after an explicit later request", async () => {
    let calls = 0;
    const profile = createEngineProfile(
      manifest,
      () => ++calls === 1 ? Promise.resolve("!") : compressed(),
    );
    await assertRejects(() => profile.load(), ERROR.EngineError);
    assertEquals(await profile.load(), bytes);
    assertEquals(calls, 2);
    const broken = createEngineProfile(
      manifest,
      () => Promise.resolve(b64(bytes)),
    );
    await assertRejects(() => broken.load(), ERROR.EngineError);
  });

  it("rejects engine length and digest mismatches, including valid compressed wrong bytes", async () => {
    const profile = createEngineProfile(manifest, compressed);
    verifyEngineBytes(profile, bytes);
    assertThrows(
      () => verifyEngineBytes(profile, new Uint8Array()),
      ERROR.EngineError,
    );
    assertThrows(
      () => verifyEngineBytes(profile, bytes.map(() => 99)),
      ERROR.EngineError,
    );
    const wrong = createEngineProfile(
      { ...manifest, sha256: "0".repeat(64) },
      compressed,
    );
    await assertRejects(() => wrong.load(), ERROR.EngineError);
  });

  it("freezes a detached profile and rejects malformed manifest controls", () => {
    const source = { ...currentEngine };
    const result = validateProfile(source);
    source.id = "changed";
    assertEquals(result.id, currentEngine.id);
    assertEquals(Object.isFrozen(result), true);
    for (
      const change of [
        { protocol: -1 },
        { wasmBytes: 64 * 1024 * 1024 + 1 },
        { host: "" },
        { bridgeVersion: 3 },
        { bridgeVersion: 4 },
        { bridgeVersion: 10 },
        { sha256: "XYZ" },
        { load: undefined },
      ]
    ) {
      assertThrows(
        () => validateProfile({ ...currentEngine, ...change } as EngineProfile),
        ERROR.EnvError,
      );
    }
  });

  it("qualifies every running engine tuple member and declared snapshot/application capability", () => {
    assertEquals(
      validateProfile({ ...currentEngine, bridgeVersion: 5 }).bridgeVersion,
      5,
    );
    assertEquals(
      validateProfile({ ...currentEngine, bridgeVersion: 6 }).bridgeVersion,
      6,
    );
    for (const bridgeVersion of [7, 8, 9]) {
      assertEquals(
        validateProfile({ ...currentEngine, bridgeVersion }).bridgeVersion,
        bridgeVersion,
      );
    }
    const meta = {
      protocol: currentEngine.protocol,
      host: currentEngine.host,
      simulation: currentEngine.simulation,
      xdr: currentEngine.xdr,
      interpreter: currentEngine.interpreter,
      bridgeVersion: currentEngine.bridgeVersion,
      costModel: currentEngine.costModel,
      snapshotSchema: 3,
      transactionApplication: false,
      modeledTransactionApplication: "single-source-soroban-v1",
      envelopeAuthorization: "rust-signatures-v1",
      authorizationContexts: "account-prestate-v1",
      accountInitialization: "core-initialization-v1",
    };
    verifyEngineMetadata(currentEngine, { meta, blobs: [] });
    for (
      const key of [
        "protocol",
        "host",
        "simulation",
        "xdr",
        "interpreter",
        "bridgeVersion",
        "costModel",
      ] as const
    ) {
      assertThrows(
        () =>
          verifyEngineMetadata(currentEngine, {
            meta: { ...meta, [key]: "mismatch" },
            blobs: [],
          }),
        ERROR.EngineError,
      );
    }
    assertThrows(
      () =>
        verifyEngineMetadata(currentEngine, {
          meta: { ...meta, snapshotSchema: 1 },
          blobs: [],
        }),
      ERROR.EngineError,
    );
    assertThrows(
      () =>
        verifyEngineMetadata(currentEngine, {
          meta: { ...meta, transactionApplication: true },
          blobs: [],
        }),
      ERROR.EngineError,
    );
    assertThrows(
      () =>
        verifyEngineMetadata(currentEngine, {
          meta: { ...meta, modeledTransactionApplication: "canonical-core" },
          blobs: [],
        }),
      ERROR.EngineError,
    );
    for (
      const envelopeAuthorization of [undefined, false, "adapter-assertion", ""]
    ) {
      assertThrows(
        () =>
          verifyEngineMetadata(currentEngine, {
            meta: { ...meta, envelopeAuthorization },
            blobs: [],
          }),
        ERROR.EngineError,
      );
    }
    for (
      const authorizationContexts of [undefined, false, "adapter-assertion", ""]
    ) {
      assertThrows(
        () =>
          verifyEngineMetadata(currentEngine, {
            meta: { ...meta, authorizationContexts },
            blobs: [],
          }),
        ERROR.EngineError,
      );
    }
    for (
      const accountInitialization of [
        undefined,
        false,
        "legacy-zero-sequence",
        "",
      ]
    ) {
      assertThrows(
        () =>
          verifyEngineMetadata(currentEngine, {
            meta: { ...meta, accountInitialization },
            blobs: [],
          }),
        ERROR.EngineError,
      );
    }
  });
});
