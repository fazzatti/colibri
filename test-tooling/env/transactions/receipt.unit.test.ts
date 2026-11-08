import { assert, assertEquals, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Address, hash, Keypair, SorobanDataBuilder, xdr } from "stellar-sdk";
import * as ERROR from "@/env/error.ts";
import type { Packet } from "@/env/engine/packet.ts";
import {
  decodeLedgerChanges,
  decodeTransactionApply,
  decodeTransactionSimulation,
  decodeTransactionValidation,
} from "@/env/transactions/receipt.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const context = {
  engineId: "transaction-response-fixture",
  protocol: 29,
  sequence: 100,
};
const fingerprint = "cd".repeat(32);
const value = xdr.ScVal.scvU32(7);
const successHash = hash(
  new xdr.InvokeHostFunctionSuccessPreImage({ returnValue: value, events: [] })
    .toXDR(),
);
const operation = (kind: string, success = true) =>
  xdr.OperationResult.opInner(
    kind === "restoreFootprint"
      ? xdr.OperationResultTr.restoreFootprint(
        success
          ? xdr.RestoreFootprintResult.restoreFootprintSuccess()
          : xdr.RestoreFootprintResult.restoreFootprintResourceLimitExceeded(),
      )
      : kind === "extendFootprintTtl"
      ? xdr.OperationResultTr.extendFootprintTtl(
        success
          ? xdr.ExtendFootprintTtlResult.extendFootprintTtlSuccess()
          : xdr.ExtendFootprintTtlResult
            .extendFootprintTtlResourceLimitExceeded(),
      )
      : xdr.OperationResultTr.invokeHostFunction(
        success
          ? xdr.InvokeHostFunctionResult.invokeHostFunctionSuccess(successHash)
          : xdr.InvokeHostFunctionResult.invokeHostFunctionTrapped(),
      ),
  );
const result = (op: xdr.OperationResult, success = true, charged = 120n) =>
  new xdr.TransactionResult({
    feeCharged: charged,
    result: success
      ? xdr.TransactionResultResult.txSuccess([op])
      : xdr.TransactionResultResult.txFailed([op]),
    ext: xdr.TransactionResultExt.v0(),
  });
const applied = (kind = "restoreFootprint", success = true): Packet => ({
  meta: {
    phase: "applied",
    success,
    operation: kind,
    transactionResult: 0,
    operationResult: 1,
    ...(kind === "invokeHostFunction" && success ? { value: 2 } : {}),
    sequence: 100,
    configurationFingerprint: fingerprint,
    auth: [],
    events: [],
    diagnostics: [],
    effects: [],
    changes: [],
    operationChanges: [],
    txChangesBefore: [],
    txChangesAfter: [],
    fees: {
      basis: "declared-resources-actual-envelope",
      inclusionBid: "100",
      inclusionCharged: "100",
      resourceAllowance: "50",
      nonRefundable: "20",
      refundableConsumed: "0",
      rent: "0",
      refunded: "30",
      charged: "120",
    },
  },
  blobs: [
    result(operation(kind, success), success).toXDR(),
    operation(kind, success).toXDR(),
    value.toXDR(),
  ],
});
const rejected = (): Packet => ({
  meta: {
    accepted: false,
    phase: "rejected",
    success: false,
    transactionResult: 0,
    diagnostics: [],
  },
  blobs: [
    new xdr.TransactionResult({
      feeCharged: 0n,
      result: xdr.TransactionResultResult.txBadAuth(),
      ext: xdr.TransactionResultExt.v0(),
    }).toXDR(),
  ],
});

