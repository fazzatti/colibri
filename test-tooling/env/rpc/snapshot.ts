import { decodeLedgerBatch } from "@/env/ledger/receipt.ts";
import {
  ledgerBatchPhases,
  validateLedgerBatchLedger,
} from "@/env/rpc/ledger-batch.ts";
import { retainedSequenceMatches } from "@/env/transactions/validation.ts";
import { Address, rpc, xdr } from "stellar-sdk";
import { b64, hex, sha, unb64 } from "@/env/engine/codec.ts";
import type { Snapshot } from "@/env/world/types.ts";
import * as ERROR from "@/env/rpc/error.ts";
import * as validate from "@/env/rpc/validation.ts";
import { eventCursor } from "@/env/rpc/query.ts";
import { indexEvents } from "@/env/rpc/receipt.ts";
import { receiptEvents } from "@/env/rpc/snapshot-receipt.ts";
import { creationTransaction } from "@/env/accounts/transactions.ts";
import { creationEventGroups } from "@/env/accounts/snapshot.ts";
import { validateCreationBatchLedger } from "@/env/rpc/creation-batch.ts";
import {
  parseSorobanContainer as parseTransaction,
  parseSubmittedTransaction,
  pendingTransaction,
  transactionBody,
} from "@/env/rpc/transaction.ts";
import type {
  Fault,
  ModelEvent,
  ModelLedger,
  ModelTransaction,
  RpcOptions,
  RpcSnapshot,
} from "@/env/rpc/types.ts";

const fidelity = "real-host-plus-scripted-transaction-model";
function decimal(
  value: unknown,
  label: string,
  max = 0x7fffffffffffffffn,
): string {
  const text = validate.string(value, label);
  if (!/^(0|[1-9]\d*)$/.test(text) || BigInt(text) > max) {
    throw new ERROR.INVALID_PARAMS(`Invalid ${label}`);
  }
  return text;
}
function hash(value: unknown): string {
  const result = validate.string(value, "hash");
  if (!/^[0-9a-f]{64}$/.test(result)) {
    throw new ERROR.INVALID_PARAMS("Invalid hash");
  }
  return result;
}
interface CheckedTransaction {
  row: ModelTransaction;
  transaction: ReturnType<typeof transactionBody>;
  source: string;
  sequence: string;
  events: xdr.ContractEvent[][];
  applied: boolean;
  classic: boolean;
}
/** Validate receipt-specific replay fields before projecting operation events. */
function transactionEvents(
  row: Record<string, unknown>,
  status: "SUCCESS" | "FAILED",
  classic: boolean,
  network: string,
  timestamp: string,
): { events: xdr.ContractEvent[][]; applied: boolean } {
  if (row.ledgerBatch !== undefined) {
    const meta = xdr.TransactionMeta.fromXDR(
      validate.base64(row.resultMetaXdr, "native mixed metadata"),
      "base64",
    );
    if (meta.type !== "v4") {
      throw new ERROR.INVALID_PARAMS("Native mixed metadata requires V4");
    }
    // The whole-ledger validator binds every byte to the native packet; Rust
    // subsequently replays all phases. Individual legacy fee layouts do not apply.
    return {
      events: meta.value.operations.map((op) => op.events),
      applied: false,
    };
  }
  if (classic) return { events: creationEventGroups(row), applied: true };
  if (row.classicReplay !== undefined || row.classicBatch !== undefined) {
    throw new ERROR.INVALID_PARAMS(
      "Soroban receipt contains Classic replay state",
    );
  }
  const soroban = parseTransaction(row.envelopeXdr, network);
  const checked = receiptEvents(row, status, soroban, BigInt(timestamp));
  return {
    events: checked.applied ? [checked.events] : [],
    applied: checked.applied,
  };
}

