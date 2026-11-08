import { Transaction, xdr } from "stellar-sdk";
import { hex } from "@/env/engine/codec.ts";
import { assertEntryIdentity } from "@/env/storage/entry-identity.ts";
import * as ERROR from "@/env/error.ts";
import type { Packet } from "@/env/engine/packet.ts";
import * as response from "@/env/engine/response.ts";
import { decodeStorageEffects } from "@/env/storage/receipt.ts";
import type {
  ModeledFeeSettlement,
  RestorePreamble,
  TransactionApplyReceipt,
  TransactionRejection,
  TransactionSimulationReceipt,
  TransactionValidationReceipt,
} from "@/env/transactions/types.ts";
import type { SorobanOperationKind } from "@/env/transactions/validation.ts";

/** Owning adapter's original signed input, never native response-selected data. @internal */
interface AppliedEnvelopeIdentity {
  envelope: xdr.TransactionEnvelope;
  network: string;
}

function operation(packet: Packet): SorobanOperationKind {
  return response.variant(packet.meta.operation, [
    "invokeHostFunction",
    "restoreFootprint",
    "extendFootprintTtl",
  ], "transaction operation");
}

/** Convert validated before/after entry records to exact native ledger-change objects. */
export function decodeLedgerChanges(
  packet: Packet,
  field: string,
): xdr.LedgerEntryChange[] {
  return response.array(packet.meta[field], field).flatMap((value) => {
    const row = response.object(value, "ledger change");
    const key = xdr.LedgerKey.fromXDR(response.blob(packet, row.key));
    const before = row.before == null
      ? undefined
      : xdr.LedgerEntry.fromXDR(response.blob(packet, row.before));
    const after = row.after == null
      ? undefined
      : xdr.LedgerEntry.fromXDR(response.blob(packet, row.after));
    if (!before && !after) {
      throw new ERROR.BridgeFailure(
        "Ledger change has neither a prior nor resulting entry",
      );
    }
    if (before) assertEntryIdentity(key, before);
    if (after) assertEntryIdentity(key, after);
    const result: xdr.LedgerEntryChange[] = [];
    if (before) result.push(xdr.LedgerEntryChange.ledgerEntryState(before));
    result.push(
      after
        ? before
          ? xdr.LedgerEntryChange.ledgerEntryUpdated(after)
          : xdr.LedgerEntryChange.ledgerEntryCreated(after)
        : xdr.LedgerEntryChange.ledgerEntryRemoved(key),
    );
    return result;
  });
}

function diagnostics(packet: Packet): xdr.DiagnosticEvent[] {
  return response.list(
    packet,
    "diagnostics",
    (bytes) => xdr.DiagnosticEvent.fromXDR(bytes),
  );
}

function rejected(packet: Packet): TransactionRejection {
  const transactionResult = xdr.TransactionResult.fromXDR(
    response.blob(packet, packet.meta.transactionResult),
  );
  if (
    transactionResult.result.type === "txSuccess" ||
    transactionResult.result.type === "txFeeBumpInnerSuccess" ||
    transactionResult.feeCharged !== 0n
  ) {
    throw new ERROR.BridgeFailure(
      "Admission rejection contains success or charged fees",
    );
  }
  for (
    const field of [
      "changes",
      "operationChanges",
      "effects",
      "txChangesBefore",
      "txChangesAfter",
      "events",
    ]
  ) {
    if (
      packet.meta[field] !== undefined &&
      response.array(packet.meta[field], field).length !== 0
    ) {
      throw new ERROR.BridgeFailure(
        "Admission rejection contains committed effects",
      );
    }
  }
  return {
    transactionResult,
    diagnostics: diagnostics(packet),
    packet,
    ...(packet.meta.admissionFeeQuote === undefined ? {} : {
      admissionFeeQuote: response.amount(
        packet.meta.admissionFeeQuote,
        "admission fee quote",
      ),
    }),
  };
}

