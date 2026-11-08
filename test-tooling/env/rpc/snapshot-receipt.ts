import { xdr } from "stellar-sdk";
import { b64, hex } from "@/env/engine/codec.ts";
import * as ERROR from "@/env/rpc/error.ts";
import * as validate from "@/env/rpc/validation.ts";
import { invokeSuccessHash } from "@/env/rpc/receipt.ts";
import { validateFeeMetadata } from "@/env/rpc/snapshot-fees.ts";
import {
  distinctOperationSource,
  validateOperationAccountEffects,
  validateOperationAuthorization,
} from "@/env/rpc/operation-authorization.ts";
import type { SorobanTransaction } from "@/env/rpc/transaction.ts";
import { transactionBody } from "@/env/rpc/transaction.ts";
import { appliedInnerResult } from "@/env/transactions/receipt.ts";

interface CheckedReceipt {
  events: xdr.ContractEvent[];
  applied: boolean;
}

/** Decode only the metadata generation emitted by this snapshot schema. */
function metadata(value: unknown): xdr.TransactionMetaV4 {
  const decoded = xdr.TransactionMeta.fromXDR(
    validate.base64(value, "resultMetaXdr"),
    "base64",
  );
  if (decoded.type !== "v4") {
    throw new ERROR.INVALID_PARAMS(
      "Model receipts require v4 transaction metadata",
    );
  }
  return decoded.value;
}

/** Compare duplicated XDR lists without accepting omitted or reordered records. */
function sameEncodings(
  value: unknown,
  expected: readonly { toXDR(): Uint8Array }[],
  label: string,
): void {
  const actual = validate.array(value, label);
  if (
    JSON.stringify(actual) !==
      JSON.stringify(expected.map((item) => b64(item.toXDR())))
  ) {
    throw new ERROR.INVALID_PARAMS(
      `${label} disagree with transaction metadata`,
    );
  }
}

/** Check one operation result against the retained envelope, independently of return values. */
function operationResult(
  result: xdr.TransactionResult,
  tx: SorobanTransaction,
  success: boolean,
): xdr.OperationResultTr | undefined {
  const code = appliedInnerResult(result, {
    envelope: tx.toEnvelope(),
    network: transactionBody(tx).networkPassphrase,
  });
  if (code.type !== "txSuccess" && code.type !== "txFailed") {
    throw new ERROR.INVALID_PARAMS(
      "Applied receipt requires an operation result",
    );
  }
  if (code.value.length !== 1) {
    throw new ERROR.INVALID_PARAMS("Model result requires one inner operation");
  }
  if (code.value[0].type === "opNoAccount") {
    if (success || distinctOperationSource(tx.toEnvelope()) === undefined) {
      throw new ERROR.INVALID_PARAMS(
        "Missing operation account disagrees with the envelope",
      );
    }
    return undefined;
  }
  if (code.value[0].type !== "opInner") {
    throw new ERROR.INVALID_PARAMS("Model result requires one inner operation");
  }
  const operation = code.value[0].value;
  if (operation.type !== transactionBody(tx).operations[0].type) {
    throw new ERROR.INVALID_PARAMS(
      "Operation result disagrees with the envelope",
    );
  }
  const succeeded = operation.value.type === "invokeHostFunctionSuccess" ||
    operation.value.type === "restoreFootprintSuccess" ||
    operation.value.type === "extendFootprintTtlSuccess";
  if (succeeded !== success) {
    throw new ERROR.INVALID_PARAMS("Operation and transaction result disagree");
  }
  return operation;
}

/** Preserve the invoke success hash and the absence of return values for TTL operations. */
function validateReturn(
  operation: xdr.OperationResultTr | undefined,
  value: xdr.ScVal | null,
  events: readonly xdr.ContractEvent[],
  success: boolean,
): void {
  if (success && operation?.type === "invokeHostFunction") {
    const result = operation.value;
    if (
      value === null || result.type !== "invokeHostFunctionSuccess" ||
      hex(result.value.toBytes()) !== hex(invokeSuccessHash(value, events))
    ) {
      throw new ERROR.INVALID_PARAMS(
        "Invoke result disagrees with its return value and events",
      );
    }
  } else if (value !== null || events.length !== 0) {
    throw new ERROR.INVALID_PARAMS(
      "Only successful invocation can retain a return value or events",
    );
  }
}