function transaction(
  value: unknown,
  sequence: number,
  timestamp: string,
  order: number,
  network: string,
): CheckedTransaction {
  const row = validate.object(value, "transaction receipt");
  if (
    row.ledger !== sequence || row.applicationOrder !== order ||
    row.createdAt !== Number(timestamp) ||
    (row.status !== rpc.Api.GetTransactionStatus.SUCCESS &&
      row.status !== rpc.Api.GetTransactionStatus.FAILED)
  ) {
    throw new ERROR.INVALID_PARAMS("Inconsistent transaction receipt");
  }
  const creation = creationTransaction(row.envelopeXdr, network);
  const tx = creation ?? parseTransaction(row.envelopeXdr, network);
  if (row.feeBump !== (tx.toEnvelope().type === "envelopeTypeTxFeeBump")) {
    throw new ERROR.INVALID_PARAMS("Receipt envelope container mismatch");
  }
  if (pendingTransaction(tx).hash !== hash(row.txHash)) {
    throw new ERROR.INVALID_PARAMS("Receipt hash mismatch");
  }
  if (
    row.signerCleanup !== undefined &&
    (creation !== undefined || row.signerCleanup !== 1)
  ) {
    throw new ERROR.INVALID_PARAMS(
      "Invalid native signer cleanup layout version",
    );
  }
  if (creation && row.operationAuthorization !== undefined) {
    throw new ERROR.INVALID_PARAMS(
      "Classic receipt contains a Soroban authorization context",
    );
  }
  const { events, applied } = transactionEvents(
    row,
    row.status,
    creation !== undefined,
    network,
    timestamp,
  );
  const inner = transactionBody(tx);
  return {
    row: structuredClone(row) as unknown as ModelTransaction,
    source: pendingTransaction(tx).source,
    sequence: inner.sequence,
    transaction: inner,
    events,
    applied,
    classic: creation !== undefined,
  };
}
function event(
  value: unknown,
  ledger: number,
  timestamp: string,
  transactions: ModelTransaction[],
  previous: string,
): ModelEvent {
  const row = validate.object(value, "event");
  const order = validate.integer(
    row.transactionIndex,
    "transaction index",
    1,
    transactions.length,
  );
  const tx = transactions[order - 1];
  const id = validate.string(row.id, "event id");
  const eventIndex = Number(id.split("-")[1]);
  if (
    row.ledger !== ledger ||
    row.inSuccessfulContractCall !== true ||
    row.txHash !== tx.txHash ||
    tx.status !== rpc.Api.GetTransactionStatus.SUCCESS ||
    row.ledgerClosedAt !== new Date(Number(timestamp) * 1000).toISOString() ||
    id <= previous ||
    id !==
      eventCursor(
        ledger,
        order,
        validate.integer(row.operationIndex, "operation index", 0, 99),
        eventIndex,
      ) ||
    (row.type !== "contract" && row.type !== "system")
  ) {
    throw new ERROR.INVALID_PARAMS("Inconsistent event receipt");
  }
  if (row.contractId !== "") validate.contractAddress(row.contractId);
  for (const topic of validate.array(row.topic, "event topics")) {
    xdr.ScVal.fromXDR(validate.base64(topic, "event topic"), "base64");
  }
  xdr.ScVal.fromXDR(validate.base64(row.value, "event value"), "base64");
  return structuredClone(row) as unknown as ModelEvent;
}

/** Validate independent finite fault counters and send-only semantics. */
function faultState(value: unknown): Record<string, Fault> {
  const faults: Record<string, Fault> = Object.create(null);
  for (
    const [method, raw] of Object.entries(
      validate.object(value, "faults"),
    )
  ) {
    const fault = validate.object(raw, "fault");
    const kind = validate.faultKind(fault.kind);
    if (
      (kind === "busy" || kind === "dropAfterAccept") &&
      method !== "sendTransaction"
    ) throw new ERROR.INVALID_PARAMS("Invalid send-only fault");
    faults[method] = {
      kind,
      remaining: validate.integer(
        fault.remaining,
        "fault remaining",
        1,
        1_000_000,
      ),
    };
  }
  return faults;
}

