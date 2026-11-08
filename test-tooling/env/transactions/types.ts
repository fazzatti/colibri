import type {
  ContractEvent,
  DiagnosticEvent,
  LedgerEntry,
  LedgerEntryChange,
  OperationResult,
  ScVal,
  SorobanAuthorizationEntry,
  SorobanTransactionData,
  TransactionEnvelope,
  TransactionResult,
} from "@/env/native-types.ts";
import type { Packet } from "@/env/engine/packet.ts";
import type {
  OperationBasis,
  SimulationFeeQuote,
  StorageEffect,
} from "@/env/storage/types.ts";
import type { SorobanOperationKind } from "@/env/transactions/validation.ts";

/** Explicit simulation controls; simulation never verifies an envelope signature or charges fees. */
export interface TransactionSimulationOptions {
  /** Record required authorization by default. */ readonly authMode?:
    | "record"
    | "record_allow_nonroot"
    | "enforce";
  /** Request the protocol-supported upgraded authorization format. */ readonly useUpgradedAuth?:
    boolean;
}

/** Separate restoration estimate required before an expired persistent entry can be extended. */
export interface RestorePreamble {
  /** Native restore transaction data. */ readonly transactionData:
    SorobanTransactionData;
  /** Exact minimum quote for the separate restore. */ readonly minimumResourceFee:
    bigint;
}

/** Pure native-envelope simulation, preserving the operation-specific absence of a return value. */
export interface TransactionSimulationReceipt {
  /** Simulated Soroban operation. */ readonly operation: SorobanOperationKind;
  /** Exact simulation inputs. */ readonly basis: OperationBasis;
  /** Native footprint/resources including restoration indices. */ readonly transactionData:
    SorobanTransactionData;
  /** Exact pinned simulation quote; never an account debit. */ readonly resourceFee:
    bigint;
  /** Exact raw helper quote and explicitly named adjustments. */ readonly quote:
    SimulationFeeQuote;
  /** Optional invoke return value; absent for restore/extend. */ readonly returnValue?:
    ScVal;
  /** Required or enforced invoke authorization; empty for storage operations. */ readonly auth:
    readonly SorobanAuthorizationEntry[];
  /** Predicted contract events; empty for storage operations. */ readonly events:
    readonly ContractEvent[];
  /** Exact host diagnostic events. */ readonly diagnostics:
    readonly DiagnosticEvent[];
  /** Predicted storage effects, separate from contract events. */ readonly effects:
    readonly StorageEffect[];
  /** Native ledger changes predicted by the operation. */ readonly changes:
    readonly LedgerEntryChange[];
  /** Present when RPC TTL-extension preflight estimates restoration first; neither quote applies state. */ readonly restorePreamble?:
    RestorePreamble;
  /** Metered instructions from invoke simulation. */ readonly instructions:
    number;
  /** Metered memory from invoke simulation. */ readonly memory: number;
  /** Detached original response. */ readonly packet: Packet;
}

/** Actual Rust-owned modeled transaction debit/refund calculation. */
export interface ModeledFeeSettlement {
  /** Uses the actual envelope and declared resources. */ readonly basis:
    "declared-resources-actual-envelope";
  /** Submitted inclusion bid excluding the resource allowance. */ readonly inclusionBid:
    bigint;
  /** Applied inclusion charge under the explicit model base fee. */ readonly inclusionCharged:
    bigint;
  /** Submitted resource allowance. */ readonly resourceAllowance: bigint;
  /** Unused reserved resource allowance returned after application. */ readonly refunded:
    bigint;
  /** Final amount charged by the supported transaction model. */ readonly charged:
    bigint;
  /** Nonrefundable transaction resource calculation. */ readonly nonRefundable:
    bigint;
  /** Actual consumed refundable allowance, including rent. */ readonly refundableConsumed:
    bigint;
  /** Actual rent component. */ readonly rent: bigint;
}

