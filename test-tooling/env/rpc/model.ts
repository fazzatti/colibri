import type { PendingDecision } from "@/env/accounts/pending.ts";
import { retainedSequenceMatches } from "@/env/transactions/validation.ts";
import { transactionWire } from "@/env/rpc/receipt-wire.ts";
import { rpc, xdr } from "stellar-sdk";
import {
  retainedAuthorizationPrestate,
  sorobanRoles,
} from "@/env/rpc/operation-authorization.ts";
import { b64, hex, sha, unb64 } from "@/env/engine/codec.ts";
import { Unsupported } from "@/env/error.ts";
import {
  type RpcFacade,
  type RpcHostPort,
  rpcOwnerAccess,
  type RpcOwnerHooks,
} from "@/env/world/port.ts";
import * as ERROR from "@/env/rpc/error.ts";
import * as validate from "@/env/rpc/validation.ts";
import { createRpcHandler } from "@/env/rpc/http.ts";
import { modelHeader } from "@/env/rpc/header.ts";
import { rpcLedgerEntry } from "@/env/rpc/ledger-entry.ts";
import { queryEvents, queryTransactions } from "@/env/rpc/query.ts";
import { creationReceipt, transactionReceipt } from "@/env/rpc/receipt.ts";
import { creationTransaction } from "@/env/accounts/transactions.ts";
import { ledgerBatchLedger } from "@/env/rpc/ledger-batch.ts";
import type { LedgerBatchReceipt } from "@/env/ledger/types.ts";
import { creationBatchLedger } from "@/env/rpc/creation-batch.ts";
import { simulateTransaction } from "@/env/rpc/simulation.ts";
import {
  decodeSnapshot,
  exportSnapshot,
  retainedSequences,
  validateSnapshot,
  withEnv,
} from "@/env/rpc/snapshot.ts";
import type { AccountTransactionKind } from "@/env/world/account-history.ts";
import { verifyAccountBindings } from "@/env/rpc/account-history.ts";
import {
  parseCreationTransaction,
  parseSorobanContainer as parseTransaction,
  parseSubmittedTransaction,
  pendingTransaction,
  transactionBody,
} from "@/env/rpc/transaction.ts";
import type {
  CloseOptions,
  CloseReceipt,
  Fault,
  FaultKind,
  ModelLedger,
  NativeRpcServer,
  RetentionRange,
  RpcNetworkConfiguration,
  RpcOptions,
  RpcResponse,
  RpcResult,
  RpcSnapshot,
} from "@/env/rpc/types.ts";

const SUPPORTED_CAPABILITIES = [
  "host-execution",
  "source-signatures",
  "sdk-injection",
  "fetch-handler",
  "model-ledger-close",
  "model-ledger-header",
  "model-transaction-history",
  "host-event-history",
  "logical-snapshots",
  "scripted-faults",
  "soroban-restoration",
  "ttl-extension",
  "declared-resource-enforcement",
  "modeled-fee-settlement",
] as const;

/** Validate the host context before attaching or restoring a modeled ledger. */
function initialHead(world: RpcHostPort): {
  sequence: number;
  timestamp: string;
} {
  const ledger = world.ledger.info();
  validate.integer(ledger.sequence, "initial ledger", 0, 2_147_483_647);
  if (ledger.timestamp < 0n || ledger.timestamp > 8_640_000_000_000n) {
    throw new ERROR.INVALID_CONFIGURATION(
      "RPC model timestamps must fit the SDK/JavaScript Date range",
    );
  }
  return { sequence: ledger.sequence, timestamp: String(ledger.timestamp) };
}

/** RPC-specific deterministic fixture controls. */
export interface RpcTesting {
  /** Explicitly scripted transport/RPC faults. */
  faults: {
    /** Affect the next count calls. Send-only faults reject other method names. */ next(
      method: string,
      kind: FaultKind,
      count?: number,
    ): void;
  };
  /** Ingestion watermark controls, independent of host execution. */
  ingestion: {
    /** Keep future closed ledgers invisible to queries. */ pause(): void; /** Ingest all closed ledgers and prune expired query history. */
    resume(): void;
  };
}
/**
 * Generic persistence contract specialized by the public RPC entrypoint.
 * @internal
 */
export interface RpcSnapshots<
  Facade extends RpcFacade<Facade, RpcModel<Facade>>,
> {
  /** Capture a detached logical model snapshot. */
  capture(): Promise<RpcSnapshot>;
  /** Validate and export the complete model snapshot. */
  export(snapshot: RpcSnapshot): Promise<Uint8Array>;
  /** Decode and validate persisted bytes without changing this world. */
  import(bytes: Uint8Array): Promise<RpcSnapshot>;
  /** Validate all state before atomically replacing this world. */
  restore(snapshot: RpcSnapshot): Promise<void>;
  /** Fork the complete world with independent state, options and faults. */
  fork(): Promise<RpcModel<Facade>>;
}

/**
 * Host-backed model implementation; the public entrypoint specializes its exact Env type.
 * @internal
 */
export class RpcModel<
  Facade extends RpcFacade<Facade, RpcModel<Facade>>,