/** Validate canonical queue identities; Rust checks proofs against account context before adoption. */
function pendingState(
  value: unknown,
  network: string,
  seen: Set<string>,
): RpcSnapshot["pending"] {
  const sources = new Set<string>();
  return validate.array(value, "pending").map((raw) => {
    const row = validate.object(raw, "pending transaction");
    const tx = parseSubmittedTransaction(row.envelope, network),
      derived = pendingTransaction(tx);
    if (
      BigInt(derived.bid) < 0n ||
      seen.has(derived.hash) || sources.has(derived.source) ||
      Object.keys(derived).some((key) =>
        row[key] !== derived[key as keyof typeof derived]
      )
    ) {
      throw new ERROR.INVALID_PARAMS(
        "Invalid or duplicate pending transaction",
      );
    }
    seen.add(derived.hash);
    sources.add(derived.source);
    if (creationTransaction(row.envelope, network)) {
      derived.classicAdmission = validate.base64(
        row.classicAdmission,
        "Classic admission context",
      );
    } else if (row.classicAdmission !== undefined) {
      throw new ERROR.INVALID_PARAMS(
        "Soroban pending entry contains Classic admission context",
      );
    }
    return derived;
  });
}

/** Validate ordered contiguous history, model receipts and real-host event encodings. */
function ledgerState(
  value: unknown,
  initial: number,
  initialTimestamp: string,
  options: Required<RpcOptions>,
  network: string,
  seen: Set<string>,
): ModelLedger[] {
  let previousSequence = -1,
    previousTime = BigInt(initialTimestamp),
    previousEvent = "";
  const latestSequences = new Map<string, string>();
  const ledgers = validate.array(value, "ledgers").map(
    (raw) => {
      const row = validate.object(raw, "ledger");
      const sequence = validate.integer(
        row.sequence,
        "ledger sequence",
        initial + 1,
        2_147_483_647,
      );
      const timestamp = decimal(
        row.timestamp,
        "ledger timestamp",
        8_640_000_000_000n,
      );
      if (
        (previousSequence !== -1 && sequence !== previousSequence + 1) ||
        BigInt(timestamp) <= previousTime
      ) throw new ERROR.INVALID_PARAMS("Nonmonotonic RPC history");
      previousSequence = sequence;
      previousTime = BigInt(timestamp);
      const checked = validate.array(row.transactions, "transactions").map((
        tx,
        index,
      ) => transaction(tx, sequence, timestamp, index + 1, network));
      const transactions = checked.map((item) => item.row);
      if (
        row.creationBatch === undefined && row.ledgerBatch === undefined &&
        transactions.length > options.maxTransactions
      ) {
        throw new ERROR.INVALID_PARAMS("History exceeds capacity");
      }
      for (const item of checked) {
        const tx = item.row;
        if (seen.has(tx.txHash)) {
          throw new ERROR.INVALID_PARAMS("Duplicate transaction hash");
        }
        seen.add(tx.txHash);
        advanceRetainedSequence(item, latestSequences);
      }
      const events = validate.array(row.events, "events").map((raw) => {
        const result = event(
          raw,
          sequence,
          timestamp,
          transactions,
          previousEvent,
        );
        previousEvent = result.id;
        return result;
      });
      validateEventIndex(events, checked);
      const ledger: ModelLedger = {
        sequence,
        timestamp,
        transactions,
        events,
        ...(row.accountCommit === undefined ? {} : {
          accountCommit: validate.integer(
            row.accountCommit,
            "batch account commit",
            1,
            Number.MAX_SAFE_INTEGER,
          ),
        }),
        ...(row.ledgerBatch === undefined ? {} : {
          ledgerBatch: validate.base64(
            row.ledgerBatch,
            "native mixed batch packet",
          ),
        }),
        ...(row.creationBatch === undefined ? {} : {
          creationBatch: validate.base64(
            row.creationBatch,
            "native batch packet",
          ),
        }),
      };
      validateCreationBatchLedger(ledger, network);
      validateLedgerBatchLedger(ledger, network);
      return ledger;
    },
  );
  return ledgers;
}

