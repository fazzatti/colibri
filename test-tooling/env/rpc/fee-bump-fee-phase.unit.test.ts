/** Fee-phase boundary checks; controlled projections are not new application parity. */
import { assert, assertEquals, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { FeeBumpTransaction, Transaction, xdr } from "stellar-sdk";
import corpus from "colibri-internal/env-engine/fixtures/soroban-fee-bump-application-core-reference.json" with {
  type: "json",
};
import { validateFeeMetadata } from "@/env/rpc/snapshot-fees.ts";
import type { ModeledTransaction } from "@/env/transactions/validation.ts";
import * as ERROR from "@/env/rpc/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);

function fixture() {
  const row = corpus.cases.find((value) =>
    value.protocol === 29 && value.name === "distinct-payer-restore-refund"
  );
  assert(row?.closedHeaderXdr && row.resultMetaXdr);
  const tx = new FeeBumpTransaction(row.envelopeXdr, corpus.networkPassphrase);
  const inner = tx.innerTransaction.toEnvelope();
  assert(inner.type === "envelopeTypeTx");
  const resource = inner.value.tx.ext;
  assert(resource.type === "sorobanData");
  const header = xdr.LedgerHeader.fromXDR(row.closedHeaderXdr, "base64");
  const result = xdr.TransactionResult.fromXDR(row.resultXdr, "base64");
  const decoded = xdr.TransactionMeta.fromXDR(row.resultMetaXdr, "base64");
  assert(decoded.type === "v4");
  assertEquals(inner.value.tx.operations[0].body.type, "restoreFootprint");
  assertEquals(resource.value.resources.footprint.readOnly.length, 0);
  assertEquals(resource.value.resources.footprint.readWrite.length, 0);
  const inclusion = 2n * BigInt(header.baseFee);
  const nonRefundable = result.feeCharged - inclusion;
  assert(nonRefundable >= 0n && nonRefundable <= resource.value.resourceFee);
  const sourceBefore = xdr.LedgerEntry.fromXDR(row.sourceBefore, "base64");
  const payerBefore = xdr.LedgerEntry.fromXDR(row.payerBefore, "base64");
  const sourceAfter = xdr.LedgerEntry.fromXDR(row.sourceAfter, "base64");
  const payerAfter = xdr.LedgerEntry.fromXDR(row.payerAfter, "base64");
  const reserved = payerBefore.toXdrObject();
  assert(reserved.data.type === 0);
  reserved.lastModifiedLedgerSeq = header.ledgerSeq;
  reserved.data.account.balance -= resource.value.resourceFee + inclusion;
  const payerReserved = xdr.LedgerEntry.fromXdrObject(reserved);
  // The Core RPC wire projection starts after reservation. This isolated helper
  // checks the native reservation/sequence/refund phases retained by the model.
  const meta = decoded.value.toXdrObject();
  // Core wire metadata does not promise this model-specific fee block. This is
  // controlled unit input for an empty restore: no rent/events, minimum inclusion
  // and a conserved resource refund. Real native projection is checked by the
  // separate RPC/Core integration suite, not inferred from this reconstruction.
  meta.sorobanMeta = new xdr.SorobanTransactionMetaV2({
    ext: xdr.SorobanTransactionMetaExt.v1(
      new xdr.SorobanTransactionMetaExtV1({
        ext: xdr.ExtensionPoint.v0(),
        totalNonRefundableResourceFeeCharged: nonRefundable,
        totalRefundableResourceFeeCharged: 0n,
        rentFeeCharged: 0n,
      }),
    ),
    returnValue: null,
  }).toXdrObject();
  meta.txChangesBefore = [
    xdr.LedgerEntryChange.ledgerEntryState(payerBefore),
    xdr.LedgerEntryChange.ledgerEntryUpdated(payerReserved),
    xdr.LedgerEntryChange.ledgerEntryState(sourceBefore),
    xdr.LedgerEntryChange.ledgerEntryUpdated(sourceAfter),
  ].map((change) => change.toXdrObject());
  meta.txChangesAfter = nonRefundable === resource.value.resourceFee ? [] : [
    xdr.LedgerEntryChange.ledgerEntryState(payerReserved),
    xdr.LedgerEntryChange.ledgerEntryUpdated(payerAfter),
  ].map((change) => change.toXdrObject());
  return {
    tx,
    result,
    meta: xdr.TransactionMetaV4.fromXdrObject(meta),
    header,
  };
}

function check(f: ReturnType<typeof fixture>, tx = f.tx) {
  validateFeeMetadata(
    f.result,
    f.meta,
    tx,
    f.header.ledgerSeq,
    f.header.scpValue.closeTime,
    true,
  );
}

describe("Separate fee-bump payer and inner-source metadata", () => {
  it("accepts the conserved reservation/refund and sequence phases without mutating them", () => {
    const f = fixture();
    const before = [f.tx.toXDR(), f.result.toXDR(), f.meta.toXDR()];
    check(f);
    assertEquals([f.tx.toXDR(), f.result.toXDR(), f.meta.toXDR()], before);
  });

  it("requires insufficient receive capacity before suppressing a v0 outer-payer refund", () => {
    // Controlled model metadata exercises the no-liabilities account variant;
    // this does not claim another native/Core application comparison.
    for (const enoughCapacity of [false, true]) {
      const f = fixture();
      const meta = f.meta.toXdrObject();
      const before = meta.txChangesBefore[0];
      const reserved = meta.txChangesBefore[1];
      assert(before.type === 3 && before.state.data.type === 0);
      assert(reserved.type === 1 && reserved.updated.data.type === 0);
      before.state.data.account.ext = { v: 0 };
      reserved.updated.data.account.ext = { v: 0 };
      const held = before.state.data.account.balance -
        reserved.updated.data.account.balance;
      const requested = held - f.result.feeCharged;
      assert(requested > 0n);
      const post = xdr.LedgerEntry.fromXDR(
        xdr.LedgerEntry.fromXdrObject(reserved.updated).toXDR(),
      ).toXdrObject();
      assert(post.data.type === 0);
      post.data.account.balance = (1n << 63n) - 1n - requested +
        (enoughCapacity ? 0n : 1n);
      meta.operations = [{
        ext: { v: 0 },
        events: [],
        changes: [
          { type: 3, state: reserved.updated },
          { type: 1, updated: post },
        ],
      }];
      meta.txChangesAfter = [];
      f.meta = xdr.TransactionMetaV4.fromXdrObject(meta);
      f.result = xdr.TransactionResult.fromXdrObject({
        ...f.result.toXdrObject(),
        feeCharged: held,
      });
      const original = [f.tx.toXDR(), f.result.toXDR(), f.meta.toXDR()];
      if (enoughCapacity) {
        assertThrows(
          () => check(f),
          ERROR.INVALID_PARAMS,
          "Retained refund refusal lacks receive-capacity evidence",
        );
      } else check(f);
      assertEquals([f.tx.toXDR(), f.result.toXDR(), f.meta.toXDR()], original);
    }
  });

  it("rejects charging the inner source in an otherwise well-formed outer-payer fee history", () => {
    const f = fixture();
    check(f);
    const meta = f.meta.toXdrObject();
    const changed = meta.txChangesBefore[3];
    assert(changed.type === 1 && changed.updated.data.type === 0);
    changed.updated.data.account.balance -= 1n;
    f.meta = xdr.TransactionMetaV4.fromXdrObject(meta);
    const before = f.meta.toXDR();
    assertThrows(
      () => check(f),
      ERROR.INVALID_PARAMS,
      "Inner transaction source was charged the outer payer's fee",
    );
    assertEquals(f.meta.toXDR(), before);
  });

  it("rejects truncated, odd and oversized cleanup phase histories without mutating their fee evidence", () => {
    const f = fixture();
    check(f);
    const original = f.meta.toXdrObject();
    // This isolated shape control preserves otherwise valid envelope/result/fee
    // fields. Native application authority is established by the Core suites.
    for (const count of [0, 2, 3, 5, 15, 16]) {
      const meta = xdr.TransactionMetaV4.fromXdrObject({
        ...original,
        txChangesBefore: Array.from(
          { length: count },
          (_, n) =>
            original.txChangesBefore[n % original.txChangesBefore.length],
        ),
      });
      const before = [f.tx.toXDR(), f.result.toXDR(), meta.toXDR()];
      assertThrows(
        () =>
          validateFeeMetadata(
            f.result,
            meta,
            f.tx,
            f.header.ledgerSeq,
            f.header.scpValue.closeTime,
            true,
            true,
          ),
        ERROR.INVALID_PARAMS,
        "Invalid native cleanup phase count",
      );
      assertEquals([f.tx.toXDR(), f.result.toXDR(), meta.toXDR()], before);
    }
    check(f);
  });

  it("rejects a legacy SDK envelope before trusting its metadata as a Soroban inner transaction", () => {
    const f = fixture();
    const envelope = f.tx.innerTransaction.toEnvelope();
    assert(envelope.type === "envelopeTypeTx");
    const inner = envelope.value.tx;
    assert(inner.sourceAccount.type === "keyTypeEd25519");
    const v0 = xdr.TransactionEnvelope.envelopeTypeTxV0(
      new xdr.TransactionV0Envelope({
        tx: new xdr.TransactionV0({
          sourceAccountEd25519: inner.sourceAccount.value.toBytes(),
          fee: inner.fee,
          seqNum: inner.seqNum,
          timeBounds: null,
          memo: inner.memo,
          operations: inner.operations,
          ext: xdr.TransactionV0Ext.v0(),
        }),
        signatures: [],
      }),
    );
    const legacy = new Transaction(v0, corpus.networkPassphrase);
    const before = [legacy.toXDR(), f.result.toXDR(), f.meta.toXDR()];
    // Deliberately cross the pure helper's typed boundary with a real SDK V0;
    // public parsing still rejects this input and no native application occurs.
    assertThrows(
      () =>
        validateFeeMetadata(
          f.result,
          f.meta,
          legacy as ModeledTransaction,
          f.header.ledgerSeq,
          f.header.scpValue.closeTime,
          true,
        ),
      ERROR.INVALID_PARAMS,
      "Expected the original Soroban inner envelope",
    );
    assertEquals([legacy.toXDR(), f.result.toXDR(), f.meta.toXDR()], before);
  });
});
