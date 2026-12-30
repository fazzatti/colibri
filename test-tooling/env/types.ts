/** Transaction limits used to exercise surge pricing during a ledger close. */
export interface SurgeLimits {
  /** Maximum classic operations in a ledger. */
  classicOperations?: number;
  /** Maximum classic exchange operations within the classic limit. */
  dexOperations?: number;
  /** Maximum Soroban transactions in a ledger. */
  sorobanTransactions?: number;
}

/**
 * A trusted wasm-bindgen WebEnv build, supplied as binary data or a compiled module.
 * Node Buffers are Uint8Arrays. Compile once and reuse the module across isolated ledgers.
 */
export type LedgerWasm = Uint8Array | ArrayBuffer | WebAssembly.Module;

/** Select the executable independently from serializable network settings. */
export interface LedgerHostOptions {
  /**
   * Override the bundled [Colibri Rust Testkit](https://crates.io/crates/stellar-colibri-testkit/1.1.0)
   * for this ledger and its forks. Custom code must implement the same WebEnv bindings.
   * Snapshots contain state only. Pass the build again when restoring.
   */
  wasm?: LedgerWasm;
}

/** Initial parameters of a fresh, empty Stellar ledger. */
export interface EnvConfig {
  /** Copy protocol settings without changing the standalone signing domain. */
  preset?: "quickstart" | "testnet" | "mainnet";
  /** Per-ledger caps. Omit for the preset defaults. */
  surge?: SurgeLimits;
  /** Signing domain. The default is Quickstart's standalone network. */
  passphrase: string;
  /** Genesis time in Unix seconds, defaulting to the current time. */
  timestamp: number;
  /** Initial closed ledger sequence. Defaults to 1. */
  sequence: number;
  /** Virtual seconds added by each close. Defaults to 5. */
  closeSeconds: number;
  /** Minimum inclusion price per operation in stroops. Defaults to 100. */
  baseFee: number;
  /** Base reserve in stroops. Defaults to 5,000,000. */
  baseReserve: number;
  /** Friendbot balance in stroops. Defaults to 10,000 XLM. */
  funding: number;
  /** Pending queue size between 1 and 4,095. Defaults to 100. */
  capacity: number;
  /** Number of closed ledgers retained for queries. Defaults to 1,024. */
  history: number;
  /** Close immediately on admission or wait for an explicit close. */
  mode: "auto" | "manual";
  /** Exactly 32 bytes of deterministic host randomness. Defaults to zeros. */
  seed: number[];
}

/** Protocol fee rates in stroops. Changes preserve the resource limits. */
export interface FeeSchedule {
  /** Minimum inclusion fee per operation. */
  base: number;
  /** Rate per 10,000 instructions. */
  instructions: number;
  /** Cost per entry read from disk. */
  readEntry: number;
  /** Cost per entry written. */
  writeEntry: number;
  /** Disk reads per KiB. */
  readKib: number;
  /** Writes per KiB. */
  writeKib: number;
  /** Transaction history per KiB. */
  historyKib: number;
  /** Contract events and return values per KiB. */
  eventsKib: number;
  /** Transaction bandwidth per KiB. */
  bandwidthKib: number;
}

/** Raw RPC transaction result. XDR fields are base64 encoded. */
export interface Receipt {
  /** Whether the transaction applied successfully. */
  status: "SUCCESS" | "FAILED";
  /** Hex-encoded transaction hash in this ledger's signing domain. */
  txHash: string;
  /** Hex-encoded inner hash when a fee bump reached the inner transaction. */
  innerTxHash?: string;
  /** Sequence number of the ledger that included the transaction. */
  ledger: number;
  /** Ledger close time in Unix seconds as a decimal string. */
  createdAt: string;
  /** Position in the application order of the ledger, starting at 1. */
  applicationOrder: number;
  /** Whether the submitted envelope is a fee bump. */
  feeBump: boolean;
  /** Signed TransactionEnvelope in base64 XDR. */
  envelopeXdr: string;
  /** TransactionResult in base64 XDR, including the fee charged. */
  resultXdr: string;
  /** TransactionMeta in base64 XDR, including the changes to ledger entries. */
  resultMetaXdr: string;
  /** Diagnostic events in base64 XDR. */
  diagnosticEventsXdr: string[];
  /** Operation events grouped by operation, plus transaction-level events, in base64 XDR. */
  events: { contractEventsXdr?: string[][]; transactionEventsXdr: string[] };
}

