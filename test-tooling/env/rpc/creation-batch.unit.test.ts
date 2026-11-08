import { assertEquals, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { rpc } from "stellar-sdk";
import {
  batchFixture,
  batchNetwork,
} from "@/env/accounts/batch-fixtures.test.ts";
import { decodeCreationBatch } from "@/env/accounts/batches.ts";
import { creationEventGroups } from "@/env/accounts/snapshot.ts";
import {
  creationBatchLedger,
  validateCreationBatchLedger,
} from "@/env/rpc/creation-batch.ts";
import { pack } from "@/env/engine/wire.ts";
import * as ERROR from "@/env/rpc/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
function fixture() {
  const f = batchFixture();
  const batch = decodeCreationBatch(pack(f.packet.meta, f.packet.blobs));
  return { batch, ledger: creationBatchLedger(batch, batchNetwork) };
}

describe("retained native batch ledger projection boundary", () => {
  it("roundtrips a projected row and rejects an unproved or unincluded row", () => {
    const { ledger, batch } = fixture();
    assertEquals(validateCreationBatchLedger(ledger, batchNetwork), undefined);
    assertEquals(
      creationEventGroups(
        ledger.transactions[0] as unknown as Record<string, unknown>,
      ),
      [],
    );
    const unproved = structuredClone(ledger);
    delete unproved.creationBatch;
    assertThrows(
      () => validateCreationBatchLedger(unproved, batchNetwork),
      ERROR.INVALID_PARAMS,
      "no ledger proof",
    );
    batch.rows[0].receipt.phase = "rejected";
    const error = assertThrows(
      () => creationBatchLedger(batch, batchNetwork),
      ERROR.INTERNAL_FAILURE,
      "RPC model operation failed",
    );
    assertEquals(error.code, ERROR.Code.INTERNAL_FAILURE);
    assertEquals(error.rpcCode, -32603);
    assertEquals(
      error.cause,
      "Selected native batch row lacks inclusion metadata",
    );
    assertEquals(error.meta.cause, error.cause);
  });

  it("rejects clock and row-count substitutions before accepting a shared packet", () => {
    for (const change of ["sequence", "timestamp", "count"]) {
      const { ledger } = fixture();
      if (change === "sequence") ledger.sequence++;
      if (change === "timestamp") ledger.timestamp = "101";
      if (change === "count") ledger.transactions = [];
      assertThrows(
        () => validateCreationBatchLedger(ledger, batchNetwork),
        ERROR.INVALID_PARAMS,
        "disagrees with retained ledger",
      );
    }
  });

  it("rejects row/index/fee substitutions and ambiguous per-row replay evidence", () => {
    for (const change of ["status", "index", "fee", "missing", "ambiguous"]) {
      const { ledger } = fixture(), row = ledger.transactions[0];
      if (change === "status") row.status = rpc.Api.GetTransactionStatus.FAILED;
      if (change === "index") row.classicBatch!.inputIndex = 1;
      if (change === "fee") row.classicBatch!.feeChanges = "AQ==";
      if (change === "missing") delete row.classicBatch;
      if (change === "ambiguous") {
        row.classicReplay = { witness: "AQ==", feeChanges: "AAAAAA==" };
      }
      assertThrows(
        () => validateCreationBatchLedger(ledger, batchNetwork),
        ERROR.INVALID_PARAMS,
        "disagrees with its native batch result",
      );
      if (change === "ambiguous") {
        assertThrows(
          () => creationEventGroups(row as unknown as Record<string, unknown>),
          ERROR.INVALID_PARAMS,
          "Ambiguous Classic replay evidence",
        );
      }
    }
  });
});
