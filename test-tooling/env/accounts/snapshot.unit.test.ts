import { assertEquals, assertThrows } from "@std/assert";
import { xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { creationEventGroups } from "colibri-env-internal/accounts/snapshot.ts";
import * as ERROR from "colibri-env-internal/rpc/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);

/** Receipt-projection boundary data; this does not replace Rust replay/Core proof. */
function receipt(): Record<string, unknown> {
  const metadata = xdr.TransactionMeta.v4(
    new xdr.TransactionMetaV4({
      ext: xdr.ExtensionPoint.v0(),
      txChangesBefore: [],
      txChangesAfter: [],
      operations: [],
      sorobanMeta: null,
      events: [],
      diagnosticEvents: [],
    }),
  );
  return {
    status: "SUCCESS",
    resultXdr: new xdr.TransactionResult({
      feeCharged: 100n,
      result: xdr.TransactionResultResult.txSuccess([]),
      ext: xdr.TransactionResultExt.v0(),
    }).toXDR("base64"),
    resultMetaXdr: metadata.toXDR("base64"),
    classicReplay: { witness: "AQ==", feeChanges: "AAAAAA==" },
    envelopeAuth: "enforce",
    diagnosticEventsXdr: [],
    events: { contractEventsXdr: [], transactionEventsXdr: [] },
  };
}

describe("Classic account receipt projection validation", () => {
  it("requires native success and the persisted status to agree", () => {
    const row = receipt();
    assertEquals(creationEventGroups(row), []);
    row.status = "FAILED";
    assertThrows(
      () => creationEventGroups(row),
      ERROR.INVALID_PARAMS,
      "Inconsistent native Classic receipt",
    );
  });

  it("requires explicit retained envelope authorization policy", () => {
    for (const policy of [undefined, null, "implicit", "mock"]) {
      const row = receipt();
      row.envelopeAuth = policy;
      assertThrows(
        () => creationEventGroups(row),
        ERROR.INVALID_PARAMS,
        "authorization policy evidence",
      );
    }
    const row = receipt();
    row.envelopeAuth = "bypass";
    assertEquals(creationEventGroups(row), []);
  });

  it("rejects inconsistent diagnostic, operation and transaction event copies", () => {
    const diagnostic = receipt();
    diagnostic.diagnosticEventsXdr = ["AQ=="];
    const operation = receipt();
    operation.events = {
      contractEventsXdr: [["AQ=="]],
      transactionEventsXdr: [],
    };
    const transaction = receipt();
    transaction.events = {
      contractEventsXdr: [],
      transactionEventsXdr: ["AQ=="],
    };
    for (const row of [diagnostic, operation, transaction]) {
      assertThrows(
        () => creationEventGroups(row),
        ERROR.INVALID_PARAMS,
        "event copies disagree",
      );
    }
  });
});