/** Derive the latest retained committed source sequences; the authoritative values live in Env. */
export function retainedSequences(
  snapshot: RpcSnapshot,
  network: string,
): Map<string, bigint> {
  const result = new Map<string, bigint>();
  for (const ledger of snapshot.ledgers) {
    if (ledger.ledgerBatch !== undefined) {
      for (
        const phase of ledgerBatchPhases(
          decodeLedgerBatch(unb64(ledger.ledgerBatch)),
        )
      ) observeAccounts(result, phase);
      continue;
    }
    // A native set collects every fee before its first body. Interleaving a
    // later payer's pre-operation sequence with earlier body effects would
    // incorrectly roll that payer's observed final sequence back.
    if (ledger.creationBatch !== undefined) {
      for (const row of ledger.transactions) {
        observeAccounts(result, feeChanges(row));
      }
    }
    for (const row of ledger.transactions) {
      const meta = xdr.TransactionMeta.fromXDR(
        row.resultMetaXdr,
        "base64",
      ) as Extract<xdr.TransactionMeta, { type: "v4" }>;
      if (creationTransaction(row.envelopeXdr, network) !== undefined) {
        if (ledger.creationBatch === undefined) {
          observeAccounts(result, feeChanges(row));
        }
        observeAccounts(result, [
          ...meta.value.txChangesBefore,
          ...meta.value.operations.flatMap((operation) => operation.changes),
          ...meta.value.txChangesAfter,
        ]);
      } else if (meta.value.sorobanMeta !== null) {
        // An apply-time Soroban rejection also has null metadata, but no
        // Classic fee phase and no committed source-sequence advancement.
        const tx = parseTransaction(row.envelopeXdr, network);
        result.set(
          pendingTransaction(tx).source,
          BigInt(transactionBody(tx).sequence),
        );
      }
    }
  }
  return result;
}

function feeChanges(row: ModelTransaction): xdr.LedgerEntryChange[] {
  const encoded = row.classicBatch?.feeChanges ?? row.classicReplay?.feeChanges;
  if (encoded === undefined) {
    throw new ERROR.INVALID_PARAMS("Missing native Classic fee phase");
  }
  return xdr.decodeArray(xdr.LedgerEntryChange, unb64(encoded));
}

function observeAccounts(
  result: Map<string, bigint>,
  changes: readonly xdr.LedgerEntryChange[],
): void {
  for (const change of changes) {
    if (
      change.type === "ledgerEntryRemoved" && change.value.type === "account"
    ) {
      result.delete(
        Address.fromScAddress(
          xdr.ScAddress.scAddressTypeAccount(change.value.value.accountId),
        ).toString(),
      );
      continue;
    }
    if (
      (change.type === "ledgerEntryCreated" ||
        change.type === "ledgerEntryUpdated") &&
      change.value.data.type === "account"
    ) {
      const account = change.value.data.value;
      result.set(
        Address.fromScAddress(
          xdr.ScAddress.scAddressTypeAccount(account.accountId),
        ).toString(),
        account.seqNum,
      );
    }
  }
}

/** The retained whole-ledger tail contains every source advancement within that tail. */
function advanceRetainedSequence(
  item: CheckedTransaction,
  latest: Map<string, string>,
): void {
  // Classic replay checks the actual native sequence phase, including V2
  // jumps and included failures that do not consume the envelope sequence.
  if (!item.applied || item.classic) return;
  const previous = latest.get(item.source);
  if (
    previous !== undefined &&
    !retainedSequenceMatches(BigInt(previous), item.transaction)
  ) {
    throw new ERROR.INVALID_PARAMS("Nonconsecutive retained source sequences");
  }
  latest.set(item.source, item.sequence);
}

/** Require the query index to be the exact projection of retained transaction event XDR. */
function validateEventIndex(
  events: ModelEvent[],
  transactions: CheckedTransaction[],
): void {
  const expected = transactions.flatMap((tx) =>
    tx.events.flatMap((events, op) => indexEvents(tx.row, events, op))
  );
  if (events.length !== expected.length) {
    throw new ERROR.INVALID_PARAMS(
      "Event index count disagrees with transaction events",
    );
  }
  for (const [index, row] of expected.entries()) {
    for (const [key, value] of Object.entries(row)) {
      if (
        JSON.stringify(events[index][key as keyof ModelEvent]) !==
          JSON.stringify(value)
      ) {
        throw new ERROR.INVALID_PARAMS(
          "Event index disagrees with transaction event XDR",
        );
      }
    }
  }
}

/** Check visible retention and the finite paused-ingestion backlog against history. */
function ingestionState(
  ledgers: ModelLedger[],
  ingested: number,
  initial: number,
  paused: boolean,
  options: Required<RpcOptions>,
): void {
  const head = ledgers.at(-1)?.sequence ?? initial;
  const oldest = Math.max(initial, ingested - options.retentionLedgers + 1);
  if (
    ingested > head || (!paused && ingested !== head) ||
    head - ingested > options.maxBacklogLedgers ||
    (ledgers.length && ledgers[0].sequence !== Math.max(initial + 1, oldest))
  ) {
    throw new ERROR.INVALID_PARAMS("Inconsistent ingestion/retention state");
  }
}

