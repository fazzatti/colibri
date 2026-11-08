import { assertEquals, assertNotStrictEquals, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  b64,
  hex,
  integer,
  sha,
  textOption,
  unb64,
  unsigned,
  vector,
} from "@/env/engine/codec.ts";
import * as ERROR from "@/env/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const encoder = new TextEncoder();

describe("Env binary codecs", () => {
  it("matches canonical RFC 4648 base64 vectors including empty input", () => {
    for (
      const [plain, encoded] of [
        ["", ""],
        ["f", "Zg=="],
        ["fo", "Zm8="],
        ["foo", "Zm9v"],
        ["foob", "Zm9vYg=="],
        ["fooba", "Zm9vYmE="],
        ["foobar", "Zm9vYmFy"],
      ]
    ) {
      const bytes = encoder.encode(plain);
      assertEquals(b64(bytes), encoded);
      assertEquals(unb64(encoded), bytes);
    }
  });

  it("round-trips every byte value across chunk and sliced-buffer boundaries", () => {
    const backing = Uint8Array.from(
      { length: 65547 },
      (_, index) => index & 255,
    );
    const bytes = backing.subarray(5, 65542);
    const restored = unb64(b64(bytes));
    assertEquals(restored, bytes);
    assertNotStrictEquals(restored.buffer, bytes.buffer);
    restored.fill(0);
    assertEquals(bytes[0], 5);
  });

  it("rejects whitespace, missing or extra padding, invalid alphabet and nonzero trailing bits", () => {
    for (
      const value of [
        "Zg",
        "Zg=",
        "Zg===",
        "Zg==\n",
        " Zg==",
        "Zh==",
        "Zm9=",
        "!",
        "-w==",
        "_w==",
      ]
    ) {
      assertThrows(() => unb64(value), ERROR.InvalidArgument);
    }
  });

  it("uses lowercase hex and the standard SHA-256 digest without aliasing input", () => {
    const bytes = encoder.encode("abc");
    const digest = sha(bytes);
    assertEquals(hex(new Uint8Array([0, 1, 15, 16, 255])), "00010f10ff");
    assertEquals(
      hex(digest),
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    assertNotStrictEquals(digest.buffer, bytes.buffer);
  });

  it("prefixes XDR vectors with an exact big-endian count and preserves element bytes", () => {
    assertEquals(vector([]), new Uint8Array(4));
    const one = new Uint8Array([0, 0, 0, 7]);
    const two = new Uint8Array([0, 0, 0, 12]);
    const result = vector([one, two]);
    assertEquals(result, new Uint8Array([0, 0, 0, 2, 0, 0, 0, 7, 0, 0, 0, 12]));
    one.fill(255);
    assertEquals(result[4], 0);
  });
});

describe("Env exact numeric and text controls", () => {
  it("accepts only safe nonnegative integers within the selected bound", () => {
    assertEquals(integer(0, "sequence"), 0);
    assertEquals(
      integer(Number.MAX_SAFE_INTEGER, "sequence"),
      Number.MAX_SAFE_INTEGER,
    );
    assertEquals(integer(7, "sequence", 7), 7);
    for (
      const value of [
        undefined,
        null,
        true,
        "1",
        1n,
        NaN,
        Infinity,
        -1,
        1.1,
        9007199254740992,
      ]
    ) {
      assertThrows(() => integer(value, "sequence"), ERROR.InvalidArgument);
    }
    assertThrows(() => integer(8, "sequence", 7), ERROR.InvalidArgument);
  });

  it("preserves bigint precision and rejects values outside the protocol width", () => {
    const maximum = 18446744073709551615n;
    assertEquals(unsigned(0n, "timestamp", maximum), 0n);
    assertEquals(
      unsigned(9007199254740993n, "timestamp", maximum),
      9007199254740993n,
    );
    assertEquals(unsigned(maximum, "timestamp", maximum), maximum);
    for (const value of [undefined, null, true, "1", 1, -1n, maximum + 1n]) {
      assertThrows(
        () => unsigned(value, "timestamp", maximum),
        ERROR.InvalidArgument,
      );
    }
  });

  it("requires nonempty deterministic strings within the documented limit", () => {
    assertEquals(textOption("seed", "seed"), "seed");
    assertEquals(textOption("a".repeat(4096), "seed").length, 4096);
    for (const value of [undefined, null, true, 1, {}, "", "a".repeat(4097)]) {
      assertThrows(() => textOption(value, "seed"), ERROR.InvalidArgument);
    }
  });
});
