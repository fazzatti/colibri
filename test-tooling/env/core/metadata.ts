import { Buffer } from "node:buffer";
import { Address, xdr } from "stellar-sdk";
import * as ERROR from "@/env/core/error.ts";
import type { CoreLedger, CoreTransaction } from "@/env/core/types.ts";

/** Base64 encodes binary XDR in Node and Deno without JSON number conversion. */
export function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}
/** Hex encodes a binary hash. */
export function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

/**
 * Decode complete RFC5531 record-marked XDR frames, including fragments. A final
 * partial frame is left for the next read. Malformed complete XDR is rejected.
 */
export function parseMetadata(bytes: Uint8Array): xdr.LedgerCloseMeta[] {
  const records: xdr.LedgerCloseMeta[] = [];
  let offset = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    while (offset < bytes.length) {
      const fragments: Uint8Array[] = [];
      let size = 0;
      let final = false;
      while (!final) {
        if (offset + 4 > bytes.length) return records;
        const marker = view.getUint32(offset);
        const count = marker & 0x7fffffff;
        offset += 4;
        size += count;
        if (size > 64 * 1024 * 1024) {
          throw new ERROR.INVALID_METADATA(
            "Core metadata record exceeds 64 MiB.",
          );
        }
        if (offset + count > bytes.length) return records;
        fragments.push(bytes.subarray(offset, offset + count));
        offset += count;
        final = (marker >>> 31) === 1;
      }
      records.push(xdr.LedgerCloseMeta.fromXDR(Buffer.concat(fragments)));
    }
    return records;
  } catch (cause) {
    if (cause instanceof ERROR.INVALID_METADATA) throw cause;
    throw new ERROR.INVALID_METADATA(
      "Malformed Core LedgerCloseMeta XDR.",
      cause,
    );
  }
}

/** Convert only actual Core header and close metadata to a plain read result. */
export function ledger(record: xdr.LedgerCloseMeta): CoreLedger {
  const header = record.value.ledgerHeader;
  return {
    id: hex(header.hash.toXdrObject()),
    sequence: header.header.ledgerSeq,
    protocolVersion: header.header.ledgerVersion,
    closeTime: String(header.header.scpValue.closeTime),
    headerXdr: base64(header.header.toXDR()),
    headerHistoryXdr: base64(header.toXDR()),
    metadataXdr: base64(record.toXDR()),
    feePool: String(header.header.feePool),
    baseFee: header.header.baseFee,
    maxTxSetSize: header.header.maxTxSetSize,
  };
}

/** Account index reconstructed from canonical metadata, never a JS apply engine. */
export function accounts(
  records: readonly xdr.LedgerCloseMeta[],
): Map<string, xdr.LedgerEntry> {
  const result = new Map<string, xdr.LedgerEntry>();
  const apply = (changes: readonly xdr.LedgerEntryChange[]) => {
    for (const change of changes) {
      if (
        change.type === "ledgerEntryCreated" ||
        change.type === "ledgerEntryUpdated" ||
        change.type === "ledgerEntryRestored"
      ) {
        const entry = change.value;
        if (entry.data.type === "account") {
          result.set(
            Address.fromScAddress(
              xdr.ScAddress.scAddressTypeAccount(entry.data.value.accountId),
            ).toString(),
            entry,
          );
        }
      } else if (
        change.type === "ledgerEntryRemoved" && change.value.type === "account"
      ) {
        result.delete(
          Address.fromScAddress(
            xdr.ScAddress.scAddressTypeAccount(change.value.value.accountId),
          ).toString(),
        );
      }
    }
  };
  for (const record of records) {
    const transactions = record.value.txProcessing;
    for (const transaction of transactions) apply(transaction.feeProcessing);
    for (const transaction of transactions) {
      const meta = transaction.txApplyProcessing;
      switch (meta.type) {
        case "operations":
          for (const operation of meta.value) apply(operation.changes);
          break;
        case "v1":
          apply(meta.value.txChanges);
          for (const operation of meta.value.operations) {
            apply(operation.changes);
          }
          break;
        default:
          apply(meta.value.txChangesBefore);
          for (const operation of meta.value.operations) {
            apply(operation.changes);
          }
          apply(meta.value.txChangesAfter);
      }
      if ("postTxApplyFeeProcessing" in transaction) {
        apply(transaction.postTxApplyFeeProcessing);
      }
    }
    for (const upgrade of record.value.upgradesProcessing) {
      apply(upgrade.changes);
    }
  }
  return result;
}

/** Find an inclusion result without predicting mempool acceptance or apply effects. */
export function transactionResult(
  records: readonly xdr.LedgerCloseMeta[],
  hash: string,
  envelopes: ReadonlyMap<string, string>,
): CoreTransaction | { status: "NOT_FOUND" } {
  for (const record of records) {
    const index = record.value.txProcessing.findIndex((transaction) =>
      hex(transaction.result.transactionHash.toXdrObject()) === hash
    );
    if (index < 0) continue;
    const processed = record.value.txProcessing[index];
    const envelope = envelopes.get(hash);
    if (!envelope) {
      throw new ERROR.INVALID_METADATA(
        "Included transaction is missing its submitted envelope.",
      );
    }
    const success = ["txSuccess", "txFeeBumpInnerSuccess"].includes(
      processed.result.result.result.type,
    );
    return {
      status: success ? "SUCCESS" : "FAILED",
      txHash: hash,
      ledger: record.value.ledgerHeader.header.ledgerSeq,
      createdAt: String(record.value.ledgerHeader.header.scpValue.closeTime),
      applicationOrder: index + 1,
      feeBump: xdr.TransactionEnvelope.fromXDR(envelope, "base64").type ===
        "envelopeTypeTxFeeBump",
      envelopeXdr: envelope,
      resultXdr: base64(processed.result.result.toXDR()),
      resultMetaXdr: base64(processed.txApplyProcessing.toXDR()),
      feeCharged: String(processed.result.result.feeCharged),
    };
  }
  return { status: "NOT_FOUND" };
}