describe("Env transaction outcome response boundary", () => {
  it("rejects a successful nested fee-bump result disguised as an admission rejection", () => {
    const packet = rejected();
    packet.blobs[0] = new xdr.TransactionResult({
      feeCharged: 0n,
      result: xdr.TransactionResultResult.txFeeBumpInnerSuccess(
        new xdr.InnerTransactionResultPair({
          transactionHash: new Uint8Array(32),
          result: new xdr.InnerTransactionResult({
            feeCharged: 0n,
            result: xdr.InnerTransactionResultResult.txSuccess([
              operation("restoreFootprint"),
            ]),
            ext: xdr.InnerTransactionResultExt.v0(),
          }),
        }),
      ),
      ext: xdr.TransactionResultExt.v0(),
    }).toXDR();
    assertThrows(
      () => decodeTransactionValidation(packet, context),
      ERROR.BridgeFailure,
    );
    assertThrows(
      () => decodeTransactionApply(packet, context),
      ERROR.BridgeFailure,
    );
  });
  it("rejects a valid non-account XDR entry used as an operation-account authorization prestate", () => {
    const packet = applied();
    const entry = new xdr.LedgerEntry({
      lastModifiedLedgerSeq: 99,
      data: xdr.LedgerEntryData.data(
        new xdr.DataEntry({
          accountId: Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(117))
            .xdrPublicKey(),
          dataName: "not-an-account",
          dataValue: new Uint8Array(),
          ext: xdr.DataEntryExt.v0(),
        }),
      ),
      ext: xdr.LedgerEntryExt.v0(),
    });
    packet.meta.operationAuthorizationContext = {
      version: 1,
      prestate: packet.blobs.length,
    };
    packet.blobs.push(entry.toXDR());
    assertThrows(
      () => decodeTransactionApply(packet, context),
      ERROR.BridgeFailure,
      "Invalid operation account prestate",
    );
  });

  it("accepts an absent optional duplicate operation result while retaining the original native result", () => {
    const packet = applied();
    delete packet.meta.operationResult;
    const receipt = decodeTransactionApply(packet, context);
    assert(receipt.phase === "applied");
    assertEquals(receipt.operationResult.toXDR(), packet.blobs[1]);
    assertEquals(receipt.transactionResult.feeCharged, 120n);
  });

  it("decodes a distinct operation-account prestate and included missing-account result", () => {
    const actor = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(101));
    const entry = new xdr.LedgerEntry({
      lastModifiedLedgerSeq: 99,
      data: xdr.LedgerEntryData.account(
        new xdr.AccountEntry({
          accountId: actor.xdrPublicKey(),
          balance: 1000n,
          seqNum: 0n,
          numSubEntries: 0,
          inflationDest: null,
          flags: 0,
          homeDomain: "",
          thresholds: new Uint8Array([1, 1, 1, 1]),
          signers: [],
          ext: xdr.AccountEntryExt.v0(),
        }),
      ),
      ext: xdr.LedgerEntryExt.v0(),
    });
    const present = applied();
    present.meta.operationAuthorizationContext = {
      version: 1,
      prestate: present.blobs.length,
    };
    present.blobs.push(entry.toXDR());
    const decoded = decodeTransactionApply(present, context);
    assert(decoded.phase === "applied");
    assertEquals(decoded.operationAuthorizationContext?.version, 1);
    assertEquals(
      decoded.operationAuthorizationContext?.prestate?.toXDR(),
      entry.toXDR(),
    );

    const absent = applied("invokeHostFunction", false);
    const noAccount = xdr.OperationResult.opNoAccount();
    absent.blobs[0] = result(noAccount, false).toXDR();
    absent.blobs[1] = noAccount.toXDR();
    absent.meta.operationAuthorizationContext = { version: 1, prestate: null };
    const failed = decodeTransactionApply(absent, context);
    assert(failed.phase === "applied");
    assertEquals(failed.success, false);
    assertEquals(failed.operationResult.type, "opNoAccount");
    assertEquals(failed.operationAuthorizationContext?.prestate, null);
    assertEquals(failed.fees.charged, 120n);

    for (
      const bad of [
        undefined,
        { version: 2, prestate: null },
        { version: 1 },
        { version: 1, prestate: null, extra: true },
        { version: 1, prestate: -1 },
        { version: 1, prestate: 999 },
        { version: 1, prestate: 2 },
      ]
    ) {
      const packet = applied("invokeHostFunction", false);
      packet.blobs[0] = result(noAccount, false).toXDR();
      packet.blobs[1] = noAccount.toXDR();
      if (bad !== undefined) packet.meta.operationAuthorizationContext = bad;
      assertThrows(
        () => decodeTransactionApply(packet, context),
        ERROR.BridgeFailure,
      );
    }
    const inconsistent = applied();
    inconsistent.meta.operationAuthorizationContext = {
      version: 1,
      prestate: null,
    };
    assertThrows(
      () => decodeTransactionApply(inconsistent, context),
      ERROR.BridgeFailure,
    );
  });

  it("distinguishes pure admission acceptance, rejection and included application", () => {
    const good: Packet = {
      meta: {
        accepted: true,
        configurationFingerprint: fingerprint,
        diagnostics: [],
      },
      blobs: [],
    };
    assertEquals(decodeTransactionValidation(good, context).accepted, true);
    for (const collectable of [false, true]) {
      const receipt = decodeTransactionValidation({
        ...good,
        meta: { ...good.meta, collectable },
      }, context);
      assert(receipt.accepted);
      assertEquals(receipt.collectable, collectable);
    }
    const denied = decodeTransactionValidation(rejected(), context);
    assert(denied.accepted === false);
    assertEquals(denied.transactionResult.result.type, "txBadAuth");
    assertEquals(denied.transactionResult.feeCharged, 0n);
    const appliedRejection = decodeTransactionApply(rejected(), context);
    assertEquals(appliedRejection.phase, "rejected");
    assertEquals(appliedRejection.success, false);
    for (
      const kind of [
        "invokeHostFunction",
        "restoreFootprint",
        "extendFootprintTtl",
      ]
    ) {
      const receipt = decodeTransactionApply(applied(kind), context);
      assert(receipt.phase === "applied");
      assertEquals(receipt.success, true);
      assertEquals(receipt.transactionResult.feeCharged, 120n);
      assertEquals(
        receipt.returnValue?.type,
        kind === "invokeHostFunction" ? "scvU32" : undefined,
      );
      assertEquals(
        receipt.fees.charged,
        receipt.fees.inclusionCharged + receipt.fees.nonRefundable +
          receipt.fees.refundableConsumed,
      );
      assertEquals(
        receipt.fees.resourceAllowance,
        receipt.fees.nonRefundable + receipt.fees.refundableConsumed +
          receipt.fees.refunded,
      );
    }
    const failed = decodeTransactionApply(
      applied("invokeHostFunction", false),
      context,
    );
    assert(failed.phase === "applied");
    assertEquals(failed.success, false);
    assertEquals(failed.returnValue, undefined);
    assertEquals(failed.events, []);
    assertEquals(failed.effects, []);
    assertEquals(failed.fees.charged, 120n);
  });

  it("rejects inconsistent admission flags, charged rejection fees and claimed committed effects", () => {
    for (
      const meta of [
        { accepted: undefined },
        { accepted: "true" },
        {
          accepted: true,
          collectable: "true",
          diagnostics: [],
          configurationFingerprint: fingerprint,
        },
        {
          accepted: true,
          transactionResult: 0,
          diagnostics: [],
          configurationFingerprint: fingerprint,
        },
      ]
    ) {
      assertThrows(
        () => decodeTransactionValidation({ ...rejected(), meta }, context),
        ERROR.BridgeFailure,
      );
    }
    for (
      const field of [
        "changes",
        "effects",
        "txChangesBefore",
        "txChangesAfter",
        "events",
      ]
    ) {
      const packet = rejected();
      packet.meta[field] = [0];
      assertThrows(
        () => decodeTransactionValidation(packet, context),
        ERROR.BridgeFailure,
      );
    }
    for (
      const bad of [
        new xdr.TransactionResult({
          feeCharged: 1n,
          result: xdr.TransactionResultResult.txBadAuth(),
          ext: xdr.TransactionResultExt.v0(),
        }),
        result(operation("restoreFootprint"), true, 0n),
      ]
    ) {
      const packet = rejected();
      packet.blobs[0] = bad.toXDR();
      assertThrows(
        () => decodeTransactionValidation(packet, context),
        ERROR.BridgeFailure,
      );
    }
    const packet = rejected();
    packet.meta.success = true;
    assertThrows(
      () => decodeTransactionApply(packet, context),
      ERROR.BridgeFailure,
    );
  });

  it("rejects missing phases, status mismatches, duplicate result mismatches and impossible return-value variants", () => {
    for (
      const patch of [
        { phase: undefined },
        { phase: "pending" },
        { success: false },
        { operation: "payment" },
        { operation: "invokeHostFunction" },
        { value: 2 },
        { fees: undefined },
      ]
    ) {
      const packet = applied();
      packet.meta = { ...packet.meta, ...patch };
      assertThrows(
        () => decodeTransactionApply(packet, context),
        ERROR.BridgeFailure,
      );
    }
    const mismatch = applied();
    mismatch.blobs[1] = operation("extendFootprintTtl").toXDR();
    assertThrows(
      () => decodeTransactionApply(mismatch, context),
      ERROR.BridgeFailure,
    );
    const charge = applied();
    (charge.meta.fees as Record<string, unknown>).charged = "119";
    assertThrows(
      () => decodeTransactionApply(charge, context),
      ERROR.BridgeFailure,
    );
    for (
      const native of [
        new xdr.TransactionResult({
          feeCharged: 120n,
          result: xdr.TransactionResultResult.txSuccess([]),
          ext: xdr.TransactionResultExt.v0(),
        }),
        new xdr.TransactionResult({
          feeCharged: 120n,
          result: xdr.TransactionResultResult.txBadSeq(),
          ext: xdr.TransactionResultExt.v0(),
        }),
        result(xdr.OperationResult.opBadAuth()),
      ]
    ) {
      const packet = applied();
      packet.blobs[0] = native.toXDR();
      assertThrows(
        () => decodeTransactionApply(packet, context),
        ERROR.BridgeFailure,
      );
    }
    const invoke = applied("invokeHostFunction");
    delete invoke.meta.value;
    assertThrows(
      () => decodeTransactionApply(invoke, context),
      ERROR.BridgeFailure,
    );
    const failed = applied("invokeHostFunction", false);
    failed.meta.value = 2;
    assertThrows(
      () => decodeTransactionApply(failed, context),
      ERROR.BridgeFailure,
    );
  });

  it("decodes native created/updated/removed ledger changes without inventing state for an empty change", () => {
    const contract = Address.contract(new Uint8Array(32).fill(83))
      .toScAddress();
    const key = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract,
        key: xdr.ScVal.scvSymbol("n"),
        durability: xdr.ContractDataDurability.persistent,
      }),
    );
    const entry = new xdr.LedgerEntry({
      lastModifiedLedgerSeq: 100,
      data: xdr.LedgerEntryData.contractData(
        new xdr.ContractDataEntry({
          ext: xdr.ExtensionPoint.v0(),
          contract,
          key: xdr.ScVal.scvSymbol("n"),
          durability: xdr.ContractDataDurability.persistent,
          val: value,
        }),
      ),
      ext: xdr.LedgerEntryExt.v0(),
    });
    const packet: Packet = {
      meta: {
        changes: [{ key: 0, after: 1 }, { key: 0, before: 1, after: 1 }, {
          key: 0,
          before: 1,
        }],
      },
      blobs: [key.toXDR(), entry.toXDR()],
    };
    assertEquals(
      decodeLedgerChanges(packet, "changes").map((row) => row.type),
      [
        "ledgerEntryCreated",
        "ledgerEntryState",
        "ledgerEntryUpdated",
        "ledgerEntryState",
        "ledgerEntryRemoved",
      ],
    );
    packet.meta.changes = [{ key: 0 }];
    assertThrows(
      () => decodeLedgerChanges(packet, "changes"),
      ERROR.BridgeFailure,
    );
    const failed = applied("restoreFootprint", false);
    failed.blobs.push(key.toXDR(), entry.toXDR());
    failed.meta.changes = [{ key: 3, after: 4 }];
    assertThrows(
      () => decodeTransactionApply(failed, context),
      ERROR.BridgeFailure,
    );
    failed.meta.changes = [];
    failed.meta.effects = [{
      kind: "created",
      key: 3,
      after: 4,
      afterLocation: "resident",
    }];
    assertThrows(
      () => decodeTransactionApply(failed, context),
      ERROR.BridgeFailure,
    );
  });

  it("keeps pure simulation quote/footprint/return-value forms exact and rejects fee disagreement", () => {
    for (
      const kind of [
        "invokeHostFunction",
        "restoreFootprint",
        "extendFootprintTtl",
      ]
    ) {
      const packet = applied(kind);
      packet.meta.transactionData = packet.blobs.push(
        new SorobanDataBuilder().setResources(12, 24, 48).setResourceFee(9n)
          .build().toXDR(),
      ) - 1;
      packet.meta.quote = {
        basis: "pinned-simulation",
        minimumResourceFee: "9",
        rawMinimumResourceFee: "9",
        adjustments: [],
      };
      packet.meta.instructions = 12;
      packet.meta.memory = 24;
      const receipt = decodeTransactionSimulation(packet, context);
      assertEquals(receipt.transactionData.resourceFee, 9n);
      assertEquals(receipt.resourceFee, 9n);
      // Native simulation may omit an empty changes list. It must remain a
      // pure empty prediction, equivalent to the explicit empty representation.
      delete packet.meta.changes;
      assertEquals(
        decodeTransactionSimulation(packet, context).changes,
        receipt.changes,
      );
      assertEquals(
        receipt.instructions,
        kind === "invokeHostFunction" ? 12 : 0,
      );
      assertEquals(receipt.memory, kind === "invokeHostFunction" ? 24 : 0);
      assertEquals(
        receipt.returnValue?.type,
        kind === "invokeHostFunction" ? "scvU32" : undefined,
      );
      packet.meta.quote = {
        basis: "pinned-simulation",
        minimumResourceFee: "10",
        rawMinimumResourceFee: "10",
        adjustments: [],
      };
      assertThrows(
        () => decodeTransactionSimulation(packet, context),
        ERROR.BridgeFailure,
      );
      packet.meta.success = false;
      assertThrows(
        () => decodeTransactionSimulation(packet, context),
        ERROR.HostExecutionError,
      );
    }
  });

  it("keeps the separate restore estimate independent and rejects malformed preambles", () => {
    const simulation = (): Packet => {
      const packet = applied("extendFootprintTtl");
      packet.meta.transactionData = packet.blobs.push(
        new SorobanDataBuilder().setResourceFee(9n).build().toXDR(),
      ) - 1;
      packet.meta.quote = {
        basis: "pinned-simulation",
        minimumResourceFee: "9",
        rawMinimumResourceFee: "9",
        adjustments: [],
      };
      packet.meta.restorePreamble = {
        transactionData: packet.blobs.push(
          new SorobanDataBuilder().setResourceFee(11n).build().toXDR(),
        ) - 1,
        minimumResourceFee: "11",
      };
      return packet;
    };
    const packet = simulation();
    const receipt = decodeTransactionSimulation(packet, context);
    assertEquals(receipt.resourceFee, 9n);
    assertEquals(receipt.restorePreamble?.minimumResourceFee, 11n);
    assertEquals(receipt.restorePreamble?.transactionData.resourceFee, 11n);
    assertEquals(receipt.effects, []);
    delete packet.meta.restorePreamble;
    assertEquals(
      decodeTransactionSimulation(packet, context).restorePreamble,
      undefined,
    );
    for (
      const invalid of [
        null,
        [],
        {},
        { transactionData: 999, minimumResourceFee: "11" },
        { transactionData: -1, minimumResourceFee: "11" },
        { transactionData: "3", minimumResourceFee: "11" },
        { transactionData: 3, minimumResourceFee: "12" },
        { transactionData: 3, minimumResourceFee: "-1" },
        { transactionData: 3, minimumResourceFee: "01" },
        { transactionData: 3, minimumResourceFee: 11 },
        { transactionData: 3, minimumResourceFee: "9223372036854775808" },
      ]
    ) {
      const failed = simulation();
      failed.meta.restorePreamble = invalid;
      assertThrows(
        () => decodeTransactionSimulation(failed, context),
        ERROR.BridgeFailure,
      );
    }
    const corrupt = simulation();
    const preamble = corrupt.meta.restorePreamble as {
      transactionData: number;
    };
    corrupt.blobs[preamble.transactionData] = new Uint8Array([0]);
    assertThrows(
      () => decodeTransactionSimulation(corrupt, context),
      ERROR.BridgeFailure,
    );
    for (const kind of ["invokeHostFunction", "restoreFootprint"]) {
      const failed = simulation();
      failed.meta.operation = kind;
      assertThrows(
        () => decodeTransactionSimulation(failed, context),
        ERROR.BridgeFailure,
      );
    }
  });

  it("rejects transaction success whose sole native operation result reports failure", () => {
    for (
      const kind of [
        "invokeHostFunction",
        "restoreFootprint",
        "extendFootprintTtl",
      ]
    ) {
      const packet = applied(kind);
      const failure = operation(kind, false);
      packet.blobs[0] = result(failure, true).toXDR();
      packet.blobs[1] = failure.toXDR();
      assertThrows(
        () => decodeTransactionApply(packet, context),
        ERROR.BridgeFailure,
      );
    }
  });

  it("rejects transaction failure whose sole native operation reports success", () => {
    for (
      const kind of [
        "invokeHostFunction",
        "restoreFootprint",
        "extendFootprintTtl",
      ]
    ) {
      const packet = applied(kind, false);
      const success = operation(kind, true);
      packet.blobs[0] = result(success, false).toXDR();
      packet.blobs[1] = success.toXDR();
      assertThrows(
        () => decodeTransactionApply(packet, context),
        ERROR.BridgeFailure,
      );
    }
  });
});
