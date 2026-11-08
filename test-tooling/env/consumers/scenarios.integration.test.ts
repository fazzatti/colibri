import { assert, assertEquals } from "@std/assert";
import { currentEngine } from "@colibri/test-tooling/env";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { clientScenarios } from "colibri-internal/tests/env-scenarios/clients.ts";
import { createEnvProvider } from "colibri-internal/tests/env-scenarios/env.ts";
import {
  accountForInventory,
  runScenario,
} from "colibri-internal/tests/env-scenarios/harness.ts";
import {
  definition,
  firstScenarioIds,
} from "colibri-internal/tests/env-scenarios/inventory.ts";
import type { ScenarioRun } from "colibri-internal/tests/env-scenarios/types.ts";

const { describe, it, afterAll } = recordColibriTests(import.meta.url);

for (const profile of [currentEngine, host28Engine]) {
  describe(`Shared Colibri scenario inventory on Env protocol ${profile.protocol}`, () => {
    const runs: ScenarioRun[] = [];
    for (const id of firstScenarioIds) {
      it(`${id}: ${definition(id).name}`, async () => {
        const scenario = clientScenarios[id];
        assert(scenario);
        const run = await runScenario(id, createEnvProvider(profile), scenario);
        runs.push(run);
        if (id === "C17") {
          // This step verifies an explicit boundary. It does not turn C17 into
          // a covered/pass row in the twenty-scenario accounting below.
          assertEquals(run.status, "unsupported", run.reason);
          assertEquals(run.missingChecks, ["ttl-key"]);
          assertEquals(run.checks, [
            "account",
            "code-instance-data",
            "config-key",
            "missing-key",
          ]);
        } else assertEquals(run.status, "pass", run.reason);
      });
    }
    afterAll(() => {
      assert(runs.length > 0);
      console.log(
        `COLIBRI_SCENARIO_REPORT ${
          JSON.stringify(accountForInventory(runs, runs[0].provider))
        }`,
      );
    });
  });
}

describe("Independent shared scenario capabilities", () => {
  const base = createEnvProvider(currentEngine);
  it("runs the original isolation assertions with only world controls", async () => {
    const scenario = clientScenarios.C19;
    assert(scenario);
    const run = await runScenario("C19", async (id) => {
      const provider = await base(id);
      provider.controls = { world: provider.controls?.world };
      return provider;
    }, scenario);
    assertEquals(run.status, "pass", run.reason);
    assertEquals(run.missingChecks, []);
  });
  for (
    const [id, capability] of [["C06", "storage"], ["C15", "assets"]] as const
  ) {
    const scenario = clientScenarios[id];
    assert(scenario);
    it(`${id} runs with only its advertised ${capability} controls`, async () => {
      const run = await runScenario(id, async (scenario) => {
        const provider = await base(scenario);
        provider.controls = { [capability]: provider.controls?.[capability] };
        return provider;
      }, scenario);
      assertEquals(run.status, "pass", run.reason);
      assertEquals(run.missingChecks, []);
      assertEquals([...run.checks].sort(), [...definition(id).checks].sort());
    });
    it(`${id} reports missing ${capability} without inferring it from world controls`, async () => {
      const run = await runScenario(id, async (scenario) => {
        const provider = await base(scenario);
        provider.controls = { world: provider.controls?.world };
        return provider;
      }, scenario);
      assertEquals(run.status, "unsupported", run.reason);
      assertEquals(run.checks, []);
      assertEquals(run.missingChecks, [...definition(id).checks]);
      assertEquals(Object.keys(run.unsupportedChecks), [
        ...definition(id).checks,
      ]);
    });
  }
});
