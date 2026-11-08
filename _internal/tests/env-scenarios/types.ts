import type {
  Ed25519PublicKey,
  LocalSigner,
  NetworkConfig,
} from "@colibri/core";
import type { ScenarioId } from "colibri-internal/tests/env-scenarios/inventory.ts";
import type { xdr } from "stellar-sdk";
import type {
  Assets,
  Contracts,
  Storage,
  Testing,
} from "@colibri/test-tooling/env";

/** Optional explicit test controls, never inferred from a provider name. */
export interface FixtureWorld {
  /** Required guarantee, independent of provider identity or transport. */
  readonly snapshotSemantics: "deterministic-logical" | "exact-native-state";
  networkConfig: NetworkConfig;
  capture(): Promise<Uint8Array>;
  restore(bytes: Uint8Array): Promise<void>;
  fork(bytes: Uint8Array): Promise<FixtureWorld>;
  dispose(): Promise<void>;
}
/** Storage callbacks are advertised independently of world restoration and asset fixtures. */
export interface FixtureStorageControls {
  /** Actual configured bound; rejection inputs must exceed this on both providers. */
  maximumEntryTtl(): Promise<number>;
  storage: Pick<
    Storage,
    | "inspect"
    | "simulateRestore"
    | "restore"
    | "simulateExtendTtl"
    | "extendTtl"
  >;
  capture(): Promise<Uint8Array>;
  advanceTo(sequence: number): Promise<void>;
  sweep(
    keys: readonly xdr.LedgerKey[],
  ): ReturnType<Testing["storage"]["sweepExpired"]>;
}
/** Direct host fixture calls have different semantics from signed Core transactions. */
export interface FixtureAssetControls {
  contracts: Pick<Contracts, "simulate" | "invoke">;
  assets: Pick<Assets, "deploySAC">;
  capture(): Promise<Uint8Array>;
}
/** Only present groups may be used; one capability never implies another. */
export interface FixtureControls {
  world?: FixtureWorld;
  storage?: FixtureStorageControls;
  assets?: FixtureAssetControls;
}

export type JsonValue = null | boolean | number | string | JsonValue[] | {
  [key: string]: JsonValue;
};
export type ScenarioStatus = "pass" | "drift" | "unsupported" | "blocked";
export interface AccountRequest {
  address: Ed25519PublicKey;
  balanceStroops: bigint;
  sequence?: bigint;
}
export interface AccountState {
  address: Ed25519PublicKey;
  balanceStroops: bigint;
  sequence: bigint;
}
/** Exact canonical setup captured after account funding, before the shared case. */
export interface CanonicalSetup {
  protocol: number;
  networkPassphrase: string;
  ledger: { sequence: number; timestamp: bigint };
  configuration: {
    entriesXdr: readonly string[];
    provenance: { label: string; source?: string; ledger?: number };
  };
  initialAccounts: readonly AccountState[];
}
export interface ProviderIdentity {
  kind: "env" | "quickstart" | "core-rpc";
  name: string;
  protocol: number;
  networkPassphrase: string;
  engineOrImage: string;
}
/** Setup may differ; the scenario body always constructs real public Colibri clients. */
export interface ScenarioProvider {
  identity: ProviderIdentity;
  networkConfig: NetworkConfig;
  registerAccount(request: AccountRequest): Promise<AccountState>;
  /** Explicitly arrange a native config-setting read fixture and return its exact expected XDR. */
  prepareConfigurationRead(): Promise<
    { id: "configSettingContractMaxSizeBytes"; entryXdr: string }
  >;
  /** Exact captured native settings, when available; absent is an explicit diagnostic limitation. */
  capturedConfiguration?(): Promise<{
    entriesXdr: readonly string[];
    provenance: { label: string; source?: string; ledger?: number };
  }>;
  /** Raw helper quote is not exposed by ordinary Stellar RPC. Never infer it from the final quote. */
  simulationQuote?(envelope: xdr.TransactionEnvelope): Promise<{
    minimumResourceFee: bigint;
    rawMinimumResourceFee: bigint;
    adjustments: readonly { kind: string; amount: bigint }[];
  }>;
  controls?: FixtureControls;
  dispose(): Promise<void>;
}
export type ProviderFactory = (id: ScenarioId) => Promise<ScenarioProvider>;
export interface ScenarioRun {
  id: ScenarioId;
  provider: ProviderIdentity;
  status: ScenarioStatus;
  checks: string[];
  missingChecks: string[];
  unsupportedChecks: Record<string, string>;
  facts: Record<string, JsonValue>;
  raw: Record<string, JsonValue>;
  reason?: string;
}
export interface ScenarioContext {
  provider: ScenarioProvider;
  source: LocalSigner;
  admin: LocalSigner;
  stranger: LocalSigner;
  accounts: AccountState[];
  run: ScenarioRun;
  check(name: string, actual: unknown, expected: unknown): void;
  unsupported(name: string, reason: string, evidence: unknown): void;
}
