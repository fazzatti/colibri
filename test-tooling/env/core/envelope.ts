import { Buffer } from "node:buffer";
import { hash, xdr } from "stellar-sdk";

/** Wire identity only. Operation semantics and signature validation belong to Core. */
export function coreEnvelopeHash(
  encoded: string,
  networkPassphrase: string,
): string {
  const envelope = xdr.TransactionEnvelope.fromXDR(encoded, "base64");
  let taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction;
  if (envelope.type === "envelopeTypeTxFeeBump") {
    taggedTransaction = xdr.TransactionSignaturePayloadTaggedTransaction
      .envelopeTypeTxFeeBump(envelope.value.tx);
  } else {
    let tx: xdr.Transaction;
    if (envelope.type === "envelopeTypeTx") tx = envelope.value.tx;
    else {
      // Same V0 wire promotion as SDK17.2.1 Transaction.signatureBase: restore
      // the Ed25519 AccountID discriminant before constructing the payload.
      const body = envelope.value.tx.toXDR(),
        promoted = new Uint8Array(body.length + 4);
      promoted.set(body, 4);
      tx = xdr.Transaction.fromXDR(promoted);
    }
    taggedTransaction = xdr.TransactionSignaturePayloadTaggedTransaction
      .envelopeTypeTx(tx);
  }
  return Buffer.from(
    hash(
      new xdr.TransactionSignaturePayload({
        networkId: xdr.Hash.fromXdrObject(hash(networkPassphrase)),
        taggedTransaction,
      }).toXDR(),
    ),
  ).toString("hex");
}
