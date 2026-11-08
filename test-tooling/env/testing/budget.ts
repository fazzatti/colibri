import { integer } from "@/env/engine/codec.ts";
import * as response from "@/env/engine/response.ts";
import type { BudgetLimits, Testing } from "@/env/testing/types.ts";
import type { TestingWorld } from "@/env/testing/world.ts";

type World = Pick<TestingWorld, "check" | "config" | "request" | "withScope">;
type Limits = Required<BudgetLimits>;

function limits(value: unknown): Limits {
  const row = response.object(value, "execution budget");
  return {
    cpuInstructions: response.count(
      row.cpuInstructions,
      "execution CPU budget",
      Number.MAX_SAFE_INTEGER,
    ),
    memoryBytes: response.count(row.memoryBytes, "execution memory budget"),
  };
}

/** Explicit test budgets retain complete network inputs and native authority. */
export function createBudgetControls(world: World): Testing["budget"] {
  return {
    withLimits: async (requested, callback) => {
      world.check();
      const before = world.config();
      const native = world.request({ op: "metadata" }).meta
        .executionBudgetOverrides === "explicit-v1";
      const state = native
        ? response.object(
          world.request({ op: "execution_budget_get" }).meta.executionBudget,
          "execution budget state",
        )
        : undefined;
      const prior = state
        ? state.override === null ? null : limits(state.override)
        : null;
      const effective = state ? limits(state.effective) : {
        cpuInstructions: before.cpu_limit,
        memoryBytes: before.memory_limit,
      };
      const override = {
        cpuInstructions: integer(
          requested.cpuInstructions ?? effective.cpuInstructions,
          "cpuInstructions",
        ),
        memoryBytes: integer(
          requested.memoryBytes ?? effective.memoryBytes,
          "memoryBytes",
          0xffffffff,
        ),
      };
      const changed = requested.cpuInstructions !== undefined ||
        requested.memoryBytes !== undefined;
      return await world.withScope(async (invoke) => {
        try {
          if (native) {
            if (changed) {
              world.request({ op: "execution_budget_set", override });
            }
          } else {
            world.request({
              op: "configure",
              patch: {
                cpu_limit: override.cpuInstructions,
                memory_limit: override.memoryBytes,
              },
            });
          }
          return await callback({
            contracts: { invoke: async (call) => await invoke(call) },
          });
        } finally {
          if (native) {
            if (changed) {
              world.request({ op: "execution_budget_set", override: prior });
            }
          } else {
            world.request({
              op: "configure",
              patch: {
                cpu_limit: before.cpu_limit,
                memory_limit: before.memory_limit,
              },
            });
          }
        }
      });
    },
  };
}
