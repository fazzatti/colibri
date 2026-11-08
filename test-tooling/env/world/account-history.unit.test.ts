import { assertEquals, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Keypair, xdr } from "stellar-sdk";
import * as ERROR from "@/env/error.ts";
import type { Packet } from "@/env/engine/wire.ts";
import {
  appendAccountHistory,
  bindAccountHistory,
  emptyAccountHistory,
  nativeAccounts,
  trimAccountHistory,
  validateAccountHistory,
} from "@/env/world/account-history.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const keys = [41, 42].map((seed) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(seed))
);
function account(balance: bigint, index = 0): xdr.LedgerEntry {
  return new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 10,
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
function state(...entries: xdr.LedgerEntry[]): Packet {
  const blobs: Uint8Array[] = [];
  return {
    meta: {
      config: { sequence: 10 },
      entries: entries.map((entry) => {
        if (entry.data.type !== "account") throw new Error("test account");
        const key = xdr.LedgerKey.account(
          new xdr.LedgerKeyAccount({
            accountId: entry.data.value.accountId,
          }),
        );
        return {
          key: blobs.push(key.toXDR()) - 1,
          value: blobs.push(entry.toXDR()) - 1,
        };
      }),
    },
    blobs,
  };
}
function fixture() {
  const a = state(),
    b = state(account(100n)),
    c = state(account(90n), account(10n, 1));
  const first = appendAccountHistory(emptyAccountHistory(), a, b, "direct")!;
  const history = appendAccountHistory(first, b, c, "soroban")!;
  return { a, b, c, history };
}

describe("Account-transition history anchored to native state", () => {
  it("binds only the latest matching actual commit and cannot bind it twice", () => {
    const { history, c } = fixture();
    const bound = bindAccountHistory(history, 2, "soroban");
    assertEquals(bound.commits[1].kind, "rpc-soroban");
    assertEquals(history.commits[1].kind, "soroban");
    assertEquals(validateAccountHistory(bound, c), bound);
    assertThrows(
      () => bindAccountHistory(history, 1, "soroban"),
      ERROR.SnapshotError,
    );
    assertThrows(
      () => bindAccountHistory(history, 2, "classic"),
      ERROR.SnapshotError,
    );
    assertThrows(
      () => bindAccountHistory(bound, 2, "soroban"),
      ERROR.SnapshotError,
    );
  });
  it("retains an immutable ordinary envelope digest and rejects malformed or misplaced identities", () => {
    const { history, c } = fixture();
    const digest = "ab".repeat(32);
    const bound = bindAccountHistory(history, 2, "soroban", digest);
    assertEquals(bound.commits[1].envelopeSha256, digest);
    assertEquals(history.commits[1].envelopeSha256, undefined);
    assertEquals(validateAccountHistory(bound, c), bound);
    assertEquals(
      JSON.stringify(validateAccountHistory(bound, c)),
      JSON.stringify(bound),
    );
    assertEquals(
      validateAccountHistory(bindAccountHistory(history, 2, "soroban"), c)
        ?.commits[1].envelopeSha256,
      undefined,
    );
    for (
      const invalid of ["", "AB".repeat(32), "0".repeat(63), "g".repeat(64)]
    ) {
      assertThrows(
        () => bindAccountHistory(history, 2, "soroban", invalid),
        ERROR.SnapshotError,
      );
      const tampered = structuredClone(bound);
      tampered.commits[1].envelopeSha256 = invalid;
      assertThrows(
        () => validateAccountHistory(tampered, c),
        ERROR.SnapshotError,
      );
    }
    for (const kind of ["direct", "rpc-classic-batch"] as const) {
      const tampered = structuredClone(bound);
      tampered.commits[1].kind = kind;
      assertThrows(
        () => validateAccountHistory(tampered, c),
        ERROR.SnapshotError,
      );
    }
    const batch = structuredClone(history);
    batch.commits[1].kind = "classic-batch";
    assertThrows(
      () => bindAccountHistory(batch, 2, "classic-batch", digest),
      ERROR.SnapshotError,
    );
  });

  it("requires the complete mixed-batch identity without relaxing ordinary bindings", () => {
    const { history, c } = fixture();
    history.commits[1].kind = "ledger-batch";
    const digest = "cd".repeat(32);
    const bound = bindAccountHistory(
      history,
      2,
      "ledger-batch",
      undefined,
      digest,
    );
    assertEquals(bound.commits[1].batchSha256, digest);
    assertEquals(validateAccountHistory(bound, c), bound);
    assertEquals(history.commits[1].batchSha256, undefined);
    for (const bad of [undefined, "", "AB".repeat(32), "c".repeat(63)]) {
      assertThrows(
        () => bindAccountHistory(history, 2, "ledger-batch", undefined, bad),
        ERROR.SnapshotError,
      );
      const changed = structuredClone(bound);
      changed.commits[1].batchSha256 = bad;
      assertThrows(
        () => validateAccountHistory(changed, c),
        ERROR.SnapshotError,
      );
    }
    const ordinary = fixture();
    assertThrows(
      () =>
        bindAccountHistory(ordinary.history, 2, "soroban", undefined, digest),
      ERROR.SnapshotError,
    );
    const misplaced = structuredClone(bound);
    misplaced.commits[1].kind = "rpc-soroban";
    assertThrows(
      () => validateAccountHistory(misplaced, c),
      ERROR.SnapshotError,
    );
    assertThrows(
      () => bindAccountHistory(history, 2, "ledger-batch", digest, digest),
      ERROR.SnapshotError,
    );
  });

  it("does not invent history for disabled recording or account-free commits", () => {
    const { a, b } = fixture();
    assertEquals(appendAccountHistory(null, a, b, "direct"), null);
    const history = emptyAccountHistory();
    assertEquals(appendAccountHistory(history, b, b, "direct"), history);
    assertEquals(validateAccountHistory(null, a), null);
  });

  it("retains exact creation, update and deletion bytes with ordered account identities", () => {
    const { c, history } = fixture();
    const final = state(account(90n));
    const deleted = appendAccountHistory(history, c, final, "classic")!;
    assertEquals(deleted.head, 3);
    assertEquals(deleted.commits[0].changes[0].before, null);
    assertEquals(deleted.commits[2].changes[0].after, null);
    assertEquals(
      deleted.commits[1].changes.map((c) => c.address),
      [...keys.map((k) => k.publicKey())].sort(),
    );
    assertEquals(validateAccountHistory(deleted, final), deleted);
    const detached = validateAccountHistory(deleted, final)!;
    detached.commits.length = 0;
    assertEquals(deleted.commits.length, 3);
  });

  it("rejects disconnected intermediate and final account states without modifying its input", () => {
    const { c, history } = fixture();
    const original = structuredClone(history);
    for (const part of ["before", "after"] as const) {
      const bad = structuredClone(history);
      const changed = bad.commits[1].changes.find((c) =>
        c.address === keys[0].publicKey()
      )!;
      changed[part] = account(77n).toXDR("base64");
      assertThrows(() => validateAccountHistory(bad, c), ERROR.SnapshotError);
    }
    assertThrows(
      () =>
        validateAccountHistory(history, state(account(91n), account(10n, 1))),
      ERROR.SnapshotError,
    );
    assertEquals(history, original);
  });

  it("rejects malformed versions, commit identities, source identities and noncanonical entries", () => {
    const { c, history } = fixture();
    const edits: ((value: Record<string, unknown>) => void)[] = [
      (v) => v.version = 2,
      (v) => v.base = -1,
      (v) => v.head = 3,
      (v) => v.commits = [],
      (v) => v.extra = true,
    ];
    for (const edit of edits) {
      const bad = structuredClone(history) as unknown as Record<
        string,
        unknown
      >;
      edit(bad);
      assertThrows(() => validateAccountHistory(bad, c), ERROR.SnapshotError);
    }
    for (
      const edit of [
        (v: typeof history) => v.commits[0].id = 2,
        (v: typeof history) => v.commits[0].sequence = 11,
        (v: typeof history) => v.commits[0].changes = [],
        (v: typeof history) => v.commits[1].changes.reverse(),
        (v: typeof history) =>
          v.commits[0].changes[0].address = keys[1].publicKey(),
        (v: typeof history) => v.commits[0].changes[0].after = "!",
        (v: typeof history) => v.commits[0].changes[0].after = null,
      ]
    ) {
      const bad = structuredClone(history);
      edit(bad);
      assertThrows(() => validateAccountHistory(bad, c), ERROR.SnapshotError);
    }
    assertThrows(
      () => validateAccountHistory(undefined, c),
      ERROR.SnapshotError,
    );
  });

  it("retains cumulative identities after trimming and validates the remaining suffix", () => {
    const { b, c, history } = fixture();
    const trimmed = trimAccountHistory(history, 2);
    assertEquals(trimmed.base, 1);
    assertEquals(trimmed.head, 2);
    assertEquals(validateAccountHistory(trimmed, c), trimmed);
    const empty = trimAccountHistory(trimmed, 3);
    assertEquals(empty, { version: 1, base: 2, head: 2, commits: [] });
    const next = appendAccountHistory(empty, c, b, "direct")!;
    assertEquals(next.head, 3);
    assertEquals(validateAccountHistory(next, b), next);
    for (const first of [0, 4, 0.5]) {
      assertThrows(
        () => trimAccountHistory(trimmed, first),
        ERROR.SnapshotError,
      );
    }
  });

  it("rejects duplicate native accounts and mismatched entry keys before recording", () => {
    const duplicate = state(account(1n), account(2n));
    assertThrows(() => nativeAccounts(duplicate), ERROR.SnapshotError);
    const wrong = state(account(1n));
    wrong.blobs[0] = xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({ accountId: keys[1].xdrPublicKey() }),
    ).toXDR();
    assertThrows(() => nativeAccounts(wrong), ERROR.SnapshotError);
  });
  it("rejects incomplete same-size objects, invalid entry values and empty or forged latest bindings", () => {
    const { history, c } = fixture();
    const missing = structuredClone(history) as unknown as Record<
      string,
      unknown
    >;
    delete missing.base;
    missing.other = 0;
    assertThrows(() => validateAccountHistory(missing, c), ERROR.SnapshotError);
    const bad = structuredClone(history) as unknown as {
      commits: { changes: { before: unknown }[] }[];
    };
    bad.commits[1].changes[0].before = 7;
    assertThrows(() => validateAccountHistory(bad, c), ERROR.SnapshotError);
    assertThrows(
      () => bindAccountHistory(emptyAccountHistory(), 0, "soroban"),
      ERROR.SnapshotError,
    );
    const forged = structuredClone(history);
    forged.commits[1].id = 1;
    assertThrows(
      () => bindAccountHistory(forged, 2, "soroban"),
      ERROR.SnapshotError,
    );
  });

  it("rejects missing inventories, non-account values and cumulative identity overflow without changing its inputs", () => {
    assertThrows(
      () => nativeAccounts({ meta: { config: { sequence: 10 } }, blobs: [] }),
      ERROR.SnapshotError,
    );
    const native = state(account(100n));
    native.blobs[1] = new xdr.LedgerEntry({
      lastModifiedLedgerSeq: 10,
      data: xdr.LedgerEntryData.data(
        new xdr.DataEntry({
          accountId: keys[0].xdrPublicKey(),
          dataName: "not-account",
          dataValue: new Uint8Array([1]),
          ext: xdr.DataEntryExt.v0(),
        }),
      ),
      ext: xdr.LedgerEntryExt.v0(),
    }).toXDR();
    assertThrows(() => nativeAccounts(native), ERROR.SnapshotError);
    const history = {
      version: 1 as const,
      base: Number.MAX_SAFE_INTEGER,
      head: Number.MAX_SAFE_INTEGER,
      commits: [],
    };
    const original = structuredClone(history);
    assertThrows(
      () =>
        appendAccountHistory(history, state(), state(account(1n)), "direct"),
      ERROR.SnapshotError,
    );
    assertEquals(history, original);
  });
});
