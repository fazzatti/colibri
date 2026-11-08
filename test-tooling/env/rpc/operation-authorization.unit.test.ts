import { assert, assertEquals, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Keypair,
  Operation,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import {
  distinctOperationSource,
  retainedAuthorizationPrestate,
  validateOperationAccountEffects,
} from "@/env/rpc/operation-authorization.ts";
import * as ERROR from "@/env/rpc/error.ts";
const { describe, it } = recordColibriTests(import.meta.url);
const keys = [81, 82].map((n) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n))
);
function envelope(source?: string) {
  return new TransactionBuilder(new Account(keys[0].publicKey(), "0"), {
    networkPassphrase: "operation context controls",
    fee: "1100",
  }).addOperation(Operation.restoreFootprint({ source })).setSorobanData(
    new SorobanDataBuilder().setResourceFee(1000n).build(),
  ).setTimeout(0).build().toEnvelope();
}
function entry(index = 0, balance = 100n, ledger = 10) {
  return new xdr.LedgerEntry({
    lastModifiedLedgerSeq: ledger,
    data: xdr.LedgerEntryData.account(
      new xdr.AccountEntry({
        accountId: keys[index].xdrPublicKey(),
        balance,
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
}
function unrelated() {
  return new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 10,
    data: xdr.LedgerEntryData.data(
      new xdr.DataEntry({
        accountId: keys[0].xdrPublicKey(),
        dataName: "context",
        dataValue: new Uint8Array([1]),
        ext: xdr.DataEntryExt.v0(),
      }),
    ),
    ext: xdr.LedgerEntryExt.v0(),
  });
}
const accountKey = (index: number) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: keys[index].xdrPublicKey() }),
  );

