import { assertEquals, assertStrictEquals, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { currentEngine } from "@/env/engine/profiles.ts";
import * as ERROR from "@/env/error.ts";
import { NetworkSettings } from "@/env/network/settings/index.ts";
import type { EnvOptions } from "@/env/types.ts";
import {
  creationAuthorization,
  creationOptions,
} from "@/env/world/creation.ts";

const { describe, it } = recordColibriTests(import.meta.url);
describe("Env creation controls before allocating a host", () => {
  it("retains strict policy, explicit synthetic identity and existing creation defaults", () => {
    const value = creationOptions({});
    assertEquals(value, {
      policy: { envelope: "enforce", contract: "enforce" },
      profile: currentEngine,
      installation: undefined,
      network: "Colibri isolated test ledger",
      seed: "world",
      maximum: 1000,
      enforceTimeout: false,
    });
    assertEquals(Object.isFrozen(value.policy), true);
  });
  it("detaches explicit controls and accepts only the documented policy variants", () => {
    for (const envelope of ["enforce", "bypass"] as const) {
      for (const contract of ["enforce", "bypass"] as const) {
        const auth: NonNullable<EnvOptions["auth"]> = { envelope, contract };
        const value = creationOptions({
          auth,
          backend: "wasm",
          networkPassphrase: "explicit local fixture domain",
          seed: "different world",
          enforceTimeout: true,
          maxHistoryEntries: 0,
          profile: currentEngine,
        });
        auth.envelope = envelope === "enforce" ? "bypass" : "enforce";
        auth.contract = contract === "enforce" ? "bypass" : "enforce";
        assertEquals(value.policy, { envelope, contract });
        assertEquals(value.network, "explicit local fixture domain");
        assertEquals(value.seed, "different world");
        assertEquals(value.enforceTimeout, true);
        assertEquals(value.maximum, 0);
        assertEquals(value.profile.sha256, currentEngine.sha256);
      }
    }
    assertEquals(creationAuthorization({}), {
      envelope: "enforce",
      contract: "enforce",
    });
  });
  for (
    const value of [null, false, "bypass", [], { extra: true }, {
      envelope: "implicit",
    }, { contract: "implicit" }]
  ) {
    it(`rejects malformed or unsupported authorization policy ${JSON.stringify(value)}`, () => {
      assertThrows(
        () => creationOptions({ auth: value } as unknown as EnvOptions),
        ERROR.InvalidArgument,
        "authorization policy",
      );
    });
  }
  it("rejects invalid timeout, backend, identity and history controls before loading WASM", () => {
    for (
      const options of [
        { enforceTimeout: 1 },
        { networkPassphrase: "" },
        { seed: "" },
        { maxHistoryEntries: -1 },
        { maxHistoryEntries: 1.5 },
        { maxHistoryEntries: 1_000_001 },
      ]
    ) {
      assertThrows(
        () => creationOptions(options as unknown as EnvOptions),
        ERROR.InvalidArgument,
      );
    }
    assertThrows(
      () => creationOptions({ backend: "core" } as unknown as EnvOptions),
      ERROR.Unsupported,
    );
    assertThrows(
      () =>
        creationOptions({ profile: { ...currentEngine, bridgeVersion: 8 } }),
      ERROR.EngineError,
      "bridge version 9",
    );
  });
  it("rejects malformed and forged settings while preserving typed errors and causes", () => {
    for (
      const settings of [
        null,
        {},
        [],
        false,
        Object.create(NetworkSettings.prototype),
      ]
    ) {
      assertThrows(
        () => creationOptions({ settings } as unknown as EnvOptions),
        ERROR.InvalidArgument,
      );
    }
    for (
      const cause of [
        new Error("broken profile getter"),
        new ERROR.EngineError("explicit profile failure"),
      ]
    ) {
      const options = Object.defineProperty({}, "profile", {
        get() {
          throw cause;
        },
      });
      const error = assertThrows(
        () => creationOptions(options),
        ERROR.EnvError,
      );
      if (cause instanceof ERROR.EngineError) assertStrictEquals(error, cause);
      else {
        assertEquals(error.code, ERROR.Code.INVALID_ARGUMENT);
        assertStrictEquals(error.cause, cause);
      }
    }
  });
});
