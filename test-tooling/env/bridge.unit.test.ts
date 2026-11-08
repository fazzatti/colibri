import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { abiFixture } from "colibri-tools/env-tests/wasm.ts";
import * as ERROR from "@/env/error.ts";
import { pack, WasmHost } from "@/env/engine/wire.ts";

const { describe, it } = recordColibriTests(import.meta.url);

describe("Env WebAssembly binary ABI", () => {
  it("owns independent instances and frees request/response allocations after success", async () => {
    const bytes = abiFixture({
      response: pack({ ok: true }, [new Uint8Array([0])]),
      countFrees: true,
    });
    const first = await WasmHost.create(bytes);
    const second = await WasmHost.create(bytes);
    try {
      assertEquals(first.request({}).blobs[0], new Uint8Array([0]));
      assertEquals(first.request({}).blobs[0], new Uint8Array([2]));
      assertEquals(second.request({}).blobs[0], new Uint8Array([0]));
      assertEquals(first.memoryBytes, 65536);
      assertEquals(first.timings.wasmBytes, bytes.length);
      assert(first.timings.compileMs >= 0);
      assert(first.timings.instantiateMs >= 0);
      assert(Object.isFrozen(first.timings));
    } finally {
      first.dispose();
      second.dispose();
    }
    assertEquals(first.memoryBytes, 0);
    assertThrows(() => first.request({}), ERROR.Disposed);
    first.dispose();
  });

  it("frees input even when the engine request traps", async () => {
    const host = await WasmHost.create(abiFixture({
      response: pack({ ok: true }, [new Uint8Array([0])]),
      countFrees: true,
      trapFirstRequest: true,
    }));
    try {
      assertThrows(() => host.request({}), ERROR.BridgeFailure);
      assertEquals(host.request({}).blobs[0], new Uint8Array([1]));
    } finally {
      host.dispose();
    }
  });

  it("wraps invalid engine response pointers as typed bridge failures", async () => {
    for (const outputPointer of [65535, -1]) {
      const host = await WasmHost.create(abiFixture({
        response: pack({ ok: true, padding: "x".repeat(256) }),
        outputPointer,
      }));
      try {
        assertThrows(() => host.request({}), ERROR.BridgeFailure);
      } finally {
        host.dispose();
      }
    }
  });

  it("reports malformed output, host control errors and disposed access", async () => {
    for (
      const response of [
        new Uint8Array([1]),
        pack({ ok: false, error: "fixture control failure" }),
      ]
    ) {
      const host = await WasmHost.create(abiFixture({ response }));
      try {
        assertThrows(() => host.request({}), ERROR.BridgeFailure);
      } finally {
        host.dispose();
      }
    }
  });

  it("maps only an exact unsupported-transaction marker in transaction request scopes", async () => {
    const message = "UNSUPPORTED_TRANSACTION: fixture subset limit";
    const host = await WasmHost.create(abiFixture({
      response: pack({ ok: false, error: message }),
    }));
    try {
      for (
        const op of [
          "simulate_transaction",
          "validate_transaction",
          "apply_transaction",
        ]
      ) {
        assertThrows(() => host.request({ op }), ERROR.Unsupported, message);
      }
      for (
        const op of [undefined, null, 5, "invoke", "apply_transaction_extra"]
      ) {
        assertThrows(() => host.request({ op }), ERROR.BridgeFailure, message);
      }
    } finally {
      host.dispose();
    }
    for (
      const error of [
        undefined,
        null,
        7,
        "unsupported_transaction: lower case",
        "prefix UNSUPPORTED_TRANSACTION: embedded",
        "UNSUPPORTED_TRANSACTION:missing space",
      ]
    ) {
      const ordinary = await WasmHost.create(
        abiFixture({ response: pack({ ok: false, error }) }),
      );
      try {
        assertThrows(
          () => ordinary.request({ op: "apply_transaction" }),
          ERROR.BridgeFailure,
        );
      } finally {
        ordinary.dispose();
      }
    }
  });

  it("rejects malformed bytecode and missing ABI exports with typed engine errors", async () => {
    for (
      const bytes of [
        new Uint8Array([0, 1, 2, 3]),
        new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
        abiFixture({ response: pack({ ok: true }), missingRequest: true }),
      ]
    ) {
      const failure = await assertRejects(
        () => WasmHost.create(bytes),
        ERROR.EngineError,
      );
      assert(failure.cause);
    }
  });

  it("rejects nonfunction imports and makes unimplemented function imports explicit", async () => {
    const failure = await assertRejects(() =>
      WasmHost.create(abiFixture({
        response: pack({ ok: true }),
        importKind: "memory",
      })), ERROR.EngineError);
    assertInstanceOf(failure.cause, ERROR.Unsupported);
    const host = await WasmHost.create(
      abiFixture({ response: pack({ ok: true }), importKind: "function" }),
    );
    try {
      assertThrows(() => host.request({}), ERROR.Unsupported);
    } finally {
      host.dispose();
    }
  });
});
