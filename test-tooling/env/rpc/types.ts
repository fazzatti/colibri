import type { Api, Server } from "stellar-sdk/rpc";

/** Native SDK server identity, preserved for client injection. @internal */
export type NativeRpcServer = Server;
/** Native SDK wire type; semantics are qualified by RpcModel fidelity. @internal */
export type NativeRawTransactionInfo = Api.RawTransactionInfo;
/** Native SDK wire type; semantics are qualified by RpcModel fidelity. @internal */
export type NativeRawEventResponse = Api.RawEventResponse;
/** Native SDK wire type; semantics are qualified by RpcModel fidelity. @internal */
export type NativeGetHealthResponse = Api.GetHealthResponse;
/** Native SDK wire type; semantics are qualified by RpcModel fidelity. @internal */
export type NativeRawGetLedgerEntriesResponse = Api.RawGetLedgerEntriesResponse;
/** Native SDK wire type; semantics are qualified by RpcModel fidelity. @internal */
export type NativeRawGetLatestLedgerResponse = Api.RawGetLatestLedgerResponse;
/** Native SDK wire type; semantics are qualified by RpcModel fidelity. @internal */
export type NativeRawSimulateTransactionResponse =
  Api.RawSimulateTransactionResponse;
/** Native SDK wire type; semantics are qualified by RpcModel fidelity. @internal */
export type NativeRawSendTransactionResponse = Api.RawSendTransactionResponse;
/** Native SDK wire type; semantics are qualified by RpcModel fidelity. @internal */
export type NativeRawGetTransactionResponse = Api.RawGetTransactionResponse;
/** Native SDK wire type; semantics are qualified by RpcModel fidelity. @internal */
export type NativeRawGetTransactionsResponse = Api.RawGetTransactionsResponse;
/** Native SDK wire type; semantics are qualified by RpcModel fidelity. @internal */
export type NativeRawGetEventsResponse = Api.RawGetEventsResponse;

/** Configuration of the scripted transaction/RPC model. */
export interface RpcOptions {
  /** Legacy scripted transaction-count cap, default 100. Native planning uses native operation/byte/resource limits and rejects nondefault values. The normalized 100 is retained only for snapshot compatibility; it does not cap a native set. */
  maxTransactions?: number;
  /** Visible ingested history window, in ledgers. Default 16. */
  retentionLedgers?: number;
  /** Maximum closed but un-ingested ledgers during a pause, from 1 to 1,000,000. Default 1024. */
  maxBacklogLedgers?: number;
  /** Close a model ledger immediately after each accepted submission. Default false. */
  autoClose?: boolean;
}

/** Supported fault controls. These are test doubles, not consensus simulation. */
export type FaultKind = "transport" | "rpc" | "busy" | "dropAfterAccept";
/** Remaining deterministic uses of one injected fault. */
export interface Fault {
  /** Fault behavior. */
  kind: FaultKind;
  /** Number of future method calls affected. */
  remaining: number;
}
/** Pending signed transaction. */
export interface PendingTransaction {
  /** Native original admission prestate for Classic creation; not current admissibility or provenance. */
  classicAdmission?: string;
  /** Hex transaction hash. */
  hash: string;
  /** Signed transaction envelope, base64 XDR. */
  envelope: string;
  /** G-address source. */
  source: string;
  /** Exact decimal sequence. */
  sequence: string;
  /** Exact decimal inclusion bid; selection is scripted and the charged base fee comes from Rust. */
  bid: string;
}
/** Retained model transaction and settlement witness; RPC responses use a separate wire projection. */
export type ModelTransaction =
  & NativeRawTransactionInfo
  & {
    /** Always present for a closed model transaction. */
    envelopeXdr: string;
    /** Authoritative Rust transaction result, including the modeled charged fee. */
    resultXdr: string;
    /** Internal model metadata retains pre-reservation and refund account evidence for snapshot validation. */
    resultMetaXdr: string;
    /** Account-only native prestate and fee-processing bytes for exact Rust replay on restore; omitted from RPC responses. */
    classicReplay?: { witness: string; feeChanges: string };
    /** Row binding to its ledger's shared native creation batch packet. */
    classicBatch?: { inputIndex: number; feeChanges: string };
    /** Native mixed-set row identity; fee/refund phases remain in the whole ledger proof. */
    ledgerBatch?: { inputIndex: number };
    /** Versioned native operation-account prestate for snapshot validation; omitted from RPC responses. */
    operationAuthorization?: { version: 1; prestate: string | null };
    /** Version1 native cleanup-phase layout; replay-verified, snapshot-only and stripped from RPC wire data. */
    signerCleanup?: 1;
    /** Exact model-owned native account commit; internal snapshot evidence only. */
    accountCommit?: number;
    /** Explicit Env evidence, outside canonical XDR and stripped from RPC wire data. */
    envelopeAuth?: "enforce" | "bypass";
  };
