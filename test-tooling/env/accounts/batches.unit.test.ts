import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  createAccountBatches,
  decodeCreationBatch,
} from "@/env/accounts/batches.ts";
import {
  batchFixture,
  batchWorld,
  planFixture,
} from "@/env/accounts/batch-fixtures.test.ts";
import { pack, unpack } from "@/env/engine/wire.ts";
import * as ERROR from "@/env/error.ts";
import { createNetworkControls } from "@/env/network/controls.ts";

const { describe, it } = recordColibriTests(import.meta.url);

describe("native batch adapter wire and ownership boundaries", () => {
  it("preserves exact envelopes and detached packet bytes for successful and failed applications", () => {
    const f = batchFixture(), bytes = pack(f.packet.meta, f.packet.blobs);
    const decoded = decodeCreationBatch(bytes);
    assertEquals(decoded.envelopes[0].toXDR(), f.tx.toEnvelope().toXDR());
    assertEquals(decoded.rows[0].receipt.charged, 100n);
    bytes.fill(0);
    assertEquals(
      unpack(decoded.packetBytes).meta.kind,
      "classic-account-creation-batch",
    );
    f.row.success = false;
    f.packet.blobs[3] = new xdr.TransactionResult({
      feeCharged: 100n,
      result: xdr.TransactionResultResult.txFailed([]),
      ext: xdr.TransactionResultExt.v0(),
    }).toXDR();
    assertEquals(
      decodeCreationBatch(pack(f.packet.meta, f.packet.blobs)).rows[0].receipt
        .success,
      false,
    );
  });

  it("rejects wrong batch/witness domains, noncanonical clocks and altered set hashes", () => {
    const wrongKind = batchFixture();
    wrongKind.packet.meta.kind = "another-operation";
    assertThrows(
      () =>
        decodeCreationBatch(
          pack(wrongKind.packet.meta, wrongKind.packet.blobs),
        ),
      ERROR.BridgeFailure,
      "creation batch kind",
    );
    const wrongWitness = batchFixture();
    const witness = unpack(wrongWitness.packet.blobs[2]);
    (witness.meta.creationBatch as Record<string, unknown>).kind =
      "other-proof";
    wrongWitness.packet.blobs[2] = pack(witness.meta, witness.blobs);
    assertThrows(
      () =>
        decodeCreationBatch(
          pack(wrongWitness.packet.meta, wrongWitness.packet.blobs),
        ),
      ERROR.BridgeFailure,
      "witness kind",
    );
    for (const value of [100, "01", "-1", "18446744073709551616"]) {
      const f = batchFixture();
      f.packet.meta.timestamp = value;
      assertThrows(
        () => decodeCreationBatch(pack(f.packet.meta, f.packet.blobs)),
        ERROR.BridgeFailure,
        "timestamp",
      );
    }
    for (const hash of [new Uint8Array(31), new Uint8Array(32).fill(1)]) {
      const f = batchFixture();
      f.packet.blobs[1] = hash;
      assertThrows(
        () => decodeCreationBatch(pack(f.packet.meta, f.packet.blobs)),
        ERROR.BridgeFailure,
        "set hash mismatch",
      );
    }
  });

  it("rejects contradictory charges, inclusion metadata, success flags and duplicate input rows", () => {
    for (
      const patch of [{ transactionMeta: null }, { success: false }, {
        charged: "99",
      }]
    ) {
      const f = batchFixture();
      Object.assign(f.row, patch);
      assertThrows(
        () => decodeCreationBatch(pack(f.packet.meta, f.packet.blobs)),
        ERROR.BridgeFailure,
        "Inconsistent native batch outcome",
      );
    }
    const rejected = batchFixture();
    Object.assign(rejected.row, {
      phase: "rejected",
      transactionMeta: null,
      charged: "0",
      success: false,
    });
    assertEquals(
      decodeCreationBatch(pack(rejected.packet.meta, rejected.packet.blobs))
        .rows[0].receipt.transactionMeta,
      undefined,
    );
    rejected.packet.blobs[5] = xdr.encodeArray(xdr.LedgerEntryChange, [
      xdr.LedgerEntryChange.ledgerEntryRemoved(xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({ accountId: rejected.source.xdrAccountId() }),
      )),
    ]);
    assertThrows(
      () =>
        decodeCreationBatch(pack(rejected.packet.meta, rejected.packet.blobs)),
      ERROR.BridgeFailure,
      "Inconsistent native batch outcome",
    );
    const duplicate = batchFixture();
    duplicate.packet.meta.rows = [duplicate.row, { ...duplicate.row }];
    assertThrows(
      () =>
        decodeCreationBatch(
          pack(duplicate.packet.meta, duplicate.packet.blobs),
        ),
      ERROR.BridgeFailure,
      "Duplicate native batch input index",
    );
  });

  it("requires an advertised capability before committing or installing planning context", async () => {
    const operations: unknown[] = [];
    const world = batchWorld((meta) => {
      operations.push(meta.op);
      return { meta: {}, blobs: [] };
    });
    await assertRejects(
      () => createAccountBatches(world).commit(new Uint8Array(32)),
      ERROR.Unsupported,
      "lacks native creation batch planning",
    );
    await assertRejects(
      () =>
        createNetworkControls(world).configure({
          classic_planning_context: null,
        }),
      ERROR.Unsupported,
      "lacks native creation batch context",
    );
    assertEquals(operations, ["metadata", "metadata"]);
  });

  it("requires a complete disjoint candidate partition and an opaque 32-byte plan token", async () => {
    for (const corrupt of ["kind", "missing", "duplicate", "token"]) {
      const reply = planFixture();
      if (corrupt === "kind") reply.meta.kind = "not-a-plan";
      if (corrupt === "missing") reply.meta.selected = [];
      if (corrupt === "duplicate") reply.meta.selected = [0, 0];
      if (corrupt === "token") reply.blobs[2] = new Uint8Array(31);
      const world = batchWorld((meta) =>
        meta.op === "metadata"
          ? { meta: { classicPlanning: "native-creation-batch-v1" }, blobs: [] }
          : reply
      );
      const envelope = batchFixture().tx.toEnvelope();
      const inputs = corrupt === "duplicate"
        ? [envelope, envelope]
        : [envelope];
      await assertRejects(
        () => createAccountBatches(world).preview(inputs, 100n),
        ERROR.BridgeFailure,
      );
    }
  });

  it("copies the caller's capability and accepts only an explicit native replay boolean", async () => {
    const f = batchFixture(),
      plan = planFixture(),
      token = new Uint8Array(32).fill(9);
    let decision: unknown = true;
    const world = batchWorld((meta, blobs) => {
      if (meta.op === "metadata") {
        return {
          meta: { classicPlanning: "native-creation-batch-v1" },
          blobs: [],
        };
      }
      if (meta.op === "plan_creation_batch") return plan;
      if (meta.op === "apply_creation_batch") {
        blobs![0].fill(0);
        return f.packet;
      }
      return { meta: { verified: decision }, blobs: [] };
    });
    const adapter = createAccountBatches(world);
    assertEquals((await adapter.preview([f.tx.toEnvelope()], 100n)).selected, [
      0,
    ]);
    assertEquals((await adapter.commit(token)).sequence, 7);
    assertEquals(token, new Uint8Array(32).fill(9));
    for (const value of [true, false]) {
      decision = value;
      assertEquals(await adapter.verify(new Uint8Array()), value);
    }
    decision = "yes";
    await assertRejects(
      () => adapter.verify(new Uint8Array()),
      ERROR.BridgeFailure,
      "replay decision",
    );
  });
});
