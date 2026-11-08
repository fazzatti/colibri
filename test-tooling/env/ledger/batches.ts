import * as ERROR from "@/env/error.ts";
import { unsigned } from "@/env/engine/codec.ts";
import { pack } from "@/env/engine/wire.ts";
import { decodeLedgerBatch, decodeLedgerPlan } from "@/env/ledger/receipt.ts";
import type { LedgerBatches } from "@/env/ledger/types.ts";
import type { OperationWorld } from "@/env/world/request.ts";
import { decodeTransactionApply } from "@/env/transactions/receipt.ts";

/** Expose one native atomic lifecycle without introducing TypeScript fee or ordering policy. @internal */
export function createLedgerBatches(world: OperationWorld): LedgerBatches {
  const requireCapability = () => {
    if (
      world.request({ op: "metadata" }).meta.ledgerPlanning !==
        "native-ledger-batch-v1"
    ) {
      throw new ERROR.Unsupported(
        "Selected engine lacks native mixed-ledger planning",
      );
    }
  };
  return {
    preview: async (envelopes, closingTime, metadata = {}) =>
      await world.atomic(() => {
        requireCapability();
        for (const [name, value] of Object.entries(metadata)) {
          if (
            !["feeEvents", "diagnostics", "sorobanFeeExtension"].includes(
              name,
            ) ||
            typeof value !== "boolean"
          ) {
            throw new ERROR.InvalidArgument(
              "Invalid native ledger metadata option",
            );
          }
        }
        const time = unsigned(
          closingTime,
          "ledger closing time",
          0xffffffffffffffffn,
        );
        return decodeLedgerPlan(
          world.request({
            op: "plan_ledger_batch",
            closingTime: time.toString(),
            localTime: Math.floor(Date.now() / 1000).toString(),
            metadata: {
              fee_events: metadata.feeEvents ?? false,
              diagnostics: metadata.diagnostics ?? false,
              soroban_fee_extension: metadata.sorobanFeeExtension ?? false,
            },
          }, envelopes.map((envelope) => new Uint8Array(envelope.toXDR()))),
          envelopes.length,
        );
      }),
    commit: async (token) =>
      await world.committed(() => {
        requireCapability();
        const packet = world.request({ op: "apply_ledger_batch" }, [
          new Uint8Array(token),
        ]);
        const batch = decodeLedgerBatch(pack(packet.meta, packet.blobs));
        for (const row of batch.rows) {
          if (!row.success || !row.application) continue;
          const receipt = decodeTransactionApply(
            row.application,
            world.context(),
            {
              envelope: batch.envelopes[row.inputIndex],
              network: world.networkPassphrase(),
            },
          );
          if (
            receipt.phase === "applied" &&
            receipt.operation === "invokeHostFunction"
          ) {
            world.recordTransaction(receipt);
          }
        }
        return batch;
      }),
    verify: async (bytes) =>
      await world.atomic(() => {
        requireCapability();
        const packet = world.request({ op: "verify_ledger_batch" }, [
          new Uint8Array(bytes),
        ]);
        if (typeof packet.meta.verified !== "boolean") {
          throw new ERROR.BridgeFailure(
            "Invalid native ledger replay decision",
          );
        }
        return packet.meta.verified;
      }),
  };
}
