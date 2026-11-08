import { assertEquals, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import * as ERROR from "@/env/error.ts";
import { diagnostic } from "@/env/engine/diagnostic.ts";
import { pack, unpack, WasmHost } from "@/env/engine/wire.ts";
import { abiFixture } from "colibri-tools/env-tests/wasm.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const encode = new TextEncoder();
const descriptor = { encoding: "utf-8", blob: 0 };

describe("Env lossless diagnostics", () => {
  it("preserves legacy strings and binary Unicode, BOM, NUL and empty messages", () => {
    for (
      const message of [
        "",
        "\ufeff初め\u0000é😀\r\n",
        "UNSUPPORTED_TRANSACTION: exact",
      ]
    ) {
      assertEquals(
        diagnostic(unpack(pack({ ok: false, error: message }))),
        message,
      );
      assertEquals(
        diagnostic(
          unpack(
            pack({ ok: false, error: descriptor }, [encode.encode(message)]),
          ),
        ),
        message,
      );
    }
  });

  it("rejects invalid descriptors, references and malformed UTF-8 without replacement", () => {
    for (
      const error of [
        null,
        [],
        1,
        {},
        { encoding: "base64", blob: 0 },
        { encoding: "utf-8" },
        { encoding: "utf-8", blob: -1 },
        { encoding: "utf-8", blob: 0.5 },
        { encoding: "utf-8", blob: 1 },
      ]
    ) {
      assertThrows(
        () => diagnostic({ meta: { error }, blobs: [encode.encode("valid")] }),
        ERROR.BridgeFailure,
      );
    }
    for (
      const bytes of [
        new Uint8Array([0xff]),
        new Uint8Array([0xc3]),
        new Uint8Array([0xc0, 0x80]),
      ]
    ) {
      const error = assertThrows(
        () => diagnostic({ meta: { error: descriptor }, blobs: [bytes] }),
        ERROR.BridgeFailure,
        "Invalid UTF-8 diagnostic",
      );
      assertEquals(error.cause instanceof TypeError, true);
    }
  });

  it("preserves error classification and complete messages through the WASM client", async () => {
    const message = "UNSUPPORTED_TRANSACTION: binary detail \ufeff😀";
    const host = await WasmHost.create(
      abiFixture({
        response: pack({ ok: false, error: descriptor }, [
          encode.encode(message),
        ]),
      }),
    );
    try {
      for (
        const op of [
          "simulate_transaction",
          "validate_transaction",
          "apply_transaction",
        ]
      ) {
        assertEquals(
          assertThrows(() => host.request({ op }), ERROR.Unsupported).message,
          message,
        );
      }
      assertEquals(
        assertThrows(() => host.request({ op: "invoke" }), ERROR.BridgeFailure)
          .message,
        message,
      );
    } finally {
      host.dispose();
    }
  });
});
