import {
  assertEquals,
  assertInstanceOf,
  assertStrictEquals,
} from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import * as ERROR from "@/env/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);

describe("Env typed failures", () => {
  it("assigns a distinct stable code and concrete constructor to each failure", () => {
    const cause = new TypeError("Malformed caller value");
    const packet = { meta: { error: "Error(Contract, #1)" }, blobs: [] };
    const failures = [
      [
        new ERROR.InvalidArgument("argument", cause),
        ERROR.Code.INVALID_ARGUMENT,
        ERROR.InvalidArgument,
      ],
      [
        new ERROR.Unsupported("capability"),
        ERROR.Code.UNSUPPORTED,
        ERROR.Unsupported,
      ],
      [new ERROR.Disposed(), ERROR.Code.DISPOSED, ERROR.Disposed],
      [new ERROR.Busy(), ERROR.Code.BUSY, ERROR.Busy],
      [
        new ERROR.BridgeFailure("bridge", cause),
        ERROR.Code.BRIDGE,
        ERROR.BridgeFailure,
      ],
      [
        new ERROR.HostExecutionError(packet),
        ERROR.Code.HOST_EXECUTION,
        ERROR.HostExecutionError,
      ],
      [
        new ERROR.SnapshotError("snapshot", cause),
        ERROR.Code.SNAPSHOT,
        ERROR.SnapshotError,
      ],
      [
        new ERROR.EngineError("engine", cause),
        ERROR.Code.ENGINE,
        ERROR.EngineError,
      ],
      [
        new ERROR.AuthMockError("scope"),
        ERROR.Code.AUTH_MOCK,
        ERROR.AuthMockError,
      ],
    ] as const;
    assertEquals(
      new Set(failures.map(([error]) => error.code)).size,
      failures.length,
    );
    for (const [error, code, constructor] of failures) {
      assertInstanceOf(error, Error);
      assertInstanceOf(error, ERROR.EnvError);
      assertStrictEquals(error.constructor, constructor);
      assertEquals(error.code, code);
      assertEquals(error.name, constructor.name);
      assertEquals(error.source, "@colibri/test-tooling/env");
      assertEquals(error.domain, "tools");
    }
    assertStrictEquals(failures[0][0].cause, cause);
    assertStrictEquals(failures[4][0].cause, cause);
    assertStrictEquals(failures[5][0].receipt, packet);
    assertEquals(failures[5][0].message, "Error(Contract, #1)");
    assertStrictEquals(failures[6][0].cause, cause);
    assertStrictEquals(failures[7][0].cause, cause);
    assertEquals(
      new Set(Object.values(ERROR.ERROR_TTO_ENV)),
      new Set(failures.map(([, , constructor]) => constructor)),
    );
  });
});
