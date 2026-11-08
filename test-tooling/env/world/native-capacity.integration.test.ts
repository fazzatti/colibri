/** Real WASM infrastructure bounds are atomic and distinct from protocol results. */
import { assert, assertEquals } from "@std/assert";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { currentEngine } from "@/env/engine/profiles.ts";
import { pack, type Packet, unpack } from "@/env/engine/wire.ts";

interface Abi {
  memory: WebAssembly.Memory;
  env_alloc(length: number): number;
  env_free(pointer: number, length: number): void;
  env_request(pointer: number, length: number): bigint;
}
const FRAME = 16 * 1024 * 1024;
const METADATA = 2 * 1024 * 1024;
const BLOBS = 65536;
const encode = new TextEncoder();
const { describe, it } = recordColibriTests(import.meta.url);

function readResult(abi: Abi, result: bigint): Packet {
  const pointer = Number(result >> 32n);
  const length = Number(result & 0xffffffffn);
  assert(pointer > 0 && length > 0);
  try {
    return unpack(new Uint8Array(abi.memory.buffer, pointer, length));
  } finally {
    abi.env_free(pointer, length);
  }
}
function exchange(abi: Abi, frame: Uint8Array): Packet {
  const pointer = abi.env_alloc(frame.length);
  assert(pointer > 0, "the caller owns this bounded native allocation");
  let result: bigint;
  try {
    new Uint8Array(abi.memory.buffer, pointer, frame.length).set(frame);
    result = abi.env_request(pointer, frame.length);
  } finally {
    abi.env_free(pointer, frame.length);
  }
  return readResult(abi, result);
}
function raw(header: Uint8Array, length = header.length + 4): Uint8Array {
  assert(length >= header.length + 4);
  const frame = new Uint8Array(length);
  new DataView(frame.buffer).setUint32(0, header.length, true);
  frame.set(header, 4);
  return frame;
}
function frameAtMaximum(): Uint8Array {
  let payload = FRAME - 4;
  for (let attempt = 0; attempt < 8; attempt++) {
    const header = encode.encode(JSON.stringify({
      op: "metadata",
      blobLengths: [payload],
    }));
    if (4 + header.length + payload === FRAME) return raw(header, FRAME);
    payload = FRAME - 4 - header.length;
  }
  throw new Error("Unable to represent the exact native frame boundary");
}
function metadataAt(length: number): Uint8Array {
  const base = { op: "metadata", blobLengths: [], padding: "" };
  const fixed = encode.encode(JSON.stringify(base)).length;
  const header = encode.encode(JSON.stringify({
    ...base,
    padding: "a".repeat(length - fixed),
  }));
  assertEquals(header.length, length);
  return raw(header);
}

for (const profile of [host28Engine, currentEngine]) {
  describe(`Native infrastructure capacity P${profile.protocol}`, () => {
    it("preserves the world at exact ABI bounds and explicit infrastructure failures", async () => {
      const module = await WebAssembly.compile(
        (await profile.load()).slice().buffer,
      );
      const imports: WebAssembly.Imports = {};
      for (const entry of WebAssembly.Module.imports(module)) {
        assertEquals(entry.kind, "function");
        (imports[entry.module] ??= {})[entry.name] = () => {
          throw new Error(`Unexpected native tooling import ${entry.name}`);
        };
      }
      const instance = await WebAssembly.instantiate(module, imports);
      const abi = instance.exports as unknown as Abi;
      assert(abi.memory instanceof WebAssembly.Memory);
      for (const name of ["env_alloc", "env_free", "env_request"] as const) {
        assertEquals(typeof abi[name], "function");
      }
      assertEquals(exchange(abi, pack({ op: "init" })).meta.ok, true);
      const exported = exchange(abi, pack({ op: "export" }));
      assertEquals(exported.meta.ok, true);
      const config = exported.meta.config as Record<string, unknown>;
      assertEquals(config.envelope_auth, "enforce");
      assertEquals(config.contract_auth, "enforce");
      const baseline = pack(exported.meta, exported.blobs);
      const unchanged = () => {
        const after = exchange(abi, pack({ op: "export" }));
        assertEquals(pack(after.meta, after.blobs), baseline);
      };
      const controls: { name: string; outcome: string }[] = [];
      const positive = (name: string, input: Uint8Array) => {
        const result = exchange(abi, input);
        assertEquals(result.meta.ok, true);
        assertEquals(result.meta.maxFrameBytes, FRAME);
        assertEquals(result.meta.maxMetadataBytes, METADATA);
        assertEquals(result.meta.maxBlobs, BLOBS);
        unchanged();
        controls.push({ name, outcome: "native metadata success" });
      };
      const negative = (name: string, input: Uint8Array, error: string) => {
        const result = exchange(abi, input);
        assertEquals(result.meta.ok, false);
        assertEquals(result.meta.error, error);
        assertEquals(result.blobs, []);
        assertEquals(result.meta.transactionResult, undefined);
        unchanged();
        controls.push({ name, outcome: error });
      };
      positive("frame-at-16MiB", frameAtMaximum());
      for (const length of [0, FRAME + 1]) {
        assertEquals(abi.env_alloc(length), 0);
        unchanged();
        controls.push({
          name: `allocation-${length}`,
          outcome: "zero pointer",
        });
      }
      const unowned = readResult(abi, abi.env_request(0, FRAME + 1));
      assertEquals(unowned.meta.ok, false);
      assertEquals(unowned.meta.error, "invalid input allocation");
      assertEquals(unowned.blobs, []);
      unchanged();
      controls.push({
        name: "unowned-request",
        outcome: "invalid input allocation",
      });
      positive("metadata-at-2MiB", metadataAt(METADATA));
      negative(
        "metadata-above-2MiB",
        metadataAt(METADATA + 1),
        "invalid metadata length",
      );
      positive(
        "blob-count-at-65536",
        raw(encode.encode(JSON.stringify({
          op: "metadata",
          blobLengths: Array.from({ length: BLOBS }, () => 0),
        }))),
      );
      negative(
        "blob-count-above-65536",
        raw(encode.encode(JSON.stringify({
          op: "metadata",
          blobLengths: Array.from({ length: BLOBS + 1 }, () => 0),
        }))),
        "too many blobs",
      );
      positive("recovery", pack({ op: "metadata" }));
      assertEquals(controls.length, 9);
      const output = Deno.env.get("COLIBRI_INFRA_CAPACITY_RECEIPT_DIR");
      if (output) {
        await Deno.writeTextFile(
          `${output}/p${profile.protocol}-capacity.json`,
          JSON.stringify(
            {
              protocol: profile.protocol,
              engineSha256: profile.sha256,
              controls,
              snapshotsUnchanged: true,
              strictPoliciesUnchanged: true,
              protocolFailureClaimed: false,
              limitation:
                "Above-frame ABI allocation rejects before parsing. Native over-frame parser proof is a separate Rust test; no Core protocol comparison is inferred.",
            },
            null,
            2,
          ) + "\n",
        );
      }
    });
  });
}
