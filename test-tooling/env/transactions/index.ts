import * as ERROR from "@/env/error.ts";
import type { Transactions } from "@/env/transactions/types.ts";
import type { OperationWorld } from "@/env/world/request.ts";
import {
  decodeTransactionApply,
  decodeTransactionSimulation,
  decodeTransactionValidation,
} from "@/env/transactions/receipt.ts";
import {
  validateEnvelopeShape,
  validateTransactionContainer,
} from "@/env/transactions/validation.ts";

/** Native envelope and result adaptation; Rust owns admission and fee settlement. @internal */
export function createTransactions(world: OperationWorld): Transactions {
  return {
    simulate: async (envelope, options = {}) =>
      await world.atomic(() => {
        const material = validateEnvelopeShape(
          envelope,
          world.networkPassphrase(),
        );
        const context = world.context();
        for (const key of Object.keys(options)) {
          if (key !== "authMode" && key !== "useUpgradedAuth") {
            throw new ERROR.InvalidArgument(
              `Unknown transaction simulation control: ${key}`,
            );
          }
        }
        if (
          options.authMode !== undefined &&
          !["record", "record_allow_nonroot", "enforce"].includes(
            options.authMode,
          )
        ) {
          throw new ERROR.InvalidArgument(
            "Invalid transaction simulation auth mode",
          );
        }
        if (
          options.useUpgradedAuth !== undefined &&
          typeof options.useUpgradedAuth !== "boolean"
        ) {
          throw new ERROR.InvalidArgument(
            "Invalid upgraded authorization flag",
          );
        }
        const packet = world.request({
          op: "simulate_transaction",
          ...options,
        }, [material.bytes]);
        return decodeTransactionSimulation(packet, context);
      }),
    validate: async (envelope, phase = "direct") =>
      await world.atomic(() => {
        const material = validateTransactionContainer(
          envelope,
          world.networkPassphrase(),
        );
        const context = world.context();
        return decodeTransactionValidation(
          world.request({
            op: "validate_transaction",
            context: phase,
            localTime: Math.floor(Date.now() / 1000).toString(),
          }, [material.bytes]),
          context,
        );
      }),
    apply: async (envelope) =>
      await world.committed(() => {
        const material = validateTransactionContainer(
          envelope,
          world.networkPassphrase(),
        );
        const context = world.context();
        const packet = world.request({
          op: "apply_transaction",
          localTime: Math.floor(Date.now() / 1000).toString(),
        }, [material.bytes]);
        const receipt = decodeTransactionApply(packet, context, {
          envelope: material.envelope,
          network: world.networkPassphrase(),
        });
        if (
          receipt.phase === "applied" && receipt.success &&
          receipt.operation === "invokeHostFunction"
        ) {
          world.recordTransaction(receipt);
        }
        return receipt;
      }),
  };
}
