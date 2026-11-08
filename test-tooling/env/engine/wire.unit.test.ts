/** Deterministic packet framing acceptance independent of the host runtime. */
import { assertEquals, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { hex } from "@/env/engine/codec.ts";
import { pack, unpack } from "@/env/engine/wire.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const encode = new TextEncoder();
const equal = assertEquals;
function rejects(action: () => unknown, message: string): void {
  assertThrows(action, Error, undefined, message);
}

describe("Env packet framing", () => {
  it("P01 wire framing preserves 128 seeded binary cases and rejects malformed lengths", () => {
    let state = 0x81234567;
    const next = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state;
    };
    for (let caseId = 0; caseId < 128; caseId++) {
      const blobs = Array.from(
        { length: next() % 6 },
        () => Uint8Array.from({ length: next() % 65 }, () => next() & 255),
      );
      const frame = pack({ caseId, exact: "9007199254740993" }, blobs);
      const backing = new Uint8Array(frame.length + 13);
      backing.set(frame, 7);
      const decoded = unpack(backing.subarray(7, 7 + frame.length));
      equal(decoded.meta.caseId, caseId, "Metadata changed");
      equal(
        decoded.meta.exact,
        "9007199254740993",
        "Decimal string lost precision",
      );
      equal(decoded.blobs.length, blobs.length, "Blob count changed");
      blobs.forEach((blob, index) =>
        equal(hex(decoded.blobs[index]), hex(blob), "Blob changed")
      );
      rejects(
        () => unpack(new Uint8Array([...frame, 0])),
        "Trailing bytes accepted",
      );
    }
    for (
      const lengths of [
        [-1],
        [1.5],
        ["1"],
        [null],
        [true],
        [9007199254740992],
        [
          1,
        ],
      ]
    ) {
      const header = encode.encode(JSON.stringify({ blobLengths: lengths }));
      const frame = new Uint8Array(4 + header.length);
      new DataView(frame.buffer).setUint32(0, header.length, true);
      frame.set(header, 4);
      rejects(
        () => unpack(frame),
        `Malformed lengths accepted: ${JSON.stringify(lengths)}`,
      );
    }
  });
});
