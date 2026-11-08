import { assert, assertEquals, assertThrows } from "@std/assert";
import { NetworkConfig } from "@colibri/core";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  accountForInventory,
  compareScenario,
  jsonValue,
  runScenario,
} from "colibri-internal/tests/env-scenarios/harness.ts";
import {
  definition,
  type ScenarioId,
} from "colibri-internal/tests/env-scenarios/inventory.ts";
import type {
  ProviderFactory,
  ScenarioContext,
} from "colibri-internal/tests/env-scenarios/types.ts";
import { assetContracts } from "colibri-internal/tests/env-scenarios/assets.ts";
import { worldIsolation } from "colibri-internal/tests/env-scenarios/isolation.ts";
import {
  automaticRestoration,
  explicitRestoration,
  inclusiveExpiry,
  restoreThenDelete,
  storageNoOps,
  ttlExtension,
} from "colibri-internal/tests/env-scenarios/storage.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const identity = {
  kind: "quickstart" as const,
  name: "control-boundary fixture",
  protocol: 29,
  networkPassphrase: "Standalone Network ; February 2017",
  engineOrImage: "test-double",
};
function fixture() {
  let disposed = 0;
  const factory: ProviderFactory = () =>
    Promise.resolve({
      identity,
      networkConfig: NetworkConfig.TestNet(),
      registerAccount: (request) =>
        Promise.resolve({ ...request, sequence: request.sequence ?? 0n }),
      prepareConfigurationRead: () =>
        Promise.reject(new Error("No RPC operation expected")),
      dispose: () => {
        disposed++;
        return Promise.resolve();
      },
    });
  return { factory, disposed: () => disposed };
}
const pass = (context: ScenarioContext) => {
  for (const name of definition(context.run.id).checks) {
    context.check(name, 0n, 0n);
  }
  return Promise.resolve();
};
describe("Shared provider comparison evidence", () => {
  it("retains exact maps, bigint, bytes, undefined and rejects unrecordable observations", () => {
    assertEquals(jsonValue(new Map([["amount", 9007199254740993n]])), {
      map: [["amount", { bigint: "9007199254740993" }]],
    });
    assertEquals(
      jsonValue({
        value: undefined,
        bytes: new Uint8Array([0, 255]),
        ok: true,
        empty: null,
        count: 3,
      }),
      {
        value: { undefined: true },
        bytes: { bytesHex: "00ff" },
        ok: true,
        empty: null,
        count: 3,
      },
    );
    assertThrows(() => jsonValue(Symbol("unsupported")), Error, "Unrecordable");
    assertThrows(
      () => definition("C99" as ScenarioId),
      Error,
      "Unknown scenario",
    );
  });
  it("records incomplete, erroneous and invalid callbacks as non-passing and always disposes", async () => {
    const f = fixture();
    const incomplete = await runScenario("C01", f.factory, (c) => {
      c.check("identity", 1, 1);
      c.check("identity", 1, 1);
      return Promise.resolve();
    });
    assertEquals(incomplete.status, "blocked");
    assertEquals(incomplete.checks, ["identity"]);
    assert(incomplete.reason?.includes("initial-state"));
    for (
      const execute of [
        (c: ScenarioContext) => Promise.resolve(c.check("typo", 1, 1)),
        (c: ScenarioContext) =>
          Promise.resolve(c.unsupported("typo", "reason", null)),
        () => Promise.reject("non-Error failure"),
        (c: ScenarioContext) => Promise.resolve(c.check("identity", 1, 2)),
      ]
    ) {
      const failed = await runScenario("C01", f.factory, execute);
      assertEquals(failed.status, "drift");
      assert(failed.reason);
      assertEquals(failed.missingChecks, [...definition("C01").checks]);
    }
    assertEquals(f.disposed(), 5);
    assertThrows(
      () => accountForInventory([incomplete, incomplete], identity),
      Error,
      "Duplicate",
    );
    assertEquals(accountForInventory([], identity).length, 20);
  });
  for (
    const [id, execute] of [
      ["C06", inclusiveExpiry],
      ["C07", explicitRestoration],
      ["C08", automaticRestoration],
      ["C09", restoreThenDelete],
      ["C10", ttlExtension],
      ["C11", storageNoOps],
      ["C15", assetContracts],
      ["C19", worldIsolation],
    ] as const
  ) {
    it(`${id} reports every absent control without claiming protocol parity`, async () => {
      const f = fixture(), result = await runScenario(id, f.factory, execute);
      assertEquals(result.status, "unsupported");
      assertEquals(result.checks, []);
      assertEquals(Object.keys(result.unsupportedChecks), [
        ...definition(id).checks,
      ]);
      assertEquals(result.missingChecks, [...definition(id).checks]);
      assertEquals(f.disposed(), 1);
    });
  }
  it("requires complete aligned observations and catches identity, protocol, network and value drift", async () => {
    const f = fixture();
    const left = await runScenario("C01", f.factory, pass);
    assertEquals(compareScenario(left, structuredClone(left)).status, "pass");
    const right = structuredClone(left);
    right.id = "C02";
    right.status = "blocked";
    right.provider.protocol = 28;
    right.provider.networkPassphrase = "another signature domain";
    right.facts.identity = 99;
    right.facts.additional = true;
    assertEquals(compareScenario(left, right).failures, [
      "scenario identity",
      "both providers must pass all required checks",
      "protocol alignment",
      "network signature domain alignment",
      "facts.identity",
      "facts.additional",
    ]);
    assertEquals(f.disposed(), 1);
  });
});
