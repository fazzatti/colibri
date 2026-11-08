import { assertEquals, assertNotEquals, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Address, xdr } from "stellar-sdk";
import * as ERROR from "@/env/rpc/error.ts";
import {
  cursorLedger,
  eventCursor,
  queryEvents,
  queryTransactions,
  transactionCursor,
} from "@/env/rpc/query.ts";
import type {
  ModelEvent,
  ModelLedger,
  RetentionRange,
} from "@/env/rpc/types.ts";
import * as validate from "@/env/rpc/validation.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const contract = Address.contract(new Uint8Array(32).fill(7)).toString();
const other = Address.contract(new Uint8Array(32).fill(8)).toString();
const topic = xdr.ScVal.scvSymbol("put").toXDR("base64");
const range: RetentionRange = {
  oldestLedger: 100,
  latestLedger: 102,
  oldestLedgerCloseTime: 10,
  latestLedgerCloseTime: 20,
};
const event = (
  ledger: number,
  index: number,
  type: "contract" | "system",
  topics: string[] = [topic],
): ModelEvent => ({
  id: eventCursor(ledger, 1, 0, index),
  type,
  ledger,
  ledgerClosedAt: "1970-01-01T00:00:20.000Z",
  contractId: contract,
  transactionIndex: 1,
  operationIndex: 0,
  inSuccessfulContractCall: true,
  topic: topics,
  value: topic,
  txHash: "a".repeat(64),
});
const ledgers: ModelLedger[] = [
  {
    sequence: 101,
    timestamp: "15",
    transactions: [],
    events: [
      event(101, 0, "contract"),
      event(101, 1, "system", [topic, topic]),
    ],
  },
  {
    sequence: 102,
    timestamp: "20",
    transactions: [],
    events: [event(102, 0, "contract")],
  },
];

describe("RPC event and transaction query boundaries", () => {
  it("uses ordered bounded cursors, exclusive pages and an empty-page watermark", () => {
    assertEquals(cursorLedger(eventCursor(102)), 102);
    assertEquals(cursorLedger(eventCursor(2_147_483_647)), 2_147_483_647);
    const first = queryEvents(ledgers, range, {
      startLedger: 100,
      pagination: { limit: 1 },
    });
    assertEquals(first.events.length, 1);
    const next = queryEvents(ledgers, range, {
      pagination: { cursor: first.cursor, limit: 2 },
    });
    assertEquals(next.events.length, 2);
    assertNotEquals(next.events[0].id, first.events[0].id);
    const empty = queryEvents(ledgers, range, {
      pagination: { cursor: next.cursor },
    });
    assertEquals(empty.events, []);
    assertEquals(empty.cursor, eventCursor(102));
    first.events[0].value = "mutated";
    assertEquals(ledgers[0].events[0].value, topic);
    assertEquals(
      queryTransactions(ledgers, range, { startLedger: 100 }).cursor,
      transactionCursor(102),
    );
    assertEquals(
      queryTransactions(ledgers, range, {
        pagination: { cursor: transactionCursor(101) },
      }).transactions,
      [],
    );
  });

  it("matches OR filters and exact, single and trailing topic wildcards", () => {
    for (const pattern of [[topic], ["*"], ["**"], [topic, "**"]]) {
      const result = queryEvents(ledgers, range, {
        startLedger: 100,
        filters: [{ topics: [pattern] }],
      });
      assertEquals(result.events.length, pattern.includes("**") ? 3 : 2);
    }
    assertEquals(
      queryEvents(ledgers, range, {
        startLedger: 100,
        filters: [{ type: "system", contractIds: [contract] }],
      }).events.length,
      1,
    );
    assertEquals(
      queryEvents(ledgers, range, {
        startLedger: 100,
        endLedger: 102,
        filters: [{ contractIds: [other] }, { type: "system" }],
      }).events.length,
      1,
    );
    assertEquals(
      queryEvents(ledgers, range, {
        startLedger: 100,
        filters: [{ topics: [["*", "*", "**"]] }],
      }).events.length,
      1,
    );
    assertEquals(
      queryEvents(ledgers, range, {
        startLedger: 100,
        filters: [{ topics: [[topic, topic, topic, topic, "**"]] }],
      }).events.length,
      0,
    );
  });

  it("rejects malformed cursor components, ranges, limits, filters and raw XDR", () => {
    const bad: Record<string, unknown>[] = [
      {},
      { startLedger: 99 },
      { startLedger: 103 },
      { startLedger: 100, endLedger: 100 },
      { startLedger: 100, pagination: { cursor: eventCursor(100) } },
      { pagination: { cursor: eventCursor(100) }, endLedger: 102 },
      { pagination: { cursor: "bad" } },
      { pagination: { cursor: "9999999999999999999-0000000000" } },
      { pagination: { cursor: "0000000000000000000-9999999999" } },
      ...[0, -1, 10_001, 0.1, "1"].map((limit) => ({
        startLedger: 100,
        pagination: { limit },
      })),
      ...[
        null,
        {},
        [null],
        Array(6).fill({}),
        [{ type: "diagnostic" }],
        [{ contractIds: {} }],
        [{ contractIds: Array(6).fill(contract) }],
        [{ topics: "bad" }],
        [{ topics: Array(6).fill(["*"]) }],
        [{ topics: [null] }],
        [{ topics: [[]] }],
        [{ topics: [Array(6).fill("*")] }],
        [{ topics: [["**", "*"]] }],
        [{ topics: [[topic, topic, topic, topic, topic]] }],
        [{ topics: [["not-xdr"]] }],
        [{ contractIds: ["bad"] }],
        [{
          contractIds: [
            Address.fromString(
              "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
            ).toString(),
          ],
        }],
        [{ extra: 1 }],
      ].map((filters) => ({ startLedger: 100, filters })),
      { startLedger: 100, extra: 1 },
      { startLedger: 100, pagination: { extra: 1 } },
    ];
    for (const params of bad) {
      assertThrows(
        () => queryEvents(ledgers, range, params),
        ERROR.INVALID_PARAMS,
      );
    }
    assertThrows(
      () =>
        queryTransactions(ledgers, range, { pagination: { cursor: "bad" } }),
      ERROR.INVALID_PARAMS,
    );
    for (
      const args of [[-1], [0, -1], [0, 0, 4096], [0, 0, 0, 4_294_967_296]]
    ) {
      assertThrows(
        () => eventCursor(args[0], args[1], args[2], args[3]),
        ERROR.INVALID_PARAMS,
      );
    }
  });
});

