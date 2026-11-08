import { assert, assertEquals } from "@std/assert";
import { stub } from "@std/testing/mock";
import { currentEngine } from "@colibri/test-tooling/env";
import { createEnvProvider } from "colibri-internal/tests/env-scenarios/env.ts";
import { runScenario } from "colibri-internal/tests/env-scenarios/harness.ts";
import { worldIsolation } from "colibri-internal/tests/env-scenarios/isolation.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

const { describe, it } = recordColibriTests(import.meta.url);

describe("Exact-restoration scenario acceptance", () => {
  for (
    const corruption of ["none", "ledger", "transaction", "events"] as const
  ) {
    it(`checks saved state independently of provider identity: ${corruption}`, async () => {
      // Portable Env satisfies the weaker exact-state guarantee too. This tests
      // the shared acceptance oracle, not native Core execution fidelity.
      const base = createEnvProvider(currentEngine);
      const replacements: Array<{ restore(): void }> = [];
      try {
        const run = await runScenario("C19", async (id) => {
          const provider = await base(id);
          const world = provider.controls?.world;
          assert(world);
          const server = provider.networkConfig.rpcConnection!.server;
          provider.controls = {
            world: {
              ...world,
              snapshotSemantics: "exact-native-state",
              async restore(bytes) {
                await world.restore(bytes);
                if (corruption === "ledger") {
                  const original = server.getLatestLedger.bind(server);
                  replacements.push(
                    stub(server, "getLatestLedger", async () => {
                      const value = await original();
                      return { ...value, sequence: value.sequence + 1 };
                    }),
                  );
                }
                if (corruption === "transaction") {
                  const original = server.getTransaction.bind(server);
                  replacements.push(
                    stub(server, "getTransaction", async (hash) => {
                      const value = await original(hash);
                      return { ...value, latestLedger: value.latestLedger + 1 };
                    }),
                  );
                }
                if (corruption === "events") {
                  const original = server.getEvents.bind(server);
                  replacements.push(
                    stub(server, "getEvents", async (options) => {
                      const value = await original(options);
                      return {
                        ...value,
                        events: value.events.map((event) => ({
                          ...event,
                          id: `${event.id}-changed`,
                        })),
                      };
                    }),
                  );
                }
              },
            },
          };
          return provider;
        }, worldIsolation);
        assertEquals(run.provider.kind, "env");
        if (corruption === "none") {
          assertEquals(run.status, "pass", run.reason);
          assertEquals(run.missingChecks, []);
        } else {
          assertEquals(run.status, "drift");
          assert(run.reason?.includes("C19/snapshot-contract"), run.reason);
          assertEquals(run.checks, ["parallel-worlds"]);
        }
      } finally {
        for (const replacement of replacements) replacement.restore();
      }
    });
  }
});
