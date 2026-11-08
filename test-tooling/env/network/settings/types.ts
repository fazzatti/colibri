import type { xdr } from "stellar-sdk";
import type { EngineProfile } from "@/env/engine/types.ts";
import type { CapturedConfigProvenance } from "@/env/network/types.ts";

/** Every stored configuration value required by the supported P28/P29 profiles. */
export interface CompleteConfigurationValues {
  /** Maximum contract WASM bytes. */ readonly contractMaxSizeBytes: number;
  /** Native compute limits and price. */ readonly contractCompute:
    SettingsConfigSettingContractComputeV0;
  /** Native ledger resources and rent parameters. */ readonly contractLedgerCost:
    SettingsConfigSettingContractLedgerCostV0;
  /** Native history price. */ readonly contractHistoricalData:
    SettingsConfigSettingContractHistoricalDataV0;
  /** Native event limit and price. */ readonly contractEvents:
    SettingsConfigSettingContractEventsV0;
  /** Native bandwidth limits and price. */ readonly contractBandwidth:
    SettingsConfigSettingContractBandwidthV0;
  /** Exact complete instruction cost table. */ readonly cpuCostParams:
    readonly SettingsContractCostParamEntry[];
  /** Exact complete memory cost table. */ readonly memoryCostParams:
    readonly SettingsContractCostParamEntry[];
  /** Maximum encoded contract-data key bytes. */ readonly contractDataKeySizeBytes:
    number;
  /** Maximum encoded contract-data entry bytes. */ readonly contractDataEntrySizeBytes:
    number;
  /** Native lifetime, archival and sample-window parameters. */ readonly stateArchival:
    SettingsStateArchivalSettings;
  /** Native transaction lane limit. */ readonly contractExecutionLanes:
    SettingsConfigSettingContractExecutionLanesV0;
  /** Exact initial pricing window; local growth never resamples it automatically. */ readonly liveSorobanStateSizeWindow:
    readonly bigint[];
  /** Explicit native eviction cursor, distinct from pricing evolution. */ readonly evictionIterator:
    SettingsEvictionIterator;
  /** Native cluster limit. */ readonly contractParallelCompute:
    SettingsConfigSettingContractParallelComputeV0;
  /** Native footprint limit and write price. */ readonly contractLedgerCostExt:
    SettingsConfigSettingContractLedgerCostExtV0;
  /** Stored timing values; Env does not run peer consensus. */ readonly scpTiming:
    SettingsConfigSettingScpTiming;
  /** Native frozen-key policy. */ readonly frozenLedgerKeys:
    SettingsFrozenLedgerKeys;
  /** Native contents-hash freeze exception policy; this does not mock authorization. */ readonly freezeBypassTxs:
    SettingsFreezeBypassTxs;
}

/** Complete manual values. Acquisition and protocol interpretation are separate. */
export interface NetworkSettingsValues {
  /** Exact supported protocol, verified by the selected Rust profile. */ readonly protocol:
    number;
  /** Signature domain; the native preparation identity binds its SHA-256. */ readonly networkPassphrase:
    string;
  /** Native uint32 base inclusion fee in stroops. */ readonly baseFee: bigint;
  /** Native uint32 base reserve in stroops, not an account balance. */ readonly baseReserve:
    bigint;
  /** Complete named stored values, with no implicit cost or window defaults. */ readonly configuration:
    CompleteConfigurationValues;
  /** Optional exact full native records; RPC data-only responses must not be presented as these. */ readonly ledgerEntries?:
    readonly SettingsLedgerEntry[];
  /** Descriptive metadata, never authentication or a ledger proof. */ readonly provenance:
    CapturedConfigProvenance;
  /** Manual and RPC routes are exclusive even through variable assignment. */ readonly rpcUrl?:
    never;
  /** No redundant acquisition discriminator. */ readonly source?: never;
}

/** Explicit engine selection for validation and exact saved-value compatibility. */
export interface NetworkSettingsPreparation {
  /** Release-pinned profile; no floating lookup or silent protocol fallback. */ readonly profile?:
    EngineProfile;
  /** RPC acquisition is not a preparation option. */ readonly rpcUrl?: never;
  /** No redundant acquisition discriminator. */ readonly source?: never;
}

/** Required RPC acquisition route; complete manual inputs belong to fromValues. */
export interface NetworkSettingsCaptureOptions {
  /** HTTP(S) RPC endpoint. Credentials in paths/queries are never retained in provenance. */
  readonly rpcUrl: string;
  /** Exact supported engine profile, without automatic protocol fallback. */
  readonly profile?: EngineProfile;
  /** Cancels acquisition and prevents publication of a partially prepared value. */
  readonly signal?: AbortSignal;
}

