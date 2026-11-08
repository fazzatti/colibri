/** Ordinary packaged defaults and real guest WASM; separate from Core parity. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Env } from "@/env/env.ts";
import * as ERROR from "@/env/error.ts";
import { currentEngine } from "@/env/engine/profiles.ts";
import { host28Engine } from "@colibri/test-ledger-engines";
import { nativeToScVal } from "stellar-sdk";

const { describe, it } = recordColibriTests(import.meta.url);
const guest = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);

for (const profile of [host28Engine, currentEngine]) {
  const protocol = profile.protocol;
  const options = protocol === 29 ? {} : { profile };

  describe(`Fresh pinned resource defaults P${protocol}`, () => {
    it("loads all native settings offline without a manually supplied settings value", async () => {
      const env = await Env.create(options);
      try {
        const view = await env.testing.network.getConfiguration();
        assertEquals(view.kind, "captured");
        assertEquals(view.configSettingEntries.length, 19);
        assertEquals(view.configSettingLedgerEntries.length, 19);
        assert(
          view.provenance.label.includes("mainnet-65073731-clean-window-v1"),
        );
        assertEquals(view.parameters.txMaxInstructions, 400000000n);
        assert(view.parameters.txMemoryLimit > 0);
        assertEquals(view.executionBudgetOverride, null);
        assertEquals(env.inspect().config.envelope_auth, "enforce");
        assertEquals(env.inspect().config.contract_auth, "enforce");
      } finally {
        await env.dispose();
      }
    });

    it("executes real WASM budget failures with rollback and restores the selected native defaults", async () => {
      const env = await Env.create(options);
      try {
        const app = await env.contracts.deploy({
          code: await env.contracts.install(guest),
        });
        const configuration = await env.testing.network.getConfiguration();
        const before = await env.snapshots.capture();
        for (const limits of [{ cpuInstructions: 0 }, { memoryBytes: 0 }]) {
          await assertRejects(
            () =>
              env.testing.budget.withLimits(
                limits,
                (scope) =>
                  scope.contracts.invoke({
                    contract: app.address,
                    method: "put",
                    args: [nativeToScVal(83, { type: "u32" })],
                  }),
              ),
            ERROR.HostExecutionError,
          );
          assertEquals((await env.snapshots.capture()).bytes, before.bytes);
          assertEquals(
            await env.testing.network.getConfiguration(),
            configuration,
          );
        }
        await env.testing.budget.withLimits(
          {},
          (scope) =>
            scope.contracts.invoke({
              contract: app.address,
              method: "put",
              args: [nativeToScVal(97, { type: "u32" })],
            }),
        );
        assertEquals(
          (await env.contracts.invoke({ contract: app.address, method: "get" }))
            .value,
          97,
        );
        assertEquals(
          (await env.testing.network.getConfiguration())
            .executionBudgetOverride,
          null,
        );
      } finally {
        await env.dispose();
      }
    });

    it("preserves the native resource fingerprint across snapshot/fork/reset without sharing state", async () => {
      const env = await Env.create(options);
      try {
        const baseline = await env.testing.network.getConfiguration();
        const app = await env.contracts.deploy({
          code: await env.contracts.install(guest),
        });
        const snapshot = await env.snapshots.capture();
        const fork = await env.snapshots.fork(snapshot);
        try {
          assertEquals(await fork.testing.network.getConfiguration(), baseline);
          await fork.contracts.invoke({
            contract: app.address,
            method: "put",
            args: [nativeToScVal(31, { type: "u32" })],
          });
          assertEquals((await env.snapshots.capture()).bytes, snapshot.bytes);
          await fork.snapshots.restore(snapshot);
          assertEquals((await fork.snapshots.capture()).bytes, snapshot.bytes);
        } finally {
          await fork.dispose();
        }
        await env.reset();
        assertEquals(await env.testing.network.getConfiguration(), baseline);
        assertEquals(env.inspect().config.envelope_auth, "enforce");
        assertEquals(env.inspect().config.contract_auth, "enforce");
      } finally {
        await env.dispose();
      }
    });
  });
}