/** Response returned at submission, before polling for a final receipt. */
export interface Admission {
  /** Submission status. Poll for a receipt after a pending or duplicate response. */
  status: "PENDING" | "DUPLICATE" | "TRY_AGAIN_LATER" | "ERROR";
  /** Hex-encoded envelope hash for a later receipt lookup. */
  hash: string;
  /** Ledger sequence at the time of the response. */
  latestLedger: number;
  /** Most recent ledger close time in Unix seconds as a decimal string. */
  latestLedgerCloseTime: string;
  /** Base64 TransactionResult identifying an admission failure. */
  errorResultXdr?: string;
}

/** Soroban preflight parameters. */
export interface SimulationOptions {
  /** Record authorization entries or enforce those already supplied. */
  authMode?: "record" | "record_allow_nonroot" | "enforce";
  /** Request the newer authorization representation. Defaults to true. */
  useUpgradedAuth?: boolean;
  /** Extra instructions for the resource estimate. */
  resourceConfig?: { instructionLeeway: number };
}

/** Read-only RPC simulation response, including host estimates and state changes. */
export interface Simulation {
  /** Sequence of the ledger used for this read-only preview. */
  latestLedger: number;
  /** Host diagnostic when the operation could not be simulated. */
  error?: string;
  /** Base64 SorobanTransactionData for transaction assembly. */
  transactionData?: string;
  /** Minimum resource fee in stroops as a decimal string. */
  minResourceFee?: string;
  /** Estimated host instructions and memory in bytes, both as decimal strings. */
  cost?: { cpuInsns: string; memBytes: string };
  /** Return value and authorization entries in base64 XDR for a successful invocation. */
  results?: { xdr: string; auth: string[] }[];
  /** Proposed changes to ledger keys, with null for an absent entry. */
  stateChanges?: {
    /** Whether the entry was created, updated or deleted. */
    type: string;
    /** LedgerKey in base64 XDR. */
    key: string;
    /** LedgerEntry in base64 XDR before the simulated operation. */
    before: string | null;
    /** LedgerEntry in base64 XDR after the simulated operation. */
    after: string | null;
  }[];
  /** Host diagnostic events in base64 XDR. */
  events?: string[];
}

/** A base64 TransactionEnvelope or a Stellar SDK transaction or fee bump. */
export type TransactionInput = string | { toXDR(): string };

/** Inclusive bounds of the RPC history retained in this ledger. Times are decimal Unix seconds. */
export interface LedgerRange {
  /** Most recently closed ledger. */
  latestLedger: number;
  /** Time of the most recent close. */
  latestLedgerCloseTime: string;
  /** Earliest retained ledger. */
  oldestLedger: number;
  /** Time of the earliest retained close. */
  oldestLedgerCloseTime: string;
}

/** Raw protocol entry returned by getLedgerEntries. Missing and archived keys are omitted. */
export interface LedgerEntryResult {
  /** Base64 LedgerKey. */
  key: string;
  /** Base64 LedgerEntryData, without its LedgerEntry wrapper. */
  xdr: string;
  /** Base64 LedgerEntryExt. */
  extXdr: string;
  /** Last modification sequence. */
  lastModifiedLedgerSeq: number;
  /** Inclusive last live ledger for a key with a TTL. */
  liveUntilLedgerSeq?: number;
}

