import { xdr } from "stellar-sdk";
import * as ERROR from "@/env/rpc/error.ts";
import * as validate from "@/env/rpc/validation.ts";
import { b64, unb64 } from "@/env/engine/codec.ts";

/** Check duplicate wire projections; Rust replay owns transaction and ledger rules. @internal */
export function creationEventGroups(
  row: Record<string, unknown>,
): xdr.ContractEvent[][] {
  const result = xdr.TransactionResult.fromXDR(
    validate.base64(row.resultXdr, "result"),
    "base64",
  );
  const meta = xdr.TransactionMeta.fromXDR(
    validate.base64(row.resultMetaXdr, "metadata"),
    "base64",
  );
  if (
    meta.type !== "v4" || meta.value.sorobanMeta !== null ||
    (["txSuccess", "txFeeBumpInnerSuccess"].includes(result.result.type)) !==
      (row.status === "SUCCESS")
  ) {
    throw new ERROR.INVALID_PARAMS("Inconsistent native Classic receipt");
  }
  if (row.classicBatch !== undefined) {
    if (row.classicReplay !== undefined) {
      throw new ERROR.INVALID_PARAMS("Ambiguous Classic replay evidence");
    }
    const batch = validate.object(row.classicBatch, "Classic batch reference");
    validate.fields(
      batch,
      ["inputIndex", "feeChanges"],
      "Classic batch reference",
    );
    validate.integer(
      batch.inputIndex,
      "Classic batch input index",
      0,
      0xffffffff,
    );
    xdr.decodeArray(
      xdr.LedgerEntryChange,
      unb64(validate.base64(batch.feeChanges, "Classic batch fee changes")),
    );
  } else {
    const witness = validate.object(row.classicReplay, "Classic replay");
    validate.fields(witness, ["witness", "feeChanges"], "Classic replay");
    validate.base64(witness.witness, "Classic prestate");
    validate.base64(witness.feeChanges, "Classic fee changes");
  }
  if (row.envelopeAuth !== "enforce" && row.envelopeAuth !== "bypass") {
    throw new ERROR.INVALID_PARAMS(
      "Missing native Classic authorization policy evidence",
    );
  }
  const events = validate.object(row.events, "events");
  const groups = meta.value.operations.map((op) => op.events);
  for (
    const [actual, expected] of [
      [
        row.diagnosticEventsXdr,
        meta.value.diagnosticEvents.map((e) => b64(e.toXDR())),
      ],
      [
        events.contractEventsXdr,
        groups.map((group) => group.map((e) => b64(e.toXDR()))),
      ],
      [
        events.transactionEventsXdr,
        meta.value.events.map((e) => b64(e.toXDR())),
      ],
    ]
  ) {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new ERROR.INVALID_PARAMS(
        "Classic event copies disagree with native metadata",
      );
    }
  }
  return groups;
}
