import { assertEquals, assertThrows } from "@std/assert";
import { Keypair, rpc, xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  batchFixture,
  batchNetwork,
} from "@/env/accounts/batch-fixtures.test.ts";
import { decodeLedgerBatch } from "@/env/ledger/receipt.ts";
import { pack, unpack } from "@/env/engine/wire.ts";
import {
  ledgerBatchLedger,
  ledgerBatchPhases,
  validateLedgerBatchLedger,
} from "@/env/rpc/ledger-batch.ts";
import { transactionWire } from "@/env/rpc/receipt-wire.ts";
import * as ERROR from "@/env/rpc/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
/** Controlled wire packet, not a native planning or execution witness. */
function packetFixture() {
  const f = batchFixture();
  const witness = unpack(f.packet.blobs[2]);
  witness.meta.ledgerBatch = { kind: "native-ledger-batch-v1", envelopes: [0] };
  f.packet.blobs[2] = pack(witness.meta, witness.blobs);
  Object.assign(f.packet.meta, {
    kind: "native-ledger-batch",
    contractAuth: "enforce",
    feePoolDelta: "100",
    selection: {
      classic: [0],
      soroban: [],
      deferred: [],
      rejected: [],
      classicBaseFee: "100",
      sorobanBaseFee: "100",
      classicOperations: 1,
      classicBytes: 100,
      sorobanResources: Array(7).fill("0"),
    },
  });
  Object.assign(f.row, {
    market: "classic",
    transactionIndex: 0,
    bid: "100",
    resourceAllowance: "0",
    refunded: "0",
  });
  const batch = decodeLedgerBatch(pack(f.packet.meta, f.packet.blobs));
  return batch;
}

function fixture() {
  return ledgerBatchLedger(packetFixture(), batchNetwork);
}

describe("mixed RPC packet projection", () => {
  it("preserves canonical metadata on the wire and strips private row identity", () => {
    const ledger = fixture();
    validateLedgerBatchLedger(ledger, batchNetwork);
    const row = ledger.transactions[0], wire = transactionWire(row);
    assertEquals(wire.resultMetaXdr, row.resultMetaXdr);
    assertEquals(wire.resultXdr, row.resultXdr);
    assertEquals(Object.hasOwn(wire, "ledgerBatch"), false);
    assertEquals(Object.hasOwn(wire, "envelopeAuth"), false);
    assertEquals(row.ledgerBatch, { inputIndex: 0 });
  });

  it("rejects missing, conflicting and substituted whole-ledger projections", () => {
    for (const field of ["missing", "family", "clock", "time", "count"]) {
      const ledger = fixture();
      if (field === "missing") delete ledger.ledgerBatch;
      if (field === "family") ledger.creationBatch = ledger.ledgerBatch;
      if (field === "clock") ledger.sequence++;
      if (field === "time") ledger.timestamp = "101";
      if (field === "count") ledger.transactions = [];
      assertThrows(
        () => validateLedgerBatchLedger(ledger, batchNetwork),
        ERROR.INVALID_PARAMS,
      );
    }
    validateLedgerBatchLedger({
      sequence: 1,
      timestamp: "1",
      transactions: [],
      events: [],
    }, batchNetwork);
  });

  it("rejects original-envelope, index, result, metadata, event and legacy-proof substitutions", () => {
    for (
      const field of [
        "input",
        "absent",
        "extra",
        "envelope",
        "result",
        "meta",
        "events",
        "diagnostic",
        "legacy",
        "legacy-batch",
        "contract-events",
        "authorization",
        "cleanup",
        "binding",
      ]
    ) {
      const ledger = fixture(), row = ledger.transactions[0];
      if (field === "input") row.ledgerBatch!.inputIndex++;
      if (field === "absent") delete row.ledgerBatch;
      if (field === "extra") Object.assign(row.ledgerBatch!, { fee: "100" });
      if (field === "envelope") row.envelopeXdr = "AAAA";
      if (field === "result") row.resultXdr = "AAAA";
      if (field === "meta") row.resultMetaXdr = "AAAA";
      if (field === "events") row.events!.transactionEventsXdr!.push("AAAA");
      if (field === "diagnostic") row.diagnosticEventsXdr!.push("AAAA");
      if (field === "legacy") {
        row.classicReplay = { witness: "AAAA", feeChanges: "AAAA" };
      }
      if (field === "legacy-batch") {
        row.classicBatch = { inputIndex: 0, feeChanges: "AAAA" };
      }
      if (field === "contract-events") {
        row.events!.contractEventsXdr!.push(["AAAA"]);
      }
      if (field === "authorization") {
        row.operationAuthorization = { version: 1, prestate: null };
      }
      if (field === "cleanup") row.signerCleanup = 1;
      if (field === "binding") row.accountCommit = 1;
      assertThrows(
        () => validateLedgerBatchLedger(ledger, batchNetwork),
        ERROR.INVALID_PARAMS,
      );
    }
  });
  it("projects an included failure without changing its exact result or fee evidence", () => {
    const batch = packetFixture();
    batch.rows[0].success = false;
    batch.rows[0].transactionResult = new xdr.TransactionResult({
      feeCharged: 100n,
      result: xdr.TransactionResultResult.txFailed([]),
      ext: xdr.TransactionResultExt.v0(),
    });
    // Controlled projection boundary only; native application is independently
    // covered by the original Core comparisons.
    const ledger = ledgerBatchLedger(batch, batchNetwork);
    assertEquals(
      ledger.transactions[0].status,
      rpc.Api.GetTransactionStatus.FAILED,
    );
    assertEquals(
      ledger.transactions[0].resultXdr,
      batch.rows[0].transactionResult.toXDR("base64"),
    );
  });

  it("orders all fees before Classic effects and all Soroban refunds after bodies", () => {
    const batch = packetFixture();
    const phase = (n: number) => [
      xdr.LedgerEntryChange.ledgerEntryRemoved(
        xdr.LedgerKey.account(
          new xdr.LedgerKeyAccount({
            accountId: Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n))
              .xdrPublicKey(),
          }),
        ),
      ),
    ];
    const meta = (before: number, body: number, after: number) =>
      xdr.TransactionMeta.v4(
        new xdr.TransactionMetaV4({
          ext: xdr.ExtensionPoint.v0(),
          txChangesBefore: phase(before),
          txChangesAfter: phase(after),
          operations: [
            new xdr.OperationMetaV2({
              ext: xdr.ExtensionPoint.v0(),
              changes: phase(body),
              events: [],
            }),
          ],
          sorobanMeta: null,
          events: [],
          diagnosticEvents: [],
        }),
      );
    const classic = batch.rows[0];
    classic.feeChanges = phase(1);
    classic.transactionMeta = meta(2, 3, 4);
    batch.rows.push({
      ...classic,
      market: "soroban",
      feeChanges: phase(5),
      transactionMeta: meta(6, 7, 9),
      postFeeChanges: phase(8),
    });
    assertEquals(
      ledgerBatchPhases(batch).map((changes) =>
        changes.map((change) => change.toXDR("base64"))
      ),
      [1, 5, 2, 3, 4, 6, 7, 8].map((n) =>
        phase(n).map((change) => change.toXDR("base64"))
      ),
    );
  });
});
