import { assert, assertEquals, assertRejects } from "@std/assert";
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
import { verifyAccountBindings } from "@/env/rpc/account-history.ts";
import { transactionWire } from "@/env/rpc/receipt-wire.ts";
import {
  appendAccountHistory,
  bindAccountHistory,
  emptyAccountHistory,
} from "@/env/world/account-history.ts";
import type { AccountHistory } from "@/env/world/account-history.ts";
import type { RpcHostPort } from "@/env/world/port.ts";
import type { ModelTransaction, RpcSnapshot } from "@/env/rpc/types.ts";
import type { Packet } from "@/env/engine/wire.ts";
import { b64, hex, sha, unb64 } from "@/env/engine/codec.ts";
import * as ERROR from "@/env/rpc/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const keys = [41, 42].map((seed) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(seed))
);
const network = "controlled account phase fixtures";
function account(
  index: number,
  balance: bigint,
  sequence = 0n,
  ledger = 9,
): xdr.LedgerEntry {
  return new xdr.LedgerEntry({
    lastModifiedLedgerSeq: ledger,
    data: xdr.LedgerEntryData.account(
      new xdr.AccountEntry({
        accountId: keys[index].xdrPublicKey(),
        balance,
        seqNum: sequence,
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
        if (entry.data.type !== "account") throw new Error("fixture account");
        const key = xdr.LedgerKey.account(
          new xdr.LedgerKeyAccount({ accountId: entry.data.value.accountId }),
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
const change = (
  before: xdr.LedgerEntry,
  after: xdr.LedgerEntry,
) => [
  xdr.LedgerEntryChange.ledgerEntryState(before),
  xdr.LedgerEntryChange.ledgerEntryUpdated(after),
];
function meta(
  before: xdr.LedgerEntryChange[],
  operations: xdr.LedgerEntryChange[][],
  after: xdr.LedgerEntryChange[],
  soroban: boolean,
): string {
  return b64(
    xdr.TransactionMeta.v4(
      new xdr.TransactionMetaV4({
        ext: xdr.ExtensionPoint.v0(),
        txChangesBefore: before,
        txChangesAfter: after,
        operations: operations.map((changes) =>
          new xdr.OperationMetaV2({
            ext: xdr.ExtensionPoint.v0(),
            changes,
            events: [],
          })
        ),
        sorobanMeta: soroban
          ? new xdr.SorobanTransactionMetaV2({
            ext: xdr.SorobanTransactionMetaExt.v0(),
            returnValue: null,
          })
          : null,
        events: [],
        diagnosticEvents: [],
      }),
    ).toXDR(),
  );
}
function fixture(absent = false) {
  const payer = account(0, 1000n),
    reserved = account(0, 900n, 1n, 10),
    final = account(0, 920n, 1n, 10);
  const actor = account(1, 500n), acted = account(1, 450n, 0n, 10);
  const tx = new TransactionBuilder(new Account(keys[0].publicKey(), "0"), {
    networkPassphrase: network,
    fee: "100",
  }).addOperation(Operation.restoreFootprint({ source: keys[1].publicKey() }))
    .setSorobanData(new SorobanDataBuilder().setResourceFee(100n).build())
    .setTimeout(0).build();
  const before = absent ? state(payer) : state(payer, actor),
    after = absent ? state(final) : state(final, acted);
  const history = bindAccountHistory(
    appendAccountHistory(emptyAccountHistory(), before, after, "soroban")!,
    1,
    "soroban",
  );
  // Controlled phase data only. This fixture is never passed to public snapshot
  // ingress or native signature/replay authority; real integration tests do that.
  const row = {
    accountCommit: 1,
    ledger: 10,
    envelopeXdr: tx.toXDR(),
    operationAuthorization: {
      version: 1,
      prestate: absent ? null : actor.toXDR("base64"),
    },
    resultMetaXdr: meta(
      change(payer, reserved),
      absent ? [] : [change(actor, acted)],
      change(reserved, final),
      true,
    ),
  } as unknown as ModelTransaction;
  const snapshot = {
    ledgers: [{ sequence: 10, transactions: [row] }],
  } as unknown as RpcSnapshot;
  const anchors = new Map<string, xdr.LedgerEntry>([
    [keys[0].publicKey(), final],
    ...(absent
      ? []
      : [[keys[1].publicKey(), acted] as [string, xdr.LedgerEntry]]),
  ]);
  return { history, snapshot, anchors, after, actor, acted };
}
function world(
  history: AccountHistory,
  anchors: Map<string, xdr.LedgerEntry>,
): RpcHostPort {
  return {
    accountHistory: { read: () => structuredClone(history) },
    accounts: { get: (name: string) => Promise.resolve(anchors.get(name)) },
  } as unknown as RpcHostPort;
}

describe("RPC account commit and phase bindings", () => {
  it("rejects mixed-batch identity on an ordinary account commit without altering evidence", async () => {
    const f = fixture();
    f.history.commits[0].batchSha256 = "00".repeat(32);
    const before = structuredClone(f.history);
    await assertRejects(
      () => verifyAccountBindings(f.snapshot, world(f.history, f.anchors)),
      ERROR.INVALID_SNAPSHOT,
      "Non-mixed commit contains batch identity",
    );
    assertEquals(f.history, before);
  });

  it("normalizes a permitted muxed source to its native G-account witness without claiming public muxed qualification", async () => {
    const f = fixture();
    const parsed = TransactionBuilder.fromXDR(
      f.snapshot.ledgers[0].transactions[0].envelopeXdr,
      network,
    );
    const envelope = parsed.toEnvelope().toXdrObject();
    assert(envelope.type === 2);
    envelope.v1.tx.sourceAccount = {
      type: 256,
      med25519: { id: 77n, ed25519: keys[0].rawPublicKey() },
    };
    f.snapshot.ledgers[0].transactions[0].envelopeXdr = xdr.TransactionEnvelope
      .fromXdrObject(envelope).toXDR("base64");
    await verifyAccountBindings(f.snapshot, world(f.history, f.anchors));
  });

  it("binds exact V2 envelope bytes and rejects missing identity or re-signed content/proof substitutions", async () => {
    const f = fixture();
    const row = f.snapshot.ledgers[0].transactions[0];
    const envelope = xdr.TransactionEnvelope.fromXDR(row.envelopeXdr, "base64")
      .toXdrObject();
    assert(envelope.type === 2);
    envelope.v1.tx.cond = {
      type: 2,
      v2: {
        timeBounds: null,
        ledgerBounds: null,
        minSeqNum: 0n,
        minSeqAge: 0n,
        minSeqLedgerGap: 0,
        extraSigners: [],
      },
    };
    const signed = new Transaction(
      xdr.TransactionEnvelope.fromXdrObject(envelope),
      network,
    );
    signed.sign(keys[0], keys[1]);
    row.envelopeXdr = signed.toXDR();
    await assertRejects(
      () => verifyAccountBindings(f.snapshot, world(f.history, f.anchors)),
      ERROR.INVALID_SNAPSHOT,
      "requires original envelope identity",
    );
    f.history.commits[0].envelopeSha256 = hex(sha(unb64(row.envelopeXdr)));
    await verifyAccountBindings(f.snapshot, world(f.history, f.anchors));
    for (const change of ["conditions", "proof"] as const) {
      const altered = signed.toEnvelope().toXdrObject();
      assert(altered.type === 2 && altered.v1.tx.cond.type === 2);
      if (change === "conditions") altered.v1.tx.cond.v2!.minSeqAge = 1n;
      altered.v1.signatures = [];
      const replacement = new Transaction(
        xdr.TransactionEnvelope.fromXdrObject(altered),
        network,
      );
      replacement.sign(keys[0]);
      if (change === "conditions") replacement.sign(keys[1]);
      const bad = structuredClone(f.snapshot);
      bad.ledgers[0].transactions[0].envelopeXdr = replacement.toXDR();
      await assertRejects(
        () => verifyAccountBindings(bad, world(f.history, f.anchors)),
        ERROR.INVALID_SNAPSHOT,
        "original account commit identity",
      );
    }
    const unmodified = structuredClone(f.snapshot);
    await verifyAccountBindings(unmodified, world(f.history, f.anchors));
  });

  it("fails closed if receipt phases acquire an unanchored account while native anchors are read asynchronously", async () => {
    const f = fixture(), owner = world(f.history, f.anchors);
    const get = owner.accounts.get;
    const stranger = account(1, 10n, 0n, 10).toXdrObject();
    assert(stranger.data.type === 0);
    stranger.data.account.accountId = Keypair.fromRawEd25519Seed(
      new Uint8Array(32).fill(119),
    ).xdrPublicKey().toXdrObject();
    const unknown = xdr.LedgerEntry.fromXdrObject(stranger);
    let changed = false;
    owner.accounts.get = async (name) => {
      const entry = await get(name);
      if (!changed) {
        changed = true;
        const payer = account(0, 1000n),
          reserved = account(0, 900n, 1n, 10),
          final = account(0, 920n, 1n, 10);
        // Caller-owned input changes only after referenced identities were
        // collected. The validator must not invent an anchor for that new row.
        f.snapshot.ledgers[0].transactions[0].resultMetaXdr = meta(
          change(payer, reserved),
          [change(f.actor, f.acted), [
            xdr.LedgerEntryChange.ledgerEntryState(unknown),
          ]],
          change(reserved, final),
          true,
        );
      }
      return entry;
    };
    const history = structuredClone(f.history),
      anchors = [...f.anchors].map((
        [name, entry],
      ) => [name, b64(entry.toXDR())]);
    await assertRejects(
      () => verifyAccountBindings(f.snapshot, owner),
      ERROR.INVALID_SNAPSHOT,
      "no native state anchor",
    );
    assertEquals(f.history, history);
    assertEquals(
      [...f.anchors].map(([name, entry]) => [name, b64(entry.toXDR())]),
      anchors,
    );
  });

  it("rejects fabricated creation, archived account restoration, unmatched STATE and a phase chain ending at the wrong native state", async () => {
    const f = fixture();
    for (
      const mode of [
        "creation",
        "restoration",
        "unpaired",
        "wrong-final",
        "wrong-commit-ledger",
      ] as const
    ) {
      const bad = structuredClone(f.snapshot),
        history = structuredClone(f.history);
      const payer = account(0, 1000n),
        reserved = account(0, 900n, 1n, 10),
        final = account(0, 920n, 1n, 10);
      let operation: xdr.LedgerEntryChange[] = change(f.actor, f.acted);
      if (mode === "creation") {
        operation = [xdr.LedgerEntryChange.ledgerEntryCreated(f.acted)];
      }
      if (mode === "restoration") {
        operation = [xdr.LedgerEntryChange.ledgerEntryRestored(f.acted)];
      }
      if (mode === "unpaired") {
        operation = [xdr.LedgerEntryChange.ledgerEntryState(f.actor)];
      }
      const refunded = mode === "wrong-final"
        ? account(0, 921n, 1n, 10)
        : final;
      bad.ledgers[0].transactions[0].resultMetaXdr = meta(
        change(payer, reserved),
        [operation],
        change(reserved, refunded),
        true,
      );
      if (mode === "wrong-commit-ledger") history.commits[0].sequence = 11;
      const original = structuredClone(bad);
      await assertRejects(
        () => verifyAccountBindings(bad, world(history, f.anchors)),
        ERROR.INVALID_SNAPSHOT,
      );
      assertEquals(bad, original);
    }
  });

  it("tracks account removal and ignores non-account removals in a coherent Classic phase suffix", async () => {
    const a = account(0, 1000n),
      charged = account(0, 900n, 1n, 10),
      b = account(1, 500n);
    const history = bindAccountHistory(
      appendAccountHistory(
        emptyAccountHistory(),
        state(a, b),
        state(charged),
        "classic",
      )!,
      1,
      "classic",
    );
    const accountKey = xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({ accountId: keys[1].xdrPublicKey() }),
    );
    const dataKey = xdr.LedgerKey.data(
      new xdr.LedgerKeyData({
        accountId: keys[1].xdrPublicKey(),
        dataName: "unrelated-data",
      }),
    );
    const row = {
      accountCommit: 1,
      classicReplay: {
        feeChanges: b64(
          xdr.encodeArray(xdr.LedgerEntryChange, change(a, charged)),
        ),
      },
      resultMetaXdr: meta(
        [],
        [[
          xdr.LedgerEntryChange.ledgerEntryState(b),
          xdr.LedgerEntryChange.ledgerEntryRemoved(accountKey),
          xdr.LedgerEntryChange.ledgerEntryRemoved(dataKey),
        ]],
        [],
        false,
      ),
    } as unknown as ModelTransaction;
    const snapshot = {
      ledgers: [{ sequence: 10, transactions: [row] }],
    } as unknown as RpcSnapshot;
    const anchors = new Map([[keys[0].publicKey(), charged]]);
    await verifyAccountBindings(snapshot, world(history, anchors));
    // The account phase checker is not a proof of Classic operation semantics.
    // Native application/replay remains independently required at public ingress.
  });

  it("follows exact payer and distinct-operation proof states through fee, host and refund phases", async () => {
    const f = fixture();
    const original = structuredClone(f.snapshot);
    await verifyAccountBindings(f.snapshot, world(f.history, f.anchors));
    assertEquals(f.snapshot, original);
    assertEquals(
      "accountCommit" in transactionWire(f.snapshot.ledgers[0].transactions[0]),
      false,
    );
    const bad = structuredClone(f.snapshot);
    bad.ledgers[0].transactions[0].operationAuthorization!.prestate = account(
      1,
      499n,
    ).toXDR("base64");
    await assertRejects(
      () => verifyAccountBindings(bad, world(f.history, f.anchors)),
      ERROR.INVALID_SNAPSHOT,
    );
  });

  it("preserves original account absence across a later explicit direct creation", async () => {
    const f = fixture(true);
    const final = state(f.anchors.get(keys[0].publicKey())!, f.actor);
    const history = appendAccountHistory(f.history, f.after, final, "direct")!;
    f.anchors.set(keys[1].publicKey(), f.actor);
    await verifyAccountBindings(f.snapshot, world(history, f.anchors));
    const bad = structuredClone(f.snapshot);
    bad.ledgers[0].transactions[0].operationAuthorization!.prestate = f.actor
      .toXDR("base64");
    await assertRejects(
      () => verifyAccountBindings(bad, world(history, f.anchors)),
      ERROR.INVALID_SNAPSHOT,
    );
  });

  it("rejects missing, stale, direct, wrong-family and orphan RPC bindings", async () => {
    const f = fixture();
    for (const id of [undefined, 0, 2, 0.5]) {
      const bad = structuredClone(f.snapshot);
      bad.ledgers[0].transactions[0].accountCommit = id;
      await assertRejects(
        () => verifyAccountBindings(bad, world(f.history, f.anchors)),
        ERROR.INVALID_SNAPSHOT,
      );
    }
    for (const kind of ["direct", "rpc-classic"] as const) {
      const bad = structuredClone(f.history);
      bad.commits[0].kind = kind;
      await assertRejects(
        () => verifyAccountBindings(f.snapshot, world(bad, f.anchors)),
        ERROR.INVALID_SNAPSHOT,
      );
    }
    const missing = structuredClone(f.snapshot);
    missing.ledgers[0].transactions = [];
    await assertRejects(
      () => verifyAccountBindings(missing, world(f.history, f.anchors)),
      ERROR.INVALID_SNAPSHOT,
    );
    const duplicate = structuredClone(f.snapshot);
    duplicate.ledgers[0].transactions.push(
      structuredClone(duplicate.ledgers[0].transactions[0]),
    );
    await assertRejects(
      () => verifyAccountBindings(duplicate, world(f.history, f.anchors)),
      ERROR.INVALID_SNAPSHOT,
    );
  });

  it("rejects broken or reordered phases even if native final entries are unchanged", async () => {
    const f = fixture();
    for (
      const mode of [
        "reverse",
        "missing-state",
        "duplicate",
        "wrong-ledger",
      ] as const
    ) {
      const bad = structuredClone(f.snapshot),
        row = bad.ledgers[0].transactions[0];
      const decoded = xdr.TransactionMeta.fromXDR(row.resultMetaXdr, "base64");
      if (decoded.type !== "v4") throw new Error("fixture metadata");
      const wire = decoded.value.toXdrObject();
      if (mode === "reverse") wire.txChangesBefore.reverse();
      if (mode === "missing-state") wire.operations[0].changes.shift();
      if (mode === "duplicate") {
        wire.txChangesAfter.push(...wire.txChangesAfter);
      }
      if (mode === "wrong-ledger") {
        const changed = wire.operations[0].changes[1];
        if (changed.type !== 1) throw new Error("fixture update");
        changed.updated.lastModifiedLedgerSeq = 11;
      }
      row.resultMetaXdr = b64(
        xdr.TransactionMeta.v4(xdr.TransactionMetaV4.fromXdrObject(wire))
          .toXDR(),
      );
      await assertRejects(
        () => verifyAccountBindings(bad, world(f.history, f.anchors)),
        ERROR.INVALID_SNAPSHOT,
      );
    }
  });

  it("follows consecutive outer/inner mutations of the same fee-bump account without accepting duplicate pending STATE", async () => {
    const a = account(0, 1000n),
      charged = account(0, 900n, 0n, 10),
      applied = account(0, 900n, 1n, 10);
    const history = bindAccountHistory(
      appendAccountHistory(
        emptyAccountHistory(),
        state(a),
        state(applied),
        "classic",
      )!,
      1,
      "classic",
    );
    // Native fee-bump metadata concatenates outer preauth cleanup and inner
    // pre-apply changes. The outer mutable load can be a real no-op pair.
    const before = [...change(charged, charged), ...change(charged, applied)];
    const row = {
      accountCommit: 1,
      classicReplay: {
        feeChanges: b64(
          xdr.encodeArray(xdr.LedgerEntryChange, change(a, charged)),
        ),
      },
      resultMetaXdr: meta(before, [], [], false),
    } as unknown as ModelTransaction;
    const snapshot = {
      ledgers: [{ sequence: 10, transactions: [row] }],
    } as unknown as RpcSnapshot;
    const anchors = new Map([[keys[0].publicKey(), applied]]);
    await verifyAccountBindings(snapshot, world(history, anchors));
    for (
      const changes of [
        [before[0], before[0], ...before.slice(1)],
        [...before.slice(0, 2), ...change(a, applied)],
        [...before, xdr.LedgerEntryChange.ledgerEntryUpdated(applied)],
      ]
    ) {
      const bad = structuredClone(snapshot);
      bad.ledgers[0].transactions[0].resultMetaXdr = meta(
        changes,
        [],
        [],
        false,
      );
      await assertRejects(
        () => verifyAccountBindings(bad, world(history, anchors)),
        ERROR.INVALID_SNAPSHOT,
      );
    }
  });

  it("applies every native batch fee before any body and rejects an interleaved-fee witness", async () => {
    const a = account(0, 1000n),
      b = account(1, 1000n),
      af = account(0, 900n, 0n, 10),
      bf = account(1, 900n, 0n, 10);
    const ax = account(0, 900n, 1n, 10),
      credit = account(1, 950n, 0n, 10),
      bx = account(1, 950n, 1n, 10);
    const history = bindAccountHistory(
      appendAccountHistory(
        emptyAccountHistory(),
        state(a, b),
        state(ax, bx),
        "classic-batch",
      )!,
      1,
      "classic-batch",
    );
    const rows = [{
      classicBatch: {
        feeChanges: b64(xdr.encodeArray(xdr.LedgerEntryChange, change(a, af))),
      },
      resultMetaXdr: meta(change(af, ax), [change(bf, credit)], [], false),
    }, {
      classicBatch: {
        feeChanges: b64(xdr.encodeArray(xdr.LedgerEntryChange, change(b, bf))),
      },
      resultMetaXdr: meta(change(credit, bx), [], [], false),
    }] as unknown as ModelTransaction[];
    const snapshot = {
      ledgers: [{
        sequence: 10,
        accountCommit: 1,
        creationBatch: "controlled fixture",
        transactions: rows,
      }],
    } as unknown as RpcSnapshot;
    const anchors = new Map([[keys[0].publicKey(), ax], [
      keys[1].publicKey(),
      bx,
    ]]);
    await verifyAccountBindings(snapshot, world(history, anchors));
    const bad = structuredClone(snapshot);
    bad.ledgers[0].transactions[0].resultMetaXdr = meta(
      change(af, ax),
      [change(b, credit)],
      [],
      false,
    );
    await assertRejects(
      () => verifyAccountBindings(bad, world(history, anchors)),
      ERROR.INVALID_SNAPSHOT,
    );
  });
  it("rejects contradictory shared, empty-batch and unapplied receipt bindings", async () => {
    const f = fixture();
    for (
      const mode of [
        "non-batch-shared",
        "batch-per-row",
        "empty-batch",
        "unapplied",
      ] as const
    ) {
      const bad = structuredClone(f.snapshot), ledger = bad.ledgers[0];
      if (mode === "non-batch-shared") ledger.accountCommit = 1;
      if (mode === "batch-per-row") {
        ledger.creationBatch = "controlled";
        ledger.accountCommit = 1;
      }
      if (mode === "empty-batch") {
        ledger.creationBatch = "controlled";
        ledger.accountCommit = 1;
        ledger.transactions = [];
      }
      if (mode === "unapplied") {
        ledger.transactions[0].resultMetaXdr = meta([], [], [], false);
      }
      await assertRejects(
        () => verifyAccountBindings(bad, world(f.history, f.anchors)),
        ERROR.INVALID_SNAPSHOT,
      );
    }
  });

  it("rejects missing journals, non-account anchors and disconnected native transitions", async () => {
    const f = fixture();
    const absent = world(f.history, f.anchors);
    delete (absent as { accountHistory?: unknown }).accountHistory;
    await assertRejects(
      () => verifyAccountBindings(f.snapshot, absent),
      ERROR.INVALID_SNAPSHOT,
    );
    const wrong = new Map(f.anchors);
    wrong.set(
      keys[0].publicKey(),
      new xdr.LedgerEntry({
        lastModifiedLedgerSeq: 10,
        data: xdr.LedgerEntryData.data(
          new xdr.DataEntry({
            accountId: keys[0].xdrPublicKey(),
            dataName: "wrong-anchor",
            dataValue: new Uint8Array([1]),
            ext: xdr.DataEntryExt.v0(),
          }),
        ),
        ext: xdr.LedgerEntryExt.v0(),
      }),
    );
    await assertRejects(
      () => verifyAccountBindings(f.snapshot, world(f.history, wrong)),
      ERROR.INVALID_SNAPSHOT,
    );
    const disconnected = structuredClone(f.history);
    disconnected.commits[0].changes[0].after = account(0, 1n).toXDR("base64");
    await assertRejects(
      () => verifyAccountBindings(f.snapshot, world(disconnected, f.anchors)),
      ERROR.INVALID_SNAPSHOT,
    );
  });

  it("rejects missing actor witnesses and unsupported proof envelope or metadata shapes", async () => {
    const f = fixture();
    const missing = structuredClone(f.snapshot);
    delete missing.ledgers[0].transactions[0].operationAuthorization;
    await assertRejects(
      () => verifyAccountBindings(missing, world(f.history, f.anchors)),
      ERROR.INVALID_SNAPSHOT,
    );
    const malformed = structuredClone(f.snapshot);
    malformed.ledgers[0].transactions[0].resultMetaXdr = b64(
      xdr.TransactionMeta.operations([]).toXDR(),
    );
    await assertRejects(
      () => verifyAccountBindings(malformed, world(f.history, f.anchors)),
      ERROR.INVALID_SNAPSHOT,
    );
    const wrapped = structuredClone(f.snapshot);
    const tx = TransactionBuilder.fromXDR(
      wrapped.ledgers[0].transactions[0].envelopeXdr,
      network,
    );
    assert(tx instanceof Transaction);
    wrapped.ledgers[0].transactions[0].envelopeXdr = TransactionBuilder
      .buildFeeBumpTransaction(keys[0], "100", tx, network).toXDR();
    await assertRejects(
      () => verifyAccountBindings(wrapped, world(f.history, f.anchors)),
      ERROR.INVALID_SNAPSHOT,
    );
  });

  it("rejects absent Classic fee phases and receipt IDs with no retained native commit", async () => {
    const f = fixture();
    const bad = structuredClone(f.snapshot);
    bad.ledgers[0].transactions[0].classicReplay = {
      witness: "controlled",
      feeChanges: undefined,
    } as unknown as ModelTransaction["classicReplay"];
    await assertRejects(
      () => verifyAccountBindings(bad, world(f.history, f.anchors)),
      ERROR.INVALID_SNAPSHOT,
    );
    const discarded = structuredClone(f.history);
    discarded.commits = [];
    await assertRejects(
      () => verifyAccountBindings(f.snapshot, world(discarded, f.anchors)),
      ERROR.INVALID_SNAPSHOT,
    );
  });
});
