import type {
  ConfigSettingEntry,
  ContractCostParams,
  LedgerEntry,
} from "@/env/native-types.ts";
import type { CustomNetworkConfig, NetworkConfig } from "@colibri/core/network";
import type {
  ClassicPlanningContext,
  ParallelPlanningContext,
} from "@/env/world/types.ts";

/** @internal Exact supported Core configuration identity with custom-network fields. */
export type EnvNetworkConfig = NetworkConfig & CustomNetworkConfig;

/** Synthetic fee and TTL controls. */
export interface NetworkPatch {
  /** Manual native header/node inputs for creation-only close, separate from captured Soroban settings provenance. Null returns to scripted selection. */
  classic_planning_context?: ClassicPlanningContext | null;
  /** Explicit mixed-set node policy, separate from captured on-chain limits. Null removes this policy without changing authentication. */
  parallel_planning_context?: ParallelPlanningContext | null;
  /** Classic ledger-header base reserve, in exact uint32 stroops; used by account funding and sponsorship rules. This is retained balance, not a Soroban resource price. */ base_reserve?:
    bigint;
  /** Synthetic price per 10,000 instructions. */ instruction_price?: number;
  /** Synthetic price per 1 KiB of events. */ event_price?: number;
  /** Synthetic price per 1 KiB written. */ write_price?: number;
  /** Synthetic rent price. */ rent_price?: number;
  /** Minimum persistent TTL in ledgers. */ min_ttl?: number;
  /** Maximum TTL in ledgers. */ max_ttl?: number;
  /** Minimum temporary TTL in ledgers. */ min_temp_ttl?: number;
  /** Positive persistent rent denominator; use captured XDR for wider exact values. */ persistent_rent_denominator?:
    number;
  /** Positive temporary rent denominator; use captured XDR for wider exact values. */ temporary_rent_denominator?:
    number;
  /** Modeled uint32 base inclusion fee in stroops; default 100. */ base_fee?:
    bigint;
}
/** User-supplied provenance for exact captured configuration XDR. */
export interface CapturedConfigProvenance {
  /** Bounded descriptive label, not authentication. */ readonly label: string;
  /** Optional bounded source description. */ readonly source?: string;
  /** Optional source ledger sequence. */ readonly ledger?: number;
}

/** Detached full configuration and provenance used by host, simulation and rent. */
export interface NetworkConfigurationView {
  /** Whether inputs are synthetic or captured. */ readonly kind:
    | "synthetic"
    | "captured";
  /** Rust-normalized configuration fingerprint. */ readonly fingerprint:
    string;
  /** Descriptive provenance; it is not authentication. */ readonly provenance:
    CapturedConfigProvenance;
  /** Native configuration settings, including cost tables and state-size window. */ readonly configSettingEntries:
    readonly ConfigSettingEntry[];
  /** Full ledger records corresponding exactly to the retained configuration settings. */ readonly configSettingLedgerEntries:
    readonly LedgerEntry[];
  /** Captured native metadata, fixture metadata from values-only loading, or no settings dataset. */ readonly ledgerMetadata:
    | "captured"
    | "fixture"
    | "none";
  /** Base inclusion fee for the explicit transaction model. */ readonly baseFee:
    bigint;
  /** Fixture accounts have no modeled minimum reserve. */ readonly reservePolicy:
    "zero-fixture";
  /** Exact normalized Rust configuration parameters. */ readonly parameters:
    NetworkParameters;
  /** Explicit execution-only test budget, separate from declaration ceilings and cost tables. Null uses native network budgets. Overridden execution is not strict parity evidence. */
  readonly executionBudgetOverride: {
    readonly cpuInstructions: number;
    readonly memoryBytes: number;
  } | null;
}

/** Network inputs passed to pinned host/simulation fee and cost algorithms. */
export interface NetworkParameters {
  /** Maximum transaction instructions. */ readonly txMaxInstructions: bigint;
  /** Maximum transaction memory. */ readonly txMemoryLimit: number;
  /** Minimum temporary entry lifetime. */ readonly minTempEntryTtl: number;
  /** Minimum persistent entry lifetime. */ readonly minPersistentEntryTtl:
    number;
  /** Maximum entry lifetime. */ readonly maxEntryTtl: number;
  /** Exact upstream fee fields in stroops, with original snake_case names. */ readonly feeConfiguration:
    Readonly<Record<string, bigint>>;
  /** Exact upstream rent fields, including positive denominators. */ readonly rentFeeConfiguration:
    Readonly<Record<string, bigint>>;
  /** Native instruction cost table. */ readonly cpuCostParams:
    ContractCostParams;
  /** Native memory cost table. */ readonly memoryCostParams:
    ContractCostParams;
}

/** Exact network configuration loaded through Rust's snapshot configuration loader. */
export interface LoadConfigurationOptions {
  /** Required settings, copied before entering the engine. */ readonly configSettingEntries:
    readonly ConfigSettingEntry[];
  /** Optional complete native ledger records with identical settings; omission creates explicit current-ledger/ext0 fixture metadata. */ readonly ledgerEntries?:
    readonly LedgerEntry[];
  /** Describes the captured source without implying authentication. */ readonly provenance:
    CapturedConfigProvenance;
}
