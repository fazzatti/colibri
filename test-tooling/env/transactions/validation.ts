import { Transaction, xdr } from "stellar-sdk";
import * as ERROR from "@/env/error.ts";
import type { TransactionEnvelope } from "@/env/native-types.ts";

/** The three Soroban operation kinds accepted by the explicit transaction model. */
export type SorobanOperationKind =
  | "invokeHostFunction"
  | "restoreFootprint"
  | "extendFootprintTtl";

/** SDK transaction narrowed after the complete supported shape has been checked. */
export type ModeledTransaction = Transaction & {
  operations: [
    Extract<Transaction["operations"][number], { type: SorobanOperationKind }>,
  ];
};

/** Detached envelope material validated without consulting or mutating a world. */
export interface ValidatedEnvelope {
  /** Canonical native SDK envelope, detached from the caller. */
  envelope: TransactionEnvelope;
  /** SDK transaction in the selected network signature domain. */
  transaction: ModeledTransaction;
  /** Supported operation kind. */
  operation: SorobanOperationKind;
  /** Detached canonical envelope bytes passed to Rust. */
  bytes: Uint8Array;
}

function operationKind(
  envelope: TransactionEnvelope,
  single = true,
): SorobanOperationKind {
  if (envelope.type !== "envelopeTypeTx") {
    throw new ERROR.Unsupported("The model requires a v1 transaction envelope");
  }
  const tx = envelope.value.tx;
  if (tx.operations.length === 0 || (single && tx.operations.length !== 1)) {
    throw new ERROR.Unsupported(
      "The model requires exactly one Soroban operation",
    );
  }
  const operation = tx.operations[0];
  const kind = operation.body.type;
  if (
    kind !== "invokeHostFunction" && kind !== "restoreFootprint" &&
    kind !== "extendFootprintTtl"
  ) {
    throw new ERROR.Unsupported("The model supports only Soroban operations");
  }
  return kind;
}

/** Simulation's supported invocation shape is narrower than native rejection handling. */
function simulationShape(
  envelope: Extract<TransactionEnvelope, { type: "envelopeTypeTx" }>,
  kind: SorobanOperationKind,
): void {
  const tx = envelope.value.tx;
  const operation = tx.operations[0];
  if (
    kind === "invokeHostFunction" && tx.sourceAccount.type !== "keyTypeEd25519"
  ) {
    throw new ERROR.Unsupported("Muxed transaction sources require Core");
  }
  if (
    kind === "invokeHostFunction" && operation.sourceAccount !== null &&
    operation.sourceAccount.type !== "keyTypeEd25519"
  ) {
    throw new ERROR.Unsupported("Muxed operation sources require Core");
  }
  if (kind === "invokeHostFunction" && tx.memo.type !== "memoNone") {
    throw new ERROR.Unsupported(
      "Invoke-host-function transactions require memoNone",
    );
  }
}

/** Validate the signed Soroban subset without rewriting M-addresses. Only invoke forbids muxed sources and a memo; Rust owns complete precondition and proof decisions. */
export function validateEnvelopeShape(
  input: TransactionEnvelope,
  network: string,
): ValidatedEnvelope {
  try {
    const bytes = new Uint8Array(input.toXDR());
    const envelope = xdr.TransactionEnvelope.fromXDR(bytes);
    const operation = operationKind(envelope);
    if (envelope.type === "envelopeTypeTx") {
      simulationShape(envelope, operation);
    }
    const transaction = new Transaction(envelope, network);
    return {
      envelope,
      transaction: transaction as ModeledTransaction,
      operation,
      bytes,
    };
  } catch (cause) {
    if (cause instanceof ERROR.EnvError) throw cause;
    throw new ERROR.InvalidArgument("Invalid transaction envelope", cause);
  }
}

/** Preserve the complete validation/application container. Classify its first
 * Soroban operation; Rust decides malformed multiple/mixed operations, memo and
 * muxed-source rules before its bounded execution guard. Both proof domains remain intact.
 * Simulation still uses its separate ordinary-envelope boundary. @internal */
export function validateTransactionContainer(
  input: TransactionEnvelope,
  _network: string,
): Pick<ValidatedEnvelope, "envelope" | "operation" | "bytes"> {
  try {
    const bytes = new Uint8Array(input.toXDR());
    const envelope = xdr.TransactionEnvelope.fromXDR(bytes);
    const inner = envelope.type === "envelopeTypeTxFeeBump"
      ? xdr.TransactionEnvelope.envelopeTypeTx(envelope.value.tx.innerTx.value)
      : envelope;
    // Classify only the bounded operation container. Original memo/M-address
    // restrictions are protocol decisions: Rust must return the real nested
    // rejection, not an adapter capability error or an admitted rewrite.
    const operation = operationKind(inner, false);
    return { envelope, operation, bytes };
  } catch (cause) {
    if (cause instanceof ERROR.EnvError) throw cause;
    throw new ERROR.InvalidArgument("Invalid transaction envelope", cause);
  }
}

/** Check retained sequence projection only; native history binds the exact signed
 * envelope and source transition. This does not grant admission. @internal */
export function retainedSequenceMatches(
  previous: bigint,
  transaction: Transaction,
): boolean {
  const envelope = transaction.toEnvelope();
  if (envelope.type !== "envelopeTypeTx") return false;
  const condition = envelope.value.tx.cond;
  const minimum = condition.type === "precondV2"
    ? condition.value.minSeqNum
    : null;
  const proposed = BigInt(transaction.sequence);
  return minimum === null
    ? previous + 1n === proposed
    : previous >= minimum && previous < proposed;
}