/** Admission rejection has no ledger effects, including a malformed TTL operation result. */
function rejected(
  result: xdr.TransactionResult,
  meta: xdr.TransactionMetaV4,
  tx: SorobanTransaction,
): void {
  const code = result.result.type;
  if (
    result.feeCharged !== 0n || meta.operations.length !== 0 ||
    meta.txChangesBefore.length !== 0 || meta.txChangesAfter.length !== 0
  ) {
    throw new ERROR.INVALID_PARAMS(
      "Rejected receipt contains application effects",
    );
  }
  if (code === "txFailed") {
    const operation = operationResult(result, tx, false);
    if (
      operation === undefined ||
      (operation.value.type !== "restoreFootprintMalformed" &&
        operation.value.type !== "extendFootprintTtlMalformed")
    ) throw new ERROR.INVALID_PARAMS("Unsupported rejected operation result");
  } else if (
    ![
      "txBadAuth",
      "txBadSeq",
      "txTooEarly",
      "txTooLate",
      "txNoAccount",
      "txInsufficientFee",
      "txInsufficientBalance",
      "txSorobanInvalid",
    ].includes(code)
  ) {
    throw new ERROR.INVALID_PARAMS(
      "Unsupported admission result in model snapshot",
    );
  }
}

/** Cross-check raw receipt event copies against the metadata projection. */
function eventCopies(
  row: Record<string, unknown>,
  meta: xdr.TransactionMetaV4,
  events: xdr.ContractEvent[],
  succeeded: boolean,
): void {
  sameEncodings(
    row.diagnosticEventsXdr,
    meta.diagnosticEvents,
    "Diagnostic events",
  );
  const raw = validate.object(row.events, "events");
  const groups = validate.array(raw.contractEventsXdr, "contract events");
  if (groups.length !== (succeeded ? 1 : 0)) {
    throw new ERROR.INVALID_PARAMS(
      "Contract-event groups disagree with transaction success",
    );
  }
  if (succeeded) sameEncodings(groups[0], events, "Contract events");
  if (
    validate.array(raw.transactionEventsXdr, "transaction events").length ||
    meta.events.length
  ) {
    throw new ERROR.INVALID_PARAMS("Model cannot emit transaction events");
  }
}

/** Validate retained status, operation, fees and duplicate events without replaying history. */
export function receiptEvents(
  row: Record<string, unknown>,
  status: "SUCCESS" | "FAILED",
  tx: SorobanTransaction,
  timestamp: bigint,
): CheckedReceipt {
  const result = xdr.TransactionResult.fromXDR(
    validate.base64(row.resultXdr, "resultXdr"),
    "base64",
  );
  const success = status === "SUCCESS";
  const innerResult = appliedInnerResult(result, {
    envelope: tx.toEnvelope(),
    network: transactionBody(tx).networkPassphrase,
  });
  if ((innerResult.type === "txSuccess") !== success) {
    throw new ERROR.INVALID_PARAMS(
      "Transaction status disagrees with result XDR",
    );
  }
  const meta = metadata(row.resultMetaXdr);
  const applied = meta.sorobanMeta !== null;
  if (
    row.signerCleanup !== undefined && (!applied || row.signerCleanup !== 1)
  ) {
    throw new ERROR.INVALID_PARAMS(
      "Signer cleanup layout requires an applied native receipt",
    );
  }
  const context = validateOperationAuthorization(
    tx.toEnvelope(),
    row.operationAuthorization,
    result,
    row.ledger as number,
    applied,
  );
  validateOperationAccountEffects(
    context,
    meta.operations.flatMap((operation) => operation.changes),
    row.ledger as number,
    meta.txChangesBefore,
    row.signerCleanup === 1,
  );
  let events: xdr.ContractEvent[] = [];
  if (applied) {
    if (meta.operations.length !== (success ? 1 : 0)) {
      throw new ERROR.INVALID_PARAMS(
        "Operation metadata must be present only for a successful transaction",
      );
    }
    const operation = operationResult(result, tx, success);
    events = success ? meta.operations[0].events : [];
    validateReturn(operation, meta.sorobanMeta!.returnValue, events, success);
    validateFeeMetadata(
      result,
      meta,
      tx,
      row.ledger as number,
      timestamp,
      success,
      row.signerCleanup === 1,
    );
  } else {
    rejected(result, meta, tx);
  }
  eventCopies(row, meta, events, applied && success);
  return { events, applied };
}
