import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import * as ERROR from "@/env/error.ts";
import { createBudgetControls } from "@/env/testing/budget.ts";
import type { BudgetLimits } from "@/env/testing/types.ts";
import type { TestingWorld } from "@/env/testing/world.ts";
import type { HostConfig } from "@/env/world/types.ts";
import type { Receipt } from "@/env/contracts/types.ts";

const { describe, it } = recordColibriTests(import.meta.url);
type Limits = Required<BudgetLimits>;

function fixture(native: boolean, initial: Limits | null = null) {
  let current = initial;
  let responseState: unknown;
  const writes: Record<string, unknown>[] = [];
  const receipt = { value: 17 } as Receipt;
  const config = { cpu_limit: 100000000, memory_limit: 40000000 } as HostConfig;
  const world: Pick<
    TestingWorld,
    "check" | "config" | "request" | "withScope"
  > = {
    check: () => {},
    config: () => ({ ...config }),
    withScope: async (callback) => await callback(() => receipt),
    request: (request) => {
      if (request.op === "metadata") {
        return {
          meta: native ? { executionBudgetOverrides: "explicit-v1" } : {},
          blobs: [],
        };
      }
      if (request.op === "execution_budget_get") {
        return {
          meta: {
            executionBudget: responseState ?? {
              override: current,
              effective: current ?? {
                cpuInstructions: 400000000,
                memoryBytes: 40000000,
              },
            },
          },
          blobs: [],
        };
      }
      writes.push(request);
      if (request.op === "execution_budget_set") {
        current = request.override as Limits | null;
      } else {
        Object.assign(config, request.patch);
      }
      return { meta: { ok: true }, blobs: [] };
    },
  };
  return {
    budget: createBudgetControls(world),
    current: () => current,
    writes,
    receipt,
    malformed: (value: unknown) => {
      responseState = value;
    },
  };
}

describe("explicit execution budget scope adapter", () => {
  it("uses native effective limits and restores the absent override after success", async () => {
    const f = fixture(true);
    const result = await f.budget.withLimits(
      { cpuInstructions: 0 },
      async (scope) => {
        assertEquals(f.current(), {
          cpuInstructions: 0,
          memoryBytes: 40000000,
        });
        assertStrictEquals(
          await scope.contracts.invoke({
            contract: "unused",
            method: "unused",
          }),
          f.receipt,
        );
        return 9;
      },
    );
    assertEquals(result, 9);
    assertEquals(f.current(), null);
    assertEquals(f.writes.length, 2);
    assertEquals(
      f.writes.every((row) => row.op === "execution_budget_set"),
      true,
    );
  });

  it("leaves native defaults and existing overrides unchanged for an empty scope", async () => {
    for (const prior of [null, { cpuInstructions: 23, memoryBytes: 29 }]) {
      const f = fixture(true, prior);
      await f.budget.withLimits({}, () => {
        assertEquals(f.current(), prior);
      });
      assertEquals(f.current(), prior);
      assertEquals(f.writes, []);
    }
  });

  it("restores an existing override after callback failure without changing its cause", async () => {
    const prior = { cpuInstructions: 23, memoryBytes: 29 };
    const f = fixture(true, prior);
    const cause = new RangeError("caller failure");
    const failure = await assertRejects(() =>
      f.budget.withLimits({ memoryBytes: 0 }, () => {
        assertEquals(f.current(), { cpuInstructions: 23, memoryBytes: 0 });
        throw cause;
      })
    );
    assertStrictEquals(failure, cause);
    assertEquals(f.current(), prior);
  });

  it("retains the legacy engine's explicit configuration and cleanup protocol", async () => {
    const f = fixture(false);
    await f.budget.withLimits({ cpuInstructions: 71 }, () => 1);
    assertEquals(f.writes, [
      { op: "configure", patch: { cpu_limit: 71, memory_limit: 40000000 } },
      {
        op: "configure",
        patch: { cpu_limit: 100000000, memory_limit: 40000000 },
      },
    ]);
    const empty = fixture(false);
    await empty.budget.withLimits({}, () => 1);
    assertEquals(empty.writes[0], empty.writes[1]);
  });

  it("rejects malformed native budget responses before entering or changing a scope", async () => {
    for (
      const state of [
        [],
        { override: false, effective: {} },
        { override: null, effective: { cpuInstructions: -1, memoryBytes: 0 } },
        {
          override: null,
          effective: { cpuInstructions: 1, memoryBytes: 0x100000000 },
        },
        {
          override: null,
          effective: {
            cpuInstructions: Number.MAX_SAFE_INTEGER + 1,
            memoryBytes: 0,
          },
        },
      ]
    ) {
      const f = fixture(true);
      f.malformed(state);
      let entered = false;
      await assertRejects(() =>
        f.budget.withLimits({}, () => {
          entered = true;
        }), ERROR.BridgeFailure);
      assertEquals(entered, false);
      assertEquals(f.writes, []);
    }
  });

  it("validates requested bounds before changing native state", async () => {
    for (
      const limits of [
        { cpuInstructions: -1 },
        { cpuInstructions: 0.5 },
        { memoryBytes: 0x100000000 },
      ]
    ) {
      const f = fixture(true);
      await assertRejects(
        () => f.budget.withLimits(limits, () => 1),
        ERROR.InvalidArgument,
      );
      assertEquals(f.writes, []);
    }
  });
});
