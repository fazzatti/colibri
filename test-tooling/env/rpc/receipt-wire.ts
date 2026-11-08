import { xdr } from "stellar-sdk";
import { b64 } from "@/env/engine/codec.ts";
import * as ERROR from "@/env/error.ts";
import type {
  ModelTransaction,
  NativeRawTransactionInfo,
} from "@/env/rpc/types.ts";

/** Move only the source STATE to the observed post-reservation, pre-sequence phase. */
function afterReservation(
  changes: readonly xdr.LedgerEntryChange[],
  ledger: number,
): { state: xdr.LedgerEntry; changes: xdr.LedgerEntryChange[] } {
  const [state, updated] = changes;
  if (
    changes.length !== 2 || state.type !== "ledgerEntryState" ||
    updated.type !== "ledgerEntryUpdated" ||
    state.value.data.type !== "account" ||
    updated.value.data.type !== "account"
  ) {
    throw new ERROR.BridgeFailure(
      "Wire metadata requires retained source fee phases",
    );
  }
  // Use Rust's actual reservation balance; do not calculate another fee here.
  const before = new xdr.LedgerEntry({
    lastModifiedLedgerSeq: ledger,
    data: xdr.LedgerEntryData.account(xdr.AccountEntry.fromXdrObject({
      ...state.value.data.value.toXdrObject(),
      balance: updated.value.data.value.balance,
    })),
    ext: state.value.ext,
  });
  return {
    state: before,
    changes: [xdr.LedgerEntryChange.ledgerEntryState(before), updated],
  };
}

/** Legacy reservation layout has an outer payer load before inner sequence.
 * Explicit one-time cleanup uses its separate Native phase stream below. */
function feeBumpReservation(
  changes: readonly xdr.LedgerEntryChange[],
  ledger: number,
): xdr.LedgerEntryChange[] {
  if (changes.length !== 2 && changes.length !== 4) {
    throw new ERROR.BridgeFailure(
      "Wire fee-bump metadata requires payer/source account phases",
    );
  }
  const reserved = afterReservation(changes.slice(0, 2), ledger);
  return [
    xdr.LedgerEntryChange.ledgerEntryState(reserved.state),
    xdr.LedgerEntryChange.ledgerEntryUpdated(reserved.state),
    ...(changes.length === 2 ? reserved.changes : changes.slice(2)),
  ];
}

/** Native cleanup emits Core's pre-apply phases after its separate fee pair.
 * Their exact content is checked by Rust before publication and snapshot restore. */
function cleanupWire(
  changes: readonly xdr.LedgerEntryChange[],
): xdr.LedgerEntryChange[] {
  if (
    changes.length < 4 || changes.length > 14 || changes.length % 2 !== 0 ||
    changes[0].type !== "ledgerEntryState" ||
    changes[1].type !== "ledgerEntryUpdated"
  ) {
    throw new ERROR.BridgeFailure("Invalid native signer cleanup wire phases");
  }
  return changes.slice(2);
}

/**
 * Project supported P28/P29 RPC transaction metadata without changing the retained
 * snapshot witness. Core records the later refund in LedgerCloseMeta's separate
 * postTxApplyFeeProcessing, outside the RPC TransactionMeta. TTL update metadata
 * remains qualified by the modeled operation's available provenance.
 */
export function transactionWire(
  row: ModelTransaction,
): NativeRawTransactionInfo {
  const wire = structuredClone(row);
  delete wire.classicReplay;
  delete wire.classicBatch;
  delete wire.ledgerBatch;
  delete wire.envelopeAuth;
  delete wire.operationAuthorization;
  delete wire.accountCommit;
  delete wire.signerCleanup;
  const decoded = xdr.TransactionMeta.fromXDR(row.resultMetaXdr, "base64");
  if (decoded.type !== "v4") {
    throw new ERROR.BridgeFailure(
      "Wire metadata requires retained v4 metadata",
    );
  }
  const meta = decoded.value;
  const projected = row.ledgerBatch !== undefined || meta.sorobanMeta === null
    ? meta
    : xdr.TransactionMetaV4.fromXdrObject({
      ...meta.toXdrObject(),
      txChangesBefore: (row.signerCleanup === 1
        ? cleanupWire(meta.txChangesBefore)
        : row.feeBump
        ? feeBumpReservation(meta.txChangesBefore, row.ledger)
        : afterReservation(meta.txChangesBefore, row.ledger).changes).map((
          c,
        ) =>
          c.toXdrObject()
        ),
      txChangesAfter: [],
    });
  wire.resultMetaXdr = b64(xdr.TransactionMeta.v4(projected).toXDR());
  return wire;
}