/** Validate RPC structure before native account-context proof and cross-world checks. */
export function validateSnapshot(
  value: unknown,
  options: Required<RpcOptions>,
  network: string,
): RpcSnapshot {
  try {
    const source = validate.object(value, "snapshot");
    validate.fields(source, [
      "schema",
      "fidelity",
      "env",
      "options",
      "pending",
      "ledgers",
      "faults",
      "ingested",
      "initial",
      "initialTimestamp",
      "paused",
    ], "snapshot");
    if (source.schema !== 4 || source.fidelity !== fidelity) {
      throw new ERROR.INVALID_PARAMS(
        "Incompatible RPC snapshot schema/fidelity",
      );
    }
    const normalized = validate.options(source.options as RpcOptions);
    if (JSON.stringify(normalized) !== JSON.stringify(options)) {
      throw new ERROR.INVALID_PARAMS("Incompatible RPC snapshot options");
    }
    const env = validate.object(source.env, "Env snapshot");
    if (!(env.bytes instanceof Uint8Array)) {
      throw new ERROR.INVALID_PARAMS("Env snapshot bytes are missing");
    }
    const initial = validate.integer(
      source.initial,
      "initial",
      0,
      2_147_483_647,
    );
    const ingested = validate.integer(
      source.ingested,
      "ingested",
      initial,
      2_147_483_647,
    );
    const initialTimestamp = decimal(
      source.initialTimestamp,
      "initial timestamp",
      8_640_000_000_000n,
    );
    if (typeof source.paused !== "boolean") {
      throw new ERROR.INVALID_PARAMS("paused must be boolean");
    }
    const faults = faultState(source.faults);
    const seen = new Set<string>();
    const pending = pendingState(source.pending, network, seen);
    const ledgers = ledgerState(
      source.ledgers,
      initial,
      initialTimestamp,
      options,
      network,
      seen,
    );
    ingestionState(ledgers, ingested, initial, source.paused, options);
    return {
      schema: 4,
      fidelity,
      env: { bytes: env.bytes.slice() },
      options: normalized,
      pending,
      ledgers,
      faults,
      ingested,
      initial,
      initialTimestamp,
      paused: source.paused,
    };
  } catch (cause) {
    throw new ERROR.INVALID_SNAPSHOT(
      "Invalid or incompatible RPC snapshot",
      cause,
    );
  }
}

/** Encode a checked snapshot without lossy integer conversion. */
export function exportSnapshot(snapshot: RpcSnapshot): Uint8Array {
  const payload = { ...snapshot, env: b64(snapshot.env.bytes) };
  const encoded = JSON.stringify(payload);
  return new TextEncoder().encode(
    JSON.stringify({
      digest: hex(sha(new TextEncoder().encode(encoded))),
      payload,
    }),
  );
}

/** Decode and checksum the external container before asking Env to validate its bytes. */
export function decodeSnapshot(
  bytes: Uint8Array,
): { payload: Record<string, unknown>; envBytes: Uint8Array } {
  try {
    if (!(bytes instanceof Uint8Array)) {
      throw new ERROR.INVALID_PARAMS("Snapshot must be bytes");
    }
    const raw = validate.object(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
      "snapshot container",
    );
    const payload = validate.object(raw.payload, "snapshot payload");
    if (
      hex(sha(new TextEncoder().encode(JSON.stringify(payload)))) !== raw.digest
    ) throw new ERROR.INVALID_PARAMS("RPC snapshot checksum mismatch");
    return {
      payload,
      envBytes: unb64(validate.base64(payload.env, "Env snapshot")),
    };
  } catch (cause) {
    throw new ERROR.INVALID_SNAPSHOT("Invalid exported RPC snapshot", cause);
  }
}

/** Attach validated Env bytes to a decoded RPC payload for structural validation. */
export function withEnv(
  payload: Record<string, unknown>,
  env: Snapshot,
): Record<string, unknown> {
  return { ...payload, env };
}