/** Decode pure current-world admission without inventing a reservation or charge. */
export function decodeTransactionValidation(
  packet: Packet,
  context: response.ResponseContext,
): TransactionValidationReceipt {
  return response.decodeResponse(() => {
    if (packet.meta.accepted === false) {
      return { accepted: false, ...rejected(packet) };
    }
    if (
      packet.meta.accepted !== true ||
      packet.meta.transactionResult !== undefined
    ) {
      throw new ERROR.BridgeFailure("Invalid accepted transaction validation");
    }
    if (
      packet.meta.collectable !== undefined &&
      typeof packet.meta.collectable !== "boolean"
    ) {
      throw new ERROR.BridgeFailure("Invalid native collection predicate");
    }
    return {
      accepted: true,
      ...(packet.meta.collectable === undefined ? {} : {
        collectable: packet.meta.collectable,
      }),
      basis: response.basis(packet, context),
      diagnostics: diagnostics(packet),
      packet,
    };
  });
}

function settlement(value: unknown): ModeledFeeSettlement {
  const fees = response.object(value, "fees");
  return {
    basis: response.variant(
      fees.basis,
      ["declared-resources-actual-envelope"],
      "fee basis",
    ),
    inclusionBid: response.amount(fees.inclusionBid, "inclusionBid"),
    inclusionCharged: response.amount(
      fees.inclusionCharged,
      "inclusionCharged",
    ),
    resourceAllowance: response.amount(
      fees.resourceAllowance,
      "resourceAllowance",
    ),
    nonRefundable: response.amount(fees.nonRefundable, "nonRefundable"),
    refundableConsumed: response.amount(
      fees.refundableConsumed,
      "refundableConsumed",
    ),
    rent: response.amount(fees.rent, "rent"),
    refunded: response.amount(fees.refunded, "refunded"),
    charged: response.amount(fees.charged, "charged"),
  };
}

/** Match the native operation arm, including explicitly witnessed account absence. */
function matchingOperationResult(
  result: xdr.OperationResult,
  kind: SorobanOperationKind,
  success: boolean,
  context: { prestate: xdr.LedgerEntry | null } | undefined,
): boolean {
  const missing = !success && result.type === "opNoAccount" &&
    context?.prestate === null;
  const inner = result.type === "opInner" && result.value.type === kind &&
    (result.value.value.type === `${kind}Success`) === success;
  return (inner || missing) && (context?.prestate !== null || missing);
}

/** Bind the original container/hash before interpreting its operation outcome. @internal */
export function appliedInnerResult(
  transactionResult: xdr.TransactionResult,
  identity: AppliedEnvelopeIdentity | undefined,
): xdr.TransactionResultResult | xdr.InnerTransactionResultResult {
  const outer = transactionResult.result;
  const wrapped = outer.type === "txFeeBumpInnerSuccess" ||
    outer.type === "txFeeBumpInnerFailed";
  if (
    identity !== undefined &&
    wrapped !== (identity.envelope.type === "envelopeTypeTxFeeBump")
  ) {
    throw new ERROR.BridgeFailure(
      "Applied result differs from its envelope container",
    );
  }
  let result: xdr.TransactionResultResult | xdr.InnerTransactionResultResult =
    outer;
  if (
    outer.type === "txFeeBumpInnerSuccess" ||
    outer.type === "txFeeBumpInnerFailed"
  ) {
    if (identity?.envelope.type !== "envelopeTypeTxFeeBump") {
      throw new ERROR.BridgeFailure(
        "Nested application requires its original fee-bump envelope",
      );
    }
    const inner = new Transaction(
      xdr.TransactionEnvelope.envelopeTypeTx(
        identity.envelope.value.tx.innerTx.value,
      ),
      identity.network,
    );
    if (
      hex(outer.value.transactionHash.toBytes()) !== hex(inner.hash()) ||
      outer.value.result.feeCharged !== 0n ||
      (outer.type === "txFeeBumpInnerSuccess") !==
        (outer.value.result.result.type === "txSuccess")
    ) {
      throw new ERROR.BridgeFailure(
        "Fee-bump hash, inner fee or status disagrees with its original input",
      );
    }
    result = outer.value.result.result;
  }
  return result;
}

