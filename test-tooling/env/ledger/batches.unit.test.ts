import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  batchFixture,
  batchWorld,
} from "@/env/accounts/batch-fixtures.test.ts";
import { createLedgerBatches } from "@/env/ledger/batches.ts";
import { decodeLedgerBatch, decodeLedgerPlan } from "@/env/ledger/receipt.ts";
import { pack, unpack } from "@/env/engine/wire.ts";
import type { Packet } from "@/env/engine/packet.ts";
import * as ERROR from "@/env/error.ts";
import { networkPatch } from "@/env/network/configuration.ts";
import { createNetworkControls } from "@/env/network/controls.ts";
import type { NetworkPatch } from "@/env/network/types.ts";

const { describe, it } = recordColibriTests(import.meta.url);

/** Decoder-only fixture; this does not claim native selection or Core execution. */
function fixture(soroban = false) {
  const f = batchFixture();
  const witness = unpack(f.packet.blobs[2]);
  witness.meta = {
    ledgerBatch: { kind: "native-ledger-batch-v1", envelopes: [0] },
  };
  f.packet.blobs[2] = pack(witness.meta, witness.blobs);
  const selection: Record<string, unknown> = {
    classic: soroban ? [] : [0],
    soroban: soroban ? [[[0]]] : [],
    deferred: [],
    rejected: [],
    classicBaseFee: "100",
    sorobanBaseFee: "100",
    classicOperations: soroban ? 0 : 1,
    classicBytes: 100,
    sorobanResources: ["1", "100", "0", "0", "0", "0", "0"],
  };
  Object.assign(f.packet.meta, {
    kind: "native-ledger-batch",
    contractAuth: "enforce",
    selection,
    feePoolDelta: "100",
  });
  Object.assign(f.row, {
    market: soroban ? "soroban" : "classic",
    transactionIndex: 0,
    bid: "100",
    resourceAllowance: soroban ? "50" : "0",
    refunded: soroban ? "50" : "0",
  });
  if (soroban) {
    Object.assign(f.row, {
      stage: 0,
      cluster: 0,
      reservedFee: "150",
      postFeeChanges: 5,
      application: 6,
    });
    f.packet.blobs.push(pack({ phase: "applied", success: false }));
  }
  const bytes = () => pack(f.packet.meta, f.packet.blobs);
  return { ...f, selection, bytes };
}

function preview(): Packet {
  const f = fixture();
  return {
    meta: {
      kind: "native-ledger-plan",
      token: 2,
      transactionSet: 0,
      setHash: 1,
      sequence: 7,
      timestamp: "100",
      selection: f.selection,
    },
    blobs: [f.packet.blobs[0], f.packet.blobs[1], new Uint8Array(32).fill(9)],
  };
}

