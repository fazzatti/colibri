import { assertEquals, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import * as ERROR from "@/env/error.ts";
import { pack, unpack } from "@/env/engine/wire.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const encoder = new TextEncoder();
function rawFrame(header: Uint8Array, payload = new Uint8Array()): Uint8Array {
  const frame = new Uint8Array(4 + header.length + payload.length);
  new DataView(frame.buffer).setUint32(0, header.length, true);
  frame.set(header, 4);
  frame.set(payload, 4 + header.length);
  return frame;
}

describe("Env malformed and bounded frames", () => {
  it("rejects incomplete frame prefixes and truncated metadata", () => {
    for (let length = 0; length < 4; length++) {
      assertThrows(() => unpack(new Uint8Array(length)), ERROR.BridgeFailure);
    }
    const frame = new Uint8Array(4);
    new DataView(frame.buffer).setUint32(0, 1, true);
    assertThrows(() => unpack(frame), ERROR.BridgeFailure);
  });

  it("requires valid UTF-8 JSON object metadata and an explicit blob length array", () => {
    for (
      const header of [
        new Uint8Array([255]),
        encoder.encode("{"),
        ...[
          "null",
          "[]",
          "0",
          "true",
          '"string"',
          "{}",
          '{"blobLengths":null}',
          '{"blobLengths":1}',
        ].map((value) => encoder.encode(value)),
      ]
    ) {
      assertThrows(() => unpack(rawFrame(header)), ERROR.BridgeFailure);
    }
  });

  it("returns detached blob storage and handles empty blobs at arbitrary offsets", () => {
    const frame = pack({ id: 1 }, [
      new Uint8Array([3, 4]),
      new Uint8Array(),
      new Uint8Array([8]),
    ]);
    const restored = unpack(frame);
    frame.fill(0);
    assertEquals(restored.meta.id, 1);
    assertEquals(restored.blobs, [
      new Uint8Array([3, 4]),
      new Uint8Array(),
      new Uint8Array([8]),
    ]);
    assertEquals(unpack(pack({})).blobs, []);
  });

  it("enforces frame, metadata and blob-count limits before accepting untrusted controls", () => {
    const overFrame = new Uint8Array(16 * 1024 * 1024 + 1);
    assertThrows(() => unpack(overFrame), ERROR.BridgeFailure);
    assertThrows(() => pack({}, [overFrame]), ERROR.BridgeFailure);
    const overMetadata = "a".repeat(2 * 1024 * 1024);
    assertThrows(() => pack({ padding: overMetadata }), ERROR.BridgeFailure);
    assertThrows(
      () =>
        unpack(
          rawFrame(
            encoder.encode(
              JSON.stringify({ blobLengths: [], padding: overMetadata }),
            ),
          ),
        ),
      ERROR.BridgeFailure,
    );
    const overBlobs = Array.from({ length: 65537 }, () => new Uint8Array());
    assertThrows(() => pack({}, overBlobs), ERROR.BridgeFailure);
    assertThrows(
      () =>
        unpack(
          rawFrame(
            encoder.encode(JSON.stringify({
              blobLengths: overBlobs.map(() => 0),
            })),
          ),
        ),
      ERROR.BridgeFailure,
    );
  });

  it("reports nonserializable control metadata through a typed bridge failure", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    assertThrows(() => pack(circular), ERROR.BridgeFailure);
    assertThrows(() => pack({ counter: 1n }), ERROR.BridgeFailure);
  });
});
