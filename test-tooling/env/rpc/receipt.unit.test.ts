import { assert, assertEquals, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Address,
  Contract,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { b64, hex } from "@/env/engine/codec.ts";
import type {
  AppliedTransactionReceipt,
  TransactionApplyReceipt,
} from "@/env/transactions/types.ts";
import type { SorobanOperationKind } from "@/env/transactions/validation.ts";
import * as ERROR from "@/env/rpc/error.ts";
import * as ENV_ERROR from "@/env/error.ts";
import type { CreationReceipt } from "@/env/accounts/transactions.ts";
import {
  creationReceipt,
  invokeSuccessHash,
  transactionReceipt,
} from "@/env/rpc/receipt.ts";
import { receiptEvents } from "@/env/rpc/snapshot-receipt.ts";
import { transactionWire } from "@/env/rpc/receipt-wire.ts";
import { parseTransaction, pendingTransaction } from "@/env/rpc/transaction.ts";
import { validateOperationAuthorization } from "@/env/rpc/operation-authorization.ts";
import type { ModelTransaction } from "@/env/rpc/types.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const signer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(42));
const network = "receipt consistency fixture";
const contract = new Contract(
  Address.contract(new Uint8Array(32).fill(9)).toString(),
);

const closedAt = 1700000000n;
function sequenceExtension(
  ledger: number,
  timestamp: bigint,
): xdr.AccountEntryExt {
  return xdr.AccountEntryExt.fromXdrObject({
    v: 1,
    v1: {
      liabilities: { buying: 0n, selling: 0n },
      ext: {
        v: 2,
        v2: {
          numSponsored: 0,
          numSponsoring: 0,
          signerSponsoringIDs: [],
          ext: {
            v: 3,
            v3: { ext: { v: 0 }, seqLedger: ledger, seqTime: timestamp },
          },
        },
      },
    },
  });
}
function account(
  balance: bigint,
  sequence: bigint,
  ledger: number,
  extension = sequence === 0n
    ? xdr.AccountEntryExt.v0()
    : sequenceExtension(ledger, closedAt),
  keypair = signer,
): xdr.LedgerEntry {
  return new xdr.LedgerEntry({
    lastModifiedLedgerSeq: ledger,
    data: xdr.LedgerEntryData.account(
      new xdr.AccountEntry({
        accountId: keypair.xdrPublicKey(),
        balance,
        seqNum: sequence,
        numSubEntries: 0,
        inflationDest: null,
        flags: 0,
        homeDomain: "",
        thresholds: new Uint8Array([1, 1, 1, 1]),
        signers: [],
        ext: extension,
      }),
    ),
    ext: xdr.LedgerEntryExt.v0(),
  });
}
function change(
  before: xdr.LedgerEntry,
  after: xdr.LedgerEntry,
): xdr.LedgerEntryChange[] {
  return [
    xdr.LedgerEntryChange.ledgerEntryState(before),
    xdr.LedgerEntryChange.ledgerEntryUpdated(after),
  ];
}
function fixture(
  kind: SorobanOperationKind = "invokeHostFunction",
  success = true,
  refund = 900n,
  prestate: xdr.AccountEntryExt = xdr.AccountEntryExt.v0(),
  operationSource?: Keypair,
) {
  let operation = kind === "restoreFootprint"
    ? Operation.restoreFootprint({})
    : kind === "extendFootprintTtl"
    ? Operation.extendFootprintTtl({ extendTo: 50 })
    : contract.call("get");
  if (operationSource) {
    assert(operation.body.type === "invokeHostFunction");
    operation = Operation.invokeHostFunction({
      func: operation.body.value.hostFunction,
      auth: [],
      source: operationSource.publicKey(),
    });
  }
  const tx = new TransactionBuilder(new Account(signer.publicKey(), "0"), {
    networkPassphrase: network,
    fee: "100",
  })
    .addOperation(operation).setSorobanData(
      new SorobanDataBuilder().setResourceFee("1000").build(),
    ).setTimeout(0).build();
  tx.sign(signer);
  // Controlled receipt data; original-envelope shape still passes through the
  // production parser. Native proof/application belongs to integration tests.
  const parsed = parseTransaction(tx.toXDR(), network);
  const returnValue = kind === "invokeHostFunction" && success
    ? xdr.ScVal.scvU32(7)
    : undefined;
  const events = returnValue
    ? [
      new xdr.ContractEvent({
        ext: xdr.ExtensionPoint.v0(),
        contractId: null,
        type: xdr.ContractEventType.system,
        body: xdr.ContractEventBody.v0(
          new xdr.ContractEventV0({ topics: [], data: xdr.ScVal.scvU32(7) }),
        ),
      }),
    ]
    : [];
  const inner = kind === "restoreFootprint"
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
        ? xdr.InvokeHostFunctionResult.invokeHostFunctionSuccess(
          invokeSuccessHash(returnValue!, events),
        )
        : xdr.InvokeHostFunctionResult.invokeHostFunctionTrapped(),
    );
  const operationResult = operationSource && !success
    ? xdr.OperationResult.opNoAccount()
    : xdr.OperationResult.opInner(inner);
  const original = account(10000n, 0n, 100, prestate),
    reserved = account(8900n, 1n, 101),
    final = account(8900n + refund, 1n, 101);
  const receipt: AppliedTransactionReceipt = {
    phase: "applied",
    success,
    operation: kind,
    basis: {
      engineId: "fixture",
      protocol: 29,
      configFingerprint: "0".repeat(64),
      ledger: 101,
    },
    transactionResult: new xdr.TransactionResult({
      feeCharged: 1100n - refund,
      result: success
        ? xdr.TransactionResultResult.txSuccess([operationResult])
        : xdr.TransactionResultResult.txFailed([operationResult]),
      ext: xdr.TransactionResultExt.v0(),
    }),
    operationResult,
    returnValue,
    auth: [],
    events,
    diagnostics: [],
    effects: [],
    changes: [],
    txChangesBefore: change(original, reserved),
    txChangesAfter: refund === 0n ? [] : change(reserved, final),
    ...(operationSource
      ? {
        operationAuthorizationContext: {
          version: 1 as const,
          prestate: success
            ? account(
              10000n,
              0n,
              100,
              xdr.AccountEntryExt.v0(),
              operationSource,
            )
            : null,
        },
      }
      : {}),
    fees: {
      basis: "declared-resources-actual-envelope",
      inclusionBid: 100n,
      inclusionCharged: 100n,
      resourceAllowance: 1000n,
      nonRefundable: 100n,
      refundableConsumed: 900n - refund,
      rent: 0n,
      refunded: refund,
      charged: 1100n - refund,
    },
    packet: { meta: {}, blobs: [] },
  };
  const item = pendingTransaction(parsed);
  const result = transactionReceipt(item, 101, 1700000000n, 1, receipt);
  return {
    tx: parsed,
    item,
    receipt,
    row: result.transaction,
    events: result.events,
  };
}
type Fixture = ReturnType<typeof fixture>;
/** Controlled structural phases; Native signer/clock authority is qualified separately. */
function cleanupFixture(
  prestate: xdr.AccountEntryExt = xdr.AccountEntryExt.v0(),
): Fixture {
  const f = fixture("restoreFootprint", true, 900n, prestate);
  const [original, consumed] = f.receipt.txChangesBefore;
  assert(original.type === "ledgerEntryState");
  assert(consumed.type === "ledgerEntryUpdated");
  assert(original.value.data.type === "account");
  assert(consumed.value.data.type === "account");
  const object = original.value.toXdrObject();
  assert(object.data.type === 0);
  object.lastModifiedLedgerSeq = 101;
  object.data.account.balance = consumed.value.data.value.balance;
  const reserved = xdr.LedgerEntry.fromXdrObject(object);
  const receipt: AppliedTransactionReceipt = {
    ...f.receipt,
    packet: { meta: { signerCleanup: 1 }, blobs: [] },
    txChangesBefore: [
      ...change(original.value, reserved),
      ...change(reserved, consumed.value),
    ],
  };
  return {
    ...f,
    receipt,
    row: transactionReceipt(f.item, 101, closedAt, 1, receipt).transaction,
  };
}
type Meta = ReturnType<xdr.TransactionMetaV4["toXdrObject"]>;
function editMeta(row: ModelTransaction, fn: (meta: Meta) => void): void {
  const decoded = xdr.TransactionMeta.fromXDR(row.resultMetaXdr, "base64");
  assert(decoded.type === "v4");
  const meta = decoded.value.toXdrObject();
  fn(meta);
  row.resultMetaXdr = b64(
    xdr.TransactionMeta.v4(xdr.TransactionMetaV4.fromXdrObject(meta)).toXDR(),
  );
}
function editResult(
  row: ModelTransaction,
  fn: (result: ReturnType<xdr.TransactionResult["toXdrObject"]>) => void,
): void {
  const value = xdr.TransactionResult.fromXDR(row.resultXdr, "base64")
    .toXdrObject();
  fn(value);
  row.resultXdr = b64(xdr.TransactionResult.fromXdrObject(value).toXDR());
}
function check(f: Fixture, row: ModelTransaction = f.row) {
  return receiptEvents(
    row as unknown as Record<string, unknown>,
    row.status as "SUCCESS" | "FAILED",
    f.tx,
    closedAt,
  );
}
function editFees(
  meta: Meta,
  fn: (fee: xdr.SorobanTransactionMetaExtV1Wire) => void,
) {
  assert(meta.sorobanMeta?.ext.v === 1);
  fn(meta.sorobanMeta.ext.v1);
}

