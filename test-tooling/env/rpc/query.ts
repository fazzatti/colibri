import { transactionWire } from "@/env/rpc/receipt-wire.ts";
import type { rpc } from "stellar-sdk";
import * as ERROR from "@/env/rpc/error.ts";
import * as validate from "@/env/rpc/validation.ts";
import type {
  ModelEvent,
  ModelLedger,
  RetentionRange,
} from "@/env/rpc/types.ts";

/** Encode a deterministic event paging token compatible with SDK cursors. */
export function eventCursor(
  ledger: number,
  tx = 1_048_575,
  op = 4095,
  event = 4_294_967_295,
): string {
  validate.integer(ledger, "ledger", 0, 2_147_483_647);
  validate.integer(tx, "transaction index", 0, 1_048_575);
  validate.integer(op, "operation index", 0, 4095);
  validate.integer(event, "event index", 0, 4_294_967_295);
  return ((BigInt(ledger) << 32n) | (BigInt(tx) << 12n) | BigInt(op)).toString()
    .padStart(19, "0") + "-" + String(event).padStart(10, "0");
}

/** Parse the ledger component of a checked event cursor. */
export function cursorLedger(cursor: string): number {
  if (!/^\d{19}-\d{10}$/.test(cursor)) {
    throw new ERROR.INVALID_PARAMS("Invalid cursor");
  }
  const [order, event] = cursor.split("-");
  const n = BigInt(order);
  if (n > 0x7fffffffffffffffn || BigInt(event) > 0xffffffffn) {
    throw new ERROR.INVALID_PARAMS(
      "Cursor component exceeds its protocol range",
    );
  }
  return Number(n >> 32n);
}

/** Transaction-list cursors use the ledger/transaction portion of an event id. */
export function transactionCursor(ledger: number, tx = 1_048_575): string {
  return eventCursor(ledger, tx, 0, 0).split("-")[0];
}

interface QueryBounds {
  start: number;
  end: number;
  limit: number;
  cursor?: string;
}
function bounds(
  p: Record<string, unknown>,
  range: RetentionRange,
  events: boolean,
): QueryBounds {
  const page = p.pagination === undefined
    ? {}
    : validate.object(p.pagination, "pagination");
  validate.fields(page, ["cursor", "limit"], "pagination");
  const limit = validate.integer(page.limit ?? 100, "limit", 1, 10_000);
  let cursor: string | undefined;
  let start: number;
  if (page.cursor !== undefined) {
    cursor = validate.string(page.cursor, "cursor");
    if (p.startLedger !== undefined || p.endLedger !== undefined) {
      throw new ERROR.INVALID_PARAMS(
        "Cursor cannot be combined with ledger bounds",
      );
    }
    if (!events && !/^\d{19}$/.test(cursor)) {
      throw new ERROR.INVALID_PARAMS("Invalid transaction cursor");
    }
    start = cursorLedger(events ? cursor : `${cursor}-0000000000`);
  } else {
    start = validate.integer(p.startLedger, "startLedger", 0, 2_147_483_647);
  }
  if (start < range.oldestLedger || start > range.latestLedger) {
    throw new ERROR.INVALID_PARAMS("Start ledger outside retained range");
  }
  const requestedEnd = p.endLedger === undefined
    ? range.latestLedger + 1
    : validate.integer(p.endLedger, "endLedger", 1, 2_147_483_648);
  const end = Math.min(requestedEnd, range.latestLedger + 1, start + 10_000);
  if (end <= start) throw new ERROR.INVALID_PARAMS("Invalid ledger range");
  return { start, end, limit, cursor };
}

interface Filter {
  type?: "contract" | "system";
  contractIds: string[];
  topics: string[][];
}
function filters(value: unknown): Filter[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 5) {
    throw new ERROR.INVALID_PARAMS("Invalid event filters");
  }
  return value.map((raw) => {
    const f = validate.object(raw, "filter");
    validate.fields(f, ["type", "contractIds", "topics"], "filter");
    if (f.type !== undefined && f.type !== "contract" && f.type !== "system") {
      throw new ERROR.INVALID_PARAMS("Invalid event type");
    }
    const contracts = f.contractIds ?? [], patterns = f.topics ?? [];
    if (
      !Array.isArray(contracts) || contracts.length > 5 ||
      !Array.isArray(patterns) || patterns.length > 5
    ) {
      throw new ERROR.INVALID_PARAMS("Too many or invalid filter alternatives");
    }
    return {
      type: f.type,
      contractIds: contracts.map(validate.contractAddress),
      topics: patterns.map(topicPattern),
    };
  });
}