describe("RPC JSON validation", () => {
  it("copies requests, validates scalar types and rejects unknown configuration", () => {
    const input = {
      method: "getNetwork",
      id: "1",
      params: { keys: ["original"] },
    };
    const checked = validate.request(input);
    input.params.keys[0] = "changed";
    assertEquals(checked.params?.keys, ["original"]);
    assertEquals(validate.request({ method: "getHealth", id: null }).id, null);
    assertEquals(validate.request({ method: "getHealth", id: 4 }).id, 4);
    assertEquals(validate.request({ method: "getHealth" }).id, undefined);
    assertEquals(validate.options({}), {
      maxTransactions: 100,
      retentionLedgers: 16,
      maxBacklogLedgers: 1024,
      autoClose: false,
    });
    assertEquals(
      validate.options({ autoClose: true, retentionLedgers: 1 }).autoClose,
      true,
    );
    for (
      const invalid of [
        null,
        [],
        4,
        { method: 4 },
        { method: "getHealth", jsonrpc: "1.0" },
        { method: "getHealth", id: {} },
        { method: "getHealth", params: [] },
        { method: "getHealth", extra: 1 },
      ]
    ) assertThrows(() => validate.request(invalid), ERROR.INVALID_REQUEST);
    for (
      const invalid of [
        null,
        { extra: true },
        { autoClose: "yes" },
        {
          maxTransactions: 0,
        },
        { retentionLedgers: 0 },
        { maxBacklogLedgers: 0 },
        { maxBacklogLedgers: 1_000_001 },
      ]
    ) {
      assertThrows(
        () => validate.options(invalid as never),
        ERROR.INVALID_CONFIGURATION,
      );
    }
    for (const invalid of [null, 5, "", "AAAA=", "AAAA===="]) {
      assertThrows(
        () => validate.base64(invalid, "value"),
        ERROR.INVALID_PARAMS,
      );
    }
    assertEquals(validate.faultKind("transport"), "transport");
    assertEquals(validate.faultKind("rpc"), "rpc");
    assertEquals(validate.faultKind("busy"), "busy");
    assertEquals(validate.faultKind("dropAfterAccept"), "dropAfterAccept");
    assertThrows(
      () => validate.faultKind("unknown"),
      ERROR.INVALID_CONFIGURATION,
    );
    assertThrows(
      () => validate.topic("AAAADwAAAANwdXR="),
      ERROR.INVALID_PARAMS,
    );
    const canonical = xdr.ScVal.scvBool(true).toXDR("base64");
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const at = canonical.length - 2;
    const noncanonical = canonical.slice(0, at) +
      alphabet[alphabet.indexOf(canonical[at]) | 1] + canonical.slice(at + 1);
    assertThrows(() => validate.topic(noncanonical), ERROR.INVALID_PARAMS);
    const getter = Object.defineProperty({}, "autoClose", {
      get: () => {
        throw "non-Error getter failure";
      },
      enumerable: true,
    });
    assertThrows(
      () => validate.options(getter),
      ERROR.INVALID_CONFIGURATION,
      "non-Error",
    );
  });
});
