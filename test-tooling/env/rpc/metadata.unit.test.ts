import { assert, assertEquals, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { xdr } from "stellar-sdk";
import { b64 } from "@/env/engine/codec.ts";
import { BridgeFailure } from "@/env/error.ts";
import * as ERROR from "@/env/rpc/error.ts";
import { nativeMetadataFixtures } from "@/env/rpc/metadata-native-fixtures.test.ts";
import {
  nativeExtensionTtlFixtures,
  nativeRestoreTtlFixtures,
} from "@/env/rpc/metadata-ttl-fixtures.test.ts";
import { transactionReceipt } from "@/env/rpc/receipt.ts";
import { transactionWire } from "@/env/rpc/receipt-wire.ts";
import { operationChanges } from "@/env/rpc/operation-metadata.ts";
import { RpcModel } from "@/env/rpc/model.ts";
import { queryTransactions } from "@/env/rpc/query.ts";
import { receiptEvents } from "@/env/rpc/snapshot-receipt.ts";
import { parseTransaction, pendingTransaction } from "@/env/rpc/transaction.ts";
import type { AppliedTransactionReceipt } from "@/env/transactions/types.ts";
import type { StorageEffect } from "@/env/storage/types.ts";
import type { ModelTransaction } from "@/env/rpc/types.ts";

const { describe, it } = recordColibriTests(import.meta.url);
type Native = typeof nativeMetadataFixtures[number];

/** Test-only extraction of immutable Core evidence into the existing Rust receipt boundary. */
function fixture(native: Native) {
  const tx = parseTransaction(native.envelopeXdr, native.networkPassphrase);
  const result = xdr.TransactionResult.fromXdr(
    native.result.resultXdr,
    "base64",
  );
  assert(
    result.result.type === "txSuccess" || result.result.type === "txFailed",
  );
  const meta = xdr.TransactionMeta.fromXdr(
    native.result.resultMetaXdr,
    "base64",
  );
  assert(meta.type === "v4" && meta.value.sorobanMeta?.ext.type === "v1");
  const source = xdr.LedgerEntry.fromXdr(native.sourceBeforeXdr, "base64");
  const final = xdr.LedgerEntry.fromXdr(native.sourceAfterXdr, "base64");
  const updated = meta.value.txChangesBefore.find((c) =>
    c.type === "ledgerEntryUpdated"
  );
  assert(updated?.type === "ledgerEntryUpdated");
  const reserved = updated.value;
  assert(
    source.data.type === "account" && reserved.data.type === "account" &&
      final.data.type === "account",
  );
  const fields = meta.value.sorobanMeta.ext.value;
  const txData = tx.toEnvelope().value.tx.ext;
  assert(txData.type === "sorobanData");
  const refunded = final.data.value.balance - reserved.data.value.balance;
  const effects: StorageEffect[] = native.effects.map((e) => {
    const ttl = nativeRestoreTtlFixtures.find((row) =>
      row.protocol === native.protocol && row.label === native.label &&
      row.keyXdr === e.keyXdr
    );
    assert(ttl);
    assertEquals(ttl.txHash, native.result.txHash);
    return {
      kind: "restored",
      key: xdr.LedgerKey.fromXdr(e.keyXdr, "base64"),
      before: xdr.LedgerEntry.fromXdr(e.beforeXdr, "base64"),
      after: xdr.LedgerEntry.fromXdr(e.afterXdr, "base64"),
      beforeLocation: e.beforeLocation,
      afterLocation: "resident",
      beforeLiveUntilLedger: e.beforeLiveUntilLedger!,
      afterLiveUntilLedger: e.afterLiveUntilLedger!,
      beforeTtlEntry: xdr.LedgerEntry.fromXdr(ttl.beforeTtlEntryXdr, "base64"),
      afterTtlEntry: xdr.LedgerEntry.fromXdr(ttl.afterTtlEntryXdr, "base64"),
    };
  });
  const receipt: AppliedTransactionReceipt = {
    phase: "applied",
    success: result.result.type === "txSuccess",
    operation: tx.operations[0].type,
    basis: {
      engineId: "recorded-native-projection-test",
      protocol: native.protocol,
      configFingerprint: "0".repeat(64),
      ledger: native.afterLedger.sequence,
    },
    transactionResult: result,
    operationResult: result.result.value[0],
    returnValue: meta.value.sorobanMeta.returnValue ?? undefined,
    events: meta.value.operations.flatMap((op) => op.events),
    diagnostics: [...meta.value.diagnosticEvents],
    auth: [],
    effects,
    changes: effects.length
      ? effects.flatMap((e) => [
        xdr.LedgerEntryChange.ledgerEntryState(e.before!),
        xdr.LedgerEntryChange.ledgerEntryUpdated(e.after!),
      ])
      : meta.value.operations.flatMap((op) => op.changes),
    txChangesBefore: [xdr.LedgerEntryChange.ledgerEntryState(source), updated],
    txChangesAfter: refunded === 0n ? [] : [
      xdr.LedgerEntryChange.ledgerEntryState(reserved),
      xdr.LedgerEntryChange.ledgerEntryUpdated(final),
    ],
    fees: {
      basis: "declared-resources-actual-envelope",
      inclusionBid: BigInt(tx.fee) - txData.value.resourceFee,
      inclusionCharged: result.feeCharged -
        fields.totalNonRefundableResourceFeeCharged -
        fields.totalRefundableResourceFeeCharged,
      resourceAllowance: txData.value.resourceFee,
      nonRefundable: fields.totalNonRefundableResourceFeeCharged,
      refundableConsumed: fields.totalRefundableResourceFeeCharged,
      rent: fields.rentFeeCharged,
      refunded,
      charged: result.feeCharged,
    },
    packet: { meta: {}, blobs: [] },
  };
  const row = transactionReceipt(
    pendingTransaction(tx),
    native.afterLedger.sequence,
    BigInt(native.afterLedger.closeTime),
    1,
    receipt,
  ).transaction;
  return { native, tx, receipt, row };
}
function check(f: ReturnType<typeof fixture>, row: ModelTransaction = f.row) {
  return receiptEvents(
    row as unknown as Record<string, unknown>,
    row.status as "SUCCESS" | "FAILED",
    f.tx,
    BigInt(f.native.afterLedger.closeTime),
  );
}
function mutate(
  row: ModelTransaction,
  edit: (m: ReturnType<xdr.TransactionMetaV4["toXdrObject"]>) => void,
) {
  const decoded = xdr.TransactionMeta.fromXdr(row.resultMetaXdr, "base64");
  assert(decoded.type === "v4");
  const object = decoded.value.toXdrObject();
  edit(object);
  row.resultMetaXdr = b64(
    xdr.TransactionMeta.v4(xdr.TransactionMetaV4.fromXdrObject(object)).toXDR(),
  );
}

function extensionFixture(native: typeof nativeExtensionTtlFixtures[number]) {
  const receipt = fixture(nativeMetadataFixtures[0]).receipt;
  const effects: StorageEffect[] = native.effects.map((e) => ({
    kind: "extended",
    key: xdr.LedgerKey.fromXdr(e.keyXdr, "base64"),
    before: xdr.LedgerEntry.fromXdr(e.beforeXdr, "base64"),
    after: xdr.LedgerEntry.fromXdr(e.afterXdr, "base64"),
    beforeTtlEntry: xdr.LedgerEntry.fromXdr(e.beforeTtlEntryXdr, "base64"),
    afterTtlEntry: xdr.LedgerEntry.fromXdr(e.afterTtlEntryXdr, "base64"),
    beforeLocation: e.beforeLocation,
    afterLocation: e.afterLocation,
    beforeLiveUntilLedger: e.beforeLiveUntilLedger,
    afterLiveUntilLedger: e.afterLiveUntilLedger,
  }));
  return {
    ...receipt,
    operation: "extendFootprintTtl" as const,
    basis: {
      ...receipt.basis,
      protocol: native.protocol,
      ledger: native.ledger,
    },
    effects,
    changes: effects.flatMap((e) => [
      xdr.LedgerEntryChange.ledgerEntryState(e.before!),
      xdr.LedgerEntryChange.ledgerEntryUpdated(e.after!),
    ]),
  };
}

describe("Recorded native transaction metadata projection", () => {
  it("preserves six failed native operation/event arrays and the complete fee/refund witness", () => {
    const failures = nativeMetadataFixtures.filter((f) =>
      f.result.status === "FAILED"
    );
    assertEquals(failures.length, 6);
    for (const native of failures) {
      const f = fixture(native), before = JSON.stringify(f.row);
      assertEquals(check(f), { applied: true, events: [] });
      assertEquals(f.row.events?.contractEventsXdr, []);
      const wire = transactionWire(f.row);
      assertEquals(wire.resultMetaXdr, native.result.resultMetaXdr);
      assertEquals(wire.resultXdr, native.result.resultXdr);
      assertEquals(JSON.stringify(f.row), before);
      if (f.receipt.fees.refunded > 0n) {
        const broken = structuredClone(f.row);
        mutate(broken, (m) => {
          m.txChangesAfter = [];
        });
        assertThrows(() => check(f, broken), ERROR.INVALID_PARAMS);
      }
    }
  });

  it("rejects legacy empty failure operation/event groups, inserted changes and return values", () => {
    const f = fixture(
      nativeMetadataFixtures.find((n) =>
        n.label === "contract-error-rollback"
      )!,
    );
    for (const withChanges of [false, true]) {
      const row = structuredClone(f.row);
      mutate(row, (m) => {
        m.operations = [
          new xdr.OperationMetaV2({
            ext: xdr.ExtensionPoint.v0(),
            events: [],
            changes: withChanges ? [...f.receipt.txChangesBefore] : [],
          }).toXdrObject(),
        ];
      });
      assertThrows(() => check(f, row), ERROR.INVALID_PARAMS);
    }
    const copied = structuredClone(f.row);
    copied.events!.contractEventsXdr = [[]];
    assertThrows(() => check(f, copied), ERROR.INVALID_PARAMS);
    const returned = structuredClone(f.row);
    mutate(returned, (m) => {
      m.sorobanMeta!.returnValue = xdr.ScVal.scvVoid().toXdrObject();
    });
    assertThrows(() => check(f, returned), ERROR.INVALID_PARAMS);
  });

  it("matches all four exact native single-entry restore vectors including fresh TTL bytes", () => {
    const restored = nativeMetadataFixtures.filter((f) => f.effects.length);
    assertEquals(restored.length, 4);
    for (const native of restored) {
      const f = fixture(native), original = JSON.stringify(f.row);
      assertEquals(check(f).applied, true);
      assertEquals(
        transactionWire(f.row).resultMetaXdr,
        native.result.resultMetaXdr,
      );
      assertEquals(JSON.stringify(f.row), original);
      assertEquals(f.receipt.effects[0].beforeLocation, "archive");
    }
  });

  it("retains expired-resident entry timestamps, uses exact resulting TTL metadata and handles no-op restore", () => {
    const f = fixture(nativeMetadataFixtures.find((n) => n.effects.length)!);
    const e = f.receipt.effects[0];
    const resident: StorageEffect = {
      ...e,
      beforeLocation: "resident",
      after: e.before,
    };
    const changes = operationChanges({ ...f.receipt, effects: [resident] });
    assertEquals(
      changes[1].toXdr("base64"),
      xdr.LedgerEntryChange.ledgerEntryRestored(e.before!).toXdr("base64"),
    );
    assert(changes[0].type === "ledgerEntryRestored");
    assertEquals(
      changes[0].value.lastModifiedLedgerSeq,
      f.receipt.basis.ledger,
    );
    assertEquals(changes[0].value.toXDR(), e.afterTtlEntry!.toXDR());
    assertEquals(
      operationChanges({ ...f.receipt, effects: [], changes: [] }),
      [],
    );
  });

  it("fails closed on incomplete restore effects and preserves unrelated operation changes", () => {
    const f = fixture(nativeMetadataFixtures.find((n) => n.effects.length)!);
    const e = f.receipt.effects[0];
    const variants: Partial<StorageEffect>[] = [
      { kind: "updated" },
      { before: undefined },
      { after: undefined },
      { beforeLocation: "missing" },
      { afterLocation: "archive" },
      { beforeLiveUntilLedger: undefined },
      { beforeLiveUntilLedger: 0 },
      { beforeLiveUntilLedger: f.receipt.basis.ledger },
      { afterLiveUntilLedger: undefined },
      { afterLiveUntilLedger: f.receipt.basis.ledger - 1 },
      { afterLiveUntilLedger: 0x100000000 },
      { after: e.before },
      { beforeTtlEntry: undefined },
      { afterTtlEntry: undefined },
      { beforeTtlEntry: e.afterTtlEntry },
      { afterTtlEntry: e.beforeTtlEntry },
      {
        afterTtlEntry: new xdr.LedgerEntry({
          data: e.afterTtlEntry!.data,
          ext: e.afterTtlEntry!.ext,
          lastModifiedLedgerSeq: f.receipt.basis.ledger - 1,
        }),
      },
    ];
    for (const change of variants) {
      assertThrows(
        () =>
          operationChanges({ ...f.receipt, effects: [{ ...e, ...change }] }),
        BridgeFailure,
      );
    }
    assertEquals(
      operationChanges({ ...f.receipt, operation: "invokeHostFunction" }),
      f.receipt.changes,
    );
  });

  it("preserves resident restoration TTL extensions and creates archive restoration TTL extension zero", () => {
    const f = fixture(nativeMetadataFixtures.find((n) => n.effects.length)!);
    const e = f.receipt.effects[0];
    const extension = xdr.LedgerEntryExt.v1(
      new xdr.LedgerEntryExtensionV1({
        sponsoringId: null,
        ext: xdr.LedgerEntryExtensionV1Ext.v0(),
      }),
    );
    const withExtension = (entry: xdr.LedgerEntry) =>
      new xdr.LedgerEntry({
        lastModifiedLedgerSeq: entry.lastModifiedLedgerSeq,
        data: entry.data,
        ext: extension,
      });
    const beforeTtlEntry = withExtension(e.beforeTtlEntry!);
    const afterTtlEntry = withExtension(e.afterTtlEntry!);
    const resident: StorageEffect = {
      ...e,
      beforeLocation: "resident",
      after: e.before,
      beforeTtlEntry,
      afterTtlEntry,
    };
    const expected = xdr.LedgerEntryChange.ledgerEntryRestored(afterTtlEntry);
    assertEquals(
      operationChanges({ ...f.receipt, effects: [resident] })[0].toXDR(),
      expected.toXDR(),
    );
    assertThrows(
      () =>
        operationChanges({
          ...f.receipt,
          effects: [{ ...resident, afterTtlEntry: e.afterTtlEntry }],
        }),
      BridgeFailure,
    );
    assertEquals(
      operationChanges({ ...f.receipt, effects: [{ ...e, beforeTtlEntry }] })[0]
        .toXDR(),
      xdr.LedgerEntryChange.ledgerEntryRestored(e.afterTtlEntry!).toXDR(),
    );
    assertThrows(
      () =>
        operationChanges({
          ...f.receipt,
          effects: [{ ...e, beforeTtlEntry, afterTtlEntry }],
        }),
      BridgeFailure,
    );
  });

  it("matches both exact native extension STATE/UPDATED TTL records without unchanged code records", () => {
    assertEquals(nativeExtensionTtlFixtures.length, 2);
    for (const native of nativeExtensionTtlFixtures) {
      const receipt = extensionFixture(native);
      const meta = xdr.TransactionMeta.fromXdr(native.resultMetaXdr, "base64");
      assert(meta.type === "v4");
      const changes = operationChanges(receipt);
      assertEquals(
        changes.map((change) => change.toXdr("base64")),
        meta.value.operations.flatMap((op) => op.changes).map((change) =>
          change.toXdr("base64")
        ),
      );
      assertEquals(changes.length, 2);
      assert(changes[0].type === "ledgerEntryState");
      assert(changes[1].type === "ledgerEntryUpdated");
      assertEquals(
        changes[0].value.toXDR(),
        receipt.effects[0].beforeTtlEntry!.toXDR(),
      );
      assertEquals(
        changes[1].value.toXDR(),
        receipt.effects[0].afterTtlEntry!.toXDR(),
      );
      assertEquals([changes[0].value.data.type, changes[1].value.data.type], [
        "ttl",
        "ttl",
      ]);
      assertEquals(
        operationChanges({ ...receipt, effects: [], changes: [] }),
        [],
      );
    }
  });

  it("rejects incomplete extension provenance, changed code and inconsistent TTL transitions", () => {
    const receipt = extensionFixture(nativeExtensionTtlFixtures[0]);
    const e = receipt.effects[0];
    const updatedTtl = (modified: number, until: number) => {
      assert(e.afterTtlEntry?.data.type === "ttl");
      return new xdr.LedgerEntry({
        lastModifiedLedgerSeq: modified,
        ext: e.afterTtlEntry.ext,
        data: xdr.LedgerEntryData.ttl(
          new xdr.TtlEntry({
            keyHash: e.afterTtlEntry.data.value.keyHash,
            liveUntilLedgerSeq: until,
          }),
        ),
      });
    };
    const variants: Partial<StorageEffect>[] = [
      { kind: "updated" },
      { before: undefined },
      { after: undefined },
      { beforeLocation: "archive" },
      { afterLocation: "archive" },
      {
        after: new xdr.LedgerEntry({
          lastModifiedLedgerSeq: receipt.basis.ledger,
          data: e.after!.data,
          ext: e.after!.ext,
        }),
      },
      { beforeTtlEntry: undefined },
      { afterTtlEntry: undefined },
      { beforeTtlEntry: e.afterTtlEntry },
      { afterTtlEntry: e.beforeTtlEntry },
      { beforeLiveUntilLedger: undefined },
      { afterLiveUntilLedger: undefined },
      {
        beforeLiveUntilLedger: receipt.basis.ledger - 1,
        beforeTtlEntry: updatedTtl(
          receipt.basis.ledger - 2,
          receipt.basis.ledger - 1,
        ),
      },
      {
        afterLiveUntilLedger: e.beforeLiveUntilLedger,
        afterTtlEntry: updatedTtl(
          receipt.basis.ledger,
          e.beforeLiveUntilLedger!,
        ),
      },
      {
        afterTtlEntry: updatedTtl(
          receipt.basis.ledger - 1,
          e.afterLiveUntilLedger!,
        ),
      },
      {
        afterTtlEntry: new xdr.LedgerEntry({
          lastModifiedLedgerSeq: receipt.basis.ledger,
          data: e.afterTtlEntry!.data,
          ext: xdr.LedgerEntryExt.v1(
            new xdr.LedgerEntryExtensionV1({
              sponsoringId: null,
              ext: xdr.LedgerEntryExtensionV1Ext.v0(),
            }),
          ),
        }),
      },
    ];
    for (const patch of variants) {
      assertThrows(
        () => operationChanges({ ...receipt, effects: [{ ...e, ...patch }] }),
        BridgeFailure,
      );
    }
  });

  it("rejects malformed retained wire phases and leaves admission rejection metadata unchanged", () => {
    const f = fixture(nativeMetadataFixtures[0]);
    const old = structuredClone(f.row);
    old.resultMetaXdr = b64(xdr.TransactionMeta.operations([]).toXDR());
    assertThrows(() => transactionWire(old), BridgeFailure);
    for (
      const changes of [
        [],
        [f.receipt.txChangesBefore[0]],
        [...f.receipt.txChangesBefore].reverse(),
      ]
    ) {
      const row = structuredClone(f.row);
      mutate(row, (m) => {
        m.txChangesBefore = changes.map((c) => c.toXdrObject());
      });
      assertThrows(() => transactionWire(row), BridgeFailure);
    }
    const admission = structuredClone(f.row);
    mutate(admission, (m) => {
      m.sorobanMeta = null;
      m.txChangesBefore = [];
      m.txChangesAfter = [];
    });
    assertEquals(transactionWire(admission), admission);
  });

  it("uses identical query-list projection without mutating the retained settlement record", () => {
    for (
      const native of nativeMetadataFixtures.filter((f) =>
        f.result.status === "FAILED" || f.effects.length
      )
    ) {
      const f = fixture(native),
        before = JSON.stringify(f.row),
        ledger = native.afterLedger.sequence;
      const listed = queryTransactions([{
        sequence: ledger,
        timestamp: native.afterLedger.closeTime,
        transactions: [f.row],
        events: [],
      }], {
        latestLedger: ledger,
        oldestLedger: ledger,
        latestLedgerCloseTime: Number(native.afterLedger.closeTime),
        oldestLedgerCloseTime: Number(native.afterLedger.closeTime),
      }, { startLedger: ledger });
      const single = Reflect.apply(
        Reflect.get(RpcModel.prototype, "getTransaction"),
        {
          ledgers: [{ sequence: ledger, transactions: [f.row] }],
          ingested: ledger,
        },
        [{ hash: f.row.txHash }, {
          latestLedger: ledger,
          oldestLedger: ledger,
        }],
      );
      assert(
        single !== null && typeof single === "object" &&
          "resultMetaXdr" in single && "resultXdr" in single,
      );
      assert(listed.transactions !== null);
      assertEquals(single.resultMetaXdr, listed.transactions[0].resultMetaXdr);
      assertEquals(single.resultXdr, listed.transactions[0].resultXdr);
      assertEquals(listed.transactions, [transactionWire(f.row)]);
      assertEquals(JSON.stringify(f.row), before);
      assertEquals(check(f).applied, true);
    }
  });
});
