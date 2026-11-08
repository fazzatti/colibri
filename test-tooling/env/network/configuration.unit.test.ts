import {
  assertEquals,
  assertNotStrictEquals,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { createNetworkControls } from "@/env/network/controls.ts";
import { batchWorld } from "@/env/accounts/batch-fixtures.test.ts";
import type { LoadConfigurationOptions } from "@/env/network/types.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { xdr } from "stellar-sdk";
import * as ERROR from "@/env/error.ts";
import {
  configurationProvenance,
  decodeNetworkConfiguration,
  networkPatch,
} from "@/env/network/configuration.ts";
import type { Packet } from "@/env/engine/packet.ts";
import type { CapturedConfigProvenance } from "@/env/storage/types.ts";
import type { NetworkPatch } from "@/env/types.ts";

const { describe, it } = recordColibriTests(import.meta.url);

describe("explicit native Classic planning inputs", () => {
  it("detaches exact byte inputs, keeps operation and byte units separate, and supports explicit clearing", () => {
    const context = {
      ledger_sequence: 100,
      maximum_operations: 2,
      maximum_bytes: 2_097_152,
      previous_hash: Array(32).fill(0),
      comparison_seed: Array(8).fill(7),
    };
    const patch = networkPatch({ classic_planning_context: context });
    assertEquals(patch, { classic_planning_context: context });
    assertNotStrictEquals(patch.classic_planning_context, context);
    context.previous_hash[0] = 4;
    assertEquals(
      (patch.classic_planning_context as typeof context).previous_hash[0],
      0,
    );
    assertEquals(networkPatch({ classic_planning_context: null }), {
      classic_planning_context: null,
    });
  });
  it("rejects unknown prices/indices and malformed native context without forwarding them", () => {
    const context = {
      ledger_sequence: 100,
      maximum_operations: 2,
      maximum_bytes: 2_097_152,
      previous_hash: Array(32).fill(0),
      comparison_seed: Array(8).fill(7),
    };
    for (
      const value of [
        undefined,
        [],
        { ...context, componentBaseFee: "1" },
        { ...context, ledger_sequence: -1 },
        { ...context, maximum_operations: 0x100000000 },
        { ...context, previous_hash: [0] },
        { ...context, comparison_seed: Array(8).fill(256) },
        { ...context, previous_hash: Array(32) },
      ]
    ) {
      assertThrows(
        () => networkPatch({ classic_planning_context: value } as NetworkPatch),
        ERROR.InvalidArgument,
      );
    }
  });
});
const cost = new xdr.ContractCostParamEntry({
  ext: xdr.ExtensionPoint.v0(),
  constTerm: 1n,
  linearTerm: 2n,
});
const setting = xdr.ConfigSettingEntry.configSettingContractMaxSizeBytes(65536);
const ledgerEntry = (value = setting) =>
  new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 17,
    data: xdr.LedgerEntryData.configSetting(value),
    ext: xdr.LedgerEntryExt.v0(),
  });
const configuration = () => ({
  kind: "captured",
  fingerprint: "de".repeat(32),
  provenance: { label: "decoder fixture", source: "local bytes", ledger: 100 },
  baseFee: "100",
  reservePolicy: "zero-fixture",
  settings: [2],
  ledgerEntries: [3],
  ledgerMetadata: "captured",
  parameters: {
    txMaxInstructions: "100000000",
    txMemoryLimit: 40000000,
    minTempEntryTtl: 4,
    minPersistentEntryTtl: 8,
    maxEntryTtl: 256,
    feeConfiguration: Object.fromEntries(
      [
        "fee_per_instruction_increment",
        "fee_per_disk_read_entry",
        "fee_per_write_entry",
        "fee_per_disk_read_1kb",
        "fee_per_write_1kb",
        "fee_per_historical_1kb",
        "fee_per_contract_event_1kb",
        "fee_per_transaction_size_1kb",
      ].map((key) => [key, "1"]),
    ),
    rentFeeConfiguration: {
      fee_per_rent_1kb: "9007199254740993",
      fee_per_write_1kb: "1",
      fee_per_write_entry: "1",
      persistent_rent_rate_denominator: "10",
      temporary_rent_rate_denominator: "20",
    },
    cpuCostParams: 0,
    memoryCostParams: 1,
  },
});
const packet = (): Packet => ({
  meta: { configuration: configuration() },
  blobs: [
    xdr.encodeArray(xdr.ContractCostParamEntry, [cost]),
    xdr.encodeArray(xdr.ContractCostParamEntry, [cost]),
    setting.toXDR(),
    ledgerEntry().toXDR(),
  ],
});