function feeAccount(change: xdr.LedgerEntryChangeWire): xdr.AccountEntryWire {
  assert(change.type === 1 || change.type === 3);
  const entry = change.type === 1 ? change.updated : change.state;
  assert(entry.data.type === 0);
  return entry.data.account;
}
function sequenceFields(
  account: xdr.AccountEntryWire,
): xdr.AccountEntryExtensionV3Wire {
  assert(account.ext.v === 1 && account.ext.v1.ext.v === 2);
  const ext = account.ext.v1.ext.v2.ext;
  assert(ext.v === 3);
  return ext.v3;
}
function appliedAccounts(meta: Meta): xdr.AccountEntryWire[] {
  return [meta.txChangesBefore[1], ...meta.txChangesAfter].map(feeAccount);
}

describe("RPC native result and fee metadata", () => {
  it("rejects invalid cleanup versions and cleanup on unapplied native receipts", () => {
    const f = fixture("restoreFootprint");
    for (const marker of [0, 2, "1", true, null]) {
      assertThrows(
        () =>
          transactionReceipt(f.item, 101, closedAt, 1, {
            ...f.receipt,
            packet: { meta: { signerCleanup: marker }, blobs: [] },
          }),
        ENV_ERROR.BridgeFailure,
        "Invalid native signer cleanup layout",
      );
      assertThrows(
        () =>
          receiptEvents(
            { ...f.row, signerCleanup: marker },
            "SUCCESS",
            f.tx,
            closedAt,
          ),
        ERROR.INVALID_PARAMS,
        "Signer cleanup layout",
      );
    }
    const rejected: TransactionApplyReceipt = {
      phase: "rejected",
      success: false,
      diagnostics: [],
      packet: { meta: {}, blobs: [] },
      transactionResult: new xdr.TransactionResult({
        feeCharged: 0n,
        result: xdr.TransactionResultResult.txBadAuth(),
        ext: xdr.TransactionResultExt.v0(),
      }),
    };
    assertThrows(
      () =>
        transactionReceipt(f.item, 101, closedAt, 1, {
          ...rejected,
          packet: { meta: { signerCleanup: 1 }, blobs: [] },
        }),
      ENV_ERROR.BridgeFailure,
      "Invalid native signer cleanup layout",
    );
    const row =
      transactionReceipt(f.item, 101, closedAt, 1, rejected).transaction;
    assertThrows(
      () =>
        receiptEvents({ ...row, signerCleanup: 1 }, "FAILED", f.tx, closedAt),
      ERROR.INVALID_PARAMS,
      "Signer cleanup layout",
    );
    assertEquals(f.receipt.packet.meta, {});
  });

  it("conserves cleanup reservation/sequence phases and rejects charged or unrelated account streams", () => {
    const f = cleanupFixture();
    assertEquals(check(f), { applied: true, events: [] });
    for (
      const mode of [
        "reservation",
        "reservation-sequence",
        "sequence",
        "non-account",
        "unrelated",
      ] as const
    ) {
      const bad = structuredClone(f.row);
      editMeta(bad, (meta) => {
        if (mode === "reservation") {
          feeAccount(meta.txChangesBefore[1]).balance++;
        }
        if (mode === "reservation-sequence") {
          feeAccount(meta.txChangesBefore[1]).seqNum++;
        }
        if (mode === "sequence") feeAccount(meta.txChangesBefore[3]).seqNum++;
        if (mode === "non-account") {
          meta.txChangesBefore[2] = xdr.LedgerEntryChange.ledgerEntryState(
            new xdr.LedgerEntry({
              lastModifiedLedgerSeq: 101,
              data: xdr.LedgerEntryData.data(
                new xdr.DataEntry({
                  accountId: signer.xdrPublicKey(),
                  dataName: "not-account",
                  dataValue: new Uint8Array(),
                  ext: xdr.DataEntryExt.v0(),
                }),
              ),
              ext: xdr.LedgerEntryExt.v0(),
            }),
          ).toXdrObject();
        }
        if (mode === "unrelated") {
          const other = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(44));
          meta.txChangesBefore[2] = xdr.LedgerEntryChange.ledgerEntryState(
            account(8900n, 0n, 101, xdr.AccountEntryExt.v0(), other),
          ).toXdrObject();
          meta.txChangesBefore[3] = xdr.LedgerEntryChange.ledgerEntryUpdated(
            account(8900n, 0n, 101, xdr.AccountEntryExt.v0(), other),
          ).toXdrObject();
        }
      });
      const before = structuredClone(bad);
      assertThrows(() => check(f, bad), ERROR.INVALID_PARAMS, "Native cleanup");
      assertEquals(bad, before);
    }
  });

  it("follows a captured signer sponsor through cleanup and rejects an unrelated sponsor phase", () => {
    // Structural adapter input only; actual key authority and sponsorship
    // counters are independently checked by native replay/Core comparisons.
    const f = cleanupFixture(sequenceExtension(77, 123n));
    const sponsor = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(44));
    const other = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(45));
    const sponsoredKey = {
      key: xdr.SignerKey.signerKeyTypePreAuthTx(f.tx.hash()).toXdrObject(),
      weight: 1,
    };
    const retainedKey = {
      key: xdr.SignerKey.signerKeyTypeEd25519(other.rawPublicKey())
        .toXdrObject(),
      weight: 1,
    };
    editMeta(f.row, (meta) => {
      for (
        const [index, change] of [
          ...meta.txChangesBefore,
          ...meta.txChangesAfter,
        ].entries()
      ) {
        const account = feeAccount(change);
        assert(account.ext.v === 1 && account.ext.v1.ext.v === 2);
        const cleaned = index >= 3;
        account.numSubEntries = cleaned ? 1 : 2;
        account.signers = cleaned ? [retainedKey] : [sponsoredKey, retainedKey];
        account.ext.v1.ext.v2.numSponsored = cleaned ? 0 : 1;
        account.ext.v1.ext.v2.signerSponsoringIDs = cleaned
          ? [null]
          : [sponsor.xdrPublicKey().toXdrObject(), null];
      }
      const before = account(
        10000n,
        0n,
        77,
        sequenceExtension(77, 123n),
        sponsor,
      )
        .toXdrObject();
      assert(before.data.type === 0 && before.data.account.ext.v === 1);
      const extension = before.data.account.ext.v1.ext;
      assert(extension.v === 2);
      extension.v2.numSponsoring = 1;
      const after = xdr.LedgerEntry.fromXDR(
        xdr.LedgerEntry.fromXdrObject(before).toXDR(),
      ).toXdrObject();
      assert(after.data.type === 0 && after.data.account.ext.v === 1);
      assert(after.data.account.ext.v1.ext.v === 2);
      after.lastModifiedLedgerSeq = 101;
      after.data.account.ext.v1.ext.v2.numSponsoring = 0;
      meta.txChangesBefore.push(
        ...change(
          xdr.LedgerEntry.fromXdrObject(before),
          xdr.LedgerEntry.fromXdrObject(after),
        ).map((entry) => entry.toXdrObject()),
      );
    });
    const original = structuredClone(f.row);
    assertEquals(check(f), { applied: true, events: [] });
    assertEquals(f.row, original);
    const forged = structuredClone(f.row);
    editMeta(forged, (meta) => {
      for (const change of meta.txChangesBefore.slice(-2)) {
        feeAccount(change).accountId = other.xdrPublicKey().toXdrObject();
      }
    });
    const before = structuredClone(forged);
    assertThrows(
      () => check(f, forged),
      ERROR.INVALID_PARAMS,
      "Native cleanup phase has an unrelated account",
    );
    assertEquals(forged, before);
  });

  it("projects validated cleanup wire phases and rejects malformed cleanup and wrapped reservation layouts", () => {
    const f = cleanupFixture();
    const decoded = xdr.TransactionMeta.fromXDR(f.row.resultMetaXdr, "base64");
    assert(decoded.type === "v4");
    const wire = transactionWire(f.row);
    assert(typeof wire.resultMetaXdr === "string");
    const projected = xdr.TransactionMeta.fromXDR(wire.resultMetaXdr, "base64");
    assert(projected.type === "v4");
    assertEquals(
      projected.value.txChangesBefore,
      decoded.value.txChangesBefore.slice(2),
    );
    assertEquals("signerCleanup" in wire, false);
    for (const mode of ["count", "state", "update"] as const) {
      const bad = structuredClone(f.row);
      editMeta(bad, (meta) => {
        if (mode === "count") meta.txChangesBefore.pop();
        if (mode === "state") meta.txChangesBefore[0] = meta.txChangesBefore[1];
        if (mode === "update") {
          meta.txChangesBefore[1] = meta.txChangesBefore[0];
        }
      });
      const before = structuredClone(bad);
      assertThrows(
        () => transactionWire(bad),
        ENV_ERROR.BridgeFailure,
        "cleanup wire phases",
      );
      assertEquals(bad, before);
    }
    const ordinary = fixture("restoreFootprint");
    const bad = { ...ordinary.row, feeBump: true };
    editMeta(bad, (meta) => meta.txChangesBefore.pop());
    assertThrows(
      () => transactionWire(bad),
      ENV_ERROR.BridgeFailure,
      "payer/source account phases",
    );
  });

  it("retains only a matching versioned distinct-source context and strips it from RPC wire", () => {
    const actor = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(43));
    const present = fixture(
      "invokeHostFunction",
      true,
      900n,
      xdr.AccountEntryExt.v0(),
      actor,
    );
    const presentContext = present.row.operationAuthorization;
    assert(presentContext?.prestate);
    assertEquals(
      validateOperationAuthorization(
        present.tx.toEnvelope(),
        presentContext,
        present.receipt.transactionResult,
        101,
        true,
      ),
      presentContext,
    );
    assertEquals(check(present).applied, true);
    assertEquals(
      "operationAuthorization" in transactionWire(present.row),
      false,
    );

    const absent = fixture(
      "invokeHostFunction",
      false,
      900n,
      xdr.AccountEntryExt.v0(),
      actor,
    );
    assertEquals(absent.receipt.operationResult.type, "opNoAccount");
    assertEquals(absent.row.operationAuthorization, {
      version: 1,
      prestate: null,
    });
    assertEquals(check(absent), { applied: true, events: [] });
    assertEquals(
      "operationAuthorization" in transactionWire(absent.row),
      false,
    );
    assertThrows(
      () =>
        transactionReceipt(
          absent.item,
          101,
          closedAt,
          1,
          { ...absent.receipt, operationAuthorizationContext: undefined },
        ),
      ERROR.INVALID_PARAMS,
    );

    for (
      const bad of [
        undefined,
        { version: 2, prestate: presentContext.prestate },
        { version: 1, prestate: null },
        { version: 1, prestate: b64(account(10000n, 0n, 100).toXDR()) },
        {
          version: 1,
          prestate: b64(
            account(10000n, 0n, 102, xdr.AccountEntryExt.v0(), actor).toXDR(),
          ),
        },
        { version: 1, prestate: presentContext.prestate, extra: true },
      ]
    ) {
      assertThrows(
        () =>
          validateOperationAuthorization(
            present.tx.toEnvelope(),
            bad,
            present.receipt.transactionResult,
            101,
            true,
          ),
        ERROR.INVALID_PARAMS,
      );
    }
    assertThrows(
      () =>
        validateOperationAuthorization(
          absent.tx.toEnvelope(),
          presentContext,
          absent.receipt.transactionResult,
          101,
          true,
        ),
      ERROR.INVALID_PARAMS,
    );
    const same = fixture();
    assertThrows(
      () =>
        validateOperationAuthorization(
          same.tx.toEnvelope(),
          presentContext,
          same.receipt.transactionResult,
          101,
          true,
        ),
      ERROR.INVALID_PARAMS,
    );
  });

  it("links distinct operation-account effects to the authorization prestate", () => {
    const actor = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(43));
    const f = fixture(
      "invokeHostFunction",
      true,
      900n,
      xdr.AccountEntryExt.v0(),
      actor,
    );
    const before = account(10000n, 0n, 100, xdr.AccountEntryExt.v0(), actor);
    const after = account(9900n, 0n, 101, xdr.AccountEntryExt.v0(), actor);
    const receipt = { ...f.receipt, changes: change(before, after) };
    const row = transactionReceipt(f.item, 101, closedAt, 1, receipt)
      .transaction;
    assertEquals(check(f, row).applied, true);

    const malformed: ((meta: Meta) => void)[] = [
      (meta) => {
        meta.operations[0].changes[0] = xdr.LedgerEntryChange.ledgerEntryState(
          account(9999n, 0n, 100, xdr.AccountEntryExt.v0(), actor),
        ).toXdrObject();
      },
      (meta) => {
        meta.operations[0].changes[1] = xdr.LedgerEntryChange
          .ledgerEntryUpdated(
            account(9900n, 0n, 102, xdr.AccountEntryExt.v0(), actor),
          ).toXdrObject();
      },
      (meta) => {
        meta.operations[0].changes.reverse();
      },
      (meta) => {
        meta.operations[0].changes.shift();
      },
      (meta) => {
        meta.operations[0].changes[1] = xdr.LedgerEntryChange
          .ledgerEntryCreated(
            after,
          ).toXdrObject();
      },
    ];
    for (const mutate of malformed) {
      const forged = structuredClone(row);
      editMeta(forged, mutate);
      assertThrows(() => check(f, forged), ERROR.INVALID_PARAMS);
    }
    const forged = structuredClone(row);
    forged.operationAuthorization = {
      version: 1,
      prestate: b64(
        account(9999n, 0n, 100, xdr.AccountEntryExt.v0(), actor).toXDR(),
      ),
    };
    assertThrows(() => check(f, forged), ERROR.INVALID_PARAMS);
    assertThrows(
      () =>
        transactionReceipt(f.item, 101, closedAt, 1, {
          ...receipt,
          changes: change(
            account(9999n, 0n, 100, xdr.AccountEntryExt.v0(), actor),
            after,
          ),
        }),
      ERROR.INVALID_PARAMS,
    );
  });

  it("does not fabricate Classic inclusion metadata or accept Soroban metadata", () => {
    const tx = new TransactionBuilder(new Account(signer.publicKey(), "0"), {
      networkPassphrase: network,
      fee: "100",
    }).addOperation(Operation.createAccount({
      destination: Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(43))
        .publicKey(),
      startingBalance: "1",
    })).setTimeout(0).build();
    tx.sign(signer);
    const item = pendingTransaction(tx);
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
    // Deliberately minimal projection input, not a native application witness.
    // Canonical state/fee/replay proofs live in the permanent Core comparisons.
    const receipt: CreationReceipt = {
      envelopeAuth: "enforce",
      phase: "applied",
      success: false,
      transactionResult: new xdr.TransactionResult({
        feeCharged: 100n,
        result: xdr.TransactionResultResult.txFailed([]),
        ext: xdr.TransactionResultExt.v0(),
      }),
      transactionMeta: metadata,
      feeChanges: [],
      charged: 100n,
      diagnostics: [],
      replayWitness: new Uint8Array([1]),
      packet: { meta: {}, blobs: [] },
    };
    const before = tx.toXDR();
    const metadataBefore = metadata.toXDR("base64");
    for (
      const invalid of [
        { ...receipt, phase: "rejected" as const },
        { ...receipt, transactionMeta: undefined },
        { ...receipt, replayWitness: undefined },
      ]
    ) {
      assertThrows(
        () => creationReceipt(item, 101, closedAt, 1, invalid),
        ENV_ERROR.Unsupported,
        "Classic transaction was rejected before ledger inclusion",
      );
    }
    const soroban = xdr.TransactionMeta.fromXDR(
      fixture().row.resultMetaXdr,
      "base64",
    );
    for (const invalid of [xdr.TransactionMeta.operations([]), soroban]) {
      assertThrows(
        () =>
          creationReceipt(item, 101, closedAt, 1, {
            ...receipt,
            transactionMeta: invalid,
          }),
        ENV_ERROR.BridgeFailure,
        "Classic application requires native non-Soroban v4 metadata",
      );
    }
    assertEquals(tx.toXDR(), before);
    assertEquals(metadata.toXDR("base64"), metadataBefore);
    assertEquals(receipt.replayWitness, new Uint8Array([1]));
    const projected = creationReceipt(item, 101, closedAt, 1, receipt);
    const wire = transactionWire(projected.transaction);
    assertEquals(wire.resultMetaXdr, metadataBefore);
    assertEquals("classicReplay" in wire, false);
    assertEquals(projected.transaction.classicReplay?.witness, "AQ==");
  });

  it("rejects impossible admission metadata and applied results that lack an operation outcome", () => {
    const f = fixture();
    const receipt: TransactionApplyReceipt = {
      phase: "rejected",
      success: false,
      transactionResult: new xdr.TransactionResult({
        feeCharged: 0n,
        result: xdr.TransactionResultResult.txBadAuth(),
        ext: xdr.TransactionResultExt.v0(),
      }),
      diagnostics: [],
      packet: { meta: {}, blobs: [] },
    };
    const original =
      transactionReceipt(f.item, 101, 1700000000n, 1, receipt).transaction;
    const mutations: ((row: ModelTransaction) => void)[] = [
      (row) =>
        editResult(row, (r) => {
          r.feeCharged = 1n;
        }),
      (row) =>
        editResult(row, (r) => {
          r.result = xdr.TransactionResultResult.txInternalError()
            .toXdrObject();
        }),
      (row) =>
        editResult(row, (r) => {
          r.result = xdr.TransactionResultResult.txFailed([
            xdr.OperationResult.opInner(
              xdr.OperationResultTr.invokeHostFunction(
                xdr.InvokeHostFunctionResult.invokeHostFunctionTrapped(),
              ),
            ),
          ]).toXdrObject();
        }),
      (row) =>
        editMeta(row, (m) => {
          m.txChangesBefore = [
            xdr.LedgerEntryChange.ledgerEntryState(account(1n, 0n, 100))
              .toXdrObject(),
          ];
        }),
      (row) =>
        editMeta(row, (m) => {
          m.txChangesAfter = [
            xdr.LedgerEntryChange.ledgerEntryUpdated(account(1n, 0n, 101))
              .toXdrObject(),
          ];
        }),
      (row) =>
        editMeta(row, (m) => {
          m.operations = [{ ext: { v: 0 }, changes: [], events: [] }];
        }),
    ];
    for (const [index, mutate] of mutations.entries()) {
      const row = structuredClone(original);
      mutate(row);
      assertThrows(
        () => check(f, row),
        ERROR.INVALID_PARAMS,
        undefined,
        `rejection mutation ${index}`,
      );
    }
    const applied = fixture("invokeHostFunction", false);
    editResult(applied.row, (r) => {
      r.result = { code: -6 };
    });
    assertThrows(
      () => check(applied),
      ERROR.INVALID_PARAMS,
      "operation result",
    );
  });

  it("preserves all three operation result variants, ordinary failures and exact Rust fee fields", () => {
    for (
      const kind of [
        "invokeHostFunction",
        "restoreFootprint",
        "extendFootprintTtl",
      ] as const
    ) {
      for (const success of [true, false]) {
        const f = fixture(kind, success);
        assertEquals(check(f).applied, true);
        assertEquals(f.row.status, success ? "SUCCESS" : "FAILED");
        assertEquals(b64(f.receipt.transactionResult.toXDR()), f.row.resultXdr);
        assertEquals(
          check(f).events.length,
          kind === "invokeHostFunction" && success ? 1 : 0,
        );
      }
    }
    const noRefund = fixture("restoreFootprint", true, 0n);
    assertEquals(check(noRefund).applied, true);
    const f = fixture();
    assertEquals(f.events[0].contractId, "");
    assertEquals(f.events[0].type, "system");
  });

  it("preserves noncommitting admission rejection and malformed TTL results without fake invocation metadata", () => {
    for (
      const code of [
        "txBadAuth",
        "txBadSeq",
        "txTooEarly",
        "txTooLate",
        "txNoAccount",
        "txInsufficientFee",
        "txInsufficientBalance",
        "txSorobanInvalid",
      ] as const
    ) {
      const f = fixture();
      const receipt: TransactionApplyReceipt = {
        phase: "rejected",
        success: false,
        transactionResult: new xdr.TransactionResult({
          feeCharged: 0n,
          result: xdr.TransactionResultResult[code](),
          ext: xdr.TransactionResultExt.v0(),
        }),
        diagnostics: [],
        packet: { meta: {}, blobs: [] },
      };
      const result = transactionReceipt(f.item, 101, 1700000000n, 1, receipt);
      assertEquals(check(f, result.transaction), {
        applied: false,
        events: [],
      });
    }
    for (const kind of ["restoreFootprint", "extendFootprintTtl"] as const) {
      const f = fixture(kind);
      const inner = kind === "restoreFootprint"
        ? xdr.OperationResultTr.restoreFootprint(
          xdr.RestoreFootprintResult.restoreFootprintMalformed(),
        )
        : xdr.OperationResultTr.extendFootprintTtl(
          xdr.ExtendFootprintTtlResult.extendFootprintTtlMalformed(),
        );
      const receipt: TransactionApplyReceipt = {
        phase: "rejected",
        success: false,
        transactionResult: new xdr.TransactionResult({
          feeCharged: 0n,
          result: xdr.TransactionResultResult.txFailed([
            xdr.OperationResult.opInner(inner),
          ]),
          ext: xdr.TransactionResultExt.v0(),
        }),
        diagnostics: [],
        packet: { meta: {}, blobs: [] },
      };
      assertEquals(
        check(
          f,
          transactionReceipt(f.item, 101, 1700000000n, 1, receipt).transaction,
        ).applied,
        false,
      );
    }
  });

  it("rejects inconsistent status, result variants, return values and event duplicates", () => {
    const f = fixture();
    const mutations: ((row: ModelTransaction) => void)[] = [
      (row) => {
        row.status = "FAILED" as ModelTransaction["status"];
      },
      (row) => {
        row.resultMetaXdr = b64(xdr.TransactionMeta.operations([]).toXDR());
      },
      (row) =>
        editMeta(row, (m) => {
          m.operations = [];
        }),
      (row) =>
        editMeta(row, (m) => {
          m.sorobanMeta!.returnValue = xdr.ScVal.scvU32(999).toXdrObject();
        }),
      (row) =>
        editMeta(row, (m) => {
          m.sorobanMeta!.returnValue = null;
        }),
      (row) =>
        editMeta(row, (m) => {
          m.operations[0].events = [];
        }),
      (row) => {
        row.diagnosticEventsXdr = ["bad"];
      },
      (row) => {
        row.events!.contractEventsXdr = [];
      },
      (row) => {
        row.events!.contractEventsXdr = [["bad"]];
      },
      (row) => {
        row.events!.transactionEventsXdr = ["bad"];
      },
      (row) =>
        editMeta(row, (m) => {
          m.events = [{ stage: 1, event: m.operations[0].events[0] }];
        }),
      (row) =>
        editResult(row, (r) => {
          r.result = { code: 0, results: [] };
        }),
      (row) =>
        editResult(row, (r) => {
          r.result = { code: 0, results: [{ code: -1 }] };
        }),
      (row) =>
        editResult(row, (r) => {
          r.result = {
            code: 0,
            results: [
              xdr.OperationResult.opInner(
                xdr.OperationResultTr.restoreFootprint(
                  xdr.RestoreFootprintResult.restoreFootprintSuccess(),
                ),
              ).toXdrObject(),
            ],
          };
        }),
      (row) =>
        editResult(row, (r) => {
          r.result = {
            code: 0,
            results: [
              xdr.OperationResult.opInner(
                xdr.OperationResultTr.invokeHostFunction(
                  xdr.InvokeHostFunctionResult.invokeHostFunctionTrapped(),
                ),
              ).toXdrObject(),
            ],
          };
        }),
    ];
    for (const [index, mutate] of mutations.entries()) {
      const row = structuredClone(f.row);
      mutate(row);
      assertThrows(
        () => check(f, row),
        ERROR.INVALID_PARAMS,
        undefined,
        `mutation ${index}`,
      );
    }
    const ttl = fixture("restoreFootprint");
    const row = structuredClone(ttl.row);
    editMeta(row, (m) => {
      m.sorobanMeta!.returnValue = xdr.ScVal.scvVoid().toXdrObject();
    });
    assertThrows(() => check(ttl, row), ERROR.INVALID_PARAMS);
    const failed = fixture("invokeHostFunction", false);
    editMeta(failed.row, (m) => {
      m.operations = [{
        ext: { v: 0 },
        events: [],
        changes: [
          xdr.LedgerEntryChange.ledgerEntryCreated(account(1n, 1n, 101))
            .toXdrObject(),
        ],
      }];
    });
    assertThrows(() => check(failed), ERROR.INVALID_PARAMS);
  });

  it("rejects contradictory fee bounds, reserves, refunds, payer fields and sequence effects", () => {
    const f = fixture();
    const mutations: ((row: ModelTransaction) => void)[] = [
      (row) =>
        editMeta(row, (m) => {
          m.sorobanMeta!.ext = { v: 0 };
        }),
      (row) =>
        editMeta(row, (m) =>
          editFees(m, (fee) => {
            fee.totalNonRefundableResourceFeeCharged = -1n;
          })),
      (row) =>
        editMeta(row, (m) =>
          editFees(m, (fee) => {
            fee.totalRefundableResourceFeeCharged = -1n;
          })),
      (row) =>
        editMeta(row, (m) =>
          editFees(m, (fee) => {
            fee.rentFeeCharged = -1n;
          })),
      (row) =>
        editMeta(row, (m) =>
          editFees(m, (fee) => {
            fee.rentFeeCharged = 1n;
          })),
      (row) =>
        editMeta(row, (m) =>
          editFees(m, (fee) => {
            fee.totalNonRefundableResourceFeeCharged = 1001n;
          })),
      (row) =>
        editResult(row, (r) => {
          r.feeCharged = 99n;
        }),
      (row) =>
        editResult(row, (r) => {
          r.feeCharged = 1101n;
        }),
      (row) =>
        editResult(row, (r) => {
          r.feeCharged = 201n;
        }),
      (row) =>
        editMeta(row, (m) => {
          m.txChangesBefore = [];
        }),
      (row) =>
        editMeta(row, (m) => {
          m.txChangesBefore.reverse();
        }),
      (row) =>
        editMeta(row, (m) => {
          m.txChangesBefore[1] = m.txChangesBefore[0];
        }),
      (row) =>
        editMeta(row, (m) => {
          const e = account(8900n, 1n, 102);
          m.txChangesBefore[1] = xdr.LedgerEntryChange.ledgerEntryUpdated(e)
            .toXdrObject();
        }),
      (row) =>
        editMeta(row, (m) => {
          const e = account(8901n, 1n, 101);
          m.txChangesBefore[1] = xdr.LedgerEntryChange.ledgerEntryUpdated(e)
            .toXdrObject();
        }),
      (row) =>
        editMeta(row, (m) => {
          const e = account(-1n, 1n, 101);
          m.txChangesBefore[1] = xdr.LedgerEntryChange.ledgerEntryUpdated(e)
            .toXdrObject();
        }),
      (row) =>
        editMeta(row, (m) => {
          m.txChangesBefore[0] = xdr.LedgerEntryChange.ledgerEntryState(
            account(1n, 0n, 100),
          ).toXdrObject();
        }),
      (row) =>
        editMeta(row, (m) => {
          m.txChangesBefore[0] = xdr.LedgerEntryChange.ledgerEntryState(
            account(10000n, 5n, 100),
          ).toXdrObject();
        }),
      (row) =>
        editMeta(row, (m) => {
          m.txChangesBefore[1] = xdr.LedgerEntryChange.ledgerEntryUpdated(
            account(8900n, 2n, 101),
          ).toXdrObject();
        }),
      (row) =>
        editMeta(row, (m) => {
          m.txChangesAfter = [];
        }),
      (row) =>
        editMeta(row, (m) => {
          m.txChangesAfter[0] = xdr.LedgerEntryChange.ledgerEntryState(
            account(8901n, 1n, 101),
          ).toXdrObject();
        }),
      (row) =>
        editMeta(row, (m) => {
          m.txChangesAfter[1] = xdr.LedgerEntryChange.ledgerEntryUpdated(
            account(9800n, 2n, 101),
          ).toXdrObject();
        }),
      (row) =>
        editMeta(row, (m) => {
          m.txChangesAfter[1] = xdr.LedgerEntryChange.ledgerEntryUpdated(
            account(9801n, 1n, 101),
          ).toXdrObject();
        }),
    ];
    for (const [index, mutate] of mutations.entries()) {
      const row = structuredClone(f.row);
      mutate(row);
      assertThrows(
        () => check(f, row),
        ERROR.INVALID_PARAMS,
        undefined,
        `fee mutation ${index}`,
      );
    }
    const failed = fixture("invokeHostFunction", false);
    editMeta(failed.row, (m) =>
      editFees(m, (fee) => {
        fee.totalRefundableResourceFeeCharged = 1n;
      }));
    assertThrows(() => check(failed), ERROR.INVALID_PARAMS);
    const noRefund = fixture("restoreFootprint", true, 0n);
    editMeta(noRefund.row, (m) => {
      m.txChangesAfter = m.txChangesBefore;
    });
    assertThrows(() => check(noRefund), ERROR.INVALID_PARAMS);
    assertEquals(hex(f.tx.hash()), f.row.txHash);
  });

  it("follows actual payer writes before its refund and rejects broken operation state chains", () => {
    for (const refund of [0n, 900n]) {
      const f = fixture("invokeHostFunction", true, refund);
      const reserved = account(8900n, 1n, 101);
      const wire = account(8777n, 1n, 101).toXdrObject();
      assert(wire.data.type === 0);
      wire.data.account.numSubEntries = 1;
      const operated = xdr.LedgerEntry.fromXdrObject(wire);
      wire.data.account.balance += refund;
      const final = xdr.LedgerEntry.fromXdrObject(wire);
      editMeta(f.row, (m) => {
        m.operations[0].changes = change(reserved, operated).map((c) =>
          c.toXdrObject()
        );
        m.txChangesAfter = refund === 0n
          ? []
          : change(operated, final).map((c) => c.toXdrObject());
      });
      assertEquals(check(f).applied, true);
      const mutations: ((m: Meta) => void)[] = [
        (m) => {
          m.operations[0].changes.reverse();
        },
        (m) => {
          m.operations[0].changes[0] = xdr.LedgerEntryChange.ledgerEntryState(
            account(8901n, 1n, 101),
          ).toXdrObject();
        },
        (m) => {
          m.operations[0].changes[1] = xdr.LedgerEntryChange.ledgerEntryUpdated(
            account(8777n, 2n, 101),
          ).toXdrObject();
        },
        (m) => {
          m.operations[0].changes[1] = xdr.LedgerEntryChange.ledgerEntryUpdated(
            account(8777n, 1n, 102),
          ).toXdrObject();
        },
        (m) => {
          m.operations[0].changes[1] = xdr.LedgerEntryChange.ledgerEntryUpdated(
            account(-1n, 1n, 101),
          ).toXdrObject();
        },
        (m) => {
          m.operations[0].changes[1] = xdr.LedgerEntryChange.ledgerEntryRemoved(
            xdr.LedgerKey.account(
              new xdr.LedgerKeyAccount({ accountId: signer.xdrAccountId() }),
            ),
          ).toXdrObject();
        },
      ];
      if (refund !== 0n) {
        mutations.push((m) => {
          // The former stale refund would erase the host's balance/subentry writes.
          m.txChangesAfter = change(reserved, account(8900n + refund, 1n, 101))
            .map((c) => c.toXdrObject());
        });
      }
      for (const mutate of mutations) {
        const row = structuredClone(f.row);
        editMeta(row, mutate);
        assertThrows(() => check(f, row), ERROR.INVALID_PARAMS);
      }
    }
  });

  it("requires source account identity and preserves unrelated account policy in fee changes", () => {
    const f = fixture();
    const stranger = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(17));
    const changes:
      ((entry: ReturnType<xdr.LedgerEntry["toXdrObject"]>) => void)[] = [
        (entry) => {
          assert(entry.data.type === 0);
          entry.data.account.accountId = stranger.xdrPublicKey().toXdrObject();
        },
        (entry) => {
          entry.data = xdr.LedgerEntryData.ttl(
            new xdr.TtlEntry({
              keyHash: new Uint8Array(32),
              liveUntilLedgerSeq: 100,
            }),
          ).toXdrObject();
        },
        (entry) => {
          assert(entry.data.type === 0);
          entry.data.account.flags = 1;
        },
        (entry) => {
          entry.ext = { v: 1, v1: { sponsoringId: null, ext: { v: 0 } } };
        },
      ];
    for (const [index, mutate] of changes.entries()) {
      const row = structuredClone(f.row);
      editMeta(row, (m) => {
        const modified = account(8900n, 1n, 101).toXdrObject();
        mutate(modified);
        m.txChangesBefore[1] = xdr.LedgerEntryChange.ledgerEntryUpdated(
          xdr.LedgerEntry.fromXdrObject(modified),
        ).toXdrObject();
      });
      assertThrows(
        () => check(f, row),
        ERROR.INVALID_PARAMS,
        undefined,
        `identity mutation ${index}`,
      );
    }
  });

  it("accepts canonical V3 inclusion and unchanged refunds from every supported extension prestate", () => {
    const prestates = [
      xdr.AccountEntryExt.v0(),
      xdr.AccountEntryExt.fromXdrObject({
        v: 1,
        v1: { liabilities: { buying: 0n, selling: 0n }, ext: { v: 0 } },
      }),
      xdr.AccountEntryExt.fromXdrObject({
        v: 1,
        v1: {
          liabilities: { buying: 0n, selling: 0n },
          ext: {
            v: 2,
            v2: {
              numSponsored: 0,
              numSponsoring: 0,
              signerSponsoringIDs: [],
              ext: { v: 0 },
            },
          },
        },
      }),
      sequenceExtension(77, 123n),
    ];
    for (const prestate of prestates) {
      for (const success of [true, false]) {
        const f = fixture("invokeHostFunction", success, 900n, prestate);
        assertEquals(check(f).applied, true);
        const meta = xdr.TransactionMeta.fromXDR(f.row.resultMetaXdr, "base64");
        assert(meta.type === "v4");
        for (const account of appliedAccounts(meta.value.toXdrObject())) {
          assertEquals(sequenceFields(account), {
            ext: { v: 0 },
            seqLedger: 101,
            seqTime: closedAt,
          });
        }
        assertEquals(
          b64(
            xdr.AccountEntryExt.fromXdrObject(
              feeAccount(meta.value.toXdrObject().txChangesBefore[0]).ext,
            ).toXDR(),
          ),
          b64(prestate.toXDR()),
        );
      }
    }
  });

  it("rejects missing or incorrect consumed sequence metadata even when debit and refund copies agree", () => {
    const mutations: ((account: xdr.AccountEntryWire) => void)[] = [
      (account) => {
        account.ext = { v: 0 };
      },
      (account) => {
        account.ext = {
          v: 1,
          v1: { liabilities: { buying: 0n, selling: 0n }, ext: { v: 0 } },
        };
      },
      (account) => {
        sequenceFields(account).seqLedger = 100;
      },
      (account) => {
        sequenceFields(account).seqTime = closedAt + 1n;
      },
      (account) => {
        assert(account.ext.v === 1);
        account.ext.v1.liabilities.buying = 1n;
      },
      (account) => {
        assert(account.ext.v === 1 && account.ext.v1.ext.v === 2);
        account.ext.v1.ext.v2.numSponsored = 1;
      },
      (account) => {
        account.inflationDest = signer.xdrPublicKey().toXdrObject();
      },
      (account) => {
        account.thresholds[0] = 2;
      },
    ];
    for (const success of [true, false]) {
      for (const [index, mutate] of mutations.entries()) {
        const f = fixture("invokeHostFunction", success);
        editMeta(f.row, (meta) => appliedAccounts(meta).forEach(mutate));
        assertThrows(
          () => check(f),
          ERROR.INVALID_PARAMS,
          "account fields or sequence metadata",
          `consumed metadata mutation ${index}`,
        );
      }
    }
    const f = fixture();
    assertThrows(
      () =>
        receiptEvents(
          f.row as unknown as Record<string, unknown>,
          "SUCCESS",
          f.tx,
          closedAt + 1n,
        ),
      ERROR.INVALID_PARAMS,
      "sequence metadata",
    );
  });

  it("preserves null sponsorship slots for weighted payers during promotion and refund", () => {
    for (const count of [1, 2, 20]) {
      const keys = Array.from(
        { length: count },
        (_, i) => Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(i + 1)),
      ).sort((a, b) =>
        hex(a.rawPublicKey()).localeCompare(hex(b.rawPublicKey()))
      );
      const signers = keys.map((key) =>
        new xdr.Signer({
          key: xdr.SignerKey.signerKeyTypeEd25519(key.rawPublicKey()),
          weight: 1,
        }).toXdrObject()
      );
      const v1 = xdr.AccountEntryExt.fromXdrObject({
        v: 1,
        v1: { liabilities: { buying: 0n, selling: 0n }, ext: { v: 0 } },
      });
      const v2 = sequenceExtension(0, 0n).toXdrObject();
      assert(v2.v === 1 && v2.v1.ext.v === 2);
      v2.v1.ext.v2.ext = { v: 0 };
      for (
        const prestate of [
          xdr.AccountEntryExt.v0(),
          v1,
          xdr.AccountEntryExt.fromXdrObject(v2),
          sequenceExtension(0, 0n),
        ]
      ) {
        for (const success of [false, true]) {
          const f = fixture("invokeHostFunction", success, 900n, prestate);
          editMeta(f.row, (meta) => {
            const original = feeAccount(meta.txChangesBefore[0]);
            const accounts = [original, ...appliedAccounts(meta)];
            for (const account of accounts) {
              account.signers = structuredClone(signers);
              account.numSubEntries = count;
              if (account.ext.v === 1 && account.ext.v1.ext.v === 2) {
                account.ext.v1.ext.v2.signerSponsoringIDs = keys.map(() =>
                  null
                );
              }
            }
          });
          assertEquals(check(f).applied, true);
          if (prestate.type === "v1" && prestate.value.ext.type === "v2") {
            for (const sponsored of [false, true]) {
              const forged = structuredClone(f.row);
              editMeta(forged, (meta) => {
                const original = feeAccount(meta.txChangesBefore[0]);
                assert(original.ext.v === 1 && original.ext.v1.ext.v === 2);
                const slots = original.ext.v1.ext.v2.signerSponsoringIDs;
                if (sponsored) slots[0] = signer.xdrPublicKey().toXdrObject();
                else slots.pop();
              });
              assertThrows(() => check(f, forged), ERROR.INVALID_PARAMS);
            }
          }
          for (const extra of [false, true]) {
            const forged = structuredClone(f.row);
            const corrupt = () =>
              editMeta(forged, (meta) => {
                const charged = feeAccount(meta.txChangesBefore[1]);
                assert(charged.ext.v === 1 && charged.ext.v1.ext.v === 2);
                charged.ext.v1.ext.v2.signerSponsoringIDs = extra
                  ? keys.map(() => null).concat([null])
                  : [];
              });
            if (extra && count === 20) {
              assertThrows(corrupt, Error, "maximum 20");
              continue;
            }
            corrupt();
            assertThrows(() => check(f, forged), ERROR.INVALID_PARAMS);
          }
        }
      }
    }
  });

  it("rejects negative liabilities, malformed signer slots and sponsorship lost during V3 upgrade", () => {
    const mutations: ((account: xdr.AccountEntryWire) => void)[] = [
      (account) => {
        assert(account.ext.v === 1);
        account.ext.v1.liabilities.buying = -1n;
      },
      (account) => {
        assert(account.ext.v === 1);
        account.ext.v1.liabilities.selling = -1n;
      },
      (account) => {
        assert(account.ext.v === 1 && account.ext.v1.ext.v === 2);
        account.ext.v1.ext.v2.numSponsored = 1;
      },
      (account) => {
        assert(account.ext.v === 1 && account.ext.v1.ext.v === 2);
        account.ext.v1.ext.v2.numSponsoring = 1;
      },
      (account) => {
        assert(account.ext.v === 1 && account.ext.v1.ext.v === 2);
        account.ext.v1.ext.v2.signerSponsoringIDs = [null];
      },
    ];
    for (const [index, mutate] of mutations.entries()) {
      const f = fixture(
        "invokeHostFunction",
        true,
        900n,
        sequenceExtension(77, 123n),
      );
      editMeta(f.row, (meta) => mutate(feeAccount(meta.txChangesBefore[0])));
      assertThrows(
        () => check(f),
        ERROR.INVALID_PARAMS,
        index === 2 || index === 3
          ? "Fee settlement changed unrelated account fields"
          : "Unsupported retained",
      );
    }
  });

  it("preserves captured buying and selling liabilities through sequence promotion and refund", () => {
    // Metadata consistency only; real reserve/affordability and application
    // authority are tested by the native/Core liabilities comparisons.
    for (const kind of ["buying", "selling"] as const) {
      for (const success of [true, false]) {
        const liabilities = { buying: 0n, selling: 0n, [kind]: 500n };
        const f = fixture(
          "invokeHostFunction",
          success,
          900n,
          xdr.AccountEntryExt.fromXdrObject({
            v: 1,
            v1: { liabilities, ext: { v: 0 } },
          }),
        );
        editMeta(f.row, (meta) => {
          for (const entry of appliedAccounts(meta)) {
            assert(entry.ext.v === 1);
            entry.ext.v1.liabilities = { ...liabilities };
          }
        });
        assertEquals(check(f).applied, true);
        const lost = structuredClone(f.row);
        editMeta(lost, (meta) => {
          for (const entry of appliedAccounts(meta)) {
            assert(entry.ext.v === 1);
            entry.ext.v1.liabilities[kind] = 0n;
          }
        });
        const before = structuredClone(lost);
        assertThrows(
          () => check(f, lost),
          ERROR.INVALID_PARAMS,
          "account fields or sequence metadata",
        );
        assertEquals(lost, before);
      }
    }
  });

  it("preserves persistent sponsored signer slots and sponsoring counters across reservation, sequence promotion and refund", () => {
    // Controlled metadata consistency checks; canonical native authority and
    // full owner/sponsor accounting use the separate actual-Core cases.
    for (const mode of ["owned", "sponsoring"] as const) {
      const f = fixture(
        "restoreFootprint",
        true,
        900n,
        sequenceExtension(77, 123n),
      );
      editMeta(f.row, (meta) => {
        for (
          const change of [...meta.txChangesBefore, ...meta.txChangesAfter]
        ) {
          const account = feeAccount(change);
          assert(account.ext.v === 1 && account.ext.v1.ext.v === 2);
          const extension = account.ext.v1.ext.v2;
          if (mode === "owned") {
            account.numSubEntries = 1;
            account.signers = [{
              key: xdr.SignerKey.signerKeyTypeEd25519(
                Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(45))
                  .rawPublicKey(),
              ).toXdrObject(),
              weight: 1,
            }];
            extension.numSponsored = 1;
            extension.signerSponsoringIDs = [
              Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(44))
                .xdrPublicKey().toXdrObject(),
            ];
          } else extension.numSponsoring = 1;
        }
      });
      const before = structuredClone(f.row);
      assertEquals(check(f).applied, true);
      assertEquals(f.row, before);
      const lost = structuredClone(f.row);
      editMeta(lost, (meta) => {
        const account = feeAccount(meta.txChangesBefore[1]);
        assert(account.ext.v === 1 && account.ext.v1.ext.v === 2);
        if (mode === "owned") {
          account.ext.v1.ext.v2.signerSponsoringIDs = [null];
        } else account.ext.v1.ext.v2.numSponsoring = 0;
      });
      assertThrows(
        () => check(f, lost),
        ERROR.INVALID_PARAMS,
        "Fee settlement changed unrelated account fields",
      );
    }
  });

  it("requires refund to retain the exact consumed sequence extension and unrelated policy", () => {
    const mutations: ((account: xdr.AccountEntryWire) => void)[] = [
      (account) => {
        sequenceFields(account).seqLedger++;
      },
      (account) => {
        sequenceFields(account).seqTime++;
      },
      (account) => {
        account.ext = { v: 0 };
      },
      (account) => {
        account.inflationDest = signer.xdrPublicKey().toXdrObject();
      },
      (account) => {
        assert(account.ext.v === 1);
        account.ext.v1.liabilities.selling = 1n;
      },
    ];
    for (const mutate of mutations) {
      const f = fixture();
      editMeta(f.row, (meta) => mutate(feeAccount(meta.txChangesAfter[1])));
      assertThrows(
        () => check(f),
        ERROR.INVALID_PARAMS,
        "account fields or sequence metadata",
      );
    }
  });

  it("compares native uint64 sequence time exactly against the supplied retained clock", () => {
    const f = fixture();
    const precise = (1n << 53n) + 9n;
    editMeta(f.row, (meta) => {
      for (const account of appliedAccounts(meta)) {
        sequenceFields(account).seqTime = precise;
      }
    });
    const row = f.row as unknown as Record<string, unknown>;
    assertEquals(receiptEvents(row, "SUCCESS", f.tx, precise).applied, true);
    assertThrows(
      () => receiptEvents(row, "SUCCESS", f.tx, precise + 1n),
      ERROR.INVALID_PARAMS,
      "sequence metadata",
    );
  });
});

