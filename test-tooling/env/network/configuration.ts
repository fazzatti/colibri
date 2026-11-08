import { xdr } from "stellar-sdk";
import { hex, integer, textOption, unsigned } from "@/env/engine/codec.ts";
import * as ERROR from "@/env/error.ts";
import type { Packet } from "@/env/engine/packet.ts";
import * as response from "@/env/engine/response.ts";
import type {
  CapturedConfigProvenance,
  NetworkConfigurationView,
} from "@/env/network/types.ts";
import type { NetworkPatch } from "@/env/network/types.ts";

/** Validate only the explicit public synthetic knobs; never forward arbitrary Rust config keys. */
export function networkPatch(patch: NetworkPatch): Record<string, unknown> {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new ERROR.InvalidArgument("Expected a network patch object");
  }
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (key === "classic_planning_context") {
      output[key] = value === null ? null : classicContext(value);
    } else if (key === "parallel_planning_context") {
      output[key] = value === null ? null : parallelContext(value);
    } else if (key === "base_fee" || key === "base_reserve") {
      output[key] = String(unsigned(value, key, 0xffffffffn));
    } else if (["min_ttl", "max_ttl", "min_temp_ttl"].includes(key)) {
      output[key] = integer(value, key, 0xffffffff);
    } else if (
      ["instruction_price", "event_price", "write_price", "rent_price"]
        .includes(key)
    ) {
      output[key] = integer(value, key);
    } else if (
      ["persistent_rent_denominator", "temporary_rent_denominator"].includes(
        key,
      )
    ) {
      const denominator = integer(value, key);
      if (denominator === 0) {
        throw new ERROR.InvalidArgument(`${key} must be positive`);
      }
      output[key] = denominator;
    } else {throw new ERROR.InvalidArgument(
        `Unknown public network setting: ${key}`,
      );}
  }
  return output;
}

function classicContext(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ERROR.InvalidArgument("Expected native Classic planning context");
  }
  const row = value as Record<string, unknown>;
  if (
    Object.keys(row).some((key) =>
      ![
        "ledger_sequence",
        "previous_hash",
        "maximum_operations",
        "maximum_bytes",
        "comparison_seed",
      ].includes(key)
    )
  ) {
    throw new ERROR.InvalidArgument("Unknown native Classic context field");
  }
  const bytes = (field: string, length: number) => {
    const input = row[field];
    if (!Array.isArray(input) || input.length !== length) {
      throw new ERROR.InvalidArgument(`Expected ${length} bytes for ${field}`);
    }
    return Array.from(input, (byte) => integer(byte, field, 255));
  };
  return {
    ledger_sequence: integer(
      row.ledger_sequence,
      "native ledger sequence",
      0xffffffff,
    ),
    maximum_operations: integer(
      row.maximum_operations,
      "native Classic operation capacity",
      0xffffffff,
    ),
    maximum_bytes: integer(
      row.maximum_bytes,
      "native Classic byte allowance",
      0xffffffff,
    ),
    previous_hash: bytes("previous_hash", 32),
    comparison_seed: bytes("comparison_seed", 8),
  };
}

/** Validate transport widths and policy shape; Rust owns nomination decisions. */
function parallelContext(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ERROR.InvalidArgument(
      "Expected native parallel planning context",
    );
  }
  const row = value as Record<string, unknown>;
  const fields = [
    "minimum_stages",
    "maximum_stages",
    "byte_allowance",
    "hash_key",
    "comparison_seed",
  ];
  if (Object.keys(row).some((key) => !fields.includes(key))) {
    throw new ERROR.InvalidArgument("Unknown native parallel context field");
  }
  const minimum = integer(row.minimum_stages, "minimum stages", 0xffffffff);
  const maximum = integer(row.maximum_stages, "maximum stages", 0xffffffff);
  if (minimum === 0 || minimum > maximum) {
    throw new ERROR.InvalidArgument("Invalid native parallel stage range");
  }
  const bytes = (field: string, length: number) => {
    const input = row[field];
    if (!Array.isArray(input) || input.length !== length) {
      throw new ERROR.InvalidArgument(`Expected ${length} bytes for ${field}`);
    }
    return Array.from(input, (byte) => integer(byte, field, 255));
  };
  return {
    minimum_stages: minimum,
    maximum_stages: maximum,
    byte_allowance: integer(
      row.byte_allowance,
      "parallel byte allowance",
      0xffffffff,
    ),
    hash_key: bytes("hash_key", 16),
    comparison_seed: bytes("comparison_seed", 8),
  };
}

/** Validate and detach descriptive capture provenance before passing it to Rust. */
export function configurationProvenance(
  input: CapturedConfigProvenance,
): CapturedConfigProvenance {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ERROR.InvalidArgument("Expected configuration provenance");
  }
  for (const key of Object.keys(input)) {
    if (!["label", "source", "ledger"].includes(key)) {
      throw new ERROR.InvalidArgument(
        `Unknown configuration provenance field: ${key}`,
      );
    }
  }
  return {
    label: textOption(input.label, "provenance.label"),
    ...(input.source === undefined
      ? {}
      : { source: textOption(input.source, "provenance.source") }),
    ...(input.ledger === undefined
      ? {}
      : { ledger: integer(input.ledger, "provenance.ledger", 0xffffffff) }),
  };
}

