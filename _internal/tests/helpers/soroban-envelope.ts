import { assert } from "@std/assert";
import { Transaction, xdr } from "stellar-sdk";

/**
 * Re-create unsigned v1 fixture bytes with a specific operation. Historical
 * clients could serialize inputs that recent Soroban builders reject. Exercise
 * the real decoder on both SDKs and keep the native validation in place.
 */
export function withFixtureOperation(
  base: Transaction,
  operation: xdr.Operation,
): Transaction {
  const tx = base.tx;
  assert(tx instanceof xdr.Transaction);
  const envelope = xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({
      tx: new xdr.Transaction({
        sourceAccount: tx.sourceAccount,
        fee: tx.fee,
        seqNum: tx.seqNum,
        cond: tx.cond,
        memo: tx.memo,
        operations: [operation],
        ext: tx.ext,
      }),
      signatures: [],
    }),
  );
  return new Transaction(envelope.toXdr("base64"), base.networkPassphrase);
}
