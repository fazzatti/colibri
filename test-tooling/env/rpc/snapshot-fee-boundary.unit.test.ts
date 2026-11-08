import { xdr } from "stellar-sdk";
import { b64 } from "@/env/engine/codec.ts";
import { assertEquals, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  batchFixture,
  batchNetwork,
} from "@/env/accounts/batch-fixtures.test.ts";
import { decodeCreationBatch } from "@/env/accounts/batches.ts";
import { creationBatchLedger } from "@/env/rpc/creation-batch.ts";
import { retainedSequences, validateSnapshot } from "@/env/rpc/snapshot.ts";
import { options } from "@/env/rpc/validation.ts";
import type { RpcSnapshot } from "@/env/rpc/types.ts";
import { pack } from "@/env/engine/wire.ts";
import * as ERROR from "@/env/rpc/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
describe("retained Classic sequence observer fee evidence boundary", () => {
  it("rejects a Soroban authorization context attached to an otherwise Classic retained receipt", () => {
    const f = batchFixture();
    const batch = decodeCreationBatch(pack(f.packet.meta, f.packet.blobs));
    const ledger = creationBatchLedger(batch, batchNetwork);
    const config = options({});
    const snapshot: RpcSnapshot = {
      schema: 4,
      fidelity: "real-host-plus-scripted-transaction-model",
      env: { bytes: new Uint8Array() },
      options: config,
      pending: [],
      ledgers: [ledger],
      faults: {},
      initial: ledger.sequence - 1,
      initialTimestamp: String(BigInt(ledger.timestamp) - 5n),
      ingested: ledger.sequence,
      paused: false,
    };
    // Structural validation is deliberately separate from native world proof.
    validateSnapshot(snapshot, config, batchNetwork);
    ledger.transactions[0].operationAuthorization = {
      version: 1,
      prestate: null,
    };
    const before = structuredClone(snapshot);
    const failure = assertThrows(
      () => validateSnapshot(snapshot, config, batchNetwork),
      ERROR.INVALID_SNAPSHOT,
    );
    assertEquals(
      (failure.cause as Error).message,
      "Classic receipt contains a Soroban authorization context",
    );
    assertEquals(snapshot, before);
  });

  it("rejects a mixed-row tag with non-V4 metadata before trusting its replay packet", () => {
    const f = batchFixture();
    const ledger = creationBatchLedger(
      decodeCreationBatch(pack(f.packet.meta, f.packet.blobs)),
      batchNetwork,
    );
    const config = options({});
    const snapshot: RpcSnapshot = {
      schema: 4,
      fidelity: "real-host-plus-scripted-transaction-model",
      env: { bytes: new Uint8Array() },
      options: config,
      pending: [],
      ledgers: [ledger],
      faults: {},
      initial: ledger.sequence - 1,
      initialTimestamp: "95",
      ingested: ledger.sequence,
      paused: false,
    };
    ledger.transactions[0].ledgerBatch = { inputIndex: 0 };
    ledger.transactions[0].resultMetaXdr = xdr.TransactionMeta.operations([])
      .toXDR(
        "base64",
      );
    const before = structuredClone(snapshot);
    const failure = assertThrows(
      () => validateSnapshot(snapshot, config, batchNetwork),
      ERROR.INVALID_SNAPSHOT,
    );
    assertEquals(
      (failure.cause as Error).message,
      "Native mixed metadata requires V4",
    );
    assertEquals(snapshot, before);
  });

  it("removes a deleted account from the retained sequence view after earlier fee-state observations", () => {
    const f = batchFixture();
    const ledger = creationBatchLedger(
      decodeCreationBatch(pack(f.packet.meta, f.packet.blobs)),
      batchNetwork,
    );
    const row = ledger.transactions[0];
    const entry = new xdr.LedgerEntry({
      lastModifiedLedgerSeq: ledger.sequence,
      data: xdr.LedgerEntryData.account(
        new xdr.AccountEntry({
          accountId: f.source.xdrPublicKey(),
          balance: 20_000_000n,
          seqNum: 42n,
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
    row.classicBatch!.feeChanges = b64(
      xdr.encodeArray(xdr.LedgerEntryChange, [
        xdr.LedgerEntryChange.ledgerEntryUpdated(entry),
      ]),
    );
    const observation = { ledgers: [ledger] } as unknown as RpcSnapshot;
    assertEquals(
      retainedSequences(observation, batchNetwork),
      new Map([[f.source.publicKey(), 42n]]),
    );
    const meta = xdr.TransactionMeta.fromXDR(row.resultMetaXdr, "base64");
    if (meta.type !== "v4") throw new Error("Fixture requires V4 metadata");
    meta.value.txChangesAfter.push(xdr.LedgerEntryChange.ledgerEntryRemoved(
      xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({ accountId: f.source.xdrPublicKey() }),
      ),
    ));
    row.resultMetaXdr = meta.toXDR("base64");
    // Pure sequence projection only, not an account-merge application or native proof.
    const before = structuredClone(observation);
    assertEquals(retainedSequences(observation, batchNetwork), new Map());
    assertEquals(observation, before);
  });

  for (const batch of [false, true]) {
    it(`rejects a missing fee phase in ${batch ? "batch" : "individual"} observation without modifying its input`, () => {
      const f = batchFixture();
      const receipt = decodeCreationBatch(pack(f.packet.meta, f.packet.blobs));
      const ledger = creationBatchLedger(receipt, batchNetwork);
      if (!batch) delete ledger.creationBatch;
      // Minimal observer input only, never passed to native replay or public
      // snapshot import. The pure helper reads the retained ledgers field.
      const observation = { ledgers: [ledger] } as unknown as RpcSnapshot;
      assertEquals(retainedSequences(observation, batchNetwork), new Map());
      delete ledger.transactions[0].classicBatch;
      delete ledger.transactions[0].classicReplay;
      const before = structuredClone(observation);
      assertThrows(
        () => retainedSequences(observation, batchNetwork),
        ERROR.INVALID_PARAMS,
        "Missing native Classic fee phase",
      );
      assertEquals(observation, before);
    });
  }
});