/** Event captured from a successful real-host operation. */
export type ModelEvent = NativeRawEventResponse & {
  /** Base64 encoded ScVal topics. */
  topic: string[];
};
/** Retained result of one model ledger close. */
export interface ModelLedger {
  /** Shared native batch account commit; individual rows omit their own binding. */
  accountCommit?: number;
  /** One native batch result packet shared by all its row bindings; internal snapshot evidence. */
  creationBatch?: string;
  /** Whole native mixed-set result and replay witness, never exposed on RPC wire rows. */
  ledgerBatch?: string;
  /** Ledger sequence. */
  sequence: number;
  /** Exact decimal Unix seconds. */
  timestamp: string;
  /** Applied model transactions. */
  transactions: ModelTransaction[];
  /** Successful host contract/system events. */
  events: ModelEvent[];
}
/** RPC query retention boundaries. */
export interface RetentionRange {
  /** Latest visible ingested ledger. */
  latestLedger: number;
  /** Latest ingested close time, in Unix seconds. */
  latestLedgerCloseTime: number;
  /** Oldest retained ledger. */
  oldestLedger: number;
  /** First retained ledger close time, in Unix seconds. */
  oldestLedgerCloseTime: number;
}
/** Stable logical snapshot of the RPC queue, query store, faults, and underlying Env. */
export interface RpcSnapshot {
  /** Schema version. */
  schema: 4;
  /** Explicit execution-fidelity label. */
  fidelity: "real-host-plus-scripted-transaction-model";
  /** Owned underlying world bytes. */
  env: { readonly bytes: Uint8Array };
  /** Normalized immutable configuration, copied on capture. */
  options: Required<RpcOptions>;
  /** Queued envelopes. */
  pending: PendingTransaction[];
  /** Retained history and un-ingested backlog. */
  ledgers: ModelLedger[];
  /** Outstanding deterministic fault controls. */
  faults: Record<string, Fault>;
  /** Current ingestion watermark. */
  ingested: number;
  /** Initial world ledger. */
  initial: number;
  /** Initial world timestamp. */
  initialTimestamp: string;
  /** Whether automatic ingestion is paused. */
  paused: boolean;
}
/** Explicit closure controls; metadata flags affect observation, never validity or fees. */
export interface CloseOptions {
  /** Closing time; defaults to five seconds after the current ledger. */
  timestamp?: bigint;
  /** Native mixed-set metadata flags; all default false, matching Core configuration. */
  nativeMetadata?: {
    /** Include native before-fee and post-set refund events. */ feeEvents?:
      boolean;
    /** Include native diagnostic events. */ diagnostics?: boolean;
    /** Include the native resource-fee metadata extension. */ sorobanFeeExtension?:
      boolean;
  };
}
/** Observable result of an explicit ledger close. */
export interface CloseReceipt {
  /** Native mixed-set outcome under explicit node policy and on-chain settings, not a consensus header. */
  nativeLedger?: {
    classicBaseFee: string;
    sorobanBaseFee: string;
    setHash: string;
    transactionSetXdr: string;
    classicOperations: number;
    classicBytes: number;
    sorobanResources: string[];
    feePoolDelta: string;
    rejected: {
      hash: string;
      reason: "validation" | "shared-payer-balance";
      /** Native checkValid result may retain a nominal fee quote; rejected candidates debit nothing. */
      resultXdr?: string;
    }[];
  };
  /** Native creation plan from explicit header/node inputs. Its set hash is not a canonical ledger commitment. */
  nativeCreation?: {
    componentBaseFee: string;
    setHash: string;
    usedOperations: number;
    usedBytes: number;
    rejected: string[];
  };
  /** Explicit model execution-fidelity label. */
  fidelity: "real-host-plus-scripted-transaction-model";
  /** Newly closed ledger. */
  ledger: number;
  /** Retained receipts in application order. Classic pre-inclusion rejections are excluded; legacy Soroban model receipts can represent rejected attempts. */
  included: string[];
  /** Pending transaction hashes, in selection order. */
  remaining: string[];
  /** Model bid floor when capacity was filled, not a charged protocol fee. */
  modelClearingBid: string | null;
  /** Rust settles the supported fixed-base-fee Soroban subset against fixture accounts. */
  chargedFees: true;
}
/** JSON-RPC request id. */
export type RpcId = string | number | null;
/** Wire request accepted by the portable facade. */
export interface RpcRequest {
  /** Protocol version; omitted only for programmatic convenience. */
  jsonrpc?: "2.0";
  /** Omit for a notification; no response is emitted. */
  id?: RpcId;
  /** Method name. */
  method: string;
  /** Named method arguments. */
  params?: Record<string, unknown> | null;
}
/** Value returned by a supported RPC method. */
export type RpcResult =
  | NativeGetHealthResponse
  | { passphrase: string; protocolVersion: number }
  | {
    version: string;
    commitHash: string;
    buildTimestamp: string;
    captiveCoreVersion: string;
    protocolVersion: number;
  }
  | NativeRawGetLedgerEntriesResponse
  | NativeRawGetLatestLedgerResponse
  | NativeRawSimulateTransactionResponse
  | NativeRawSendTransactionResponse
  | NativeRawGetTransactionResponse
  | NativeRawGetTransactionsResponse
  | NativeRawGetEventsResponse;
/** A JSON-RPC response with a discriminated success/error shape. */
export type RpcResponse =
  | { jsonrpc: "2.0"; id: RpcId; result: RpcResult; error?: never }
  | {
    jsonrpc: "2.0";
    id: RpcId;
    result?: never;
    error: { code: number; message: string; data?: { code: string } };
  };
/** Network details usable by Colibri with the injected SDK server. */
export interface RpcNetworkConfiguration {
  /** Env network passphrase. */
  networkPassphrase: string;
  /** Local HTTP is explicitly allowed. */
  allowHttp: true;
  /** Optional actual local HTTP endpoint. */
  rpcUrl?: string;
}
/** Portable HTTP request-handler options. */
export interface RpcHttpOptions {
  /** Browser Origin permitted by CORS. Default "*"; credentials are not enabled. */
  allowOrigin?: string;
  /** Maximum request body bytes. Default 2 MiB. */
  maxRequestBytes?: number;
}
