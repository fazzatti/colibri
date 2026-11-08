import assert from "node:assert/strict";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { fixtureReady } from "colibri-tools/env-core/native-fixture-reference.ts";
import { Keypair, xdr } from "stellar-sdk";
import {
  coreBytes,
  coreChangeGroups,
  coreMetadata,
} from "colibri-internal/tests/env/core-comparison.ts";
import { residentInput } from "colibri-tools/env-core/fixtures/producer-input.ts";
import producer from "colibri-tools/env-core/fixtures/producer-input.json" with {
  type: "json",
};

const { describe, it } = recordColibriTests(import.meta.url);
const expected = { id: "a".repeat(64), sequence: 4, closeTime: "1700000003" };
const valid = {
  hash: expected.id,
  num: expected.sequence,
  closeTime: 1700000003,
};

function account(identity: Keypair, balance: bigint) {
  return new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 7,
    data: xdr.LedgerEntryData.account(
      new xdr.AccountEntry({
        accountId: identity.xdrAccountId(),
        balance,
        seqNum: 4n,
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

describe("Independent native comparison and capture input guards", () => {
  it("preserves empty and nonempty native witness bytes", () => {
    assert.deepEqual(coreBytes(""), new Uint8Array());
    assert.deepEqual(coreBytes("00ff1080"), new Uint8Array([0, 255, 16, 128]));
  });

  it("preserves every byte and same-account change order while normalizing only cross-account map order", () => {
    const a = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(241));
    const b = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(242));
    const state = xdr.LedgerEntryChange.ledgerEntryState(account(a, 1000n));
    const updated = xdr.LedgerEntryChange.ledgerEntryUpdated(account(a, 900n));
    const removed = xdr.LedgerEntryChange.ledgerEntryRemoved(
      xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({ accountId: a.xdrAccountId() }),
      ),
    );
    const other = xdr.LedgerEntryChange.ledgerEntryCreated(account(b, 300n));
    const keyA = a.xdrAccountId().toXDR("base64");
    const keyB = b.xdrAccountId().toXDR("base64");
    const changes = [state, other, updated, removed];
    const expected = {
      [keyA]: [state, updated, removed].map((value) => value.toXDR("base64")),
      [keyB]: [other.toXDR("base64")],
    };
    assert.deepEqual(coreChangeGroups(changes), expected);
    assert.deepEqual(
      coreChangeGroups([other, state, updated, removed]),
      expected,
    );
    assert.deepEqual(coreChangeGroups([]), {});
    const metadata = xdr.TransactionMeta.v4(
      new xdr.TransactionMetaV4({
        ext: xdr.ExtensionPoint.v0(),
        txChangesBefore: changes,
        txChangesAfter: [updated, removed],
        operations: [
          new xdr.OperationMetaV2({
            ext: xdr.ExtensionPoint.v0(),
            changes: [state, updated],
            events: [],
          }),
        ],
        sorobanMeta: null,
        events: [],
        diagnosticEvents: [],
      }),
    );
    const before = metadata.toXDR("base64");
    const projected = coreMetadata(metadata);
    assert.deepEqual(projected.txChangesBefore, expected);
    assert.deepEqual(
      projected.txChangesAfter[keyA],
      [updated, removed].map((change) => change.toXDR("base64")),
    );
    assert.deepEqual(
      projected.operations[0].changes[keyA],
      [state, updated].map((change) => change.toXDR("base64")),
    );
    assert.deepEqual(projected.operations[0].events, []);
    assert.equal(projected.sorobanMeta, null);
    assert.equal(metadata.toXDR("base64"), before);
    assert.throws(() => coreMetadata(xdr.TransactionMeta.operations([])));
    assert.throws(() =>
      coreChangeGroups([
        xdr.LedgerEntryChange.ledgerEntryRemoved(xdr.LedgerKey.data(
          new xdr.LedgerKeyData({
            accountId: a.xdrAccountId(),
            dataName: "not-an-account",
          }),
        )),
      ])
    );
  });

  it("rejects a wrong native function arm in capture input rather than substituting an invocation", () => {
    const original = producer.function;
    const before = residentInput().function.toXDR("base64");
    try {
      // In-memory fixture corruption only; the checked-in evidence is not edited.
      producer.function = xdr.HostFunction.hostFunctionTypeUploadContractWasm(
        new Uint8Array(),
      ).toXDR("base64");
      assert.throws(() => residentInput(), /fixture function/);
    } finally {
      producer.function = original;
    }
    assert.equal(producer.function, original);
    assert.equal(residentInput().function.toXDR("base64"), before);
  });
});

describe("Native fixture readiness guards", () => {
  it("waits without dereferencing incomplete startup responses", () => {
    for (
      const reply of [
        undefined,
        null,
        false,
        1,
        "starting",
        [],
        {},
        { status: "starting" },
        { info: null },
        { info: "starting" },
        { info: {} },
        { info: { ledger: null } },
        { info: { ledger: {} } },
        { info: { ledger: { ...valid, hash: "b".repeat(64) } } },
      ]
    ) {
      assert.equal(fixtureReady(reply, expected), false);
    }
  });
  it("requires the exact hash, ledger number and time before exposing the fixture", () => {
    assert.equal(fixtureReady({ info: { ledger: valid } }, expected), true);
    for (
      const ledger of [
        { ...valid, num: undefined },
        { ...valid, num: "4" },
        { ...valid, num: 3 },
        { ...valid, closeTime: undefined },
        { ...valid, closeTime: 1700000004 },
      ]
    ) {
      assert.throws(() => fixtureReady({ info: { ledger } }, expected));
    }
  });
});