/** Validate one exact/wildcard topic pattern. */
function topicPattern(rawPattern: unknown): string[] {
  if (
    !Array.isArray(rawPattern) || rawPattern.length < 1 ||
    rawPattern.length > 5
  ) {
    throw new ERROR.INVALID_PARAMS("Invalid topic pattern length");
  }
  const pattern = rawPattern.map(validate.topic);
  if (
    (pattern.length === 5 && pattern[4] !== "**") ||
    pattern.slice(0, -1).includes("**")
  ) {
    throw new ERROR.INVALID_PARAMS("A ** topic wildcard must be last");
  }
  return pattern;
}

function matches(event: ModelEvent, f: Filter): boolean {
  return (!f.type || f.type === event.type) &&
    (!f.contractIds.length || f.contractIds.includes(event.contractId)) &&
    (!f.topics.length || f.topics.some((pattern) => {
      const rest = pattern.at(-1) === "**";
      return (rest
        ? event.topic.length >= pattern.length - 1
        : event.topic.length === pattern.length) &&
        pattern.every((part, index) =>
          part === "**" || part === "*" || part === event.topic[index]
        );
    }));
}

/** Query retained real-host events with exclusive cursor semantics and empty watermarks. */
export function queryEvents(
  ledgers: readonly ModelLedger[],
  range: RetentionRange,
  params: Record<string, unknown>,
): rpc.Api.RawGetEventsResponse {
  validate.fields(params, [
    "startLedger",
    "endLedger",
    "pagination",
    "filters",
    "xdrFormat",
  ], "getEvents");
  const b = bounds(params, range, true),
    selectedFilters = filters(params.filters);
  const events = ledgers.filter((ledger) =>
    ledger.sequence >= b.start && ledger.sequence < b.end &&
    ledger.sequence <= range.latestLedger
  )
    .flatMap((ledger) => ledger.events).filter((event) =>
      (!b.cursor || event.id > b.cursor) &&
      (!selectedFilters.length ||
        selectedFilters.some((f) => matches(event, f)))
    )
    .sort((a, b) => a.id.localeCompare(b.id)).slice(0, b.limit);
  return {
    ...range,
    latestLedgerCloseTime: String(range.latestLedgerCloseTime),
    oldestLedgerCloseTime: String(range.oldestLedgerCloseTime),
    events: structuredClone(events),
    cursor: events.length === b.limit
      ? events[events.length - 1].id
      : eventCursor(b.end - 1),
  };
}

/** Query retained model transaction receipts; metadata remains explicitly noncanonical. */
export function queryTransactions(
  ledgers: readonly ModelLedger[],
  range: RetentionRange,
  params: Record<string, unknown>,
): rpc.Api.RawGetTransactionsResponse {
  validate.fields(
    params,
    ["startLedger", "pagination", "xdrFormat"],
    "getTransactions",
  );
  const b = bounds(params, range, false);
  const transactions = ledgers.filter((ledger) =>
    ledger.sequence >= b.start && ledger.sequence < b.end &&
    ledger.sequence <= range.latestLedger
  )
    .flatMap((ledger) => ledger.transactions).filter((tx) =>
      !b.cursor || transactionCursor(tx.ledger, tx.applicationOrder) > b.cursor
    )
    .slice(0, b.limit);
  const last = transactions.at(-1);
  return {
    transactions: transactions.map(transactionWire),
    latestLedger: range.latestLedger,
    oldestLedger: range.oldestLedger,
    latestLedgerCloseTimestamp: range.latestLedgerCloseTime,
    oldestLedgerCloseTimestamp: range.oldestLedgerCloseTime,
    cursor: transactions.length === b.limit && last
      ? transactionCursor(last.ledger, last.applicationOrder)
      : transactionCursor(b.end - 1),
  };
}
