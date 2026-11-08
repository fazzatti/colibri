import { xdr } from "stellar-sdk";
import * as ERROR from "@/env/error.ts";
import { integer } from "@/env/engine/codec.ts";
import type { CompleteConfigurationValues } from "@/env/network/settings/types.ts";

/** @internal Reject unknown construction fields without interpreting protocol rules in JS. */
export function exactObject(
  value: unknown,
  keys: readonly string[],
  label: string,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ERROR.InvalidArgument(`Expected ${label}`);
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) {
      throw new ERROR.InvalidArgument(`Unknown ${label} field: ${key}`);
    }
  }
  return value as Record<string, unknown>;
}
const fields = [
  "contractMaxSizeBytes",
  "contractCompute",
  "contractLedgerCost",
  "contractHistoricalData",
  "contractEvents",
  "contractBandwidth",
  "cpuCostParams",
  "memoryCostParams",
  "contractDataKeySizeBytes",
  "contractDataEntrySizeBytes",
  "stateArchival",
  "contractExecutionLanes",
  "liveSorobanStateSizeWindow",
  "evictionIterator",
  "contractParallelCompute",
  "contractLedgerCostExt",
  "scpTiming",
  "frozenLedgerKeys",
  "freezeBypassTxs",
];

/** @internal Wrap exact native SDK values; all semantic predicates stay in Rust. */
export function encodeConfiguration(
  v: CompleteConfigurationValues,
): Uint8Array[] {
  const input = exactObject(v, fields, "complete configuration");
  for (const field of fields) {
    if (!Object.hasOwn(input, field) || input[field] === undefined) {
      throw new ERROR.InvalidArgument(
        `Missing complete configuration field: ${field}`,
      );
    }
  }
  try {
    return [
      xdr.ConfigSettingEntry.configSettingContractMaxSizeBytes(
        integer(v.contractMaxSizeBytes, "contractMaxSizeBytes", 0xffffffff),
      ),
      xdr.ConfigSettingEntry.configSettingContractComputeV0(v.contractCompute),
      xdr.ConfigSettingEntry.configSettingContractLedgerCostV0(
        v.contractLedgerCost,
      ),
      xdr.ConfigSettingEntry.configSettingContractHistoricalDataV0(
        v.contractHistoricalData,
      ),
      xdr.ConfigSettingEntry.configSettingContractEventsV0(v.contractEvents),
      xdr.ConfigSettingEntry.configSettingContractBandwidthV0(
        v.contractBandwidth,
      ),
      xdr.ConfigSettingEntry.configSettingContractCostParamsCpuInstructions([
        ...v.cpuCostParams,
      ]),
      xdr.ConfigSettingEntry.configSettingContractCostParamsMemoryBytes([
        ...v.memoryCostParams,
      ]),
      xdr.ConfigSettingEntry.configSettingContractDataKeySizeBytes(
        integer(
          v.contractDataKeySizeBytes,
          "contractDataKeySizeBytes",
          0xffffffff,
        ),
      ),
      xdr.ConfigSettingEntry.configSettingContractDataEntrySizeBytes(
        integer(
          v.contractDataEntrySizeBytes,
          "contractDataEntrySizeBytes",
          0xffffffff,
        ),
      ),
      xdr.ConfigSettingEntry.configSettingStateArchival(v.stateArchival),
      xdr.ConfigSettingEntry.configSettingContractExecutionLanes(
        v.contractExecutionLanes,
      ),
      xdr.ConfigSettingEntry.configSettingLiveSorobanStateSizeWindow([
        ...v.liveSorobanStateSizeWindow,
      ]),
      xdr.ConfigSettingEntry.configSettingEvictionIterator(v.evictionIterator),
      xdr.ConfigSettingEntry.configSettingContractParallelComputeV0(
        v.contractParallelCompute,
      ),
      xdr.ConfigSettingEntry.configSettingContractLedgerCostExtV0(
        v.contractLedgerCostExt,
      ),
      xdr.ConfigSettingEntry.configSettingScpTiming(v.scpTiming),
      xdr.ConfigSettingEntry.configSettingFrozenLedgerKeys(v.frozenLedgerKeys),
      xdr.ConfigSettingEntry.configSettingFreezeBypassTxs(v.freezeBypassTxs),
    ].map((entry) => new Uint8Array(entry.toXDR()));
  } catch (cause) {
    throw new ERROR.InvalidArgument(
      "Expected complete native configuration values",
      cause,
    );
  }
}
function setting<Kind extends xdr.ConfigSettingEntry["type"]>(
  entries: readonly xdr.ConfigSettingEntry[],
  kind: Kind,
): Extract<xdr.ConfigSettingEntry, { type: Kind }> {
  const entry = entries.find((entry) => entry.type === kind);
  if (!entry) throw new ERROR.BridgeFailure(`Missing native setting ${kind}`);
  // The generated union is narrowed by the exact discriminant checked above.
  return entry as Extract<xdr.ConfigSettingEntry, { type: Kind }>;
}
/** @internal Detach decoded SDK values; never retain caller-owned mutable vectors. */
export function decodeConfiguration(
  entries: readonly xdr.ConfigSettingEntry[],
): CompleteConfigurationValues {
  return {
    contractMaxSizeBytes:
      setting(entries, "configSettingContractMaxSizeBytes").value,
    contractCompute: setting(entries, "configSettingContractComputeV0").value,
    contractLedgerCost:
      setting(entries, "configSettingContractLedgerCostV0").value,
    contractHistoricalData:
      setting(entries, "configSettingContractHistoricalDataV0").value,
    contractEvents: setting(entries, "configSettingContractEventsV0").value,
    contractBandwidth:
      setting(entries, "configSettingContractBandwidthV0").value,
    cpuCostParams:
      setting(entries, "configSettingContractCostParamsCpuInstructions").value,
    memoryCostParams:
      setting(entries, "configSettingContractCostParamsMemoryBytes").value,
    contractDataKeySizeBytes:
      setting(entries, "configSettingContractDataKeySizeBytes").value,
    contractDataEntrySizeBytes:
      setting(entries, "configSettingContractDataEntrySizeBytes").value,
    stateArchival: setting(entries, "configSettingStateArchival").value,
    contractExecutionLanes:
      setting(entries, "configSettingContractExecutionLanes").value,
    liveSorobanStateSizeWindow:
      setting(entries, "configSettingLiveSorobanStateSizeWindow").value,
    evictionIterator: setting(entries, "configSettingEvictionIterator").value,
    contractParallelCompute:
      setting(entries, "configSettingContractParallelComputeV0").value,
    contractLedgerCostExt:
      setting(entries, "configSettingContractLedgerCostExtV0").value,
    scpTiming: setting(entries, "configSettingScpTiming").value,
    frozenLedgerKeys: setting(entries, "configSettingFrozenLedgerKeys").value,
    freezeBypassTxs: setting(entries, "configSettingFreezeBypassTxs").value,
  };
}
