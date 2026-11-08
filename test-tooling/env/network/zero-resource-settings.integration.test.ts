/** Zero is an invalid stored ceiling; it is not a canonical zero-budget execution profile. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { host28Engine } from "@colibri/test-ledger-engines";
import { currentEngine, Env } from "@/env/index.ts";
import * as ERROR from "@/env/error.ts";
import { hex } from "@/env/engine/codec.ts";
import { NetworkSettings } from "@/env/network/settings/index.ts";
import {
  decodeConfiguration,
  encodeConfiguration,
} from "@/env/network/settings/configuration.ts";
import type {
  CompleteConfigurationValues,
  NetworkSettingsValues,
} from "@/env/network/settings/types.ts";
import { xdr } from "stellar-sdk";
const { describe, it } = recordColibriTests(import.meta.url);
type Configuration = CompleteConfigurationValues;
function zeroCeilings(
  original: Configuration,
): readonly [string, Configuration][] {
  const changes: [string, Configuration][] = [
    ["contractMaxSizeBytes", { ...original, contractMaxSizeBytes: 0 }],
    ["contractDataKeySizeBytes", { ...original, contractDataKeySizeBytes: 0 }],
    ["contractDataEntrySizeBytes", {
      ...original,
      contractDataEntrySizeBytes: 0,
    }],
    ["txMaxInstructions", {
      ...original,
      contractCompute: xdr.ConfigSettingContractComputeV0.fromXdrObject({
        ...original.contractCompute.toXdrObject(),
        txMaxInstructions: 0n,
      }),
    }],
    ["txMemoryLimit", {
      ...original,
      contractCompute: xdr.ConfigSettingContractComputeV0.fromXdrObject({
        ...original.contractCompute.toXdrObject(),
        txMemoryLimit: 0,
      }),
    }],
    ["txMaxSizeBytes", {
      ...original,
      contractBandwidth: xdr.ConfigSettingContractBandwidthV0.fromXdrObject({
        ...original.contractBandwidth.toXdrObject(),
        txMaxSizeBytes: 0,
      }),
    }],
    ["txMaxContractEventsSizeBytes", {
      ...original,
      contractEvents: xdr.ConfigSettingContractEventsV0.fromXdrObject({
        ...original.contractEvents.toXdrObject(),
        txMaxContractEventsSizeBytes: 0,
      }),
    }],
    ["txMaxFootprintEntries", {
      ...original,
      contractLedgerCostExt: xdr.ConfigSettingContractLedgerCostExtV0
        .fromXdrObject({
          ...original.contractLedgerCostExt.toXdrObject(),
          txMaxFootprintEntries: 0,
        }),
    }],
  ];
  for (
    const field of [
      "txMaxDiskReadEntries",
      "txMaxDiskReadBytes",
      "txMaxWriteLedgerEntries",
      "txMaxWriteBytes",
    ] as const
  ) {
    changes.push([field, {
      ...original,
      contractLedgerCost: xdr.ConfigSettingContractLedgerCostV0.fromXdrObject({
        ...original.contractLedgerCost.toXdrObject(),
        [field]: 0,
      }),
    }]);
  }
  assertEquals(changes.length, 12);
  assertEquals(new Set(changes.map(([name]) => name)).size, 12);
  return changes;
}
for (const profile of [host28Engine, currentEngine]) {
  describe(`Zero stored transaction-resource ceilings P${profile.protocol}`, () => {
    it("rejects every zero ceiling without replacing configuration, relaxing policies or mutating inputs", async () => {
      const env = await Env.create({
        profile,
        seed: "zero-stored-resource-ceilings",
      });
      try {
        const view = await env.testing.network.getConfiguration();
        assertEquals(view.kind, "captured");
        assertEquals(view.configSettingEntries.length, 19);
        assertEquals(view.executionBudgetOverride, null);
        const configuration = decodeConfiguration(view.configSettingEntries);
        const original = encodeConfiguration(configuration).map(hex);
        const input: NetworkSettingsValues = {
          protocol: profile.protocol,
          networkPassphrase: env.networkPassphrase,
          baseFee: 100n,
          baseReserve: 5_000_000n,
          configuration,
          provenance: { label: "Explicit stored-ceiling rejection controls" },
        };
        const positive = await NetworkSettings.fromValues(input, { profile });
        assertEquals(
          encodeConfiguration(positive.configuration).map(hex),
          original,
        );
        const before = await env.snapshots.capture();
        const observed: { ceiling: string; errorCode: string }[] = [];
        for (const [name, invalid] of zeroCeilings(configuration)) {
          const invalidBefore = encodeConfiguration(invalid).map(hex);
          const error = await assertRejects(() =>
            NetworkSettings.fromValues({ ...input, configuration: invalid }, {
              profile,
            })
          );
          assert(
            error instanceof ERROR.EnvError,
            `Owned validation error required for ${name}`,
          );
          observed.push({ ceiling: name, errorCode: error.code });
          assertEquals(
            encodeConfiguration(configuration).map(hex),
            original,
            "source settings must remain unchanged",
          );
          assertEquals(
            encodeConfiguration(invalid).map(hex),
            invalidBefore,
            "invalid candidate remains unchanged",
          );
          assertEquals(
            (await env.snapshots.capture()).bytes,
            before.bytes,
            "failed preparation must not mutate the existing Env",
          );
          assertEquals(await env.testing.network.getConfiguration(), view);
          assertEquals(env.inspect().config.envelope_auth, "enforce");
          assertEquals(env.inspect().config.contract_auth, "enforce");
        }
        const recovered = await NetworkSettings.fromValues(input, { profile });
        assertEquals(
          encodeConfiguration(recovered.configuration).map(hex),
          original,
        );
        const output = Deno.env.get("COLIBRI_ZERO_RESOURCE_RECEIPT_DIR");
        if (output) {
          await Deno.writeTextFile(
            `${output}/p${profile.protocol}-zero-ceilings.json`,
            JSON.stringify(
              {
                protocol: profile.protocol,
                engineSha256: profile.sha256,
                rejected: observed,
                positivePreparations: 2,
                sourceAndWorldUnchanged: true,
                nativeExecutionBudgetOverride: view.executionBudgetOverride,
                newCoreCapture: false,
              },
              null,
              2,
            ) + "\n",
          );
        }
      } finally {
        await env.dispose();
      }
    });
  });
}