describe("native mixed-ledger transport and ownership", () => {
  it("preserves exact results, native metadata, original containers and separate final refunds", () => {
    for (const soroban of [false, true]) {
      const f = fixture(soroban);
      const bytes = f.bytes();
      const batch = decodeLedgerBatch(bytes);
      assertEquals(batch.envelopes[0].toXDR(), f.tx.toEnvelope().toXDR());
      assertEquals(batch.rows[0].transactionMeta.toXDR(), f.packet.blobs[4]);
      assertEquals(batch.feePoolDelta, 100n);
      assertEquals(batch.rows[0].reservedFee, soroban ? 150n : 100n);
      assertEquals(batch.rows[0].refunded, soroban ? 50n : 0n);
      bytes.fill(0);
      assertEquals(unpack(batch.packetBytes).meta.kind, "native-ledger-batch");
    }
  });

  it("rejects changed result domains, stages, charges, refunds and duplicated order", () => {
    for (
      const patch of [
        { phase: "rejected" },
        { market: "classic" },
        { inputIndex: 1 },
        { transactionIndex: 1 },
        { success: false },
        { charged: "101" },
        { stage: 1 },
        { cluster: 1 },
        { reservedFee: "149" },
        { refunded: "51" },
      ]
    ) {
      const f = fixture(true);
      Object.assign(f.row, patch);
      assertThrows(() => decodeLedgerBatch(f.bytes()), ERROR.BridgeFailure);
    }
    const f = fixture();
    f.packet.meta.rows = [f.row, f.row];
    assertThrows(
      () => decodeLedgerBatch(f.bytes()),
      ERROR.BridgeFailure,
      "row count",
    );
    f.packet.meta.rows = [f.row];
    f.packet.meta.feePoolDelta = "99";
    assertThrows(
      () => decodeLedgerBatch(f.bytes()),
      ERROR.BridgeFailure,
      "fee pool",
    );
    f.packet.meta.feePoolDelta = "100";
    f.row.refunded = "1";
    assertThrows(
      () => decodeLedgerBatch(f.bytes()),
      ERROR.BridgeFailure,
      "Classic",
    );
  });

  it("keeps a complete disjoint candidate partition, including exact native rejections", () => {
    for (
      const corrupt of [
        { classic: [] },
        { deferred: [0] },
        { classic: [0, 0] },
        { classic: [1] },
        { soroban: [[]] },
        { soroban: [[[]]] },
        { sorobanResources: [] },
      ]
    ) {
      const f = fixture();
      Object.assign(f.selection, corrupt);
      assertThrows(() => decodeLedgerBatch(f.bytes()), ERROR.BridgeFailure);
    }
    for (const reason of ["validation", "shared-payer-balance"]) {
      const p = preview();
      Object.assign(p.meta.selection as object, {
        classic: [],
        rejected: [{ inputIndex: 0, reason, transactionResult: 3 }],
      });
      p.blobs.push(fixture().packet.blobs[3]);
      assertEquals(decodeLedgerPlan(p, 1).selection.rejected[0].reason, reason);
    }
  });

  it("fails closed for proof domains, token lengths, hashes, clocks and corrupted XDR", () => {
    for (
      const patch of [
        { kind: "other" },
        { timestamp: "01" },
        { timestamp: "18446744073709551616" },
        { envelopeAuth: "implicit" },
        { contractAuth: "implicit" },
      ]
    ) {
      const f = fixture();
      Object.assign(f.packet.meta, patch);
      assertThrows(() => decodeLedgerBatch(f.bytes()), ERROR.BridgeFailure);
    }
    const f = fixture();
    f.packet.blobs[2] = pack({ ledgerBatch: { kind: "other" } });
    assertThrows(
      () => decodeLedgerBatch(f.bytes()),
      ERROR.BridgeFailure,
      "witness",
    );
    for (const index of [0, 1, 3, 4]) {
      const f = fixture();
      f.packet.blobs[index] = new Uint8Array(1);
      assertThrows(() => decodeLedgerBatch(f.bytes()), ERROR.BridgeFailure);
    }
    const p = preview();
    p.blobs[2] = new Uint8Array(31);
    assertThrows(() => decodeLedgerPlan(p, 1), ERROR.BridgeFailure, "token");
    p.meta.kind = "other";
    assertThrows(
      () => decodeLedgerPlan(p, 1),
      ERROR.BridgeFailure,
      "preview kind",
    );
  });

  it("forwards only original envelopes, bounded clocks and explicit metadata choices", async () => {
    const calls: {
      meta: Record<string, unknown>;
      blobs?: readonly Uint8Array[];
    }[] = [];
    const f = fixture();
    const world = batchWorld((meta, blobs) => {
      calls.push({ meta, blobs });
      if (meta.op === "metadata") {
        return {
          meta: { ledgerPlanning: "native-ledger-batch-v1" },
          blobs: [],
        };
      }
      if (meta.op === "plan_ledger_batch") return preview();
      if (meta.op === "apply_ledger_batch") return f.packet;
      return { meta: { verified: true }, blobs: [] };
    });
    const native = createLedgerBatches(world);
    const plan = await native.preview([f.tx.toEnvelope()], 100n, {
      feeEvents: true,
    });
    assertEquals(calls[1].blobs?.[0], f.tx.toEnvelope().toXDR());
    assertEquals(calls[1].meta.metadata, {
      fee_events: true,
      diagnostics: false,
      soroban_fee_extension: false,
    });
    assertEquals((await native.commit(plan.token)).rows[0].charged, 100n);
    assertEquals(await native.verify(f.bytes()), true);
    await assertRejects(() => native.preview([], -1n), ERROR.InvalidArgument);
    await assertRejects(
      () => native.preview([], 100n, { feeEvents: 1 } as never),
      ERROR.InvalidArgument,
    );
  });

  it("requires advertised capabilities and an explicit replay decision", async () => {
    const absent = createLedgerBatches(
      batchWorld(() => ({ meta: {}, blobs: [] })),
    );
    await assertRejects(() => absent.preview([], 100n), ERROR.Unsupported);
    await assertRejects(
      () => absent.commit(new Uint8Array(32)),
      ERROR.Unsupported,
    );
    await assertRejects(
      () => absent.verify(new Uint8Array()),
      ERROR.Unsupported,
    );
    const malformed = createLedgerBatches(batchWorld((meta) => ({
      meta: meta.op === "metadata"
        ? { ledgerPlanning: "native-ledger-batch-v1" }
        : {},
      blobs: [],
    })));
    await assertRejects(
      () => malformed.verify(new Uint8Array()),
      ERROR.BridgeFailure,
    );
    await assertRejects(
      () =>
        createNetworkControls(batchWorld(() => ({ meta: {}, blobs: [] })))
          .configure({ parallel_planning_context: null }),
      ERROR.Unsupported,
    );
  });

  it("validates explicit node-policy widths, stage bounds and detached seed bytes", () => {
    const policy = {
      minimum_stages: 1,
      maximum_stages: 4,
      byte_allowance: 2 * 1024 * 1024,
      hash_key: Array(16).fill(0),
      comparison_seed: Array(8).fill(0),
    };
    const result = networkPatch({ parallel_planning_context: policy });
    policy.hash_key[0] = 7;
    assertEquals(
      (result.parallel_planning_context as typeof policy).hash_key[0],
      0,
    );
    assertEquals(networkPatch({ parallel_planning_context: null }), {
      parallel_planning_context: null,
    });
    for (
      const value of [
        [],
        "invalid",
        { ...policy, minimum_stages: 0 },
        { ...policy, maximum_stages: 0 },
        { ...policy, byte_allowance: -1 },
        { ...policy, hash_key: [] },
        { ...policy, comparison_seed: [256, ...Array(7).fill(0)] },
        { ...policy, forcePrice: 1 },
      ]
    ) {
      assertThrows(
        () =>
          networkPatch({ parallel_planning_context: value } as NetworkPatch),
        ERROR.InvalidArgument,
      );
    }
  });
});
