import { assertEquals, assertStrictEquals, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { xdr } from "stellar-sdk";
import * as ERROR from "@/env/error.ts";
import type { Packet } from "@/env/engine/packet.ts";
import * as response from "@/env/engine/response.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const fingerprint = "ab".repeat(32);
const context = { engineId: "test-decoder-only", protocol: 29, sequence: 100 };

describe("Env native response metadata boundary", () => {
  it("accepts explicit object/array/variant shapes and rejects missing or foreign variants", () => {
    const record = { value: 1 };
    const rows = [record];
    assertStrictEquals(response.object(record, "record"), record);
    assertStrictEquals(response.array(rows, "rows"), rows);
    assertEquals(
      response.variant("live", ["live", "missing"], "state"),
      "live",
    );
    for (const value of [undefined, null, false, 0, "object", []]) {
      assertThrows(() => response.object(value, "record"), ERROR.BridgeFailure);
    }
    for (const value of [undefined, null, false, 0, "array", {}]) {
      assertThrows(() => response.array(value, "rows"), ERROR.BridgeFailure);
    }
    for (const value of [undefined, null, 1, "expired", "LIVE"]) {
      assertThrows(
        () => response.variant(value, ["live", "missing"], "state"),
        ERROR.BridgeFailure,
      );
    }
  });

  it("requires exact bounded counters and canonical lossless i64 amount strings", () => {
    for (const value of [0, 0xffffffff]) {
      assertEquals(response.count(value, "counter"), value);
    }
    assertEquals(
      response.count(
        Number.MAX_SAFE_INTEGER,
        "counter",
        Number.MAX_SAFE_INTEGER,
      ),
      Number.MAX_SAFE_INTEGER,
    );
    for (
      const value of [undefined, null, "0", -1, 0.5, NaN, Infinity, 0x100000000]
    ) {
      assertThrows(() => response.count(value, "counter"), ERROR.BridgeFailure);
    }
    assertThrows(() => response.count(11, "counter", 10), ERROR.BridgeFailure);
    for (const value of ["0", "9007199254740993", "9223372036854775807"]) {
      assertEquals(response.amount(value, "fee"), BigInt(value));
    }
    for (
      const value of [
        undefined,
        null,
        0,
        1n,
        "",
        "01",
        "+1",
        "-1",
        " 1",
        "1 ",
        "1.0",
        "1e3",
        "9223372036854775808",
        "10000000000000000000",
      ]
    ) {
      assertThrows(() => response.amount(value, "fee"), ERROR.BridgeFailure);
    }
  });

  it("bounds every blob index and decodes explicit native XDR arrays", () => {
    const packet: Packet = {
      meta: { values: [1, 0] },
      blobs: [xdr.ScVal.scvU32(7).toXDR(), xdr.ScVal.scvVoid().toXDR()],
    };
    assertStrictEquals(response.blob(packet, 0), packet.blobs[0]);
    assertEquals(
      response.list(packet, "values", (bytes) => xdr.ScVal.fromXDR(bytes)).map((
        value,
      ) => value.type),
      ["scvVoid", "scvU32"],
    );
    for (const value of [undefined, null, "0", -1, 0.5, 2, 0x100000000]) {
      assertThrows(() => response.blob(packet, value), ERROR.BridgeFailure);
    }
    assertThrows(
      () => response.list(packet, "absent", (bytes) => bytes),
      ERROR.BridgeFailure,
    );
    packet.meta.values = [2];
    assertThrows(
      () => response.list(packet, "values", (bytes) => bytes),
      ERROR.BridgeFailure,
    );
  });

  it("preserves engine identity while requiring a canonical configuration fingerprint and ledger", () => {
    const packet: Packet = {
      meta: { configurationFingerprint: fingerprint },
      blobs: [],
    };
    assertEquals(response.basis(packet, context), {
      engineId: context.engineId,
      protocol: 29,
      configFingerprint: fingerprint,
      ledger: 100,
    });
    packet.meta.sequence = 0;
    assertEquals(response.basis(packet, context).ledger, 0);
    for (
      const value of [
        undefined,
        null,
        123,
        "a".repeat(63),
        "A".repeat(64),
        "g".repeat(64),
      ]
    ) {
      assertThrows(
        () =>
          response.basis({
            meta: { configurationFingerprint: value },
            blobs: [],
          }, context),
        ERROR.BridgeFailure,
      );
    }
    packet.meta.sequence = -1;
    assertThrows(() => response.basis(packet, context), ERROR.BridgeFailure);
  });

  it("retains the raw quote and explicit measured fee correction without rounding", () => {
    const raw = {
      basis: "pinned-simulation",
      minimumResourceFee: "9007199254741000",
      rawMinimumResourceFee: "9007199254740993",
      adjustments: [{ kind: "restore-disk-read-entry-fee", amount: "7" }],
    };
    assertEquals(response.quote(raw), {
      basis: "pinned-simulation",
      minimumResourceFee: 9007199254741000n,
      rawMinimumResourceFee: 9007199254740993n,
      adjustments: [{ kind: "restore-disk-read-entry-fee", amount: 7n }],
    });
    for (
      const value of [
        null,
        {},
        { ...raw, basis: "invented" },
        { ...raw, adjustments: undefined },
        { ...raw, adjustments: [null] },
        { ...raw, adjustments: [{ kind: "padding", amount: "7" }] },
        {
          ...raw,
          adjustments: [{ kind: "restore-disk-read-entry-fee", amount: "-1" }],
        },
      ]
    ) assertThrows(() => response.quote(value), ERROR.BridgeFailure);
  });

  it("preserves typed operation failures and wraps malformed native decoding errors", () => {
    const success: Packet = { meta: { success: true }, blobs: [] };
    assertEquals(response.requireSuccess(success), undefined);
    const failed: Packet = {
      meta: { success: false, error: "fixture host error" },
      blobs: [],
    };
    const hostError = assertThrows(
      () => response.requireSuccess(failed),
      ERROR.HostExecutionError,
    );
    assertStrictEquals(hostError.receipt, failed);
    for (const value of [undefined, null, 0, "true"]) {
      assertThrows(
        () => response.requireSuccess({ meta: { success: value }, blobs: [] }),
        ERROR.BridgeFailure,
      );
    }
    assertEquals(response.decodeResponse(() => 7), 7);
    assertStrictEquals(
      assertThrows(() =>
        response.decodeResponse(() => {
          throw hostError;
        }), ERROR.HostExecutionError),
      hostError,
    );
    const malformed = new TypeError("invalid fixture XDR");
    const wrapped = assertThrows(() =>
      response.decodeResponse(() => {
        throw malformed;
      }), ERROR.BridgeFailure);
    assertStrictEquals(wrapped.cause, malformed);
  });
});
