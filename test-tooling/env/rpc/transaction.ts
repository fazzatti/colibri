import { FeeBumpTransaction, StrKey, Transaction, xdr } from "stellar-sdk";
import { hex } from "@/env/engine/codec.ts";
import { InvalidArgument, Unsupported } from "@/env/error.ts";
import {
  type ModeledTransaction,
  validateEnvelopeShape,
  validateTransactionContainer,
} from "@/env/transactions/validation.ts";
import * as ERROR from "@/env/rpc/error.ts";
import * as validate from "@/env/rpc/validation.ts";
import type { PendingTransaction } from "@/env/rpc/types.ts";
import { creationTransaction } from "@/env/accounts/transactions.ts";

/** Original Soroban container; native admission precedes the execution subset guard. */
export type SorobanTransaction = Transaction | FeeBumpTransaction;

/** Decode the supported envelope subset; never silently emulate Classic or fee bumps. */
export function parseTransaction(
  envelope: unknown,
  network: string,
): ModeledTransaction {
  try {
    const encoded = validate.base64(envelope, "transaction");
    const decoded = xdr.TransactionEnvelope.fromXDR(encoded, "base64");
    if (decoded.toXDR("base64") !== encoded) {
      throw new ERROR.INVALID_PARAMS("Noncanonical transaction XDR");
    }
    return validateEnvelopeShape(decoded, network).transaction;
  } catch (cause) {
    if (cause instanceof Unsupported) {
      throw new ERROR.UNSUPPORTED_CAPABILITY(cause.message);
    }
    throw new ERROR.INVALID_PARAMS("Invalid transaction envelope", cause);
  }
}

/** Preserve a complete supported Soroban container for submission and history. @internal */
export function parseSorobanContainer(
  envelope: unknown,
  network: string,
): SorobanTransaction {
  try {
    const encoded = validate.base64(envelope, "transaction");
    const decoded = xdr.TransactionEnvelope.fromXDR(encoded, "base64");
    if (decoded.toXDR("base64") !== encoded) {
      throw new ERROR.INVALID_PARAMS("Noncanonical transaction XDR");
    }
    const material = validateTransactionContainer(decoded, network);
    return material.envelope.type === "envelopeTypeTxFeeBump"
      ? new FeeBumpTransaction(material.envelope, network)
      : new Transaction(material.envelope, network);
  } catch (cause) {
    if (cause instanceof Unsupported) {
      throw new ERROR.UNSUPPORTED_CAPABILITY(cause.message);
    }
    throw new ERROR.INVALID_PARAMS("Invalid transaction envelope", cause);
  }
}

/** Decode only implemented native Classic creation or the established Soroban subset. @internal */
export function parseSubmittedTransaction(
  envelope: unknown,
  network: string,
): Transaction | FeeBumpTransaction {
  return parseCreationTransaction(envelope, network) ??
    parseSorobanContainer(envelope, network);
}

/** Translate Classic transport-shape failures at the RPC boundary. @internal */
export function parseCreationTransaction(envelope: unknown, network: string) {
  try {
    return creationTransaction(envelope, network);
  } catch (cause) {
    if (cause instanceof InvalidArgument) {
      throw new ERROR.INVALID_PARAMS("Invalid transaction envelope", cause);
    }
    throw cause;
  }
}

/** Derive a deterministic queue record from a decoded envelope. */
export function pendingTransaction(
  tx: Transaction | FeeBumpTransaction,
): PendingTransaction {
  const inner = transactionBody(tx);
  const envelope = inner.toEnvelope();
  if (envelope.type === "envelopeTypeTxFeeBump") {
    throw new ERROR.INVALID_PARAMS("Expected an ordinary inner transaction");
  }
  const ext = envelope.value.tx.ext;
  const source = envelope.type === "envelopeTypeTxV0"
    ? envelope.value.tx.sourceAccountEd25519.toBytes()
    : envelope.value.tx.sourceAccount.type === "keyTypeEd25519"
    ? envelope.value.tx.sourceAccount.value.toBytes()
    : envelope.value.tx.sourceAccount.value.ed25519.toBytes();
  return {
    hash: hex(tx.hash()),
    envelope: tx.toEnvelope().toXDR("base64"),
    source: StrKey.encodeEd25519PublicKey(source),
    sequence: inner.sequence,
    bid: String(
      BigInt(tx.fee) -
        (ext.type === "sorobanData" ? ext.value.resourceFee : 0n),
    ),
  };
}

/** Preserve the original outer envelope while reading its source/sequence context. @internal */
export function transactionBody(
  tx: Transaction | FeeBumpTransaction,
): Transaction {
  return tx instanceof FeeBumpTransaction ? tx.innerTransaction : tx;
}