function appliedResult(
  packet: Packet,
  kind: SorobanOperationKind,
  operationContext: { prestate: xdr.LedgerEntry | null } | undefined,
  identity: AppliedEnvelopeIdentity | undefined,
): {
  transactionResult: xdr.TransactionResult;
  operationResult: xdr.OperationResult;
  success: boolean;
} {
  const transactionResult = xdr.TransactionResult.fromXDR(
    response.blob(packet, packet.meta.transactionResult),
  );
  const result = appliedInnerResult(transactionResult, identity);
  if (
    (result.type !== "txSuccess" && result.type !== "txFailed") ||
    result.value.length !== 1
  ) {
    throw new ERROR.BridgeFailure(
      "Applied transaction result must contain one operation",
    );
  }
  const success = result.type === "txSuccess";
  const operationResult = result.value[0];
  if (
    packet.meta.success !== success ||
    !matchingOperationResult(operationResult, kind, success, operationContext)
  ) {
    throw new ERROR.BridgeFailure(
      "Transaction status and operation result disagree",
    );
  }
  if (
    packet.meta.operationResult !== undefined &&
    hex(operationResult.toXDR()) !==
      hex(response.blob(packet, packet.meta.operationResult))
  ) {
    throw new ERROR.BridgeFailure(
      "Duplicate operation result differs from transaction result",
    );
  }
  return { transactionResult, operationResult, success };
}

/** Decode the versioned native operation-source context without inventing one. */
function operationAuthorizationContext(packet: Packet):
  | { version: 1; prestate: xdr.LedgerEntry | null }
  | undefined {
  const value = packet.meta.operationAuthorizationContext;
  if (value === undefined) return undefined;
  const context = response.object(value, "operation authorization context");
  if (
    context.version !== 1 || !Object.hasOwn(context, "prestate") ||
    Object.keys(context).some((key) => key !== "version" && key !== "prestate")
  ) {
    throw new ERROR.BridgeFailure("Invalid operation authorization context");
  }
  if (context.prestate === null) return { version: 1, prestate: null };
  const bytes = response.blob(packet, context.prestate);
  const prestate = xdr.LedgerEntry.fromXDR(bytes);
  if (
    prestate.data.type !== "account" || hex(prestate.toXDR()) !== hex(bytes)
  ) {
    throw new ERROR.BridgeFailure("Invalid operation account prestate");
  }
  return { version: 1, prestate };
}

function returnValue(
  packet: Packet,
  kind: SorobanOperationKind,
  success: boolean,
): xdr.ScVal | undefined {
  const expected = success && kind === "invokeHostFunction";
  if (expected !== (packet.meta.value !== undefined)) {
    throw new ERROR.BridgeFailure(
      "Operation return value does not match its result variant",
    );
  }
  return expected
    ? xdr.ScVal.fromXDR(response.blob(packet, packet.meta.value))
    : undefined;
}

/** Decode included success/failure separately from rejected and infrastructure outcomes. */
export function decodeTransactionApply(
  packet: Packet,
  context: response.ResponseContext,
  identity?: AppliedEnvelopeIdentity,
): TransactionApplyReceipt {
  return response.decodeResponse(() => {
    if (packet.meta.phase === "rejected") {
      if (packet.meta.success !== false) {
        throw new ERROR.BridgeFailure(
          "Rejected transaction has an invalid success flag",
        );
      }
      return { phase: "rejected", success: false, ...rejected(packet) };
    }
    if (packet.meta.phase !== "applied") {
      throw new ERROR.BridgeFailure("Invalid transaction application phase");
    }
    const kind = operation(packet);
    const operationContext = operationAuthorizationContext(packet);
    const result = appliedResult(packet, kind, operationContext, identity);
    const fees = settlement(packet.meta.fees);
    if (fees.charged !== result.transactionResult.feeCharged) {
      throw new ERROR.BridgeFailure(
        "Transaction charged fee disagrees with settlement",
      );
    }
    const effects = decodeStorageEffects(packet);
    const entryChanges = decodeLedgerChanges(packet, "changes");
    const changes = kind === "invokeHostFunction"
      ? response.list(
        packet,
        "operationChanges",
        (bytes) => xdr.LedgerEntryChange.fromXDR(bytes),
      )
      : entryChanges;
    const events = response.list(
      packet,
      "events",
      (bytes) => xdr.ContractEvent.fromXDR(bytes),
    );
    if (
      !result.success &&
      (effects.length || entryChanges.length || changes.length || events.length)
    ) {
      throw new ERROR.BridgeFailure(
        "Failed operation retained committed effects",
      );
    }
    return {
      phase: "applied",
      operation: kind,
      ...result,
      basis: response.basis(packet, context),
      returnValue: returnValue(packet, kind, result.success),
      auth: response.list(
        packet,
        "auth",
        (bytes) => xdr.SorobanAuthorizationEntry.fromXDR(bytes),
      ),
      events,
      diagnostics: diagnostics(packet),
      effects,
      changes,
      txChangesBefore: decodeLedgerChanges(packet, "txChangesBefore"),
      txChangesAfter: decodeLedgerChanges(packet, "txChangesAfter"),
      ...(operationContext === undefined
        ? {}
        : { operationAuthorizationContext: operationContext }),
      fees,
      packet,
    };
  });
}

