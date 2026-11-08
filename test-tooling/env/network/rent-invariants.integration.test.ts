/** Public configuration preconditions supporting the native nonnegative-rent guards. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { host28Engine } from "@colibri/test-ledger-engines";
import { nativeToScVal, xdr } from "stellar-sdk";
import { currentEngine, Env } from "@/env/index.ts";
import * as ERROR from "@/env/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const guest = await Deno.readFile(
  new URL(import.meta.resolve(
    "colibri-internal/env-engine/fixtures/lifecycle/contract.wasm",
  )),
);
const u32 = (n: number) => nativeToScVal(n, { type: "u32" });
const negativeValues = [-1n, -(1n << 63n)];

for (const profile of [host28Engine, currentEngine]) {
  describe(`Native rent configuration invariants P${profile.protocol}`, () => {
    it("rejects nonpositive denominators and negative effective write prices before replacing any state", async () => {
      const env = await Env.create({ profile });
      try {
        const original = await env.testing.network.getConfiguration();
        assertEquals(original.configSettingEntries.length, 19);
        const before = await env.snapshots.capture();
        const expectAtomicRejection = async (
          settings: readonly xdr.ConfigSettingEntry[],
        ) => {
          const error = await assertRejects(
            () =>
              env.testing.network.loadConfiguration({
                configSettingEntries: settings,
                provenance: { label: "Explicit invalid rent-input fixture" },
              }),
            ERROR.BridgeFailure,
          );
          assert(error.message.includes("INVALID_NETWORK_CONFIGURATION"));
          assertEquals((await env.snapshots.capture()).bytes, before.bytes);
          assertEquals(await env.testing.network.getConfiguration(), original);
        };
        for (
          const field of [
            "persistentRentRateDenominator",
            "tempRentRateDenominator",
          ] as const
        ) {
          for (const value of [0n, ...negativeValues]) {
            await expectAtomicRejection(
              original.configSettingEntries.map((entry) =>
                entry.type === "configSettingStateArchival"
                  ? xdr.ConfigSettingEntry.configSettingStateArchival(
                    xdr.StateArchivalSettings.fromXdrObject({
                      ...entry.value.toXdrObject(),
                      [field]: value,
                    }),
                  )
                  : entry
              ),
            );
          }
        }
        for (
          const field of [
            "feeWriteLedgerEntry",
          ] as const
        ) {
          for (const value of negativeValues) {
            await expectAtomicRejection(
              original.configSettingEntries.map((entry) =>
                entry.type === "configSettingContractLedgerCostV0"
                  ? xdr.ConfigSettingEntry.configSettingContractLedgerCostV0(
                    xdr.ConfigSettingContractLedgerCostV0.fromXdrObject({
                      ...entry.value.toXdrObject(),
                      [field]: value,
                    }),
                  )
                  : entry
              ),
            );
          }
        }
        for (const value of negativeValues) {
          await expectAtomicRejection(
            original.configSettingEntries.map((entry) =>
              entry.type === "configSettingContractLedgerCostExtV0"
                ? xdr.ConfigSettingEntry.configSettingContractLedgerCostExtV0(
                  xdr.ConfigSettingContractLedgerCostExtV0.fromXdrObject({
                    ...entry.value.toXdrObject(),
                    feeWrite1Kb: value,
                  }),
                )
                : entry
            ),
          );
        }
        assertEquals(env.inspect().config.envelope_auth, "enforce");
        assertEquals(env.inspect().config.contract_auth, "enforce");
      } finally {
        await env.dispose();
      }
    });

    it("preserves Core's allowed negative low coefficient while deriving a nonnegative effective rent rate", async () => {
      const env = await Env.create({ profile });
      try {
        const original = await env.testing.network.getConfiguration();
        for (const coefficient of negativeValues) {
          const settings = original.configSettingEntries.map((entry) =>
            entry.type === "configSettingContractLedgerCostV0"
              ? xdr.ConfigSettingEntry.configSettingContractLedgerCostV0(
                xdr.ConfigSettingContractLedgerCostV0.fromXdrObject({
                  ...entry.value.toXdrObject(),
                  rentFee1KbSorobanStateSizeLow: coefficient,
                }),
              )
              : entry
          );
          await env.testing.network.loadConfiguration({
            configSettingEntries: settings,
            provenance: {
              label:
                "Explicit allowed low-coefficient boundary, not a price default",
            },
          });
          const configured = await env.testing.network.getConfiguration();
          const ledger = configured.configSettingEntries.find((entry) =>
            entry.type === "configSettingContractLedgerCostV0"
          );
          assert(ledger?.type === "configSettingContractLedgerCostV0");
          assertEquals(ledger.value.rentFee1KbSorobanStateSizeLow, coefficient);
          assert(
            configured.parameters.rentFeeConfiguration.fee_per_rent_1kb >=
              1000n,
          );
          assertEquals(
            configured.parameters.txMaxInstructions,
            original.parameters.txMaxInstructions,
          );
          assertEquals(
            configured.parameters.txMemoryLimit,
            original.parameters.txMemoryLimit,
          );
          assertEquals(
            configured.parameters.rentFeeConfiguration
              .persistent_rent_rate_denominator,
            original.parameters.rentFeeConfiguration
              .persistent_rent_rate_denominator,
          );
        }
        assertEquals(env.inspect().config.envelope_auth, "enforce");
        assertEquals(env.inspect().config.contract_auth, "enforce");
      } finally {
        await env.dispose();
      }
    });

    it("retains the pinned minimum rent floor with zero raw coefficients and executes a pure quote before extension", async () => {
      const env = await Env.create({ profile });
      try {
        const original = await env.testing.network.getConfiguration();
        const settings = original.configSettingEntries.map((entry) => {
          if (entry.type === "configSettingStateArchival") {
            return xdr.ConfigSettingEntry.configSettingStateArchival(
              xdr.StateArchivalSettings.fromXdrObject({
                ...entry.value.toXdrObject(),
                persistentRentRateDenominator: 1n,
                tempRentRateDenominator: 1n,
              }),
            );
          }
          if (entry.type === "configSettingContractLedgerCostV0") {
            return xdr.ConfigSettingEntry.configSettingContractLedgerCostV0(
              xdr.ConfigSettingContractLedgerCostV0.fromXdrObject({
                ...entry.value.toXdrObject(),
                rentFee1KbSorobanStateSizeLow: 0n,
                rentFee1KbSorobanStateSizeHigh: 0n,
                feeWriteLedgerEntry: 0n,
              }),
            );
          }
          if (entry.type === "configSettingContractLedgerCostExtV0") {
            return xdr.ConfigSettingEntry.configSettingContractLedgerCostExtV0(
              xdr.ConfigSettingContractLedgerCostExtV0.fromXdrObject({
                ...entry.value.toXdrObject(),
                feeWrite1Kb: 0n,
              }),
            );
          }
          return entry;
        });
        await env.testing.network.loadConfiguration({
          configSettingEntries: settings,
          provenance: {
            label: "Explicit zero-rent boundary fixture; all limits retained",
          },
        });
        const configured = await env.testing.network.getConfiguration();
        assertEquals(
          configured.parameters.txMaxInstructions,
          original.parameters.txMaxInstructions,
        );
        assertEquals(
          configured.parameters.txMemoryLimit,
          original.parameters.txMemoryLimit,
        );
        for (
          const name of [
            "fee_per_write_entry",
            "fee_per_write_1kb",
          ]
        ) {
          assertEquals(configured.parameters.rentFeeConfiguration[name], 0n);
        }
        // Both pinned hosts clamp the derived rate to MINIMUM_RENT_WRITE_FEE_PER_1KB.
        assertEquals(
          configured.parameters.rentFeeConfiguration.fee_per_rent_1kb,
          1000n,
        );
        const app = await env.contracts.deploy({
          code: await env.contracts.install(guest),
        });
        await env.contracts.invoke({
          contract: app.address,
          method: "put",
          args: [u32(7), xdr.ScVal.scvBool(false)],
        });
        const extend = original.parameters.minPersistentEntryTtl + 32;
        assert(extend < original.parameters.maxEntryTtl);
        const call = {
          contract: app.address,
          method: "extend",
          args: [xdr.ScVal.scvBool(false), u32(extend), u32(extend)],
        };
        const before = await env.snapshots.capture();
        await env.contracts.simulate(call);
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
        const result = await env.contracts.invoke(call);
        assert(result.rentFee > 0n);
        assertEquals(result.settlement, { kind: "none" });
        assert(result.effects.some((effect) => effect.kind === "extended"));
        assertEquals(await env.testing.network.getConfiguration(), configured);
      } finally {
        await env.dispose();
      }
    });
  });
}
