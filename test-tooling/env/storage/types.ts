import type {
  LedgerEntry,
  LedgerKey,
  SorobanTransactionData,
} from "@/env/native-types.ts";
import type { Packet } from "@/env/engine/packet.ts";

/** Contract storage durability, as encoded in the native ledger key. */
export type StorageDurability = "persistent" | "temporary";

/** Detached storage location and logical TTL state; inspection never restores an entry. */
export type StorageEntryView =
  | { readonly state: "missing"; readonly key: LedgerKey }
  | {
    readonly state: "live";
    readonly key: LedgerKey;
    readonly entry: LedgerEntry;
    readonly durability?: StorageDurability;
    readonly liveUntilLedger?: number;
    /** Exact retained TTL record; absent for nonexpiring entries. */ readonly ttlEntry?:
      LedgerEntry;
  }
  | {
    readonly state: "expired";
    readonly key: LedgerKey;
    readonly entry: LedgerEntry;
    readonly durability: StorageDurability;
    readonly liveUntilLedger: number;
    /** Exact prior TTL record of the expired resident entry. */ readonly ttlEntry:
      LedgerEntry;
  }
  | {
    readonly state: "archived";
    readonly key: LedgerKey;
    readonly entry: LedgerEntry;
    readonly durability: "persistent";
    readonly liveUntilLedger: number;
    /** Exact prior TTL record retained when the entry was archived. */ readonly ttlEntry:
      LedgerEntry;
    readonly archivedAtLedger: number;
  };

/** Exact engine, configuration and ledger used for a calculation or state change. */
export interface OperationBasis {
  /** Integrity-pinned profile identifier. */ readonly engineId: string;
  /** Fixed protocol version. */ readonly protocol: number;
  /** Digest of normalized Rust configuration inputs. */ readonly configFingerprint:
    string;
  /** Ledger sequence at execution. */ readonly ledger: number;
}

/** A storage effect separate from contract events and canonical Core metadata. */
export interface StorageEffect {
  /** The kind of predicted or committed state transition. */ readonly kind:
    | "created"
    | "updated"
    | "deleted"
    | "extended"
    | "restored"
    | "archived"
    | "discarded";
  /** Exact affected native SDK key. */ readonly key: LedgerKey;
  /** Detached prior entry, when one existed. */ readonly before?: LedgerEntry;
  /** Detached resulting entry, when one remains. */ readonly after?:
    LedgerEntry;
  /** Exact retained prior TTL ledger record for an expiring entry. */ readonly beforeTtlEntry?:
    LedgerEntry;
  /** Exact resulting TTL ledger record for an expiring entry. */ readonly afterTtlEntry?:
    LedgerEntry;
  /** Prior entry lifetime, where applicable. */ readonly beforeLiveUntilLedger?:
    number;
  /** Resulting entry lifetime, where applicable. */ readonly afterLiveUntilLedger?:
    number;
  /** Prior physical model location. */ readonly beforeLocation:
    | "resident"
    | "archive"
    | "missing";
  /** Resulting physical model location. */ readonly afterLocation:
    | "resident"
    | "archive"
    | "missing";
}

/** A valid selected key for which applying the operation changed no state. */
export interface SkippedStorageKey {
  /** Exact selected native SDK key. */ readonly key: LedgerKey;
  /** Application skip reason; simulation helpers can have different error rules. */ readonly reason:
    | "missing"
    | "live"
    | "expired"
    | "alreadyExtended"
    | "notExpired"
    | "notSoroban";
}

/** A direct operation has no signed envelope and no implicit payer. */
export interface NoFeeSettlement {
  /** Direct operations only calculate rent; they never debit accounts. */ readonly kind:
    "none";
}

/** Exact quote under the fixed pinned simulation policy, preserving separately measured corrections. */
export interface SimulationFeeQuote {
  /** Pinned helper output with separately identified measured adjustments. */ readonly basis:
    "pinned-simulation";
  /** Final declared minimum quote, including listed adjustments. */ readonly minimumResourceFee:
    bigint;
  /** Unmodified helper result, before any listed adjustment. */ readonly rawMinimumResourceFee:
    bigint;
  /** Measured and explicitly identified corrections; never inferred in JS. */ readonly adjustments:
    readonly { readonly kind: string; readonly amount: bigint }[];
}