// Corrupted bridge/history input controls; these do not claim native transaction parity.
describe("RPC wire receipt preconditions", () => {
  it("refuses non-v4 wire metadata and incomplete or wrong-kind fee reservations without mutating the retained receipt", () => {
    const f = fixture();
    const legacy = structuredClone(f.row);
    legacy.resultMetaXdr = b64(xdr.TransactionMeta.operations([]).toXDR());
    assertThrows(
      () => transactionWire(legacy),
      ENV_ERROR.BridgeFailure,
      "v4 metadata",
    );
    for (
      const mode of [
        "empty",
        "wrong-state",
        "wrong-update",
        "non-account",
      ] as const
    ) {
      const bad = structuredClone(f.row);
      editMeta(bad, (m) => {
        if (mode === "empty") m.txChangesBefore = [];
        if (mode === "wrong-state") m.txChangesBefore[0] = m.txChangesBefore[1];
        if (mode === "wrong-update") {
          m.txChangesBefore[1] = m.txChangesBefore[0];
        }
        if (mode === "non-account") {
          const data = new xdr.LedgerEntry({
            lastModifiedLedgerSeq: 101,
            data: xdr.LedgerEntryData.data(
              new xdr.DataEntry({
                accountId: signer.xdrPublicKey(),
                dataName: "wrong-kind",
                dataValue: new Uint8Array(),
                ext: xdr.DataEntryExt.v0(),
              }),
            ),
            ext: xdr.LedgerEntryExt.v0(),
          });
          m.txChangesBefore = [
            xdr.LedgerEntryChange.ledgerEntryState(data).toXdrObject(),
            xdr.LedgerEntryChange.ledgerEntryUpdated(data).toXdrObject(),
          ];
        }
      });
      const before = structuredClone(bad);
      assertThrows(
        () => transactionWire(bad),
        ENV_ERROR.BridgeFailure,
        "source fee phases",
      );
      assertEquals(bad, before);
    }
  });
  it("rejects an opNoAccount receipt for the unchanged ordinary operation source", () => {
    const f = fixture("restoreFootprint", false);
    const bad = structuredClone(f.row);
    editResult(bad, (r) => {
      r.result = xdr.TransactionResultResult.txFailed([
        xdr.OperationResult.opNoAccount(),
      ]).toXdrObject();
    });
    assertThrows(
      () => check(f, bad),
      ERROR.INVALID_PARAMS,
      "Missing operation account disagrees",
    );
  });
});
