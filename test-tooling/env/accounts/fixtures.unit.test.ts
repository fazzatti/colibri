import { assertEquals, assertRejects } from "@std/assert";
import { Keypair, xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  type AccountFixtureWorld,
  createAccountFixtures,
} from "colibri-env-internal/accounts/fixtures.ts";
import * as ERROR from "colibri-env-internal/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const key = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(48));
function accountEntry(): xdr.LedgerEntry {
  return new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 100,
    data: xdr.LedgerEntryData.account(
      new xdr.AccountEntry({
        accountId: key.xdrPublicKey(),
        balance: 100n,
        seqNum: 100n << 32n,
        numSubEntries: 0,
        inflationDest: null,
        flags: 0,
        homeDomain: "",
        thresholds: new Uint8Array([1, 0, 0, 0]),
        signers: [],
        ext: xdr.AccountEntryExt.v0(),
      }),
    ),
    ext: xdr.LedgerEntryExt.v0(),
  });
}

/** Native-frame boundary double only: no account/protocol execution is emulated. */
function fixtureBoundary() {
  const requests: string[] = [];
  let writes = 0;
  const world: AccountFixtureWorld = {
    atomic: (action) => action(),
    committed: (action) => action(),
    request(meta) {
      requests.push(String(meta.op));
      if (meta.op === "entries") return { meta: { entries: [] }, blobs: [] };
      if (meta.op === "metadata") return { meta: {}, blobs: [] };
      throw new Error("Unexpected mutation request");
    },
    accountId: () => key.xdrPublicKey(),
    seed: () => "fixture input validation",
    counter: () => 0,
    setCounter() {
      writes++;
    },
    beforeWrite() {},
  };
  return {
    accounts: createAccountFixtures(world),
    requests,
    writes: () => writes,
  };
}

describe("Account import validation before native mutation", () => {
  it("rejects signing fixture requests on an engine without the explicit native capability", async () => {
    const state = {
      masterWeight: 0,
      thresholds: { low: 1, medium: 2, high: 3 },
      signers: [],
    };
    for (
      const action of [
        (boundary: ReturnType<typeof fixtureBoundary>) =>
          boundary.accounts.create({ balanceStroops: 1n, signing: state }),
        (boundary: ReturnType<typeof fixtureBoundary>) =>
          boundary.accounts.register({
            address: key.publicKey(),
            balanceStroops: 1n,
            signing: state,
          }),
        (boundary: ReturnType<typeof fixtureBoundary>) =>
          boundary.accounts.configureSigning(key.publicKey(), state),
      ]
    ) {
      const boundary = fixtureBoundary();
      await assertRejects(
        () => action(boundary),
        ERROR.Unsupported,
        "lacks native signing-state fixtures",
      );
      assertEquals(boundary.requests, ["metadata"]);
      assertEquals(boundary.writes(), 0);
    }
  });

  it("rejects malformed signing options before requesting native mutation", async () => {
    const valid = {
      masterWeight: 1,
      thresholds: { low: 1, medium: 2, high: 3 },
      signers: [],
    };
    for (
      const state of [
        null,
        false,
        [],
        {},
        { ...valid, masterWeight: 256 },
        { ...valid, extra: 1 },
        { ...valid, thresholds: null },
        { ...valid, thresholds: false },
        { ...valid, thresholds: [] },
        { ...valid, thresholds: { ...valid.thresholds, misspelled: 1 } },
        { ...valid, signers: null },
        { ...valid, signers: false },
        {
          ...valid,
          signers: Array(21).fill({
            key: xdr.SignerKey.signerKeyTypeEd25519(key.rawPublicKey()),
            weight: 1,
          }),
        },
        { ...valid, signers: [null] },
        { ...valid, signers: [[]] },
        { ...valid, signers: [{ extra: true, weight: 1 }] },
        {
          ...valid,
          signers: [{
            key: xdr.SignerKey.signerKeyTypeEd25519(key.rawPublicKey()),
            weight: 256,
          }],
        },

        { ...valid, thresholds: { low: -1, medium: 2, high: 3 } },
        { ...valid, signers: [{ key: key.xdrPublicKey(), weight: 0 }] },
        { ...valid, signers: [{ key: {}, weight: 1 }] },
      ]
    ) {
      const boundary = fixtureBoundary();
      await assertRejects(
        () =>
          Reflect.apply(boundary.accounts.configureSigning, boundary.accounts, [
            key.publicKey(),
            state,
          ]),
        ERROR.InvalidArgument,
      );
      assertEquals(boundary.requests, []);
      assertEquals(boundary.writes(), 0);
    }
    const boundary = fixtureBoundary();
    await assertRejects(
      () => boundary.accounts.configureSigning("not-an-address", valid),
      ERROR.InvalidArgument,
    );
    assertEquals(boundary.requests, []);
  });

  it("rejects malformed or extra import options before requesting native state", async () => {
    for (const options of [null, false, 1, "replace", [], { extra: true }]) {
      const boundary = fixtureBoundary();
      await assertRejects(
        () =>
          Reflect.apply(boundary.accounts.import, boundary.accounts, [
            accountEntry(),
            options,
          ]),
        ERROR.InvalidArgument,
        "Invalid account import options",
      );
      assertEquals(boundary.requests, []);
      assertEquals(boundary.writes(), 0);
    }
  });

  it("rejects a well-formed non-account entry without calling the host", async () => {
    const entry = new xdr.LedgerEntry({
      lastModifiedLedgerSeq: 100,
      data: xdr.LedgerEntryData.data(
        new xdr.DataEntry({
          accountId: key.xdrPublicKey(),
          dataName: "fixture",
          dataValue: new Uint8Array([1]),
          ext: xdr.DataEntryExt.v0(),
        }),
      ),
      ext: xdr.LedgerEntryExt.v0(),
    });
    const boundary = fixtureBoundary();
    await assertRejects(
      () => boundary.accounts.import(entry),
      ERROR.InvalidArgument,
      "requires an account ledger entry",
    );
    assertEquals(boundary.requests, []);
    assertEquals(boundary.writes(), 0);
  });

  it("fails closed when an engine cannot promise exact captured-account import", async () => {
    const boundary = fixtureBoundary();
    const entry = accountEntry();
    const before = entry.toXDR();
    await assertRejects(
      () => boundary.accounts.import(entry),
      ERROR.Unsupported,
      "lacks exact captured-account import",
    );
    assertEquals(boundary.requests, ["entries", "metadata"]);
    assertEquals(boundary.writes(), 0);
    assertEquals(entry.toXDR(), before);
  });
});
