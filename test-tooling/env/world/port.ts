import type { PendingTransactions } from "@/env/accounts/pending.ts";
import type { xdr } from "stellar-sdk";
import type { Accounts } from "@/env/accounts/types.ts";
import type { AccountTransactions } from "@/env/accounts/transactions.ts";
import type { LedgerBatches } from "@/env/ledger/types.ts";
import type { AccountBatches } from "@/env/accounts/batches.ts";
import type { Storage } from "@/env/storage/types.ts";
import type { Testing } from "@/env/testing/types.ts";
import type { Transactions } from "@/env/transactions/types.ts";
import type { Inspection, Ledger, Snapshot } from "@/env/world/types.ts";
import type { LedgerEntry, TransactionEnvelope } from "@/env/native-types.ts";
import type { AccountHistoryPort } from "@/env/world/account-history.ts";

/** Instance-local owner handshake; it does not register URLs or global clients. @internal */
export const rpcOwnerAccess: unique symbol = Symbol("Colibri Env RPC owner");

/** Raw world operations used inside serialized model transitions. @internal */
export interface RpcHostPort {
  /** Native account commit journal, when supported by the owning world. */
  readonly accountHistory?: AccountHistoryPort;
  /** Detached Rust configuration for RPC-only projections. */
  inspect(): Pick<Inspection, "config">;
  readonly networkPassphrase: string;
  readonly accounts: Pick<Accounts, "get">;
  readonly ledger: Pick<Ledger, "info">;
  readonly storage: Pick<Storage, "entries" | "inspect">;
  readonly transactions: Transactions;
  readonly creationTransactions?: AccountTransactions;
  readonly pendingTransactions?: PendingTransactions;
  readonly creationBatches?: AccountBatches;
  readonly ledgerBatches?: LedgerBatches;
  /** Pure Rust matching against current state or retained prestate; not admission or history certification. */
  verifyAuthorizationProof(
    envelope: TransactionEnvelope,
    prestate?: LedgerEntry,
    operationPrestate?: LedgerEntry | null,
    feePayerPrestate?: LedgerEntry,
  ): Promise<boolean>;
  /** Optional pure versioned native cleanup-phase replay. Missing support fails closed
   * for that layout; historical provenance and fee bounds are checked separately. */
  verifySignerCleanup?(
    envelope: TransactionEnvelope,
    changes: readonly xdr.LedgerEntryChange[],
    context: {
      ledger: number;
      timestamp: bigint;
      source: LedgerEntry;
      payer: LedgerEntry;
      actor: LedgerEntry | null;
    },
  ): Promise<boolean>;
  readonly testing: { ledger: Pick<Testing["ledger"], "set"> };
  readonly snapshots: {
    capture(): Promise<Snapshot>;
    import(bytes: Uint8Array): Promise<Snapshot>;
    restore(snapshot: Snapshot): Promise<void>;
    fork(snapshot: Snapshot): Promise<RpcHostPort>;
  };
  dispose(): Promise<void>;
}

/** The facade retains identity while a model owns its raw state transitions. @internal */
export interface RpcOwnerHooks<Facade, Owner> {
  readonly world: RpcHostPort;
  attach(owner: Owner): void;
  forkFacade(snapshot: Snapshot): Promise<Facade>;
  assertDisposable(): void;
}

/** Structural lifecycle boundary; concrete facade and model types remain above this port. @internal */
export interface RpcFacade<Facade, Owner> {
  [rpcOwnerAccess](): RpcOwnerHooks<Facade, Owner>;
  dispose(): Promise<void>;
}