describe("Env network configuration boundary", () => {
  it("exposes detached explicit execution overrides without replacing canonical inputs", () => {
    const input = packet();
    const limits = { cpuInstructions: 0, memoryBytes: 17 };
    input.meta.configuration = {
      ...configuration(),
      executionBudgetOverride: limits,
    };
    const view = decodeNetworkConfiguration(input);
    assertEquals(view.executionBudgetOverride, limits);
    assertNotStrictEquals(view.executionBudgetOverride, limits);
    assertEquals(view.parameters.txMaxInstructions, 100000000n);
    limits.memoryBytes = 99;
    assertEquals(view.executionBudgetOverride?.memoryBytes, 17);
    assertEquals(
      decodeNetworkConfiguration(packet()).executionBudgetOverride,
      null,
    );
    input.meta.configuration = {
      ...configuration(),
      executionBudgetOverride: null,
    };
    assertEquals(
      decodeNetworkConfiguration(input).executionBudgetOverride,
      null,
    );
    for (
      const value of [[], false, {}, { cpuInstructions: -1, memoryBytes: 0 }, {
        cpuInstructions: 1,
        memoryBytes: 4294967296,
      }]
    ) {
      input.meta.configuration = {
        ...configuration(),
        executionBudgetOverride: value,
      };
      assertThrows(
        () => decodeNetworkConfiguration(input),
        ERROR.BridgeFailure,
      );
    }
  });
  it("copies only explicit synthetic controls and preserves exact bigint base fees", () => {
    const input: NetworkPatch = {
      instruction_price: 1,
      event_price: 2,
      write_price: 3,
      rent_price: 4,
      min_ttl: 8,
      min_temp_ttl: 4,
      max_ttl: 256,
      persistent_rent_denominator: 10,
      temporary_rent_denominator: 20,
      base_fee: 0xffffffffn,
    };
    const normalized = networkPatch(input);
    assertEquals(normalized, { ...input, base_fee: "4294967295" });
    input.rent_price = 99;
    assertEquals(normalized.rent_price, 4);
    assertEquals(networkPatch({ base_fee: 0n }), { base_fee: "0" });
    assertEquals(networkPatch({}), {});
  });

  it("rejects unrecognized controls and unsafe integer, fee and denominator values", () => {
    for (
      const input of [
        null,
        undefined,
        [],
        1,
        "patch",
        { protocol: 28 },
        { captured: {} },
        { base_fee: -1n },
        { base_fee: 0x100000000n },
        { base_fee: 1 },
        { min_temp_ttl: 0x100000000 },
        { min_ttl: -1 },
        { max_ttl: 0.5 },
        { instruction_price: Number.MAX_SAFE_INTEGER + 1 },
        { event_price: NaN },
        { write_price: Infinity },
        { rent_price: "1" },
        { persistent_rent_denominator: 0 },
        { temporary_rent_denominator: 0 },
      ]
    ) {
      assertThrows(
        () => networkPatch(input as NetworkPatch),
        ERROR.InvalidArgument,
      );
    }
  });

  it("detaches descriptive provenance and bounds its ledger without treating labels as authentication", () => {
    const input = {
      label: "captured fixture",
      source: "local file",
      ledger: 100,
    };
    const output = configurationProvenance(input);
    assertNotStrictEquals(output, input);
    input.label = "changed";
    assertEquals(output, {
      label: "captured fixture",
      source: "local file",
      ledger: 100,
    });
    assertEquals(configurationProvenance({ label: "fixture" }), {
      label: "fixture",
    });
    assertEquals(
      configurationProvenance({ label: "fixture", ledger: 0xffffffff }).ledger,
      0xffffffff,
    );
    for (
      const value of [
        null,
        undefined,
        [],
        1,
        {},
        { label: 1 },
        { label: "" },
        { label: "fixture", source: 1 },
        { label: "fixture", ledger: -1 },
        { label: "fixture", ledger: 0x100000000 },
        { label: "fixture", authenticated: true },
      ]
    ) {
      assertThrows(
        () => configurationProvenance(value as CapturedConfigProvenance),
        ERROR.InvalidArgument,
      );
    }
  });

  it("decodes native cost/configuration XDR and exact fee inputs into detached views", () => {
    const input = packet();
    const view = decodeNetworkConfiguration(input);
    assertEquals(view.kind, "captured");
    assertEquals(view.baseFee, 100n);
    assertEquals(view.parameters.txMaxInstructions, 100000000n);
    assertEquals(
      view.parameters.rentFeeConfiguration.fee_per_rent_1kb,
      9007199254740993n,
    );
    assertEquals(view.configSettingEntries[0].toXDR(), setting.toXDR());
    assertEquals(
      view.configSettingLedgerEntries[0].toXDR(),
      ledgerEntry().toXDR(),
    );
    assertEquals(view.ledgerMetadata, "captured");
    assertEquals(view.parameters.cpuCostParams[0].toXDR(), cost.toXDR());
    assertEquals(view.parameters.memoryCostParams[0].toXDR(), cost.toXDR());
    input.blobs[0].fill(0);
    input.blobs[2].fill(0);
    input.blobs[3].fill(0);
    assertEquals(view.configSettingEntries[0].toXDR(), setting.toXDR());
    assertEquals(view.parameters.cpuCostParams[0].toXDR(), cost.toXDR());
    assertEquals(
      view.configSettingLedgerEntries[0].toXDR(),
      ledgerEntry().toXDR(),
    );
    const synthetic = packet();
    synthetic.meta.configuration = {
      ...configuration(),
      kind: "synthetic",
      settings: [],
      ledgerEntries: [],
      ledgerMetadata: "none",
    };
    assertEquals(
      decodeNetworkConfiguration(synthetic).configSettingEntries,
      [],
    );
  });

  it("rejects malformed response variants, fee text, native blobs and resource parameters", () => {
    for (
      const patch of [
        { kind: "unknown" },
        { fingerprint: "invalid" },
        { baseFee: "01" },
        { reservePolicy: "real-network" },
        { settings: undefined },
        { settings: [99] },
        { settings: [2, 2] },
        { ledgerEntries: undefined },
        { ledgerEntries: [] },
        { ledgerEntries: [99] },
        { ledgerMetadata: "unknown" },
        { ledgerMetadata: "none" },
        { settings: [], ledgerEntries: [] },
        { kind: "synthetic" },
        {
          kind: "synthetic",
          settings: [],
          ledgerEntries: [],
          ledgerMetadata: "fixture",
        },
        { parameters: null },
      ]
    ) {
      const input = packet();
      input.meta.configuration = { ...configuration(), ...patch };
      assertThrows(
        () => decodeNetworkConfiguration(input),
        ERROR.BridgeFailure,
      );
    }
    for (
      const patch of [
        { txMaxInstructions: "-1" },
        { txMemoryLimit: -1 },
        { minTempEntryTtl: 0.5 },
        { minPersistentEntryTtl: "1" },
        { maxEntryTtl: 0x100000000 },
        { feeConfiguration: null },
        { rentFeeConfiguration: { fee_per_rent_1kb: "-1" } },
        { cpuCostParams: 99 },
        { memoryCostParams: 99 },
      ]
    ) {
      const input = packet();
      input.meta.configuration = {
        ...configuration(),
        parameters: { ...configuration().parameters, ...patch },
      };
      assertThrows(
        () => decodeNetworkConfiguration(input),
        ERROR.BridgeFailure,
      );
    }
    for (const index of [0, 1, 2, 3]) {
      const input = packet();
      input.blobs[index] = new Uint8Array([0]);
      assertThrows(
        () => decodeNetworkConfiguration(input),
        ERROR.BridgeFailure,
      );
    }
    assertThrows(
      () => decodeNetworkConfiguration({ meta: {}, blobs: [] }),
      ERROR.BridgeFailure,
    );
  });

  it("preserves fixture provenance and rejects contradictory or duplicate full ledger settings", () => {
    const input = packet();
    input.meta.configuration = {
      ...configuration(),
      ledgerMetadata: "fixture",
    };
    assertEquals(decodeNetworkConfiguration(input).ledgerMetadata, "fixture");
    for (
      const value of [
        ledgerEntry(
          xdr.ConfigSettingEntry.configSettingContractMaxSizeBytes(65537),
        ),
        new xdr.LedgerEntry({
          lastModifiedLedgerSeq: 17,
          data: xdr.LedgerEntryData.ttl(
            new xdr.TtlEntry({
              keyHash: new Uint8Array(32),
              liveUntilLedgerSeq: 20,
            }),
          ),
          ext: xdr.LedgerEntryExt.v0(),
        }),
      ]
    ) {
      const changed = packet();
      changed.blobs[3] = value.toXDR();
      assertThrows(
        () => decodeNetworkConfiguration(changed),
        ERROR.BridgeFailure,
      );
    }
    const duplicate = packet();
    duplicate.blobs.push(
      xdr.ConfigSettingEntry.configSettingContractDataKeySizeBytes(200).toXDR(),
    );
    duplicate.meta.configuration = {
      ...configuration(),
      settings: [2, 4],
      ledgerEntries: [3, 3],
    };
    assertThrows(
      () => decodeNetworkConfiguration(duplicate),
      ERROR.BridgeFailure,
    );
  });

  it("reports invalid engine-provided provenance as a bridge failure instead of blaming caller input", () => {
    const input = packet();
    input.meta.configuration = {
      ...configuration(),
      provenance: { label: "fixture", unknown: true },
    };
    assertThrows(() => decodeNetworkConfiguration(input), ERROR.BridgeFailure);
  });
});

