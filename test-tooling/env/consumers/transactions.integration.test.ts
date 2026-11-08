import { assert, assertEquals } from "@std/assert";
import { currentEngine } from "@colibri/test-tooling/env";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { clientScenarios } from "colibri-internal/tests/env-scenarios/clients.ts";
import { createEnvProvider } from "colibri-internal/tests/env-scenarios/env.ts";
import { runScenario } from "colibri-internal/tests/env-scenarios/harness.ts";
import { definition } from "colibri-internal/tests/env-scenarios/inventory.ts";

const { describe, it } = recordColibriTests(import.meta.url);
for (const profile of [currentEngine, host28Engine]) {
  describe(`Shared transaction and event scenarios on Env protocol ${profile.protocol}`, () => {
    for (const id of ["C12", "C13", "C14", "C18"] as const) {
      it(`${id}: ${definition(id).name}`, async () => {
        const scenario = clientScenarios[id];
        assert(scenario, `The fixed scenario ${id} has no implementation`);
        const run = await runScenario(id, createEnvProvider(profile), scenario);
        console.log(`COLIBRI_TRANSACTION_SCENARIO ${JSON.stringify(run)}`);
        assertEquals(run.status, "pass", run.reason);
        assertEquals([...run.checks].sort(), [...definition(id).checks].sort());
        assertEquals(run.unsupportedChecks, {});
        assertEquals(run.missingChecks, []);
      });
    }
    it("reports the unavailable raw quote and configuration capture while exercising normal RPC settlement", async () => {
      const base = createEnvProvider(profile);
      const factory: typeof base = async (id) => ({
        ...await base(id),
        capturedConfiguration: undefined,
        simulationQuote: undefined,
      });
      const run = await runScenario("C12", factory, clientScenarios.C12!);
      assertEquals(run.status, "unsupported", run.reason);
      assertEquals(Object.keys(run.unsupportedChecks).sort(), [
        "captured-config",
        "raw-adjusted-quote",
      ]);
      assertEquals(run.missingChecks.sort(), [
        "captured-config",
        "raw-adjusted-quote",
      ]);
      assert(run.checks.length > 0);
    });
  });
}
