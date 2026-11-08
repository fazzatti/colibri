import { Address, rpc, xdr } from "stellar-sdk";
import { b64, sha } from "@/env/engine/codec.ts";
import type {
  AppliedTransactionReceipt,
  TransactionApplyReceipt,
} from "@/env/transactions/types.ts";
import type { CreationReceipt } from "@/env/accounts/transactions.ts";
import * as ERROR from "@/env/error.ts";
import { operationChanges } from "@/env/rpc/operation-metadata.ts";
import { eventCursor } from "@/env/rpc/query.ts";
import {
  validateOperationAccountEffects,
  validateOperationAuthorization,
} from "@/env/rpc/operation-authorization.ts";
import type {
  ModelEvent,
  ModelTransaction,
  PendingTransaction,
} from "@/env/rpc/types.ts";

/** Recompute the protocol invocation success preimage to check retained duplicates. */
export function invokeSuccessHash(
  returnValue: xdr.ScVal,
  events: readonly xdr.ContractEvent[],
): Uint8Array {
  return sha(new xdr.InvokeHostFunctionSuccessPreImage({
    returnValue,
    events: [...events],
  }).toXDR());
}

/** Adapt authoritative Rust results and effects into explicitly modeled SDK metadata. */
export function transactionReceipt(
  item: PendingTransaction,
  ledger: number,
  timestamp: bigint,
  order: number,
  receipt: TransactionApplyReceipt,
): { transaction: ModelTransaction; events: ModelEvent[] } {
  const applied = receipt.phase === "applied";
  const succeeded = applied && receipt.success;
  const events = succeeded ? [...receipt.events] : [];
  const context = applied && receipt.operationAuthorizationContext !== undefined
    ? {
      version: receipt.operationAuthorizationContext.version,
      prestate: receipt.operationAuthorizationContext.prestate === null
        ? null
        : b64(receipt.operationAuthorizationContext.prestate.toXDR()),
    }
    : undefined;
  const operationAuthorization = validateOperationAuthorization(
    xdr.TransactionEnvelope.fromXDR(item.envelope, "base64"),
    context,
    receipt.transactionResult,
    ledger,
    applied,
  );
  const changes = succeeded ? operationChanges(receipt) : [];
  validateOperationAccountEffects(
    operationAuthorization,
    changes,
    ledger,
    applied ? receipt.txChangesBefore : [],
    receipt.packet.meta.signerCleanup === 1,
  );
  const meta = transactionMetadata(receipt, changes, events);
  const signerCleanup = receipt.packet.meta.signerCleanup;
  if (signerCleanup !== undefined && (!applied || signerCleanup !== 1)) {
    throw new ERROR.BridgeFailure("Invalid native signer cleanup layout");
  }
  const transaction: ModelTransaction = {
    status: receipt.success
      ? rpc.Api.GetTransactionStatus.SUCCESS
      : rpc.Api.GetTransactionStatus.FAILED,
    txHash: item.hash,
    ledger,
    createdAt: Number(timestamp),
    applicationOrder: order,
    feeBump: xdr.TransactionEnvelope.fromXDR(item.envelope, "base64").type ===
      "envelopeTypeTxFeeBump",
    envelopeXdr: item.envelope,
    resultXdr: b64(receipt.transactionResult.toXDR()),
    resultMetaXdr: b64(meta.toXDR()),
    ...(operationAuthorization === undefined ? {} : { operationAuthorization }),
    ...(signerCleanup === undefined ? {} : { signerCleanup: 1 as const }),
    diagnosticEventsXdr: receipt.diagnostics.map((event) => b64(event.toXDR())),
    events: {
      contractEventsXdr: succeeded
        ? [events.map((event) => b64(event.toXDR()))]
        : [],
      transactionEventsXdr: [],
    },
  };
  return {
    transaction,
    events: indexEvents(transaction, events),
  };
}

/** Preserve native fee phases while projecting modeled v4 operation metadata. */
function transactionMetadata(
  receipt: TransactionApplyReceipt,
  changes: xdr.LedgerEntryChange[],
  events: xdr.ContractEvent[],
): xdr.TransactionMeta {
  const applied = receipt.phase === "applied";
  const succeeded = applied && receipt.success;
  return xdr.TransactionMeta.v4(
    new xdr.TransactionMetaV4({
      ext: xdr.ExtensionPoint.v0(),
      txChangesBefore: applied ? [...receipt.txChangesBefore] : [],
      txChangesAfter: applied ? [...receipt.txChangesAfter] : [],
      operations: succeeded
        ? [
          new xdr.OperationMetaV2({
            ext: xdr.ExtensionPoint.v0(),
            changes,
            events,
          }),
        ]
        : [],
      sorobanMeta: applied ? sorobanMetadata(receipt) : null,
      events: [],
      diagnosticEvents: [...receipt.diagnostics],
    }),
  );
}

