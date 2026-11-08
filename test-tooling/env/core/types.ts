import type {
  FeeBumpTransaction,
  Keypair,
  rpc,
  Transaction,
  xdr,
} from "stellar-sdk";

/** Exact native SDK disposable account signer. */
export type CoreKeypair = Keypair;
/** Exact native SDK RPC client returned by the bounded adapter. */
export type CoreRpcServer = rpc.Server;
/** Canonical SDK account entry read from Core metadata. */
export type CoreAccountEntry = xdr.AccountEntry;
/** Exact native SDK account identity supplied to a fixture host call. */
export type CoreAccountId = xdr.AccountId;
/** Exact native SDK host function supplied to a fixture call. */
export type CoreHostFunction = xdr.HostFunction;
/** Exact native SDK account or contract address used by fixture authorization. */
export type CoreScAddress = xdr.ScAddress;
/** Exact native SDK signed address authorization entry. */
export type CoreSorobanAuthorizationEntry = xdr.SorobanAuthorizationEntry;
/** Exact native SDK authorization invocation tree, preserving child order. */
export type CoreSorobanAuthorizedInvocation = xdr.SorobanAuthorizedInvocation;
/** Exact native SDK ledger key, including a standalone TTL key. */
export type CoreLedgerKey = xdr.LedgerKey;
/** Exact native SDK ledger entry with unmodified metadata. */
export type CoreLedgerEntry = xdr.LedgerEntry;
/** Detached resident records from one canonical closed ledger. */
export interface CoreLedgerEntries {
  /** Exact ledger queried without advancing its sequence or time. */
  readonly ledger: CoreLedger;
  /** Input order and duplicates preserved; null means absent from resident storage, not the hot archive. */
  readonly entries: readonly (CoreLedgerEntry | null)[];
}
/** Exact native storage state; archived entries have no fabricated prior TTL. */
export type CoreStorageEntry =
  | { readonly state: "missing"; readonly key: CoreLedgerKey }
  | {
    readonly state: "live" | "expired";
    readonly key: CoreLedgerKey;
    readonly entry: CoreLedgerEntry;
    /** Exact resident TTL record, absent for nonexpiring entries. */
    readonly ttlEntry?: CoreLedgerEntry;
    /** Exact resident TTL, absent for nonexpiring entries. */
    readonly liveUntilLedger?: number;
  }
  | {
    readonly state: "archived";
    readonly key: CoreLedgerKey;
    readonly entry: CoreLedgerEntry;
  };
/** Detached resident and hot-archive entries read at one closed ledger. */
export interface CoreStorageEntries {
  /** Canonical queried ledger; inspection never advances it. */
  readonly ledger: CoreLedger;
  /** Input order and duplicates preserved. */
  readonly entries: readonly CoreStorageEntry[];
}
/** Canonical SDK operation accepted by the explicit build convenience. */
export type CoreOperation = xdr.Operation;
/** Native SDK signed Classic or Soroban transaction. */
export type CoreSignedTransaction = Transaction;
/** Native SDK signed fee-bump transaction. */
export type CoreFeeBumpTransaction = FeeBumpTransaction;
/** Administrative info from stock Core; canonical exact values live in CoreLedger. */
export interface CoreInfo {
  /** Additional stock administrative fields. */
  [key: string]: unknown;
  /** Administrative ledger identity. */
  ledger: {
    /** Current sequence. */
    num: number;
    /** Current protocol. */
    version: number;
    /** JSON integer close time, rejected if it cannot be represented exactly. */
    closeTime: number;
  };
}

/** One explicitly supplied native loader dependency, copied with its executable. */
export interface CoreNativeLibrary {
  /** Loader filename only, for example libc++.so.1; directories are forbidden. */
  readonly name: string;
  /** Lowercase SHA-256 of the library bytes. */
  readonly sha256: string;
}