/** Decode the native extension preflight's separate, nonsettling restore quote. */
function restorePreamble(
  packet: Packet,
  kind: SorobanOperationKind,
): RestorePreamble | undefined {
  if (packet.meta.restorePreamble === undefined) return undefined;
  if (kind !== "extendFootprintTtl") {
    throw new ERROR.BridgeFailure("Unexpected simulation restoration preamble");
  }
  const value = response.object(
    packet.meta.restorePreamble,
    "restore preamble",
  );
  const transactionData = xdr.SorobanTransactionData.fromXDR(
    response.blob(packet, value.transactionData),
  );
  const minimumResourceFee = response.amount(
    value.minimumResourceFee,
    "restore preamble fee",
  );
  if (transactionData.resourceFee !== minimumResourceFee) {
    throw new ERROR.BridgeFailure("Restoration data and quote disagree");
  }
  return { transactionData, minimumResourceFee };
}

/** Decode successful simulation; ordinary host failures keep their diagnostic packet. */
export function decodeTransactionSimulation(
  packet: Packet,
  context: response.ResponseContext,
): TransactionSimulationReceipt {
  return response.decodeResponse(() => {
    response.requireSuccess(packet);
    const kind = operation(packet);
    const quote = response.quote(packet.meta.quote);
    const transactionData = xdr.SorobanTransactionData.fromXDR(
      response.blob(packet, packet.meta.transactionData),
    );
    if (transactionData.resourceFee !== quote.minimumResourceFee) {
      throw new ERROR.BridgeFailure(
        "Simulation transaction data and quote disagree",
      );
    }
    const invoke = kind === "invokeHostFunction";
    const restoration = restorePreamble(packet, kind);
    return {
      operation: kind,
      basis: response.basis(packet, context),
      transactionData,
      quote,
      resourceFee: quote.minimumResourceFee,
      ...(restoration === undefined ? {} : { restorePreamble: restoration }),
      returnValue: returnValue(packet, kind, true),
      auth: invoke
        ? response.list(
          packet,
          "auth",
          (bytes) => xdr.SorobanAuthorizationEntry.fromXDR(bytes),
        )
        : [],
      events: invoke
        ? response.list(
          packet,
          "events",
          (bytes) => xdr.ContractEvent.fromXDR(bytes),
        )
        : [],
      diagnostics: diagnostics(packet),
      effects: decodeStorageEffects(packet),
      changes: decodeLedgerChanges({
        ...packet,
        meta: { ...packet.meta, changes: packet.meta.changes ?? [] },
      }, "changes"),
      instructions: invoke
        ? response.count(
          packet.meta.instructions,
          "instructions",
          Number.MAX_SAFE_INTEGER,
        )
        : 0,
      memory: invoke
        ? response.count(packet.meta.memory, "memory", Number.MAX_SAFE_INTEGER)
        : 0,
      packet,
    };
  });
}