describe("network control admission and configuration transport", () => {
  it("requires each native planning capability before forwarding a context", async () => {
    for (
      const field of [
        "classic_planning_context",
        "parallel_planning_context",
      ] as const
    ) {
      const calls: string[] = [];
      const absent = createNetworkControls(batchWorld((meta) => {
        calls.push(String(meta.op));
        return { meta: {}, blobs: [] };
      }));
      await assertRejects(
        () => absent.configure({ [field]: null }),
        ERROR.Unsupported,
      );
      assertEquals(calls, ["metadata"]);
      const forwarded: Record<string, unknown>[] = [];
      const present = createNetworkControls(batchWorld((meta) => {
        forwarded.push(meta);
        return {
          meta: {
            classicPlanning: "native-creation-batch-v1",
            ledgerPlanning: "native-ledger-batch-v1",
          },
          blobs: [],
        };
      }));
      await present.configure({ [field]: null });
      assertEquals(forwarded, [{ op: "metadata" }, {
        op: "configure",
        patch: { [field]: null },
      }]);
    }
  });

  it("rejects malformed setting and ledger arrays before crossing the native boundary", async () => {
    let requests = 0;
    const controls = createNetworkControls(batchWorld(() => {
      requests++;
      return packet();
    }));
    for (const invalid of [null, {}, "not-an-array"]) {
      await assertRejects(
        () =>
          controls.loadConfiguration(
            {
              provenance: { label: "boundary" },
              configSettingEntries: invalid,
            } as unknown as LoadConfigurationOptions,
          ),
        ERROR.InvalidArgument,
        "Configuration settings must be an array",
      );
      await assertRejects(
        () =>
          controls.loadConfiguration(
            {
              provenance: { label: "boundary" },
              configSettingEntries: [setting],
              ledgerEntries: invalid,
            } as unknown as LoadConfigurationOptions,
          ),
        ERROR.InvalidArgument,
        "Configuration ledger entries must be an array",
      );
    }
    assertEquals(requests, 0);
  });

  it("preserves exact setting bytes and distinguishes omitted from supplied ledger records", async () => {
    const calls: { meta: Record<string, unknown>; blobs: Uint8Array[] }[] = [];
    const controls = createNetworkControls(batchWorld((meta, blobs = []) => {
      calls.push({ meta, blobs: blobs.map((bytes) => new Uint8Array(bytes)) });
      return packet();
    }));
    for (const includeLedgerEntries of [false, true]) {
      const result = await controls.loadConfiguration({
        provenance: { label: "boundary" },
        configSettingEntries: [setting],
        ...(includeLedgerEntries ? { ledgerEntries: [ledgerEntry()] } : {}),
      });
      assertEquals(result.fingerprint, "de".repeat(32));
      const sent = calls[calls.length - 1];
      assertEquals(sent.meta, {
        op: "network_config_load",
        provenance: { label: "boundary" },
        settings: [0],
        ...(includeLedgerEntries ? { ledgerEntries: [1] } : {}),
      });
      assertEquals(sent.blobs, [
        new Uint8Array(setting.toXDR()),
        ...(includeLedgerEntries
          ? [new Uint8Array(ledgerEntry().toXDR())]
          : []),
      ]);
    }
    assertEquals(
      (await controls.getConfiguration()).fingerprint,
      "de".repeat(32),
    );
    assertEquals(calls.at(-1)?.meta, { op: "network_config_get" });
  });
});
