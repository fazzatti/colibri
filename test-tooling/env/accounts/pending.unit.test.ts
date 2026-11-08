import { assertEquals, assertRejects } from "@std/assert";
import {
  Account,
  Keypair,
  Operation,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { createPendingTransactions } from "@/env/accounts/pending.ts";
import type { OperationWorld } from "@/env/world/request.ts";
import type { Packet } from "@/env/engine/packet.ts";
import * as ERROR from "@/env/error.ts";
const { describe, it } = recordColibriTests(import.meta.url);
const key = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(172));
const tx = new TransactionBuilder(new Account(key.publicKey(), "0"), {
  fee: "100",
  networkPassphrase: "Native pending decoder; controlled wire only",
}).addOperation(Operation.setOptions({ homeDomain: "pending.example" }))
  .setTimeout(0).build();
tx.sign(key);
const envelope = tx.toEnvelope();
function result(success = false) {
  return new xdr.TransactionResult({
    feeCharged: 0n,
    result: success
      ? xdr.TransactionResultResult.txSuccess([])
      : xdr.TransactionResultResult.txInsufficientFee(),
    ext: xdr.TransactionResultExt.v0(),
  });
}
function wire(status = "CONTINUE", replacement: number | null = null): Packet {
  return {
    meta: {
      kind: "native-rpc-pending-v1",
      status,
      replacement,
      transactionResult: status === "ERROR" ? 0 : null,
    },
    blobs: status === "ERROR" ? [result().toXDR()] : [],
  };
}
function adapter(packet: Packet, supported = true) {
  const calls: {
    meta: Record<string, unknown>;
    blobs: readonly Uint8Array[];
  }[] = [];
  let atomic = 0;
  const world: OperationWorld = {
    atomic(action) {
      atomic++;
      return action();
    },
    committed() {
      throw new Error("Pending validation must never commit");
    },
    request(meta, blobs = []) {
      calls.push({ meta, blobs });
      return meta.op === "metadata"
        ? {
          meta: supported ? { rpcPending: "native-rpc-pending-v1" } : {},
          blobs: [],
        }
        : packet;
    },
    context() {
      throw new Error("No receipt context");
    },
    keyBlobs() {
      throw new Error("No reconstructed keys");
    },
    state() {
      throw new Error("No native state export needed");
    },
    networkPassphrase() {
      throw new Error("No JS network/signature decision");
    },
    recordTransaction() {
      throw new Error("No application");
    },
  };
  return {
    port: createPendingTransactions(world),
    calls,
    guards: () => atomic,
  };
}
describe("native pending transport and hostile response boundaries", () => {
  it("historical capability stays explicit without inventing a JS replacement verdict", async () => {
    const a = adapter(wire(), false);
    assertEquals(await a.port.check(envelope, [], "slot"), undefined);
    assertEquals(a.calls.length, 1);
    assertEquals(a.guards(), 1);
  });
  for (
    const status of [
      "CONTINUE",
      "DUPLICATE",
      "TRY_AGAIN_LATER",
      "ERROR",
    ] as const
  ) {
    it(`preserves exact original containers and native ${status} without committing`, async () => {
      const a = adapter(wire(status, 0));
      const actual = await a.port.check(envelope, [envelope], "slot");
      assertEquals(actual?.status, status);
      assertEquals(actual?.replacement, 0);
      assertEquals(
        actual?.transactionResult?.toXDR(),
        status === "ERROR" ? result().toXDR() : undefined,
      );
      assertEquals(a.calls[1], {
        meta: { op: "rpc_pending_transition", context: "slot" },
        blobs: [envelope.toXDR(), envelope.toXDR()],
      });
      assertEquals(a.guards(), 1);
    });
  }
  it("transports the separate native full-bid stage with no caller-provided fee or validity", async () => {
    const a = adapter(wire());
    assertEquals(await a.port.check(envelope, [], "fees"), {
      status: "CONTINUE",
      replacement: null,
      transactionResult: undefined,
    });
    assertEquals(a.calls[1].meta, {
      op: "rpc_pending_transition",
      context: "fees",
    });
  });
  for (
    const variant of [
      "kind",
      "status",
      "replacement",
      "missing-result",
      "unexpected-result",
      "success-result",
      "bad-result-index",
    ] as const
  ) {
    it(`rejects hostile or inconsistent ${variant} atomically`, async () => {
      const packet = wire(
        variant === "missing-result" || variant === "success-result" ||
          variant === "bad-result-index"
          ? "ERROR"
          : "CONTINUE",
      );
      if (variant === "kind") packet.meta.kind = "forged";
      if (variant === "status") packet.meta.status = "PENDING";
      if (variant === "replacement") packet.meta.replacement = 2;
      if (variant === "missing-result") packet.meta.transactionResult = null;
      if (variant === "unexpected-result") {
        packet.meta.transactionResult = 0;
        packet.blobs = [result().toXDR()];
      }
      if (variant === "success-result") packet.blobs = [result(true).toXDR()];
      if (variant === "bad-result-index") packet.meta.transactionResult = 9;
      const a = adapter(packet);
      await assertRejects(
        () => a.port.check(envelope, [envelope], "slot"),
        ERROR.BridgeFailure,
      );
      assertEquals(a.guards(), 1);
    });
  }
});