function feeFields(
  input: unknown,
  label: string,
): Readonly<Record<string, bigint>> {
  return Object.fromEntries(
    Object.entries(response.object(input, label)).map((
      [key, value],
    ) => [key, response.amount(value, `${label}.${key}`)]),
  );
}

/** Require one exact full ledger record per setting, with explicit metadata provenance. */
function configurationEntries(
  packet: Packet,
  row: Record<string, unknown>,
  kind: NetworkConfigurationView["kind"],
): Pick<
  NetworkConfigurationView,
  "configSettingEntries" | "configSettingLedgerEntries" | "ledgerMetadata"
> {
  const configSettingEntries = response.array(
    row.settings,
    "configuration settings",
  )
    .map((index) =>
      xdr.ConfigSettingEntry.fromXDR(response.blob(packet, index))
    );
  const configSettingLedgerEntries = response.array(
    row.ledgerEntries,
    "configuration ledger entries",
  )
    .map((index) => xdr.LedgerEntry.fromXDR(response.blob(packet, index)));
  const ledgerMetadata = response.variant(row.ledgerMetadata, [
    "captured",
    "fixture",
    "none",
  ], "configuration ledger metadata");
  if (kind === "synthetic") {
    if (
      configSettingEntries.length || configSettingLedgerEntries.length ||
      ledgerMetadata !== "none"
    ) {
      throw new ERROR.BridgeFailure(
        "Synthetic configuration contains a settings dataset",
      );
    }
  } else {
    if (ledgerMetadata === "none" || !configSettingEntries.length) {
      throw new ERROR.BridgeFailure(
        "Loaded configuration has no ledger metadata",
      );
    }
    sameSettings(configSettingEntries, configSettingLedgerEntries);
  }
  return { configSettingEntries, configSettingLedgerEntries, ledgerMetadata };
}

function sameSettings(
  settings: readonly xdr.ConfigSettingEntry[],
  entries: readonly xdr.LedgerEntry[],
): void {
  const expected = new Map(
    settings.map((setting) => [setting.type, hex(setting.toXDR())]),
  );
  if (expected.size !== settings.length || entries.length !== settings.length) {
    throw new ERROR.BridgeFailure(
      "Configuration ledger settings are incomplete or duplicated",
    );
  }
  for (const entry of entries) {
    if (
      entry.data.type !== "configSetting" ||
      expected.get(entry.data.value.type) !== hex(entry.data.value.toXDR())
    ) {
      throw new ERROR.BridgeFailure(
        "Configuration ledger entry disagrees with its setting",
      );
    }
    expected.delete(entry.data.value.type);
  }
}

/** Decode normalized network/configuration data; all protocol fee arithmetic remains in Rust. */
export function decodeNetworkConfiguration(
  packet: Packet,
): NetworkConfigurationView {
  return response.decodeResponse(() => {
    const row = response.object(packet.meta.configuration, "configuration");
    const parameters = response.object(row.parameters, "network parameters");
    const provenance = configurationProvenance(
      response.object(
        row.provenance,
        "provenance",
      ) as unknown as CapturedConfigProvenance,
    );
    const kind = response.variant(
      row.kind,
      ["synthetic", "captured"],
      "configuration kind",
    );
    const override = row.executionBudgetOverride == null
      ? null
      : response.object(
        row.executionBudgetOverride,
        "execution budget override",
      );
    return {
      kind,
      fingerprint: response.fingerprint(row.fingerprint),
      provenance,
      baseFee: response.amount(row.baseFee, "baseFee"),
      reservePolicy: response.variant(
        row.reservePolicy,
        ["zero-fixture"],
        "reserve policy",
      ),
      ...configurationEntries(packet, row, kind),
      executionBudgetOverride: override === null ? null : {
        cpuInstructions: response.count(
          override.cpuInstructions,
          "execution CPU budget",
          Number.MAX_SAFE_INTEGER,
        ),
        memoryBytes: response.count(
          override.memoryBytes,
          "execution memory budget",
        ),
      },
      parameters: {
        txMaxInstructions: response.amount(
          parameters.txMaxInstructions,
          "txMaxInstructions",
        ),
        txMemoryLimit: response.count(
          parameters.txMemoryLimit,
          "txMemoryLimit",
        ),
        minTempEntryTtl: response.count(
          parameters.minTempEntryTtl,
          "minTempEntryTtl",
        ),
        minPersistentEntryTtl: response.count(
          parameters.minPersistentEntryTtl,
          "minPersistentEntryTtl",
        ),
        maxEntryTtl: response.count(parameters.maxEntryTtl, "maxEntryTtl"),
        feeConfiguration: feeFields(
          parameters.feeConfiguration,
          "feeConfiguration",
        ),
        rentFeeConfiguration: feeFields(
          parameters.rentFeeConfiguration,
          "rentFeeConfiguration",
        ),
        cpuCostParams: xdr.decodeArray(
          xdr.ContractCostParamEntry,
          response.blob(packet, parameters.cpuCostParams),
        ),
        memoryCostParams: xdr.decodeArray(
          xdr.ContractCostParamEntry,
          response.blob(packet, parameters.memoryCostParams),
        ),
      },
    };
  });
}