/** A user-supplied, release-pinned executable identity. No network downloads occur. */
export interface CoreExecutableManifest {
  /** Manifest schema. */
  readonly schema: 1;
  /** Exact first line of `stellar-core version`, including any suffix. */
  readonly version: string;
  /** Lowercase SHA-256 of the executable bytes. */
  readonly sha256: string;
  /** Operating system of this executable. */
  readonly platform: "darwin" | "linux";
  /** Processor architecture. */
  readonly architecture: "arm64" | "x64";
  /** Explicitly selected protocol versions; not a claim of all-history support. */
  readonly protocols: readonly number[];
  /** Optional pinned companion libraries. Platform system libraries remain external. */
  readonly libraries?: readonly CoreNativeLibrary[];
  /** Opt into a qualified query/clock extension. Overlay mode owns a local validator and reader. Stock binaries omit this. */
  readonly testRuntime?: "colibri-standalone-v1" | "colibri-overlay-v1";
  /** Provenance supplied by the executable's owner. This is not a signature. */
  readonly provenance: {
    /** Upstream source repository URL. */
    readonly repository: "https://github.com/stellar/stellar-core";
    /** Pinned source commit or release tag. */
    readonly revision: string;
    /** Scope of local qualification, including known dirty/legacy builds. */
    readonly qualification: string;
  };
}

/** Exact offline identity of an optional upstream Stellar RPC executable. */
export interface CoreRpcManifest {
  /** Manifest schema. */
  readonly schema: 1;
  /** Exact first line of `stellar-rpc version`. */
  readonly version: string;
  /** Lowercase SHA-256 of the executable. */
  readonly sha256: string;
  /** Qualified native target. */
  readonly platform: "darwin" | "linux";
  /** Qualified processor architecture. */
  readonly architecture: "arm64" | "x64";
  /** Protocols explicitly qualified with this RPC and Core pair. */
  readonly protocols: readonly number[];
  /** Pinned source and local qualification; not an authenticity signature. */
  readonly provenance: {
    /** Upstream source repository. */
    readonly repository: "https://github.com/stellar/stellar-rpc";
    /** Exact source commit or release tag. */
    readonly revision: string;
    /** Scope and limits of the executable's local qualification. */
    readonly qualification: string;
  };
}

/** Opt-in owned RPC ingestion, preflight, history and captive Core. */
export interface CoreRpcOptions {
  /** Explicit offline executable; never downloaded. */
  readonly binary: string;
  /** Exact executable identity, also retained by snapshots. */
  readonly manifest: CoreRpcManifest;
}

/** Native subprocess options. This provider is not available in browser workers. */
export interface CoreEnvOptions {
  /** Required identity; there is no floating latest executable. */
  manifest: CoreExecutableManifest;
  /** Own an upstream RPC service. Requires the qualified overlay clock runtime. */
  rpc?: CoreRpcOptions;
  /** Explicit upstream test-network high limits. Default false; recorded in snapshots. */
  testingHighLimits?: boolean;
  /**
   * Explicit upstream EMIT_CLASSIC_EVENTS node setting for Classic operation
   * and fee metadata. Omitted leaves Core's default unchanged. Preserved by
   * replay and physical snapshots; this does not change ledger execution rules.
   */
  emitClassicEvents?: boolean;
  /** Explicit executable path. Mutually exclusive with cacheDirectory. */
  binary?: string;
  /** Companion-library source for an explicit binary. Defaults to its sibling lib directory. */
  libraryDirectory?: string;
  /** Offline cache created with cacheCoreExecutable. No download fallback. */
  cacheDirectory?: string;
  /** Selected protocol from manifest.protocols. Required, never inferred. */
  protocolVersion: number;
  /** Scratch parent. Each world owns a unique, private child directory. */
  parentDirectory?: string;
  /** Isolated network. Public/test network passphrases are rejected. */
  networkPassphrase?: string;
  /** First closed ledger time as exact Unix seconds. Default 1700000000n. */
  firstCloseTime?: bigint;
  /** Startup and one-shot process deadline in milliseconds; default 10000. */
  startupTimeoutMs?: number;
  /** One administrative request deadline in milliseconds; default 5000. */
  requestTimeoutMs?: number;
  /** Keep isolated data and logs on dispose for debugging. Default false. */
  keepDirectory?: boolean;
}