> {
  /** Exact fidelity boundary, also embedded in close receipts and snapshots. */
  readonly fidelity = "real-host-plus-scripted-transaction-model" as const;
  /** The caller's public Env facade, whose sole model owner is this instance. */
  readonly env: Facade;
  /** An actual SDK Server with an isolated in-memory adapter. */
  readonly server: NativeRpcServer;
  private readonly world: RpcHostPort;
  private readonly owner: RpcOwnerHooks<Facade, RpcModel<Facade>>;
  private readonly config: Required<RpcOptions>;
  private pending: RpcSnapshot["pending"] = [];
  private ledgers: ModelLedger[] = [];
  private faults: Record<string, Fault> = Object.create(null);
  private ingested: number;
  private initial: number;
  private initialTimestamp: string;
  private paused = false;
  private closed = false;
  private queued = 0;
  private tail: Promise<void> = Promise.resolve();
  private disposal?: Promise<void>;
  private readonly handler: (request: Request) => Promise<Response>;

  /** Own a model world, copying all caller-provided configuration. */
  constructor(env: Facade, options: RpcOptions = {}) {
    this.env = env;
    this.config = validate.options(options);
    this.owner = env[rpcOwnerAccess]();
    this.world = this.owner.world;
    const context = this.world.inspect().config;
    if (
      this.config.maxTransactions !== 100 &&
      (context.classic_planning_context != null ||
        context.parallel_planning_context != null)
    ) {
      throw new ERROR.INVALID_CONFIGURATION(
        "maxTransactions is a legacy scripted control; native planning uses operation, byte and resource limits",
      );
    }
    const ledger = initialHead(this.world);
    this.initial = this.ingested = ledger.sequence;
    this.initialTimestamp = ledger.timestamp;
    this.server = new rpc.Server("http://env.invalid", { allowHttp: true });
    this.server.httpClient.defaults.adapter = async (config) => {
      const payload: unknown = typeof config.data === "string"
        ? JSON.parse(config.data)
        : config.data;
      const data = await this.dispatch(payload);
      return {
        status: 200,
        statusText: "OK",
        headers: { "content-type": "application/json" },
        config,
        data,
      };
    };
    this.handler = createRpcHandler(this);
    this.owner.attach(this);
    this.world.accountHistory?.enable();
  }

  /** Return detached normalized configuration; changing it cannot mutate a live world. */
  get options(): Readonly<Required<RpcOptions>> {
    return { ...this.config };
  }

  /** Discover or explicitly require supported model capabilities. */
  readonly capabilities: {
    has(name: string): boolean;
    require(names: readonly string[]): void;
  } = {
    has: (name) =>
      SUPPORTED_CAPABILITIES.some((candidate) => candidate === name),
    require: (names) => {
      for (const name of names) {
        if (!this.capabilities.has(name)) {
          throw new ERROR.UNSUPPORTED_CAPABILITY(name);
        }
      }
    },
  };

  /** Reject synchronous controls during queued work or after disposal. */
  private checkControl(): void {
    if (this.closed) throw new ERROR.DISPOSED();
    if (this.queued) throw new ERROR.BUSY();
  }

  /** Guard facade operations while this owner has accepted queued work. @internal */
  assertDirectAccess(): void {
    this.checkControl();
  }

  /** Serialize a state transition and preserve typed boundary failures. */
  private enqueue<T>(operation: () => T | Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new ERROR.DISPOSED());
    this.queued++;
    const run = this.tail.then(async () => {
      try {
        return await operation();
      } catch (cause) {
        if (cause instanceof ERROR.RpcModelError) throw cause;
        if (cause instanceof Unsupported) {
          throw new ERROR.UNSUPPORTED_CAPABILITY(cause.message);
        }
        throw new ERROR.INTERNAL_FAILURE(cause);
      } finally {
        this.queued--;
      }
    });
    this.tail = run.then(() => {}, () => {});
    return run;
  }

  /** Read the latest model ledger independently of the ingestion watermark. */
  private head(): { sequence: number; timestamp: string } {
    const last = this.ledgers.at(-1);
    return last
      ? { sequence: last.sequence, timestamp: last.timestamp }
      : { sequence: this.initial, timestamp: this.initialTimestamp };
  }

  /** Prevent direct Env ledger edits from silently corrupting model continuity. */
  private assertHead(): void {
    const actual = this.world.ledger.info(), expected = this.head();
    if (
      actual.sequence !== expected.sequence ||
      String(actual.timestamp) !== expected.timestamp
    ) {
      throw new ERROR.STATE_CONFLICT(
        "Env ledger changed outside RpcModel; restore the model snapshot or create a new model",
      );
    }
  }

  /** Compute the retained query window and its timestamps. */
  private range(): RetentionRange {
    const oldest = Math.max(
      this.initial,
      this.ingested - this.config.retentionLedgers + 1,
    );
    return {
      latestLedger: this.ingested,
      latestLedgerCloseTime: Number(
        this.ledgers.find((ledger) => ledger.sequence === this.ingested)
          ?.timestamp ?? this.initialTimestamp,
      ),
      oldestLedger: oldest,
      oldestLedgerCloseTime: Number(
        this.ledgers.find((ledger) =>
          ledger.sequence >= oldest && ledger.sequence <= this.ingested
        )?.timestamp ?? this.initialTimestamp,
      ),
    };
  }

  /** Drop physically expired ingested history while preserving unseen backlog. */
  private prune(): void {
    const oldest = this.range().oldestLedger;
    this.ledgers = this.ledgers.filter((ledger) => ledger.sequence >= oldest);
    const port = this.world.accountHistory, journal = port?.read();
    if (port && journal) {
      let first = journal.head + 1;
      for (const ledger of this.ledgers) {
        if (ledger.accountCommit !== undefined) {
          first = Math.min(first, ledger.accountCommit);
        }
        for (const row of ledger.transactions) {
          if (row.accountCommit !== undefined) {
            first = Math.min(first, row.accountCommit);
          }
        }
      }
      port.trim(first);
    }
  }

  /** Dispatch one JSON-RPC request. Notifications return null; injected disconnects reject. */
  async dispatch(value: unknown): Promise<RpcResponse | null> {
    let request;
    try {
      request = validate.request(value);
    } catch (cause) {
      const error = cause as ERROR.INVALID_REQUEST;
      return {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: error.rpcCode,
          message: error.message,
          data: { code: error.code },
        },
      };
    }
    return await this.enqueue(async () => {
      let result: RpcResult;
      try {
        result = await this.invokeInternal(
          request.method,
          request.params,
        );
      } catch (cause) {
        if (cause instanceof ERROR.TRANSPORT_FAILURE) throw cause;
        const error = cause instanceof ERROR.RpcModelError
          ? cause
          : cause instanceof Unsupported
          ? new ERROR.UNSUPPORTED_CAPABILITY(cause.message)
          : new ERROR.INTERNAL_FAILURE(cause);
        return request.id === undefined ? null : {
          jsonrpc: "2.0" as const,
          id: request.id,
          error: {
            code: error.rpcCode,
            message: error.message,
            data: { code: error.code },
          },
        };
      }
      return request.id === undefined
        ? null
        : { jsonrpc: "2.0" as const, id: request.id, result };
    });
  }

  /** Programmatic method access with the same validation and serialized state transitions. */
  async call(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<RpcResult> {
    let copied: Record<string, unknown>;
    try {
      copied = validate.object(structuredClone(params), "params");
    } catch (cause) {
      throw new ERROR.INVALID_PARAMS(
        "Parameters must be a cloneable object",
        cause,
      );
    }
    return await this.enqueue(() => this.invokeInternal(method, copied));
  }

  /** Apply scripted faults identically for direct calls and transport requests. */
  private async invokeInternal(
    method: string,
    params: Record<string, unknown>,
  ): Promise<RpcResult> {
    const fault = this.faults[method], active = fault?.kind;
    if (fault && --fault.remaining === 0) delete this.faults[method];
    if (active === "transport") {
      throw new ERROR.TRANSPORT_FAILURE("Injected transport disconnect");
    }
    if (active === "rpc") throw new ERROR.INJECTED_FAILURE();
    const result = await this.callInternal(method, params, active);
    if (
      active === "dropAfterAccept" && "status" in result &&
      result.status === "PENDING"
    ) {
      throw new ERROR.TRANSPORT_FAILURE(
        "Injected lost acknowledgement after acceptance",
      );
    }
    return result;
  }

  /** Route a validated method while holding the model operation queue. */
  private async callInternal(
    method: string,
    params: Record<string, unknown>,
    fault?: FaultKind,
  ): Promise<RpcResult> {
    this.assertHead();
    if (params.xdrFormat !== undefined && params.xdrFormat !== "base64") {
      throw new ERROR.UNSUPPORTED_CAPABILITY("Only base64 XDR is supported");
    }
    const range = this.range();
    switch (method) {
      case "getHealth":
        validate.fields(params, [], method);
        return {
          status: "healthy",
          ...range,
          ledgerRetentionWindow: this.config.retentionLedgers,
        };
      case "getNetwork":
        validate.fields(params, [], method);
        return {
          passphrase: this.world.networkPassphrase,
          protocolVersion: this.world.ledger.info().protocol,
        };
      case "getVersionInfo":
        validate.fields(params, [], method);
        return {
          version: "colibri-env-rpc-model-v2",
          commitHash: "model",
          buildTimestamp: "release-pinned-engine",
          captiveCoreVersion: "none",
          protocolVersion: this.world.ledger.info().protocol,
        };
      case "getLedgerEntries":
        return await this.entries(params);
      case "simulateTransaction":
        return await simulateTransaction(this.world, params);
      case "sendTransaction":
        return await this.send(params, fault);
      case "getTransaction":
        return this.getTransaction(params, range);
      case "getTransactions":
        return queryTransactions(this.ledgers, range, params);
      case "getEvents":
        return queryEvents(this.ledgers, range, params);
      case "getLatestLedger":
        return this.latestLedger(params, range);
      case "getLedgers":
        throw new ERROR.UNSUPPORTED_CAPABILITY(
          "Canonical ledger headers and LedgerCloseMeta require Core",
        );
      case "getFeeStats":
        throw new ERROR.UNSUPPORTED_CAPABILITY(
          "Canonical fee statistics and surge pricing require Core",
        );
      default:
        throw new ERROR.METHOD_NOT_FOUND(method);
    }
  }

  /** Report the model header with the active native operation capacity. */
  private latestLedger(
    params: Record<string, unknown>,
    range: RetentionRange,
  ): RpcResult {
    validate.fields(params, ["xdrFormat"], "getLatestLedger");
    return modelHeader(
      range.latestLedger,
      String(range.latestLedgerCloseTime),
      this.world.ledger.info().protocol,
      this.world.inspect().config.classic_planning_context
        ?.maximum_operations ?? this.config.maxTransactions,
      this.world.networkPassphrase,
    );
  }

  /** Query one retained model receipt using its transaction hash. */
  private getTransaction(
    params: Record<string, unknown>,
    range: RetentionRange,
  ): rpc.Api.RawGetTransactionResponse {
    validate.fields(params, ["hash", "xdrFormat"], "getTransaction");
    const hash = validate.string(params.hash, "hash");
    if (!/^[0-9a-f]{64}$/.test(hash)) {
      throw new ERROR.INVALID_PARAMS("Invalid transaction hash");
    }
    const row = this.ledgers.filter((ledger) =>
      ledger.sequence <= this.ingested &&
      ledger.sequence >= range.oldestLedger
    ).flatMap((ledger) => ledger.transactions).find((tx) => tx.txHash === hash);
    return row ? { ...transactionWire(row), ...range } : {
      status: rpc.Api.GetTransactionStatus.NOT_FOUND,
      txHash: hash,
      ...range,
    };
  }

  /** Project Rust-owned entry state using the pinned RPC archive/expiry query semantics. */
  private async entries(
    params: Record<string, unknown>,
  ): Promise<rpc.Api.RawGetLedgerEntriesResponse> {
    validate.fields(params, ["keys", "xdrFormat"], "getLedgerEntries");
    if (!Array.isArray(params.keys) || params.keys.length > 200) {
      throw new ERROR.INVALID_PARAMS("Expected at most 200 keys");
    }
    if (this.ingested !== this.world.ledger.info().sequence) {
      throw new ERROR.UNSUPPORTED_CAPABILITY(
        "Historical ledger-entry view during ingestion lag",
      );
    }
    let keys: xdr.LedgerKey[];
    try {
      keys = params.keys.map((key) =>
        xdr.LedgerKey.fromXDR(validate.base64(key, "key"), "base64")
      );
    } catch (cause) {
      throw new ERROR.INVALID_PARAMS("Invalid ledger key XDR", cause);
    }
    if (keys.some((key) => key.type === "ttl")) {
      throw new ERROR.INVALID_PARAMS(
        "ledger ttl entries cannot be queried directly",
      );
    }
    const entries = await this.world.storage.inspect(keys);
    return {
      latestLedger: this.ingested,
      entries: entries.flatMap(rpcLedgerEntry),
    };
  }

  /** Validate the modeled admission rules before queueing one signed envelope. */
  /** Project rejected ingress without changing the native Classic result. */
  private admissionFailure(
    tx: ReturnType<typeof parseSubmittedTransaction>,
    admission: {
      transactionResult: xdr.TransactionResult;
      diagnostics: readonly xdr.DiagnosticEvent[];
      admissionFeeQuote?: bigint;
    },
    creation: boolean,
  ) {
    const errorResult = admission.transactionResult.toXdrObject();
    const outcome = admission.transactionResult.result;
    const operationBadAuth = outcome.type === "txFailed" &&
      outcome.value.length === 1 && outcome.value[0].type === "opBadAuth";
    const ext = transactionBody(tx).toEnvelope().value.tx.ext;
    if (!creation && admission.admissionFeeQuote !== undefined) {
      errorResult.feeCharged = admission.admissionFeeQuote;
    } else if (
      !creation && ext.type === "sorobanData" &&
      (operationBadAuth || [
        "txBadAuth",
        "txBadAuthExtra",
        "txBadSeq",
        "txNoAccount",
        "txInsufficientBalance",
        "txInsufficientFee",
      ].includes(outcome.type))
    ) {
      // Core checkValid/getFee initializes this wire field before admission.
      // It is declared resources plus base inclusion fee, not a payer debit
      // or the full submitted bid. Rust's rejected receipt stays uncharged.
      errorResult.feeCharged = ext.value.resourceFee +
        BigInt(this.world.inspect().config.base_fee);
    }
    return {
      errorResultXdr: b64(
        xdr.TransactionResult.fromXdrObject(errorResult).toXDR(),
      ),
      diagnosticEventsXdr: admission.diagnostics.map((event) =>
        b64(event.toXDR())
      ),
    };
  }

  /** Preserve native queue result bytes; this does not turn a rejection into an inclusion. */
  private pendingResponse(decision: PendingDecision | undefined) {
    if (!decision || decision.status === "CONTINUE") return undefined;
    return {
      status: decision.status,
      ...(decision.transactionResult === undefined ? {} : {
        errorResultXdr: b64(decision.transactionResult.toXDR()),
        diagnosticEventsXdr: [],
      }),
    };
  }

  /** Native proof/ledger validation and the original Classic admission witness travel together. */
  private async validateSubmission(
    tx: ReturnType<typeof parseSubmittedTransaction>,
    item: RpcSnapshot["pending"][number],
    classic: boolean,
  ) {
    if (!classic) {
      return await this.world.transactions.validate(
        tx.toEnvelope(),
        "admission",
      );
    }
    const native = this.world.creationTransactions;
    if (!native) {
      throw new ERROR.UNSUPPORTED_CAPABILITY(
        "Selected world lacks canonical Classic creation",
      );
    }
    const admission = await native.validate(tx.toEnvelope());
    if (admission.accepted) {
      if (!admission.admissionWitness) {
        throw new ERROR.INTERNAL_FAILURE(
          "Missing native Classic admission context",
        );
      }
      item.classicAdmission = b64(admission.admissionWitness);
    }
    return admission;
  }

  /** A native full-bid decision cannot silently lose its earlier source-slot capability. */
  private async checkCommitments(
    tx: ReturnType<typeof parseSubmittedTransaction>,
    pending: readonly xdr.TransactionEnvelope[],
    slot: PendingDecision | undefined,
  ): Promise<PendingDecision | undefined> {
    if (!slot) return undefined;
    const fees = await this.world.pendingTransactions!.check(
      tx.toEnvelope(),
      pending,
      "fees",
    );
    if (!fees || fees.replacement !== slot.replacement) {
      throw new ERROR.INTERNAL_FAILURE(
        "Native pending capability changed during admission",
      );
    }
    if (
      fees.status !== "CONTINUE" &&
      (fees.status !== "ERROR" || !fees.transactionResult)
    ) {
      throw new ERROR.INTERNAL_FAILURE("Invalid native commitment decision");
    }
    return fees;
  }

  /** Publish one admitted slot; a failed close restores the whole previous queue. */
  private async publishPending(
    item: RpcSnapshot["pending"][number],
    replacement: number | null,
  ): Promise<void> {
    const previous = this.pending;
    this.pending = replacement === null
      ? [...previous, item]
      : previous.map((queued, index) => index === replacement ? item : queued);
    if (this.config.autoClose) {
      try {
        await this.closeInternal({});
      } catch (cause) {
        this.pending = previous;
        throw cause;
      }
    }
  }

  private async send(
    params: Record<string, unknown>,
    fault?: FaultKind,
  ): Promise<rpc.Api.RawSendTransactionResponse> {
    validate.fields(params, ["transaction", "xdrFormat"], "sendTransaction");
    const creation = parseCreationTransaction(
      params.transaction,
      this.world.networkPassphrase,
    );
    const tx = creation ?? parseTransaction(
      params.transaction,
      this.world.networkPassphrase,
    );
    const item = pendingTransaction(tx), range = this.range();
    const base = {
      hash: item.hash,
      latestLedger: range.latestLedger,
      latestLedgerCloseTime: range.latestLedgerCloseTime,
    };
    if (fault === "busy") return { ...base, status: "TRY_AGAIN_LATER" };
    const pendingEnvelopes = this.pending.map((queued) =>
      xdr.TransactionEnvelope.fromXDR(queued.envelope, "base64")
    );
    const slot = await this.world.pendingTransactions?.check(
      tx.toEnvelope(),
      pendingEnvelopes,
      "slot",
    );
    const pendingRejection = this.pendingResponse(slot);
    if (pendingRejection) return { ...base, ...pendingRejection };
    // Retained-history idempotency is a separate model boundary, not Core's
    // process-local pending full-signed identity or hash-ban lifetime.
    if (
      (!slot && this.pending.some((queued) => queued.hash === item.hash)) ||
      this.ledgers.some((ledger) =>
        ledger.transactions.some((row) => row.txHash === item.hash)
      )
    ) return { ...base, status: "DUPLICATE" };
    const admission = await this.validateSubmission(
      tx,
      item,
      creation !== undefined,
    );
    if (!admission.accepted) {
      return {
        ...base,
        status: "ERROR",
        ...this.admissionFailure(tx, admission, creation !== undefined),
      };
    }
    const commitments = await this.checkCommitments(tx, pendingEnvelopes, slot);
    const rejected = this.pendingResponse(commitments);
    if (rejected) return { ...base, ...rejected };
    if (!slot && this.pending.some((queued) => queued.source === item.source)) {
      throw new ERROR.UNSUPPORTED_CAPABILITY(
        "Multiple pending transactions per account",
      );
    }
    await this.publishPending(item, slot?.replacement ?? null);
    return { ...base, status: "PENDING" };
  }

  /** Close one scripted ledger. Concurrent calls execute in order with distinct sequences. */
  close(options: CloseOptions = {}): Promise<CloseReceipt> {
    const copied = structuredClone(options);
    return this.enqueue(() => this.closeInternal(copied));
  }

  /** Revalidate all queued entries, then apply the explicit model capacity rule. */
  private async collectPending() {
    const sorted = [...this.pending].sort((a, b) =>
      BigInt(a.bid) !== BigInt(b.bid)
        ? BigInt(a.bid) > BigInt(b.bid) ? -1 : 1
        : a.hash.localeCompare(b.hash)
    );
    const selected: RpcSnapshot["pending"] = [];
    const remaining: RpcSnapshot["pending"] = [];
    // Recheck candidates against the last closed context before any
    // fee/application effect. Rust separates admission from next-ledger
    // collection. Selection capacity and bid sorting remain explicit model rules.
    for (const item of sorted) {
      const creation = creationTransaction(
        item.envelope,
        this.world.networkPassphrase,
      );
      if (creation) {
        if (!this.world.creationTransactions) {
          throw new ERROR.UNSUPPORTED_CAPABILITY(
            "Selected world lacks canonical Classic creation",
          );
        }
        const admission = await this.world.creationTransactions.validate(
          creation.toEnvelope(),
          "collection",
        );
        if (!admission.accepted) continue;
        if (!admission.collectable) {
          remaining.push(item);
          continue;
        }
      } else {
        const transaction = parseTransaction(
          item.envelope,
          this.world.networkPassphrase,
        );
        const admission = await this.world.transactions.validate(
          transaction.toEnvelope(),
          "collection",
        );
        if (!admission.accepted) continue;
        if (admission.collectable === false) {
          remaining.push(item);
          continue;
        }
      }
      if (selected.length < this.config.maxTransactions) selected.push(item);
      else remaining.push(item);
    }
    return { selected, remaining };
  }

  /** Bind the one actual account commit emitted by an owned application. */
  private async accountApplication<T>(
    kind: AccountTransactionKind,
    action: () => Promise<T>,
    envelopeXdr?: string,
    batchPacket?: (value: T) => Uint8Array,
  ): Promise<{ value: T; accountCommit?: number }> {
    // Capture owned input before awaiting application; a receipt cannot select
    // a different identity after native account effects have been committed.
    const envelopeSha256 = envelopeXdr === undefined
      ? undefined
      : hex(sha(unb64(envelopeXdr)));
    const port = this.world.accountHistory, before = port?.read();
    if (!port || !before) {
      throw new ERROR.UNSUPPORTED_CAPABILITY(
        "Native account history is required for RPC application",
      );
    }
    const value = await action();
    const after = port.read();
    if (!after || after.head < before.head || after.head > before.head + 1) {
      throw new ERROR.INTERNAL_FAILURE(
        "RPC application emitted an invalid account commit range",
      );
    }
    if (after.head === before.head) return { value };
    port.bind(
      after.head,
      kind,
      envelopeSha256,
      batchPacket === undefined ? undefined : hex(sha(batchPacket(value))),
    );
    return { value, accountCommit: after.head };
  }

  /** Apply one selected envelope and append only actual inclusions to this ledger. */
  private async applySelected(
    item: RpcSnapshot["pending"][number],
    ledger: ModelLedger,
  ): Promise<void> {
    const sequence = ledger.sequence, timestamp = BigInt(ledger.timestamp);
    const creation = creationTransaction(
      item.envelope,
      this.world.networkPassphrase,
    );
    if (creation) {
      if (!this.world.creationTransactions) {
        throw new ERROR.UNSUPPORTED_CAPABILITY(
          "Selected world lacks canonical Classic creation",
        );
      }
      const applied = await this.accountApplication(
        "classic",
        () => this.world.creationTransactions!.apply(creation.toEnvelope()),
        item.envelope,
      );
      const receipt = applied.value;
      // A native pre-inclusion rejection has no transaction metadata,
      // charge or consumed sequence. Do not fabricate a FAILED inclusion.
      if (receipt.phase === "rejected") return;
      const result = creationReceipt(
        item,
        sequence,
        timestamp,
        ledger.transactions.length + 1,
        receipt,
      );
      if (applied.accountCommit !== undefined) {
        result.transaction.accountCommit = applied.accountCommit;
      }
      ledger.transactions.push(result.transaction);
      ledger.events.push(...result.events);
      return;
    }
    const transaction = parseTransaction(
      item.envelope,
      this.world.networkPassphrase,
    );
    const applied = await this.accountApplication(
      "soroban",
      () => this.world.transactions.apply(transaction.toEnvelope()),
      item.envelope,
    );
    const receipt = applied.value;
    if (receipt.phase === "rejected") return;
    const result = transactionReceipt(
      item,
      sequence,
      timestamp,
      ledger.transactions.length + 1,
      receipt,
    );
    if (applied.accountCommit !== undefined) {
      result.transaction.accountCommit = applied.accountCommit;
    }
    if (result.transaction.signerCleanup === 1) {
      await this.verifyRetainedTransaction(
        this.world,
        result.transaction,
        timestamp,
      );
    }
    ledger.transactions.push(result.transaction);
    ledger.events.push(...result.events);
  }

  /** Apply a selected model batch atomically at the next host ledger context. */
  private async closeInternal(
    options: CloseOptions,
  ): Promise<CloseReceipt> {
    this.assertHead();
    if (this.head().sequence - this.ingested >= this.config.maxBacklogLedgers) {
      throw new ERROR.INGESTION_BACKLOG_LIMIT(this.config.maxBacklogLedgers);
    }
    const current = this.world.ledger.info(), sequence = current.sequence + 1;
    validate.integer(sequence, "next ledger", 0, 2_147_483_647);
    const timestamp = options.timestamp ?? current.timestamp + 5n;
    if (
      typeof timestamp !== "bigint" || timestamp <= current.timestamp ||
      timestamp > 8_640_000_000_000n
    ) {
      throw new ERROR.INVALID_PARAMS(
        "Model close timestamp must advance and fit a JavaScript Date",
      );
    }
    if (this.world.inspect().config.parallel_planning_context != null) {
      return await this.closeNativeLedger(
        sequence,
        timestamp,
        options.nativeMetadata,
      );
    }
    if (options.nativeMetadata !== undefined) {
      throw new ERROR.UNSUPPORTED_CAPABILITY(
        "Native metadata requires explicit mixed-ledger planning",
      );
    }
    if (this.world.inspect().config.classic_planning_context != null) {
      return await this.closeNativeCreation(sequence, timestamp);
    }
    const before = await this.world.snapshots.capture();
    const previous = {
      pending: this.pending,
      ledgers: this.ledgers,
      ingested: this.ingested,
    };
    const { selected, remaining } = await this.collectPending();
    const ledger: ModelLedger = {
      sequence,
      timestamp: String(timestamp),
      transactions: [],
      events: [],
    };
    try {
      await this.world.testing.ledger.set({ sequence, timestamp });
      for (const item of selected) {
        await this.applySelected(item, ledger);
      }
      this.pending = remaining;
      this.ledgers = [...this.ledgers, ledger];
      if (!this.paused) this.ingested = sequence;
      this.prune();
      return {
        fidelity: this.fidelity,
        ledger: sequence,
        included: ledger.transactions.map((item) => item.txHash),
        remaining: this.pending.map((item) => item.hash),
        modelClearingBid: selected.length === this.config.maxTransactions
          ? selected[selected.length - 1].bid
          : null,
        chargedFees: true,
      };
    } catch (cause) {
      await this.world.snapshots.restore(before);
      this.pending = previous.pending;
      this.ledgers = previous.ledgers;
      this.ingested = previous.ingested;
      throw cause;
    }
  }

  /** One native close owns its clock and whole-set fee phase. No scripted bid/count selector participates. */
  private async closeNativeCreation(
    sequence: number,
    timestamp: bigint,
  ): Promise<CloseReceipt> {
    const native = this.world.creationBatches;
    if (!native) {
      throw new ERROR.UNSUPPORTED_CAPABILITY(
        "Selected world lacks native creation batches",
      );
    }
    const pending = structuredClone(this.pending);
    const envelopes = pending.map((item) => {
      if (!creationTransaction(item.envelope, this.world.networkPassphrase)) {
        throw new ERROR.UNSUPPORTED_CAPABILITY(
          "Explicit native creation planning does not yet close mixed/Soroban snapshots",
        );
      }
      return xdr.TransactionEnvelope.fromXDR(item.envelope, "base64");
    });
    const before = await this.world.snapshots.capture();
    const previous = {
      pending: this.pending,
      ledgers: this.ledgers,
      ingested: this.ingested,
    };
    try {
      const plan = await native.preview(envelopes, timestamp);
      if (plan.sequence !== sequence || plan.timestamp !== timestamp) {
        throw new ERROR.INTERNAL_FAILURE(
          "Native preview disagrees with the requested close clock",
        );
      }
      const applied = await this.accountApplication(
        "classic-batch",
        () => native.commit(plan.token),
      );
      const batch = applied.value;
      if (
        batch.sequence !== sequence || batch.timestamp !== timestamp ||
        hex(batch.setHash) !== hex(plan.setHash) ||
        batch.envelopes.length !== pending.length ||
        batch.envelopes.some((envelope, index) =>
          b64(envelope.toXDR()) !== pending[index].envelope
        ) ||
        batch.rows.length !== plan.selected.length ||
        batch.rows.some((row) => !plan.selected.includes(row.inputIndex))
      ) {
        throw new ERROR.INTERNAL_FAILURE(
          "Native batch disagrees with its preview or original pending snapshot",
        );
      }
      const ledger = creationBatchLedger(batch, this.world.networkPassphrase);
      if (applied.accountCommit !== undefined) {
        ledger.accountCommit = applied.accountCommit;
      }
      const remaining = plan.deferred.map((index) => pending[index]);
      this.pending = remaining;
      this.ledgers = [...this.ledgers, ledger];
      if (!this.paused) this.ingested = sequence;
      this.prune();
      return {
        fidelity: this.fidelity,
        ledger: sequence,
        included: ledger.transactions.map((row) => row.txHash),
        remaining: remaining.map((row) => row.hash),
        modelClearingBid: null,
        chargedFees: true,
        nativeCreation: {
          componentBaseFee: String(plan.componentBaseFee),
          setHash: hex(batch.setHash),
          usedOperations: plan.usedOperations,
          usedBytes: plan.usedBytes,
          rejected: plan.rejected.map((index) => pending[index].hash),
        },
      };
    } catch (cause) {
      await this.world.snapshots.restore(before);
      this.pending = previous.pending;
      this.ledgers = previous.ledgers;
      this.ingested = previous.ingested;
      throw cause;
    }
  }

  /** Publish only a fully settled native set and its retained replay evidence. */
  private async closeNativeLedger(
    sequence: number,
    timestamp: bigint,
    metadata?: CloseOptions["nativeMetadata"],
  ): Promise<CloseReceipt> {
    const native = this.world.ledgerBatches;
    if (!native) {
      throw new ERROR.UNSUPPORTED_CAPABILITY(
        "Selected world lacks native mixed-ledger batches",
      );
    }
    const pending = structuredClone(this.pending);
    const envelopes = pending.map((item) =>
      xdr.TransactionEnvelope.fromXDR(item.envelope, "base64")
    );
    const before = await this.world.snapshots.capture();
    const previous = {
      pending: this.pending,
      ledgers: this.ledgers,
      ingested: this.ingested,
    };
    try {
      const plan = await native.preview(envelopes, timestamp, metadata);
      if (plan.sequence !== sequence || plan.timestamp !== timestamp) {
        throw new ERROR.INTERNAL_FAILURE(
          "Native mixed preview disagrees with requested clock",
        );
      }
      const applied = await this.accountApplication(
        "ledger-batch",
        () => native.commit(plan.token),
        undefined,
        (batch: LedgerBatchReceipt) => batch.packetBytes,
      );
      const batch = applied.value;
      const indices = [
        ...plan.selection.classic,
        ...plan.selection.soroban.flat(2),
      ];
      if (
        batch.sequence !== sequence || batch.timestamp !== timestamp ||
        hex(batch.setHash) !== hex(plan.setHash) ||
        batch.envelopes.length !== pending.length ||
        batch.envelopes.some((envelope, i) =>
          b64(envelope.toXDR()) !== pending[i].envelope
        ) ||
        batch.rows.length !== indices.length || batch.rows.some((row, i) =>
          row.inputIndex !== indices[i]
        )
      ) {
        throw new ERROR.INTERNAL_FAILURE(
          "Native mixed close disagrees with preview or original pending inputs",
        );
      }
      const ledger = ledgerBatchLedger(batch, this.world.networkPassphrase);
      if (applied.accountCommit !== undefined) {
        ledger.accountCommit = applied.accountCommit;
      }
      const remaining = batch.selection.deferred.map((index) => pending[index]);
      this.pending = remaining;
      this.ledgers = [...this.ledgers, ledger];
      if (!this.paused) this.ingested = sequence;
      this.prune();
      return {
        fidelity: this.fidelity,
        ledger: sequence,
        included: ledger.transactions.map((row) => row.txHash),
        remaining: remaining.map((row) => row.hash),
        modelClearingBid: null,
        chargedFees: true,
        nativeLedger: {
          classicBaseFee: String(batch.selection.classicBaseFee),
          sorobanBaseFee: String(batch.selection.sorobanBaseFee),
          setHash: hex(batch.setHash),
          transactionSetXdr: b64(batch.transactionSet.toXDR()),
          classicOperations: batch.selection.classicOperations,
          classicBytes: batch.selection.classicBytes,
          sorobanResources: batch.selection.sorobanResources.map(String),
          feePoolDelta: String(batch.feePoolDelta),
          rejected: batch.selection.rejected.map((row) => ({
            hash: pending[row.inputIndex].hash,
            reason: row.reason,
            ...(row.transactionResult === undefined
              ? {}
              : { resultXdr: b64(row.transactionResult.toXDR()) }),
          })),
        },
      };
    } catch (cause) {
      await this.world.snapshots.restore(before);
      this.pending = previous.pending;
      this.ledgers = previous.ledgers;
      this.ingested = previous.ingested;
      throw cause;
    }
  }

  /** Explicit deterministic faults and ingestion controls. */
  readonly testing: RpcTesting = {
    faults: {
      next: (method, kind, count = 1) => {
        this.checkControl();
        validate.string(method, "method");
        validate.faultKind(kind);
        validate.integer(count, "fault count", 1, 1_000_000);
        if (
          (kind === "busy" || kind === "dropAfterAccept") &&
          method !== "sendTransaction"
        ) {
          throw new ERROR.INVALID_CONFIGURATION(
            "This fault only applies to sendTransaction",
          );
        }
        this.faults[method] = { kind, remaining: count };
      },
    },
    ingestion: {
      pause: () => {
        this.checkControl();
        this.paused = true;
      },
      resume: () => {
        this.checkControl();
        this.assertHead();
        this.paused = false;
        this.ingested = this.world.ledger.info().sequence;
        this.prune();
      },
    },
  };

  /** Capture detached model metadata and host bytes under the operation queue. */
  private async captureInternal(): Promise<RpcSnapshot> {
    this.assertHead();
    return {
      schema: 4,
      fidelity: this.fidelity,
      env: await this.world.snapshots.capture(),
      options: { ...this.config },
      pending: structuredClone(this.pending),
      ledgers: structuredClone(this.ledgers),
      faults: structuredClone(this.faults),
      ingested: this.ingested,
      initial: this.initial,
      initialTimestamp: this.initialTimestamp,
      paused: this.paused,
    };
  }

  /** Capture all queue/history/fault state and real-host state without aliasing callers. */
  snapshot(): Promise<RpcSnapshot> {
    return this.enqueue(() => this.captureInternal());
  }

  /** Commit already detached and validated model metadata. */
  private adopt(snapshot: RpcSnapshot): void {
    this.pending = snapshot.pending;
    this.ledgers = snapshot.ledgers;
    this.faults = Object.assign(Object.create(null), snapshot.faults);
    this.ingested = snapshot.ingested;
    this.initial = snapshot.initial;
    this.initialTimestamp = snapshot.initialTimestamp;
    this.paused = snapshot.paused;
  }

  /** Replay one retained receipt against its original bounded prestate. */
  private async verifyRetainedTransaction(
    child: RpcHostPort,
    row: ModelLedger["transactions"][number],
    timestamp: bigint,
  ): Promise<void> {
    const creation = creationTransaction(
      row.envelopeXdr,
      child.networkPassphrase,
    );
    if (creation) {
      const retained = row.classicReplay;
      if (
        row.envelopeAuth !==
          (child.inspect().config.envelope_auth ?? "enforce") ||
        !child.creationTransactions || !retained ||
        !await child.creationTransactions.verify(
          creation.toEnvelope(),
          unb64(retained.witness),
          xdr.TransactionResult.fromXDR(row.resultXdr, "base64"),
          xdr.TransactionMeta.fromXDR(row.resultMetaXdr, "base64"),
          unb64(retained.feeChanges),
        )
      ) {
        throw new ERROR.INVALID_SNAPSHOT(
          "Classic native replay disagrees with its retained receipt",
        );
      }
      return;
    }
    const tx = parseTransaction(row.envelopeXdr, child.networkPassphrase);
    const meta = xdr.TransactionMeta.fromXDR(row.resultMetaXdr, "base64");
    // Structural checks establish the state/update pair. Proof matching
    // uses its original pre-reservation entry, not the final account.
    let prestate: xdr.LedgerEntry | undefined;
    let feePayerPrestate: xdr.LedgerEntry | undefined;
    if (meta.type === "v4" && meta.value.sorobanMeta !== null) {
      const roles = sorobanRoles(tx.toEnvelope());
      prestate = retainedAuthorizationPrestate(
        meta.value.txChangesBefore,
        roles.source,
        row.signerCleanup === 1,
      );
      if (tx.toEnvelope().type === "envelopeTypeTxFeeBump") {
        feePayerPrestate = retainedAuthorizationPrestate(
          meta.value.txChangesBefore,
          roles.payer,
          row.signerCleanup === 1,
        );
      }
    }
    const operationPrestate = row.operationAuthorization === undefined
      ? feePayerPrestate === undefined ? undefined : prestate
      : row.operationAuthorization.prestate === null
      ? null
      : xdr.LedgerEntry.fromXDR(row.operationAuthorization.prestate, "base64");
    await this.verifySnapshotProof(
      child,
      tx.toEnvelope(),
      prestate,
      operationPrestate,
      feePayerPrestate,
    );
    if (row.signerCleanup === 1) {
      await this.verifyRetainedCleanup(child, tx.toEnvelope(), meta, {
        ledger: row.ledger,
        timestamp,
        source: prestate,
        payer: feePayerPrestate,
        actor: operationPrestate,
      });
    }
  }

  /** Bind cleanup phases to Native replay of the original role states and clock. */
  private async verifyRetainedCleanup(
    child: RpcHostPort,
    envelope: xdr.TransactionEnvelope,
    meta: xdr.TransactionMeta,
    context: {
      ledger: number;
      timestamp: bigint;
      source: xdr.LedgerEntry | undefined;
      payer: xdr.LedgerEntry | undefined;
      actor: xdr.LedgerEntry | null | undefined;
    },
  ): Promise<void> {
    const source = context.source;
    try {
      if (
        meta.type !== "v4" || !source || !child.verifySignerCleanup ||
        !await child.verifySignerCleanup(envelope, meta.value.txChangesBefore, {
          ledger: context.ledger,
          timestamp: context.timestamp,
          source,
          payer: context.payer ?? source,
          actor: context.actor === undefined ? source : context.actor,
        })
      ) {
        throw new ERROR.INVALID_SNAPSHOT(
          "Native signer cleanup disagrees with retained phases",
        );
      }
    } catch (cause) {
      throw new ERROR.INVALID_SNAPSHOT(
        "Invalid retained signer cleanup",
        cause,
      );
    }
  }

  /** Validate original Classic admission or the unchanged Soroban pending proof. */
  private async verifyPendingTransaction(
    child: RpcHostPort,
    item: RpcSnapshot["pending"][number],
  ): Promise<void> {
    const tx = parseSubmittedTransaction(
      item.envelope,
      child.networkPassphrase,
    );
    if (creationTransaction(item.envelope, child.networkPassphrase)) {
      if (
        !child.creationTransactions || !item.classicAdmission ||
        !await child.creationTransactions.verifyAdmission(
          tx.toEnvelope(),
          unb64(item.classicAdmission),
        )
      ) {
        throw new ERROR.INVALID_SNAPSHOT(
          "Invalid original Classic admission context",
        );
      }
    } else {
      const account = await child.accounts.get(item.source);
      if (
        !account || account.data.type !== "account" ||
        !retainedSequenceMatches(account.data.value.seqNum, transactionBody(tx))
      ) {
        throw new ERROR.INVALID_SNAPSHOT(
          "Pending transaction source/sequence disagrees with Env",
        );
      }
      await this.verifySnapshotProof(child, tx.toEnvelope());
    }
  }

  /** Validate whole-batch replay before considering any legacy per-row proof. */
  private async verifyRetainedBatch(
    child: RpcHostPort,
    ledger: ModelLedger,
  ): Promise<boolean> {
    if (ledger.ledgerBatch !== undefined) {
      if (
        !child.ledgerBatches ||
        !await child.ledgerBatches.verify(unb64(ledger.ledgerBatch))
      ) {
        throw new ERROR.INVALID_SNAPSHOT(
          "Native mixed ledger replay disagrees with retained history",
        );
      }
      return true;
    }
    if (ledger.creationBatch !== undefined) {
      if (
        !child.creationBatches ||
        !await child.creationBatches.verify(unb64(ledger.creationBatch))
      ) {
        throw new ERROR.INVALID_SNAPSHOT(
          "Native creation batch replay disagrees with retained ledger",
        );
      }
      return true;
    }
    return false;
  }

  /** Check snapshot host and RPC continuity using an independent temporary world. */
  private async validateWorld(snapshot: RpcSnapshot): Promise<void> {
    const child = await this.world.snapshots.fork(snapshot.env);
    try {
      const actual = child.ledger.info(),
        expected = snapshot.ledgers.at(-1) ??
          { sequence: snapshot.initial, timestamp: snapshot.initialTimestamp };
      if (
        actual.sequence !== expected.sequence ||
        String(actual.timestamp) !== expected.timestamp
      ) {
        throw new ERROR.INVALID_SNAPSHOT(
          "Env state disagrees with RPC history head",
        );
      }
      for (const ledger of snapshot.ledgers) {
        if (await this.verifyRetainedBatch(child, ledger)) continue;
        for (const row of ledger.transactions) {
          await this.verifyRetainedTransaction(
            child,
            row,
            BigInt(ledger.timestamp),
          );
        }
      }
      await verifyAccountBindings(snapshot, child);
      for (
        const [source, sequence] of retainedSequences(
          snapshot,
          child.networkPassphrase,
        )
      ) {
        const account = await child.accounts.get(source);
        if (
          !account || account.data.type !== "account" ||
          account.data.value.seqNum !== sequence
        ) {
          throw new ERROR.INVALID_SNAPSHOT(
            "Committed source sequence disagrees with Env state",
          );
        }
      }
      for (const item of snapshot.pending) {
        await this.verifyPendingTransaction(child, item);
      }
    } finally {
      await child.dispose();
    }
  }

  /** Native proof authority; prestate matching alone does not certify complete history provenance. */
  private async verifySnapshotProof(
    child: RpcHostPort,
    envelope: xdr.TransactionEnvelope,
    prestate?: xdr.LedgerEntry,
    operationPrestate?: xdr.LedgerEntry | null,
    feePayerPrestate?: xdr.LedgerEntry,
  ): Promise<void> {
    try {
      if (
        !await child.verifyAuthorizationProof(
          envelope,
          prestate,
          operationPrestate,
          feePayerPrestate,
        )
      ) {
        throw new ERROR.INVALID_SNAPSHOT(
          "Original envelope proof does not match its account context",
        );
      }
    } catch (cause) {
      throw new ERROR.INVALID_SNAPSHOT(
        "Invalid retained transaction authorization",
        cause,
      );
    }
  }

  /** Restore only after both RPC and Env snapshot validation succeeds. */
  async restore(value: RpcSnapshot): Promise<void> {
    const snapshot = validateSnapshot(
      value,
      this.config,
      this.world.networkPassphrase,
    );
    return await this.enqueue(async () => {
      await this.validateWorld(snapshot);
      await this.world.snapshots.restore(snapshot.env);
      this.adopt(snapshot);
    });
  }

  /** Restore a host-only facade snapshot and reset all modeled history. @internal */
  restoreHost(snapshot: RpcSnapshot["env"]): Promise<void> {
    const detached = { bytes: snapshot.bytes.slice() };
    return this.enqueue(async () => {
      const child = await this.world.snapshots.fork(detached);
      let head: ReturnType<typeof initialHead>;
      try {
        head = initialHead(child);
      } finally {
        await child.dispose();
      }
      await this.world.snapshots.restore(detached);
      this.world.accountHistory?.enable();
      const journal = this.world.accountHistory?.read();
      if (journal) this.world.accountHistory!.trim(journal.head + 1);
      this.pending = [];
      this.ledgers = [];
      this.faults = Object.create(null);
      this.initial = this.ingested = head.sequence;
      this.initialTimestamp = head.timestamp;
      this.paused = false;
    });
  }

  /** Fork a fully isolated host/RPC world with independent fault counters and options. */
  fork(): Promise<RpcModel<Facade>> {
    return this.enqueue(async () => {
      const snapshot = await this.captureInternal();
      const env = await this.owner.forkFacade(snapshot.env);
      try {
        const child = new RpcModel(env, snapshot.options);
        child.adopt(snapshot);
        return child;
      } catch (cause) {
        await env.dispose();
        throw cause;
      }
    });
  }

  /** Persistence helpers for complete logical snapshots. */
  readonly snapshots: RpcSnapshots<Facade> = {
    capture: () => this.snapshot(),
    export: async (snapshot) => {
      const checked = validateSnapshot(
        snapshot,
        this.config,
        this.world.networkPassphrase,
      );
      return await this.enqueue(async () => {
        await this.validateWorld(checked);
        return exportSnapshot(checked);
      });
    },
    import: async (bytes) => {
      const decoded = decodeSnapshot(bytes);
      return await this.enqueue(async () => {
        const env = await this.world.snapshots.import(decoded.envBytes);
        const snapshot = validateSnapshot(
          withEnv(decoded.payload, env),
          this.config,
          this.world.networkPassphrase,
        );
        await this.validateWorld(snapshot);
        return snapshot;
      });
    },
    restore: (snapshot) => this.restore(snapshot),
    fork: () => this.fork(),
  };

  /** Network details for Colibri clients using this server or an optional local facade. */
  getNetworkConfiguration(rpcUrl?: string): RpcNetworkConfiguration {
    return {
      networkPassphrase: this.world.networkPassphrase,
      allowHttp: true,
      ...(rpcUrl === undefined ? {} : { rpcUrl }),
    };
  }

  /** Handle one HTTP request without binding sockets or changing global fetch. */
  handle(request: Request): Promise<Response> {
    return this.handler(request);
  }

  /** Reject new work, finish accepted work, and dispose the owned Env exactly once. */
  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    try {
      this.owner.assertDisposable();
    } catch (cause) {
      return Promise.reject(cause);
    }
    this.closed = true;
    this.disposal = this.tail.then(() => this.world.dispose());
    return this.disposal;
  }

  /** Integrate with await using scopes. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.dispose();
  }
}
