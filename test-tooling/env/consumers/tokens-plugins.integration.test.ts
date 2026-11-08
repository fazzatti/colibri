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
  describe(`Shared token and plugin scenarios on Env protocol ${profile.protocol}`, () => {
    for (const id of ["C16", "C20"] as const) {
      it(`${id}: ${definition(id).name}`, async () => {
        const scenario = clientScenarios[id];
        assert(scenario, `The fixed scenario ${id} has no implementation`);
        const run = await runScenario(id, createEnvProvider(profile), scenario);
        console.log(`COLIBRI_TOKEN_PLUGIN_SCENARIO ${JSON.stringify(run)}`);
        assertEquals(run.status, "pass", run.reason);
        assertEquals([...run.checks].sort(), [...definition(id).checks].sort());
        assertEquals(run.unsupportedChecks, {});
        assertEquals(run.missingChecks, []);
      });
    }
  });
}