describe("Operation authorization account-context boundaries", () => {
  it("follows sequential cleanup prestates and rejects disconnected or malformed later pairs", () => {
    const before = entry(), reserved = entry(0, 90n);
    const value = reserved.toXdrObject();
    assert(value.data.type === 0);
    value.data.account.seqNum = 1n;
    const consumed = xdr.LedgerEntry.fromXdrObject(value);
    const final = consumed.toXdrObject();
    assert(final.data.type === 0);
    final.data.account.balance = 80n;
    const context = { version: 1 as const, prestate: before.toXDR("base64") };
    const phases = [
      xdr.LedgerEntryChange.ledgerEntryState(before),
      xdr.LedgerEntryChange.ledgerEntryUpdated(reserved),
      xdr.LedgerEntryChange.ledgerEntryState(reserved),
      xdr.LedgerEntryChange.ledgerEntryUpdated(consumed),
    ];
    const operation = [
      xdr.LedgerEntryChange.ledgerEntryState(consumed),
      xdr.LedgerEntryChange.ledgerEntryUpdated(
        xdr.LedgerEntry.fromXdrObject(final),
      ),
    ];
    validateOperationAccountEffects(context, operation, 10, phases, true);
    for (
      const corrupt of [
        [
          ...phases.slice(0, 2),
          xdr.LedgerEntryChange.ledgerEntryState(before),
          phases[3],
        ],
        [
          ...phases.slice(0, 3),
          xdr.LedgerEntryChange.ledgerEntryCreated(consumed),
        ],
        phases.slice(0, 3),
      ]
    ) {
      assertThrows(
        () =>
          validateOperationAccountEffects(
            context,
            operation,
            10,
            corrupt,
            true,
          ),
        ERROR.INVALID_PARAMS,
        "pre-application account phase",
      );
    }
    assertThrows(
      () =>
        validateOperationAccountEffects(context, operation, 10, phases, false),
      ERROR.INVALID_PARAMS,
    );
  });
  it("retains the first matching account witness and allows repeated phases only for explicit cleanup", () => {
    const before = entry(), after = entry(0, 90n);
    const changes = [
      xdr.LedgerEntryChange.ledgerEntryState(unrelated()),
      xdr.LedgerEntryChange.ledgerEntryState(entry(1)),
      xdr.LedgerEntryChange.ledgerEntryState(before),
      xdr.LedgerEntryChange.ledgerEntryUpdated(after),
    ];
    const encoded = changes.map((change) => change.toXDR("base64"));
    assertEquals(
      retainedAuthorizationPrestate(changes, keys[0].publicKey(), false)
        .toXDR("base64"),
      before.toXDR("base64"),
    );
    const cleanup = [
      ...changes,
      xdr.LedgerEntryChange.ledgerEntryState(after),
    ];
    assertEquals(
      retainedAuthorizationPrestate(cleanup, keys[0].publicKey(), true)
        .toXDR("base64"),
      before.toXDR("base64"),
    );
    for (const missing of [[], changes.slice(0, 2), changes.slice(3)]) {
      for (const sequential of [false, true]) {
        assertThrows(
          () =>
            retainedAuthorizationPrestate(
              missing,
              keys[0].publicKey(),
              sequential,
            ),
          ERROR.INVALID_SNAPSHOT,
        );
      }
    }
    assertThrows(
      () => retainedAuthorizationPrestate(cleanup, keys[0].publicKey(), false),
      ERROR.INVALID_SNAPSHOT,
    );
    assertEquals(changes.map((change) => change.toXDR("base64")), encoded);
  });
  it("normalizes omitted/same/distinct account identities and independently rejects malformed proof envelopes", () => {
    assertEquals(distinctOperationSource(envelope()), undefined);
    assertEquals(
      distinctOperationSource(envelope(keys[0].publicKey())),
      undefined,
    );
    assertEquals(
      distinctOperationSource(envelope(keys[1].publicKey())),
      keys[1].publicKey(),
    );
    const muxed = envelope().toXdrObject();
    assert(muxed.type === 2);
    muxed.v1.tx.operations[0].sourceAccount = {
      type: 256,
      med25519: { id: 1n, ed25519: keys[1].rawPublicKey() },
    };
    // Internal identity normalization is not public support for muxed envelopes.
    assertEquals(
      distinctOperationSource(xdr.TransactionEnvelope.fromXdrObject(muxed)),
      keys[1].publicKey(),
    );
    for (const operations of [0, 2]) {
      const bad = envelope().toXdrObject();
      assert(bad.type === 2);
      bad.v1.tx.operations = operations === 0
        ? []
        : [bad.v1.tx.operations[0], bad.v1.tx.operations[0]];
      assertThrows(
        () =>
          distinctOperationSource(xdr.TransactionEnvelope.fromXdrObject(bad)),
        ERROR.INVALID_PARAMS,
      );
    }
    const legacy = xdr.TransactionEnvelope.envelopeTypeTxV0(
      new xdr.TransactionV0Envelope({
        tx: new xdr.TransactionV0({
          sourceAccountEd25519: keys[0].rawPublicKey(),
          fee: 100,
          seqNum: 1n,
          timeBounds: null,
          memo: xdr.Memo.memoNone(),
          operations: [],
          ext: xdr.TransactionV0Ext.v0(),
        }),
        signatures: [],
      }),
    );
    assertThrows(
      () => distinctOperationSource(legacy),
      ERROR.INVALID_PARAMS,
      "Expected one V1 Soroban operation",
    );
    const tx = TransactionBuilder.fromXDR(
      envelope().toXDR("base64"),
      "operation context controls",
    );
    assert(tx instanceof Transaction);
    const outer = TransactionBuilder.buildFeeBumpTransaction(
      keys[0],
      "1100",
      tx,
      "operation context controls",
    );
    const original = outer.toEnvelope().toXDR();
    assertEquals(distinctOperationSource(outer.toEnvelope()), undefined);
    assertEquals(outer.toEnvelope().toXDR(), original);
  });
  it("ignores unrelated account and non-account effects while preserving its original witness", () => {
    const before = entry(),
      context = { version: 1 as const, prestate: before.toXDR("base64") };
    const original = structuredClone(context);
    const changes = [
      xdr.LedgerEntryChange.ledgerEntryUpdated(entry(1)),
      xdr.LedgerEntryChange.ledgerEntryRemoved(accountKey(1)),
      xdr.LedgerEntryChange.ledgerEntryCreated(unrelated()),
      xdr.LedgerEntryChange.ledgerEntryRemoved(
        xdr.LedgerKey.data(
          new xdr.LedgerKeyData({
            accountId: keys[0].xdrPublicKey(),
            dataName: "context",
          }),
        ),
      ),
    ];
    validateOperationAccountEffects(context, changes, 10);
    assertEquals(context, original);
    validateOperationAccountEffects(undefined, changes, 10);
    validateOperationAccountEffects(
      { version: 1, prestate: null },
      changes,
      10,
    );
  });
  it("accepts exact update/deletion pairs and rejects inconsistent state, shape or modification ledgers", () => {
    const before = entry(),
      after = entry(0, 90n),
      context = { version: 1 as const, prestate: before.toXDR("base64") };
    const state = xdr.LedgerEntryChange.ledgerEntryState(before);
    validateOperationAccountEffects(context, [
      state,
      xdr.LedgerEntryChange.ledgerEntryUpdated(after),
    ], 10);
    validateOperationAccountEffects(context, [
      state,
      xdr.LedgerEntryChange.ledgerEntryRemoved(accountKey(0)),
    ], 10);
    for (
      const changes of [
        [state],
        [state, state],
        [state, xdr.LedgerEntryChange.ledgerEntryCreated(after)],
        [state, xdr.LedgerEntryChange.ledgerEntryUpdated(entry(0, 90n, 11))],
        [
          xdr.LedgerEntryChange.ledgerEntryState(entry(0, 99n)),
          xdr.LedgerEntryChange.ledgerEntryUpdated(after),
        ],
      ]
    ) {
      assertThrows(
        () => validateOperationAccountEffects(context, changes, 10),
        ERROR.INVALID_PARAMS,
      );
    }
  });
  it("refuses a well-formed non-account prestate before interpreting its effects", () => {
    assertThrows(
      () =>
        validateOperationAccountEffects(
          { version: 1, prestate: unrelated().toXDR("base64") },
          [],
          10,
        ),
      ERROR.INVALID_PARAMS,
    );
  });
});
