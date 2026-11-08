import { xdr } from "stellar-sdk";
import * as ERROR from "@/env/error.ts";
import * as response from "@/env/engine/response.ts";
import type { OperationWorld } from "@/env/world/request.ts";

/** Rust source-slot/commitment decision for the explicitly scripted RPC pool. @internal */
export interface PendingDecision {
  status: "CONTINUE" | "DUPLICATE" | "TRY_AGAIN_LATER" | "ERROR";
  replacement: number | null;
  transactionResult?: xdr.TransactionResult;
}

/** This boundary does not imply native capacity, eviction, bans or aging. @internal */
export interface PendingTransactions {
  check(
    envelope: xdr.TransactionEnvelope,
    pending: readonly xdr.TransactionEnvelope[],
    context: "slot" | "fees",
  ): Promise<PendingDecision | undefined>;
}

/** Transport exact envelopes; no TypeScript signature, price or replacement verdict. @internal */
export function createPendingTransactions(
  world: OperationWorld,
): PendingTransactions {
  return {
    check: async (envelope, pending, context) =>
      await world.atomic(() => {
        if (
          world.request({ op: "metadata" }).meta.rpcPending !==
            "native-rpc-pending-v1"
        ) {
          return undefined;
        }
        return response.decodeResponse(() => {
          const packet = world.request(
            { op: "rpc_pending_transition", context },
            [envelope, ...pending].map((value) =>
              new Uint8Array(value.toXDR())
            ),
          );
          if (packet.meta.kind !== "native-rpc-pending-v1") {
            throw new ERROR.BridgeFailure(
              "Invalid native pending decision kind",
            );
          }
          const status = response.variant(packet.meta.status, [
            "CONTINUE",
            "DUPLICATE",
            "TRY_AGAIN_LATER",
            "ERROR",
          ], "pending decision");
          const replacement = packet.meta.replacement === null
            ? null
            : response.count(
              packet.meta.replacement,
              "pending replacement",
              pending.length - 1,
            );
          const transactionResult = packet.meta.transactionResult === null
            ? undefined
            : xdr.TransactionResult.fromXDR(
              response.blob(packet, packet.meta.transactionResult),
            );
          if (
            (status === "ERROR") !== (transactionResult !== undefined) ||
            (transactionResult &&
              ["txSuccess", "txFeeBumpInnerSuccess"].includes(
                transactionResult.result.type,
              ))
          ) {
            throw new ERROR.BridgeFailure("Inconsistent native pending result");
          }
          return { status, replacement, transactionResult };
        });
      }),
  };
}