/** Distribution of effective inclusion fees per operation, in decimal stroops. */
export type InclusionFees =
  & {
    /** Number of transactions in the sample as a decimal string. */
    transactionCount: string;
    /** Number of closed ledgers represented by the sample. */
    ledgerCount: number;
  }
  & Record<
    | "min"
    | "max"
    | "mode"
    | "p10"
    | "p20"
    | "p30"
    | "p40"
    | "p50"
    | "p60"
    | "p70"
    | "p80"
    | "p90"
    | "p95"
    | "p99",
    string
  >;

/** A raw getEvents row. Topic and value entries contain base64 ScVal XDR. */
export interface LedgerEvent {
  /** Paging identifier in ledger order. */
  id: string;
  /** Protocol event category. */
  type: "contract" | "system" | "diagnostic";
  /** Ledger sequence containing the event. */
  ledger: number;
  /** UTC close time in ISO 8601 format. */
  ledgerClosedAt: string;
  /** Transaction and operation positions within their enclosing containers. */
  transactionIndex: number;
  /** Operation position in the transaction. */
  operationIndex: number;
  /** Whether the associated invocation succeeded, when supplied by RPC. */
  inSuccessfulContractCall?: boolean;
  /** Outer transaction hash. */
  txHash: string;
  /** Inner transaction hash of a fee bump, when applicable. */
  innerTxHash?: string;
  /** Contract address, or null for an event without a contract. */
  contractId: string | null;
  /** Encoded topics in their original order. */
  topic: string[];
  /** Encoded event body. */
  value: string;
}

/** A base64 ledger header and its matching LedgerCloseMeta, as returned by getLedgers. */
export interface ClosedLedger {
  /** Closed sequence. */
  sequence: number;
  /** Hexadecimal hash of the ledger header. */
  hash: string;
  /** Decimal Unix seconds. */
  ledgerCloseTime: string;
  /** Base64 LedgerHeaderHistoryEntry. */
  headerXdr: string;
  /** Base64 LedgerCloseMeta. */
  metadataXdr: string;
}

/** JSON results from StellarTestLedger.rpc before SDK parsing. Pages use opaque continuation cursors. */
export interface LedgerRpcResponses {
  /** Retained range, health and configured history length. */
  getHealth: LedgerRange & { status: "healthy"; ledgerRetentionWindow: number };
  /** Signing domain and protocol version. */
  getNetwork: { passphrase: string; protocolVersion: number };
  /** Local Testkit identity. It does not report a running Core daemon. */
  getVersionInfo: {
    version: string;
    protocolVersion: number;
    captiveCoreVersion: string;
    commitHash: string;
    buildTimestamp: string;
  };
  /** Most recent closed ledger. A clock jump by itself leaves this result unchanged. */
  getLatestLedger: {
    id: string;
    sequence: number;
    protocolVersion: number;
    closeTime: string;
    headerXdr: string;
    metadataXdr: string;
  };
  /** Classic and Soroban fee samples. */
  getFeeStats: {
    latestLedger: number;
    inclusionFee: InclusionFees;
    sorobanInclusionFee: InclusionFees;
  };
  /** Live entries corresponding to the input keys. */
  getLedgerEntries: { latestLedger: number; entries: LedgerEntryResult[] };
  /** Retained ledgers in close order. */
  getLedgers: LedgerRange & { cursor: string; ledgers: ClosedLedger[] };
  /** Transactions ordered by ledger and application position. */
  getTransactions: LedgerRange & { cursor: string; transactions: Receipt[] };
  /** Confirmed receipt or an unknown, pending or evicted hash. */
  getTransaction:
    & LedgerRange
    & (Receipt | { status: "NOT_FOUND"; txHash: string });
  /** Filtered protocol events in cursor order. */
  getEvents: LedgerRange & { cursor: string; events: LedgerEvent[] };
  /** Soroban preflight and resource estimates. */
  simulateTransaction: Simulation;
  /** Admission result before confirmation. */
  sendTransaction: Admission;
}