/** Pure restore or extension simulation from the pinned Rust implementation. */
export interface StorageSimulation {
  /** Simulated operation. */ readonly operation:
    | "restoreFootprint"
    | "extendFootprintTtl";
  /** Exact calculation inputs. */ readonly basis: OperationBasis;
  /** Native SDK transaction data, including footprint and resource estimate. */ readonly transactionData:
    SorobanTransactionData;
  /** Exact simulation quote; never a charged amount. */ readonly minimumResourceFee:
    bigint;
  /** Raw helper quote and any explicitly identified adjustments. */ readonly quote:
    SimulationFeeQuote;
  /** Predicted effects from an isolated world clone. */ readonly effects:
    readonly StorageEffect[];
  /** Detached binary receipt for exact diagnostics. */ readonly packet: Packet;
}

/** An atomic direct restore or extension result, with actual effects and no payer. */
export interface StorageApplyReceipt {
  /** Applied operation. */ readonly operation:
    | "restoreFootprint"
    | "extendFootprintTtl";
  /** Exact calculation inputs. */ readonly basis: OperationBasis;
  /** Committed storage changes. */ readonly effects: readonly StorageEffect[];
  /** Valid keys skipped under application semantics. */ readonly skipped:
    readonly SkippedStorageKey[];
  /** Unpadded pinned rent calculation for committed effects. */ readonly rentFee:
    bigint;
  /** No transaction fee settlement occurs for a direct storage operation. */ readonly settlement:
    NoFeeSettlement;
  /** Detached binary receipt for exact diagnostics. */ readonly packet: Packet;
}

/** Deterministic test maintenance, not Core bucket eviction scheduling. */
export interface MaintenanceReceipt {
  /** Explicit maintenance policy. */ readonly maintenance:
    "deterministic-expiry-sweep";
  /** Configuration and ledger under which maintenance ran. */ readonly basis:
    OperationBasis;
  /** Persistent archive movements and permanent temporary discards. */ readonly effects:
    readonly StorageEffect[];
  /** Selected keys that were not eligible. */ readonly skipped:
    readonly SkippedStorageKey[];
  /** Eligible entries left after the bounded sweep. */ readonly remainingEligible:
    number;
  /** Maintenance has no payer. */ readonly settlement: NoFeeSettlement;
  /** Detached binary receipt for exact diagnostics. */ readonly packet: Packet;
}

/** Keys for a direct restore operation. */
export interface RestoreOptions {
  /** Persistent/code keys, copied to XDR before execution. */ readonly keys:
    readonly LedgerKey[];
}

/** Keys and a relative target for a direct TTL extension. */
export interface ExtendTtlOptions extends RestoreOptions {
  /** Ledgers from the current sequence, bounded by configured maximum TTL. */ readonly extendTo:
    number;
}

/** A finite deterministic maintenance request. */
export interface SweepExpiredOptions {
  /** Omission considers all resident keys in canonical XDR order. */ readonly keys?:
    readonly LedgerKey[];
  /** Maximum eligible entries to move or discard. */ readonly maxEntries?:
    number;
}

export type {
  CapturedConfigProvenance,
  LoadConfigurationOptions,
  NetworkConfigurationView,
  NetworkParameters,
} from "@/env/network/types.ts";

/** Binary ledger access. */
export interface Storage {
  /** Fetch matching exact XDR ledger entries. */ entries(
    keys: LedgerKey[],
  ): Promise<Packet>;
  /** Inspect detached live, expired, archived or missing state without restoring it. */
  inspect(keys: readonly LedgerKey[]): Promise<readonly StorageEntryView[]>;
  /** Pure pinned restore simulation; its missing-key errors differ from apply skips. */
  simulateRestore(options: RestoreOptions): Promise<StorageSimulation>;
  /** Atomically restore expired persistent entries and calculate rent without a payer. */
  restore(options: RestoreOptions): Promise<StorageApplyReceipt>;
  /** Pure pinned extension simulation; extendTo is relative to the current ledger. */
  simulateExtendTtl(options: ExtendTtlOptions): Promise<StorageSimulation>;
  /** Atomically extend eligible live keys without shortening TTL or charging a payer. */
  extendTtl(options: ExtendTtlOptions): Promise<StorageApplyReceipt>;
  /** Hash current logical ledger entries, excluding timing diagnostics. */ digest(): string;
}