/** Admission rejection never mutates storage, counters, sequence or balances. */
export interface TransactionRejection {
  /** Exact native rejected transaction result. */ readonly transactionResult:
    TransactionResult;
  /** Native ingress fee quote, distinct from the rejected transaction's zero debit. */ readonly admissionFeeQuote?:
    bigint;
  /** Validation diagnostics. */ readonly diagnostics:
    readonly DiagnosticEvent[];
  /** Detached original Rust rejection response. */ readonly packet: Packet;
}

/** Pure current-world admission result; apply rechecks before committing. */
export type TransactionValidationReceipt =
  | {
    readonly accepted: true;
    /** Native nomination predicate, present for collection validation only. */
    readonly collectable?: boolean;
    readonly basis: OperationBasis;
    readonly diagnostics: readonly DiagnosticEvent[];
    readonly packet: Packet;
  }
  | (TransactionRejection & { readonly accepted: false });

/** Included operation result, including failed execution that retains only fee/sequence effects. */
export interface AppliedTransactionReceipt {
  /** The supported transaction was included. */ readonly phase: "applied";
  /** Whether its Soroban operation succeeded. */ readonly success: boolean;
  /** Applied Soroban operation. */ readonly operation: SorobanOperationKind;
  /** Exact calculation inputs. */ readonly basis: OperationBasis;
  /** Native transaction result with actual charged fee. */ readonly transactionResult:
    TransactionResult;
  /** Native operation result; success need not have a contract return value. */ readonly operationResult:
    OperationResult;
  /** Present only for successful invocation. */ readonly returnValue?: ScVal;
  /** Original invocation authorization entries, including unverified entries when the contract policy bypasses authentication. */ readonly auth:
    readonly SorobanAuthorizationEntry[];
  /** Committed contract events only. */ readonly events:
    readonly ContractEvent[];
  /** Host diagnostics, including failed calls. */ readonly diagnostics:
    readonly DiagnosticEvent[];
  /** Committed storage effects; failed operations do not retain predictions. */ readonly effects:
    readonly StorageEffect[];
  /** Operation ledger changes; invocation includes exact Rust XDR for TTL and restoration phases. */ readonly changes:
    readonly LedgerEntryChange[];
  /** Sequence and fee reservation changes before the operation. */ readonly txChangesBefore:
    readonly LedgerEntryChange[];
  /** Fee refund changes after the operation. */ readonly txChangesAfter:
    readonly LedgerEntryChange[];
  /** Distinct operation-account prestate, captured by Rust for retained-history checks. @internal */ readonly operationAuthorizationContext?:
    {
      readonly version: 1;
      readonly prestate: LedgerEntry | null;
    };
  /** Actual modeled payer settlement. */ readonly fees: ModeledFeeSettlement;
  /** Detached original response. */ readonly packet: Packet;
}

/** Applied success/failure differs from admission rejection and infrastructure failure. */
export type TransactionApplyReceipt =
  | AppliedTransactionReceipt
  | (TransactionRejection & {
    readonly phase: "rejected";
    readonly success: false;
  });

/** Bounded Soroban container model; Rust verifies original envelope proofs and separate fee/source roles against supported native accounts. */
export interface Transactions {
  /** Simulate the native envelope without signature checks, mutation or settlement. */
  simulate(
    envelope: TransactionEnvelope,
    options?: TransactionSimulationOptions,
  ): Promise<TransactionSimulationReceipt>;
  /** Verify native preconditions/proofs without mutation. Direct uses the current
   * world ledger; admission/collection use the next logical ledger. Collection
   * also reports native nomination eligibility. Apply always rechecks. */
  validate(
    envelope: TransactionEnvelope,
    context?: "direct" | "admission" | "collection",
  ): Promise<TransactionValidationReceipt>;
  /** Revalidate and atomically apply before RPC binding. Bound Env callers submit through its RPC server. Ordinary included failures return receipts. */
  apply(envelope: TransactionEnvelope): Promise<TransactionApplyReceipt>;
}
