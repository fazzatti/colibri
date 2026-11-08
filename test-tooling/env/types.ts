import type { EngineProfile } from "@/env/engine/types.ts";
import type { NetworkSettings } from "@/env/network/settings/index.ts";
export type { EngineProfile } from "@/env/engine/types.ts";
import type { RpcOptions as ModelOptions } from "@/env/rpc/types.ts";
export type { Assets } from "@/env/assets/types.ts";

/** @internal Exact public RpcModel option identity for the lazy Env-owned connection. */
export type EnvRpcOptions = ModelOptions;
export type {
  AccountFixture,
  AccountOptions,
  Accounts,
  AccountSignerKey,
  AccountSigningState,
  RegisterAccountOptions,
  RegisteredAccountFixture,
} from "@/env/accounts/types.ts";
export type {
  Call,
  Contracts,
  Controls,
  DeployOptions,
  ExecuteOptions,
  ExpectedAuth,
  Receipt,
} from "@/env/contracts/types.ts";
export type {
  ClassicPlanningContext,
  HistoryEntry,
  HostConfig,
  Inspection,
  Ledger,
  LedgerInfo,
  ParallelPlanningContext,
  Snapshot,
  Snapshots,
} from "@/env/world/types.ts";
export type { Storage } from "@/env/storage/types.ts";
export type { NetworkPatch } from "@/env/network/types.ts";
export type {
  BudgetLimits,
  ImpersonateAccountOptions,
  ImpersonatedInvocation,
  InvocationScope,
  Testing,
} from "@/env/testing/types.ts";

/** Portable isolated world options. No network or process is started. */
export interface EnvOptions {
  /** Independent instance-local authorization policies, strict by default. Bypass is an explicit test exception and requires a matching engine capability; it never claims proof verification or bypasses ordinary business and resource rules. Policies survive reset/fork; restoring a different policy is rejected. */
  auth?: {
    envelope?: "enforce" | "bypass";
    contract?: "enforce" | "bypass";
  };
  /** Complete immutable inputs installed into a new local world; no RPC or source-world cloning. The selected profile and explicit passphrase must match. */
  settings?: NetworkSettings;
  /** Enforce transaction minTime/maxTime against local Unix time at validation/application. Default false bypasses both bounds. Simulation, authorization expiry and TTL are unaffected. Saved in snapshots; the local clock is never rewound. */ enforceTimeout?:
    boolean;
  /** Lazy owned RPC model options; autoClose defaults to true for ordinary clients. */ rpc?:
    EnvRpcOptions;
  /** Only the in-process WASM provider is accepted here. */ backend?: "wasm";
  /** Release-pinned current engine by default; historical catalogs supply explicit profiles. */ profile?:
    EngineProfile;
  /** Deterministic fixture identities and host PRNG seed. Default `world`. */ seed?:
    string;
  /** Isolated signature domain. Default `Colibri isolated test ledger`. */ networkPassphrase?:
    string;
  /** Explicit engine bytes; must match the selected profile exactly. Copied on entry. */ wasm?:
    Uint8Array;
  /** Maximum committed invocation history entries. Default 1000; zero disables history. The newest suffix also has a fixed 2 MiB JSON limit. */ maxHistoryEntries?:
    number;
}

/** Capability checks never imply canonical transaction or network behavior. */
export interface Capabilities {
  /** Whether this fixed provider exposes the named capability. */ has(
    name: string,
  ): boolean;
  /** Reject immediately when a requested capability is absent. */ require(
    names: readonly string[],
  ): void;
}
