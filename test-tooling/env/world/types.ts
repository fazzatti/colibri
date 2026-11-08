import type { EngineProfile } from "@/env/engine/types.ts";

/** Native header and proposer inputs; not a capture certificate. */
export interface ClassicPlanningContext {
  /** Last-closed native ledger sequence for these inputs. */ ledger_sequence:
    number;
  /** Predecessor bytes. Local-fixture origins use a labeled synthetic commitment; Core comparisons require the original header hash. */ previous_hash:
    readonly number[];
  /** Classic operation capacity, including the fee-bump wrapper operation. */ maximum_operations:
    number;
  /** Node-local Classic byte allowance in native units. */ maximum_bytes:
    number;
  /** Eight little-endian bytes for the node-local comparator seed. */ comparison_seed:
    readonly number[];
}

/** Explicit node-local parallel nomination policy; separate from on-chain resource limits. */
export interface ParallelPlanningContext {
  /** Minimum attempted nonempty stage count. */ minimum_stages: number;
  /** Maximum attempted stage count, at least the minimum. */ maximum_stages:
    number;
  /** Node-local Soroban transaction-byte allowance. */ byte_allowance: number;
  /** Sixteen bytes for Core's node-local hash policy. */ hash_key:
    readonly number[];
  /** Eight little-endian bytes for the allocation comparator seed. */ comparison_seed:
    readonly number[];
}

/** Integrity-checked logical world snapshot; not a canonical Core ledger checkpoint. */
export interface Snapshot {
  /** Detached portable bytes. */ readonly bytes: Uint8Array;
}
/** Fixed engine ledger information. */
export interface LedgerInfo {
  /** uint32 ledger sequence. */ sequence: number;
  /** uint64 close timestamp preserved as bigint. */ timestamp: bigint;
  /** Protocol compiled into the selected engine. */ protocol: number;
}
/** JSON controls exported by the Rust bridge; uint64 values are decimal strings. */
export interface HostConfig {
  /** Explicit envelope proof policy; absent in older engines means enforce. Independent of host contract auth. */
  envelope_auth?: "enforce" | "bypass";
  /** Explicit contract authorization policy; absent in older engines means enforce. */
  contract_auth?: "enforce" | "bypass";
  /** Test policy: validate/apply transaction time bounds against the sampled local clock. */ enforce_timeout:
    boolean;
  /** Protocol version. */ protocol: number;
  /** Ledger sequence. */ sequence: number;
  /** Exact close timestamp. */ timestamp: string;
  /** Network ID bytes. */ network: number[];
  /** Host PRNG base seed bytes. */ seed: number[];
  /** Exact invocation counter. */ counter: string;
  /** Legacy synthetic CPU control. Captured-world budgets come from the network configuration and its explicit execution override. */ cpu_limit:
    number;
  /** Legacy synthetic memory control. Captured-world budgets come from the network configuration and its explicit execution override. */ memory_limit:
    number;
  /** Synthetic price per 10,000 instructions. */ instruction_price: number;
  /** Synthetic price per 1 KiB of events. */ event_price: number;
  /** Synthetic price per 1 KiB written. */ write_price: number;
  /** Synthetic rent price. */ rent_price: number;
  /** Minimum persistent entry TTL. */ min_ttl: number;
  /** Maximum entry TTL. */ max_ttl: number;
  /** Minimum temporary entry TTL. */ min_temp_ttl: number;
  /** Exact uint32 modeled base fee serialized as decimal. */ base_fee: string;
  /** Exact uint32 host base reserve in new engines; legacy ABI9 exports omit this field. */ base_reserve?:
    string;
  /** Native header/node inputs. Fresh worlds install pinned defaults; manual reference inputs must be refreshed before the next close. Legacy snapshots preserve absent inputs. */
  classic_planning_context?: ClassicPlanningContext | null;
  /** Explicit mixed-set nomination policy; requires matching native capability and Classic header inputs. */
  parallel_planning_context?: ParallelPlanningContext | null;
  /** Native-owned synthetic local predecessor continuity. Absent for manual reference contexts; never a Core ledger-header commitment or capture certificate. */
  planning_origin?: "local-fixture-v1";
  /** Positive synthetic persistent rent denominator. */ persistent_rent_denominator:
    number;
  /** Positive synthetic temporary rent denominator. */ temporary_rent_denominator:
    number;
}
/** One retained committed invocation record. */
export interface HistoryEntry {
  /** Commit ledger. */ sequence: number;
  /** Encoded contract events. */
  eventXdr: string[];
}
/** Detached diagnostics, never a mutable reference to world state. */
export interface Inspection {
  /** Selected integrity-pinned profile. */ engine: EngineProfile;
  /** Startup timing measurements. */ host: Readonly<Record<string, number>>;
  /** Current WASM linear memory size. */ memoryBytes: number;
  /** Bounded committed invocation history. */ history: HistoryEntry[];
  /** Current exact host configuration. */ config: HostConfig;
}
/** Ledger inspection and explicit capability boundaries. */
export interface Ledger {
  /** Read the current host ledger context. */ info(): LedgerInfo;
  /** Reject: canonical ledger close requires the optional Core provider. */ close(): Promise<
    never
  >;
  /** Reject: a portable profile cannot upgrade itself to another protocol. */ upgrade(
    version: number,
  ): Promise<never>;
}
/** Logical world persistence and independent forks. */
export interface Snapshots<World> {
  /** Capture the owned world state, including the complete RPC model when this Env is bound. */ capture(): Promise<
    Snapshot
  >;
  /** Return a detached byte copy of a validated snapshot. */ export(
    snapshot: Snapshot,
  ): Promise<Uint8Array>;
  /** Validate and copy a persisted snapshot without replacing current state. */ import(
    bytes: Uint8Array,
  ): Promise<Snapshot>;
  /** Atomically restore a compatible snapshot; failed validation leaves state unchanged. */ restore(
    snapshot: Snapshot,
  ): Promise<void>;
  /** Create an independent world at the snapshot, with separate memory and lifecycle. */ fork(
    snapshot: Snapshot,
  ): Promise<World>;
}