/** Keep the native resource, rent and return-value fields in one projection. */
function sorobanMetadata(
  receipt: AppliedTransactionReceipt,
): xdr.SorobanTransactionMetaV2 {
  return new xdr.SorobanTransactionMetaV2({
    ext: xdr.SorobanTransactionMetaExt.v1(
      new xdr.SorobanTransactionMetaExtV1({
        ext: xdr.ExtensionPoint.v0(),
        totalNonRefundableResourceFeeCharged: receipt.fees.nonRefundable,
        totalRefundableResourceFeeCharged: receipt.fees.refundableConsumed,
        rentFeeCharged: receipt.fees.rent,
      }),
    ),
    returnValue: receipt.returnValue ?? null,
  });
}

/** Project decoded contract events into the model's retained query index. */
export function indexEvents(
  transaction: Pick<
    ModelTransaction,
    "ledger" | "createdAt" | "applicationOrder" | "txHash"
  >,
  events: readonly xdr.ContractEvent[],
  operationIndex = 0,
): ModelEvent[] {
  const { ledger, createdAt: timestamp, applicationOrder: order, txHash } =
    transaction;
  return events.map((event, index) => {
    const body = event.body.value as xdr.ContractEventV0;
    return {
      id: eventCursor(ledger, order, operationIndex, index),
      type: event.type.name === "contract" ? "contract" : "system",
      ledger,
      ledgerClosedAt: new Date(Number(timestamp) * 1000).toISOString(),
      contractId: event.contractId
        ? Address.contract(event.contractId.toXdrObject()).toString()
        : "",
      transactionIndex: order,
      operationIndex,
      inSuccessfulContractCall: true,
      topic: body.topics.map((topic) => b64(topic.toXDR())),
      value: b64(body.data.toXDR()),
      txHash,
    };
  });
}

/** Project exact Rust Classic metadata; never synthesize Soroban fields or fees. @internal */
export function creationReceipt(
  item: PendingTransaction,
  ledger: number,
  timestamp: bigint,
  order: number,
  receipt: CreationReceipt,
  batchInputIndex?: number,
): { transaction: ModelTransaction; events: ModelEvent[] } {
  // An admission rejection is not an included transaction. The caller must
  // retain this distinction rather than manufacture empty application metadata.
  if (
    receipt.phase !== "applied" || !receipt.transactionMeta ||
    (!receipt.replayWitness && batchInputIndex === undefined)
  ) {
    throw new ERROR.Unsupported(
      "Classic transaction was rejected before ledger inclusion",
    );
  }
  if (
    receipt.transactionMeta.type !== "v4" ||
    receipt.transactionMeta.value.sorobanMeta !== null
  ) {
    throw new ERROR.BridgeFailure(
      "Classic application requires native non-Soroban v4 metadata",
    );
  }
  const metadata = receipt.transactionMeta.value;
  const transaction: ModelTransaction = {
    status: receipt.success
      ? rpc.Api.GetTransactionStatus.SUCCESS
      : rpc.Api.GetTransactionStatus.FAILED,
    txHash: item.hash,
    ledger,
    createdAt: Number(timestamp),
    applicationOrder: order,
    feeBump: xdr.TransactionEnvelope.fromXDR(item.envelope, "base64").type ===
      "envelopeTypeTxFeeBump",
    envelopeXdr: item.envelope,
    resultXdr: b64(receipt.transactionResult.toXDR()),
    resultMetaXdr: b64(receipt.transactionMeta.toXDR()),
    diagnosticEventsXdr: receipt.diagnostics.map((e) => b64(e.toXDR())),
    ...(batchInputIndex === undefined
      ? {
        classicReplay: {
          witness: b64(receipt.replayWitness!),
          feeChanges: b64(
            xdr.encodeArray(xdr.LedgerEntryChange, receipt.feeChanges),
          ),
        },
      }
      : {
        classicBatch: {
          inputIndex: batchInputIndex,
          feeChanges: b64(
            xdr.encodeArray(xdr.LedgerEntryChange, receipt.feeChanges),
          ),
        },
      }),
    envelopeAuth: receipt.envelopeAuth,
    events: {
      contractEventsXdr: metadata.operations.map((op) =>
        op.events.map((e) => b64(e.toXDR()))
      ),
      transactionEventsXdr: metadata.events.map((e) => b64(e.toXDR())),
    },
  };
  return {
    transaction,
    events: metadata.operations.flatMap((op, n) =>
      indexEvents(transaction, op.events, n)
    ),
  };
}
