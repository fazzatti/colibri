import { TransactionBuilder } from "stellar-sdk";
import { b64, unb64 } from "@/env/engine/codec.ts";
import {
  type CreationBatchReceipt,
  decodeCreationBatch,
} from "@/env/accounts/batches.ts";
import { creationReceipt } from "@/env/rpc/receipt.ts";
import { pendingTransaction } from "@/env/rpc/transaction.ts";
import * as ERROR from "@/env/rpc/error.ts";
import type { ModelLedger } from "@/env/rpc/types.ts";

/** Project the original native input and exact receipt in native application order. @internal */
export function creationBatchLedger(
  batch: CreationBatchReceipt,
  network: string,
): ModelLedger {
  const ledger: ModelLedger = {
    sequence: batch.sequence,
    timestamp: String(batch.timestamp),
    transactions: [],
    events: [],
    creationBatch: b64(batch.packetBytes),
  };
  for (const row of batch.rows) {
    if (row.receipt.phase !== "applied") {
      throw new ERROR.INTERNAL_FAILURE(
        "Selected native batch row lacks inclusion metadata",
      );
    }
    const original = batch.envelopes[row.inputIndex];
    const item = pendingTransaction(
      TransactionBuilder.fromXDR(b64(original.toXDR()), network),
    );
    const projected = creationReceipt(
      item,
      batch.sequence,
      batch.timestamp,
      ledger.transactions.length + 1,
      row.receipt,
      row.inputIndex,
    );
    ledger.transactions.push(projected.transaction);
    ledger.events.push(...projected.events);
  }
  return ledger;
}

/** Bind every retained RPC row to the shared packet; native replay is checked separately. @internal */
export function validateCreationBatchLedger(
  ledger: ModelLedger,
  network: string,
): void {
  if (ledger.creationBatch === undefined) {
    if (ledger.transactions.some((row) => row.classicBatch !== undefined)) {
      throw new ERROR.INVALID_PARAMS("Classic batch row has no ledger proof");
    }
    return;
  }
  const expected = creationBatchLedger(
    decodeCreationBatch(unb64(ledger.creationBatch)),
    network,
  );
  if (
    expected.sequence !== ledger.sequence ||
    expected.timestamp !== ledger.timestamp ||
    expected.transactions.length !== ledger.transactions.length
  ) {
    throw new ERROR.INVALID_PARAMS(
      "Native batch disagrees with retained ledger",
    );
  }
  const scalarFields = [
    "status",
    "txHash",
    "ledger",
    "createdAt",
    "applicationOrder",
    "feeBump",
    "envelopeXdr",
    "resultXdr",
    "resultMetaXdr",
    "envelopeAuth",
  ] as const;
  for (let index = 0; index < expected.transactions.length; index++) {
    const actual = ledger.transactions[index],
      row = expected.transactions[index];
    if (
      actual.classicReplay !== undefined || !actual.classicBatch ||
      !row.classicBatch ||
      actual.classicBatch.inputIndex !== row.classicBatch.inputIndex ||
      actual.classicBatch.feeChanges !== row.classicBatch.feeChanges ||
      scalarFields.some((field) => actual[field] !== row[field])
    ) {
      throw new ERROR.INVALID_PARAMS(
        "RPC row disagrees with its native batch result",
      );
    }
  }
}
