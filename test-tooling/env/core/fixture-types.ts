import type {
  CoreLedger,
  CoreStateFile,
  CoreStateSnapshot,
} from "@/env/core/types.ts";

/** A saved synthetic fixture revision, explicitly separate from network history. */
export interface CoreFixtureSnapshot {
  /** Discriminator; ordinary CoreEnv.fromState rejects this format. */
  schema: "colibri.core.fixture-state/1";
  /** Complete immutable parent, including its original physical state and history. */
  previous: CoreStateSnapshot | CoreFixtureSnapshot;
  /** Actual Core header/history XDR at the synthetic checkpoint; never close metadata. */
  checkpointHeaderXdr: string;
  /** Actual subsequent Core LedgerCloseMeta records; excludes the synthetic checkpoint. */
  recordsXdr: string[];
  /** Stopped validator, captive Core and RPC files, with per-file digests. */
  files: CoreStateFile[];
  /** SHA-256 of the canonical snapshot body, including its entire ancestry. */
  checksum: string;
}

/** An explicit fixture head has no network LedgerCloseMeta. */
export interface CoreFixtureHead extends Omit<CoreLedger, "metadataXdr"> {
  /** Distinguishes fixture state from an actual closed network ledger. */
  kind: "fixture-checkpoint";
}

/** Actual Core application after a fixture retains its complete close metadata. */
export interface CoreFixtureClosedLedger extends CoreLedger {
  /** This ledger was applied by Core, after the synthetic checkpoint. */
  kind: "closed-ledger";
}

/** Current native state, with a mandatory distinction at a synthetic checkpoint. */
export type CoreFixtureLedger = CoreFixtureHead | CoreFixtureClosedLedger;

/** Inputs from an explicitly qualified, stopped native fixture producer. */
export interface CoreFixtureSnapshotInput {
  /** Exact snapshot before mutation; its history is retained, not rewritten. */
  previous: CoreStateSnapshot | CoreFixtureSnapshot;
  /** Actual changed Core LedgerHeaderHistoryEntry XDR at unchanged sequence/time. */
  checkpointHeaderXdr: string;
  /** Exact stopped validator/captive/RPC state after the fixture mutation. */
  files: CoreStateFile[];
}

/** Native maintenance result; this does not claim a transaction or rent quote. */
export interface CoreStorageFixtureResult {
  /** Number of selected entries whose physical state changed. */
  changedCount: number;
  /** Independent checkpoint, or the unchanged parent for a no-op. */
  snapshot: CoreStateSnapshot | CoreFixtureSnapshot;
  /** Explicit fixture operations have no payer. */
  settlement: { kind: "none" };
}