/** Stock administrative upgrade fields. Applied only when Core closes a ledger. */
export interface CoreUpgrade {
  /** Explicit supported protocol greater than the current one. */
  protocolVersion?: number;
  /** Base fee in stroops per operation. */
  baseFee?: number;
  /** Base reserve in stroops. */
  baseReserve?: number;
  /** Maximum Classic transaction set size. */
  maxTxSetSize?: number;
  /** Maximum Soroban transaction set size. */
  maxSorobanTxSetSize?: number;
  /**
   * Canonical base64 ConfigUpgradeSetKey XDR for an upgrade already stored by a
   * contract. Core validates its content and applies it at ledger close.
   */
  configUpgradeSetKey?: string;
}

/** Canonical metadata emitted by the actual Core process. */
export interface CoreLedger {
  /** Canonical ledger hash. */
  id: string;
  /** Closed ledger sequence. */
  sequence: number;
  /** Active protocol. */
  protocolVersion: number;
  /** Exact decimal Unix seconds. */
  closeTime: string;
  /** Base64 LedgerHeader XDR. */
  headerXdr: string;
  /** Base64 LedgerHeaderHistoryEntry XDR for RPC history. */
  headerHistoryXdr: string;
  /** Base64 LedgerCloseMeta XDR. */
  metadataXdr: string;
  /** Canonical fee pool in decimal stroops. */
  feePool: string;
  /** Canonical base fee in stroops. */
  baseFee: number;
  /** Active Classic transaction set capacity. */
  maxTxSetSize: number;
}

/** An included transaction observed in canonical Core metadata. */
export interface CoreTransaction {
  /** Actual apply result. */
  status: "SUCCESS" | "FAILED";
  /** Network-specific transaction hash. */
  txHash: string;
  /** Inclusion ledger sequence. */
  ledger: number;
  /** Exact decimal ledger close time. */
  createdAt: string;
  /** One-based canonical application order. */
  applicationOrder: number;
  /** Whether the submitted envelope was a fee bump. */
  feeBump: boolean;
  /** Submitted base64 TransactionEnvelope XDR. */
  envelopeXdr: string;
  /** Canonical base64 TransactionResult XDR. */
  resultXdr: string;
  /** Canonical base64 TransactionMeta XDR. */
  resultMetaXdr: string;
  /** Canonical charged fee in decimal stroops. */
  feeCharged: string;
}

/** Recorded operation, replayed against the same verified Core executable. */
export type CoreReplayStep =
  | { kind: "submit"; envelopeXdr: string; status: string }
  | { kind: "close"; closeTime: string }
  | { kind: "upgrade"; patch: CoreUpgrade };

/** JSON-safe replay snapshot. Snapshotting does not copy a live SQLite database. */
export interface CoreCheckpoint {
  /** Replay format identifier. */
  schema: "colibri.core.replay/1";
  /** Exact manifest identity including qualification. */
  manifest: CoreExecutableManifest;
  /** Exact optional owned RPC identity; absent for the bounded facade. */
  rpcManifest?: CoreRpcManifest;
  /** True only when upstream test-network high limits were explicitly enabled. */
  testingHighLimits?: true;
  /** Explicit native Classic-event setting, when selected at creation. */
  emitClassicEvents?: boolean;
  /** Isolated network passphrase. */
  networkPassphrase: string;
  /** Initial protocol. */
  initialProtocol: number;
  /** Exact first close time. */
  firstCloseTime: string;
  /** Successful public mutations, in serialized order. */
  transcript: CoreReplayStep[];
  /** Last canonical ledger hash expected after replay. */
  ledgerHash: string;
  /** SHA-256 of canonical JSON for the preceding fields. Detects corruption only. */
  checksum: string;
}

