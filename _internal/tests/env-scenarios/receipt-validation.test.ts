import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { Api } from "stellar-sdk/rpc";
import { stub } from "@std/testing/mock";
import { currentEngine } from "@colibri/test-tooling/env";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { clientScenarios } from "colibri-internal/tests/env-scenarios/clients.ts";
import { createEnvProvider } from "colibri-internal/tests/env-scenarios/env.ts";
import { runScenario } from "colibri-internal/tests/env-scenarios/harness.ts";

const { describe, it } = recordColibriTests(import.meta.url);
describe("Shared scenario receipt validation", () => {
  it("rejects a receipt that disappears after an included transaction failure", async () => {
    const base = createEnvProvider(currentEngine);
    const scenario = clientScenarios.C05;
    assert(scenario);
    let failures = 0;
    const run = await runScenario("C05", async (id) => {
      const provider = await base(id);
      const rpc = provider.networkConfig.rpcConnection!.server;
      const original = rpc.getTransaction.bind(rpc);
      const replaced = stub(rpc, "getTransaction", async (hash) => {
        const response = await original(hash);
        if (response.status === "FAILED") {
          failures++;
          if (failures === 2) {
            return { ...response, status: Api.GetTransactionStatus.NOT_FOUND };
          }
        }
        return response;
      });
      const dispose = provider.dispose.bind(provider);
      provider.dispose = async () => {
        replaced.restore();
        await dispose();
      };
      return provider;
    }, scenario);
    assertEquals(failures, 2);
    assertEquals(run.status, "drift");
    assertStringIncludes(run.reason!, "Missing included failure receipt");
    assertEquals(run.checks.includes("included-failure-settlement"), false);
  });
});
