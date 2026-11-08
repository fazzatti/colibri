import { rpc, TransactionBuilder, type xdr } from "stellar-sdk";
import { b64, unb64 } from "@/env/engine/codec.ts";
import { unpack } from "@/env/engine/wire.ts";
import { blob } from "@/env/engine/response.ts";
import { decodeLedgerBatch } from "@/env/ledger/receipt.ts";
import type { LedgerBatchReceipt } from "@/env/ledger/types.ts";
import { nativeAccounts } from "@/env/world/account-history.ts";
import { indexEvents } from "@/env/rpc/receipt.ts";
import { pendingTransaction } from "@/env/rpc/transaction.ts";
import type { ModelLedger, ModelTransaction } from "@/env/rpc/types.ts";
import * as ERROR from "@/env/rpc/error.ts";

/** Preserve native application order, exact results and full V4 metadata. @internal */
export function ledgerBatchLedger(
  batch: LedgerBatchReceipt,
  network: string,
): ModelLedger {
  const transactions: ModelTransaction[] = batch.rows.map((row) => {
    const original = batch.envelopes[row.inputIndex];
    const item = pendingTransaction(
      TransactionBuilder.fromXDR(b64(original.toXDR()), network),
    );
    const meta = row.transactionMeta.value;
    return {
      status: row.success
        ? rpc.Api.GetTransactionStatus.SUCCESS
        : rpc.Api.GetTransactionStatus.FAILED,
      txHash: item.hash,
      ledger: batch.sequence,
      createdAt: Number(batch.timestamp),
      applicationOrder: row.transactionIndex + 1,
      feeBump: original.type === "envelopeTypeTxFeeBump",
      envelopeXdr: item.envelope,
      resultXdr: b64(row.transactionResult.toXDR()),
      resultMetaXdr: b64(row.transactionMeta.toXDR()),
      ledgerBatch: { inputIndex: row.inputIndex },
      envelopeAuth: batch.envelopeAuth,
      diagnosticEventsXdr: meta.diagnosticEvents.map((event) =>
        b64(event.toXDR())
      ),
      events: {
        contractEventsXdr: meta.operations.map((op) =>
          op.events.map((event) => b64(event.toXDR()))
        ),
        transactionEventsXdr: meta.events.map((event) => b64(event.toXDR())),
      },
    };
  });
  return {
    sequence: batch.sequence,
    timestamp: String(batch.timestamp),
    ledgerBatch: b64(batch.packetBytes),
    transactions,
    events: batch.rows.flatMap((row, index) =>
      row.transactionMeta.value.operations.flatMap((op, n) =>
        indexEvents(transactions[index], op.events, n)
      )
    ),
  };
}

/** Check every transport projection before native replay and account-chain validation. @internal */
export function validateLedgerBatchLedger(
  ledger: ModelLedger,
  network: string,
): void {
  if (ledger.ledgerBatch === undefined) {
    if (ledger.transactions.some((row) => row.ledgerBatch !== undefined)) {
      throw new ERROR.INVALID_PARAMS(
        "Mixed batch row has no whole-ledger proof",
      );
    }
    return;
  }
  if (ledger.creationBatch !== undefined) {
    throw new ERROR.INVALID_PARAMS("Conflicting native batch families");
  }
  const expected = ledgerBatchLedger(
    decodeLedgerBatch(unb64(ledger.ledgerBatch)),
    network,
  );
  if (
    ledger.sequence !== expected.sequence ||
    ledger.timestamp !== expected.timestamp ||
    ledger.transactions.length !== expected.transactions.length
  ) {
    throw new ERROR.INVALID_PARAMS(
      "Native mixed batch disagrees with retained ledger",
    );
  }
  for (const [i, row] of expected.transactions.entries()) {
    validateLedgerBatchRow(ledger.transactions[i], row);
  }
}

/** A row belongs exclusively to its whole mixed packet, with exact wire projection. */
function validateLedgerBatchRow(
  actual: ModelTransaction,
  row: ModelTransaction,
): void {
  const scalars = [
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
  const identity = actual.ledgerBatch;
  if (
    [
      "classicReplay",
      "classicBatch",
      "operationAuthorization",
      "signerCleanup",
      "accountCommit",
    ]
      .some((field) => actual[field as keyof ModelTransaction] !== undefined) ||
    identity == null || identity.inputIndex !== row.ledgerBatch!.inputIndex ||
    Object.keys(identity).length !== 1 ||
    scalars.some((field) => actual[field] !== row[field]) ||
    JSON.stringify(actual.diagnosticEventsXdr) !==
      JSON.stringify(row.diagnosticEventsXdr) ||
    JSON.stringify(actual.events?.contractEventsXdr) !==
      JSON.stringify(row.events?.contractEventsXdr) ||
    JSON.stringify(actual.events?.transactionEventsXdr) !==
      JSON.stringify(row.events?.transactionEventsXdr)
  ) {
    throw new ERROR.INVALID_PARAMS(
      "RPC row disagrees with its native mixed batch result",
    );
  }
}

/** Core collects all fees, applies Classic bodies, preapplies every Soroban row,
 * then executes bodies and finally delivers refunds. Never interleave refunds. @internal */
export function ledgerBatchPhases(
  batch: LedgerBatchReceipt,
): xdr.LedgerEntryChange[][] {
  const classic = batch.rows.filter((row) => row.market === "classic");
  const soroban = batch.rows.filter((row) => row.market === "soroban");
  return [
    ...batch.rows.map((row) => row.feeChanges),
    ...classic.flatMap((
      row,
    ) => [
      row.transactionMeta.value.txChangesBefore,
      ...row.transactionMeta.value.operations.map((op) => op.changes),
      row.transactionMeta.value.txChangesAfter,
    ]),
    ...soroban.map((row) => row.transactionMeta.value.txChangesBefore),
    ...soroban.flatMap((row) =>
      row.transactionMeta.value.operations.map((op) => op.changes)
    ),
    ...soroban.map((row) => row.postFeeChanges),
  ];
}

/** Full pre-batch account inventory, including unchanged authorization accounts. @internal */
export function ledgerBatchAccounts(bytes: Uint8Array): Map<string, string> {
  const packet = unpack(bytes);
  return nativeAccounts(unpack(blob(packet, packet.meta.witness)));
}