/** One checksummed file from a stopped native Core database or bucket store. */
export interface CoreStateFile {
  /** Relative path within the private Core state directory. */
  path: string;
  /** Exact physical bytes, encoded for JSON persistence. */
  dataBase64: string;
  /** SHA-256 of the decoded bytes. */
  sha256: string;
}

/**
 * Physical Core state plus the bounded facade's observed history. Capture requires
 * a settled transaction queue and no unapplied upgrade. This is not a snapshot
 * of an external service or process memory. When RPC is configured, its stopped
 * captive Core, archive and SQLite ingestion files are included.
 * The aggregate decoded file/metadata limit is 128 MiB.
 */
export interface CoreStateSnapshot {
  /** Physical-state format; distinct from a replay-only checkpoint. */
  schema: "colibri.core.state/1";
  /** Exact executable/network identity and observed mutation history. */
  checkpoint: CoreCheckpoint;
  /** Canonical LedgerCloseMeta records retained by the facade, in ledger order. */
  recordsXdr: string[];
  /** Detached physical database and bucket files; no executable or node config. */
  files: CoreStateFile[];
  /** Canonical JSON checksum of the preceding fields; detects corruption only. */
  checksum: string;
}

/** Canonical Core application with an intentionally bounded RPC adapter. */
export interface CoreCapabilities {
  /** Signed envelopes are applied by the supplied Core executable. */
  transactionApplication: "stellar-core";
  /** Core verifies transaction signatures and signer thresholds. */
  signatures: "stellar-core";
  /** Core charges transaction, resource and rent fees. */
  fees: "stellar-core";
  /** Results and ledger changes come from Core's metadata stream. */
  metadata: "stellar-core";
  /** Supports Classic operations through canonical transaction application. */
  classicOperations: true;
  /** Supports Soroban transactions at the executable's qualified protocols. */
  sorobanTransactions: true;
  /** One isolated validator; this does not qualify distributed consensus. */
  consensus: "single-standalone-validator" | "single-validator-overlay";
  /** Logical checkpoints replay signed operations and verify their results. */
  snapshots: "verified-transcript-replay";
  /** Re-execution may change diagnostics and process state; use portable Env for logical byte equality. */
  deterministicSnapshotBytes: false;
  /** Physical snapshots copy owned storage while Core is stopped; qualified restoration retains saved ledger/history. */
  storageSnapshots: "stopped-core-files";
  /** Contracts execute through transactions, without a direct host entrypoint. */
  directHostInvocation: false;
  /** Native authorization cannot be bypassed through this provider. */
  mockAuthorization: false;
  /** True only with the explicitly configured upstream RPC preflight service. */
  simulation: boolean;
  /** True only when this world owns an upstream stellar-rpc service. */
  fullRpc: boolean;
  /** Native process execution requires a server runtime. */
  browser: false;
  /** Stock adaptive virtual time or explicit ledger time in the qualified extension. */
  clock: "core-virtual" | "explicit-ledger";
  /** Startup verifies real Core query snapshots when the extension is selected. */
  restoredQueries: boolean;
}

/** Capabilities of the stock native runtime; instances select their declared extension. */
export const CORE_CAPABILITIES: Readonly<CoreCapabilities> = Object.freeze(
  {
    transactionApplication: "stellar-core",
    signatures: "stellar-core",
    fees: "stellar-core",
    metadata: "stellar-core",
    classicOperations: true,
    sorobanTransactions: true,
    consensus: "single-standalone-validator",
    snapshots: "verified-transcript-replay",
    storageSnapshots: "stopped-core-files",
    deterministicSnapshotBytes: false,
    directHostInvocation: false,
    mockAuthorization: false,
    simulation: false,
    fullRpc: false,
    browser: false,
    clock: "core-virtual",
    restoredQueries: false,
  } as const,
);