/** Exact data returned by RPC, not a full LedgerEntry capture or consensus proof. */
export interface NetworkSettingsCapture {
  /** Credential-free origin only; paths and query strings are deliberately omitted. */
  readonly sourceOrigin: string;
  /** Acquisition timestamp; descriptive metadata, not part of execution identity. */
  readonly capturedAt: string;
  /** Header hash and sequence verified against the native header bytes. */
  readonly ledgerHash: string;
  /** Exact source native header history record. */
  readonly header: SettingsLedgerHeaderHistoryEntry;
  /** Exact key/data and last-modified fields; RPC does not return LedgerEntry.ext. */
  readonly entries: readonly {
    readonly key: SettingsLedgerKey;
    readonly data: SettingsLedgerEntryData;
    readonly lastModifiedLedgerSeq: number;
  }[];
  /** Coherence checks trust the RPC; they do not verify consensus or membership. */
  readonly verification: "rpc-coherence";
}

/** Preserve exact object keys for both literals and variable arguments. */
export type ExactSettingsInput<Input, Shape> =
  & Input
  & Record<Exclude<keyof Input, keyof Shape>, never>;

/** Exact native SDK ConfigSettingContractBandwidthV0 used by prepared network settings. */
export type SettingsConfigSettingContractBandwidthV0 =
  xdr.ConfigSettingContractBandwidthV0;
/** Exact native SDK ConfigSettingContractComputeV0 used by prepared network settings. */
export type SettingsConfigSettingContractComputeV0 =
  xdr.ConfigSettingContractComputeV0;
/** Exact native SDK ConfigSettingContractEventsV0 used by prepared network settings. */
export type SettingsConfigSettingContractEventsV0 =
  xdr.ConfigSettingContractEventsV0;
/** Exact native SDK ConfigSettingContractExecutionLanesV0 used by prepared network settings. */
export type SettingsConfigSettingContractExecutionLanesV0 =
  xdr.ConfigSettingContractExecutionLanesV0;
/** Exact native SDK ConfigSettingContractHistoricalDataV0 used by prepared network settings. */
export type SettingsConfigSettingContractHistoricalDataV0 =
  xdr.ConfigSettingContractHistoricalDataV0;
/** Exact native SDK ConfigSettingContractLedgerCostExtV0 used by prepared network settings. */
export type SettingsConfigSettingContractLedgerCostExtV0 =
  xdr.ConfigSettingContractLedgerCostExtV0;
/** Exact native SDK ConfigSettingContractLedgerCostV0 used by prepared network settings. */
export type SettingsConfigSettingContractLedgerCostV0 =
  xdr.ConfigSettingContractLedgerCostV0;
/** Exact native SDK ConfigSettingContractParallelComputeV0 used by prepared network settings. */
export type SettingsConfigSettingContractParallelComputeV0 =
  xdr.ConfigSettingContractParallelComputeV0;
/** Exact native SDK ConfigSettingScpTiming used by prepared network settings. */
export type SettingsConfigSettingScpTiming = xdr.ConfigSettingScpTiming;
/** Exact native SDK ContractCostParamEntry used by prepared network settings. */
export type SettingsContractCostParamEntry = xdr.ContractCostParamEntry;
/** Exact native SDK EvictionIterator used by prepared network settings. */
export type SettingsEvictionIterator = xdr.EvictionIterator;
/** Exact native SDK FreezeBypassTxs used by prepared network settings. */
export type SettingsFreezeBypassTxs = xdr.FreezeBypassTxs;
/** Exact native SDK FrozenLedgerKeys used by prepared network settings. */
export type SettingsFrozenLedgerKeys = xdr.FrozenLedgerKeys;
/** Exact native SDK LedgerEntry used by prepared network settings. */
export type SettingsLedgerEntry = xdr.LedgerEntry;
/** Exact native SDK LedgerEntryData used by prepared network settings. */
export type SettingsLedgerEntryData = xdr.LedgerEntryData;
/** Exact native SDK LedgerHeaderHistoryEntry used by prepared network settings. */
export type SettingsLedgerHeaderHistoryEntry = xdr.LedgerHeaderHistoryEntry;
/** Exact native SDK LedgerKey used by prepared network settings. */
export type SettingsLedgerKey = xdr.LedgerKey;
/** Exact native SDK StateArchivalSettings used by prepared network settings. */
export type SettingsStateArchivalSettings = xdr.StateArchivalSettings;
