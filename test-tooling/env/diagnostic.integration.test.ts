import { assertEquals, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { host28Engine } from "@colibri/test-ledger-engines";
import { currentEngine } from "@/env/engine/profiles.ts";
import * as ERROR from "@/env/error.ts";
import { pack, WasmHost } from "@/env/engine/wire.ts";

const { describe, it } = recordColibriTests(import.meta.url);

describe("Env actual engine diagnostic capacity", () => {
  for (const protocol of [28, 29]) {
    it(`P${protocol} preserves maximum expansion, whole-world rollback and recovery`, async () => {
      const host = await WasmHost.create(
        await (protocol === 28 ? host28Engine : currentEngine).load(),
      );
      try {
        const before = host.request({ op: "export" });
        const max = 2 * 1024 * 1024;
        const empty = pack({ op: "init", config: { protocol: "" } });
        const count = max - (empty.length - 4);
        const value = "\x7f".repeat(count);
        const expected = 'invalid type: string "' + "\\u{7f}".repeat(count) +
          '", expected u32';
        assertEquals(
          pack({ op: "init", config: { protocol: value } }).length,
          max + 4,
        );
        const error = assertThrows(
          () => host.request({ op: "init", config: { protocol: value } }),
          ERROR.BridgeFailure,
        );
        assertEquals(error.message.length, expected.length);
        assertEquals(error.message, expected);
        assertEquals(host.request({ op: "export" }), before);
        assertEquals(host.request({ op: "metadata" }).meta.bridgeVersion, 9);
        assertEquals(
          assertThrows(
            () => host.request({ op: "init", config: { protocol: "\x7f" } }),
            ERROR.BridgeFailure,
          ).message,
          'invalid type: string "\\u{7f}", expected u32',
        );
      } finally {
        host.dispose();
      }
    });
  }
});
