import type { xdr } from "stellar-sdk";
import type { Packet } from "@/env/engine/packet.ts";

/** Native candidate classification, with original stable-input indices. @internal */
export interface LedgerSelection {
  classic: number[];
  soroban: number[][][];
  deferred: number[];
  rejected: {
    inputIndex: number;
    reason: "validation" | "shared-payer-balance";
    transactionResult?: xdr.TransactionResult;
  }[];
  classicBaseFee: bigint;
  sorobanBaseFee: bigint;
  classicOperations: number;
  classicBytes: number;
  sorobanResources: bigint[];
}

/** Rust-owned preview; callers cannot submit their own prices or selected indices. @internal */
export interface LedgerBatchPlan {
  token: Uint8Array;
  sequence: number;
  timestamp: bigint;
  selection: LedgerSelection;
  transactionSet: xdr.GeneralizedTransactionSet;
  setHash: Uint8Array;
}

/** Exact included outcome; fee collection and post-set refunds are separate phases. @internal */
export interface LedgerBatchRow {
  inputIndex: number;
  transactionIndex: number;
  market: "classic" | "soroban";
  stage?: number;
  cluster?: number;
  success: boolean;
  bid: bigint;
  resourceAllowance: bigint;
  charged: bigint;
  reservedFee: bigint;
  refunded: bigint;
  transactionResult: xdr.TransactionResult;
  transactionMeta: Extract<xdr.TransactionMeta, { type: "v4" }>;
  feeChanges: xdr.LedgerEntryChange[];
  postFeeChanges: xdr.LedgerEntryChange[];
  application?: Packet;
}

/** Whole native close, including original candidates and a complete replay witness. @internal */
export interface LedgerBatchReceipt extends Omit<LedgerBatchPlan, "token"> {
  rows: LedgerBatchRow[];
  envelopes: xdr.TransactionEnvelope[];
  envelopeAuth: "enforce" | "bypass";
  contractAuth: "enforce" | "bypass";
  feePoolDelta: bigint;
  packetBytes: Uint8Array;
}

/** Guarded mixed-set operations. No TypeScript planner or fee override is exposed. @internal */
export interface LedgerMetadataOptions {
  /** Include native before-fee and post-set refund events. Default false, as in Core Config. */
  feeEvents?: boolean;
  /** Include native diagnostic events. Default false. */
  diagnostics?: boolean;
  /** Include the native resource-fee extension. Default false. */
  sorobanFeeExtension?: boolean;
}

/** Guarded mixed-set operations; options affect metadata, never validity or settlement. @internal */
export interface LedgerBatches {
  preview(
    envelopes: readonly xdr.TransactionEnvelope[],
    closingTime: bigint,
    metadata?: LedgerMetadataOptions,
  ): Promise<LedgerBatchPlan>;
  commit(token: Uint8Array): Promise<LedgerBatchReceipt>;
  verify(bytes: Uint8Array): Promise<boolean>;
}
