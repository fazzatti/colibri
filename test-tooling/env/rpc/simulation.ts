import type { rpc } from "stellar-sdk";
import { b64, hex } from "@/env/engine/codec.ts";
import { HostExecutionError } from "@/env/error.ts";
import type { TransactionSimulationReceipt } from "@/env/transactions/types.ts";
import * as ERROR from "@/env/rpc/error.ts";
import { parseTransaction } from "@/env/rpc/transaction.ts";
import type { RpcHostPort } from "@/env/world/port.ts";
import * as validate from "@/env/rpc/validation.ts";

type SimulationEnvironment = Pick<RpcHostPort, "networkPassphrase"> & {
  ledger: Pick<RpcHostPort["ledger"], "info">;
  transactions: Pick<RpcHostPort["transactions"], "simulate">;
};

/** Project available ledger entry differences without presenting TTL-only effects as writes. */
function stateChanges(
  receipt: TransactionSimulationReceipt,
): NonNullable<rpc.Api.RawSimulateTransactionResponse["stateChanges"]> {
  return receipt.effects.flatMap((effect) => {
    const before = effect.before ? b64(effect.before.toXDR()) : null;
    const after = effect.after ? b64(effect.after.toXDR()) : null;
    return before === after ? [] : [{
      type: before === null ? 0 : after === null ? 2 : 1,
      key: b64(effect.key.toXDR()),
      before,
      after,
    }];
  });
}

/** Validate only the simulation controls implemented by this adapter. */
function controls(params: Record<string, unknown>): {
  authMode?: "record" | "record_allow_nonroot" | "enforce";
  useUpgradedAuth?: boolean;
} {
  validate.fields(params, [
    "transaction",
    "authMode",
    "useUpgradedAuth",
    "resourceConfig",
    "xdrFormat",
  ], "simulateTransaction");
  if (
    params.resourceConfig !== undefined &&
    Object.keys(validate.object(params.resourceConfig, "resourceConfig")).length
  ) throw new ERROR.UNSUPPORTED_CAPABILITY("Simulation instruction leeway");
  const authMode = params.authMode;
  if (
    authMode !== undefined && authMode !== "record" &&
    authMode !== "record_allow_nonroot" && authMode !== "enforce"
  ) throw new ERROR.INVALID_PARAMS("Invalid authMode");
  const useUpgradedAuth = params.useUpgradedAuth;
  if (useUpgradedAuth !== undefined && typeof useUpgradedAuth !== "boolean") {
    throw new ERROR.INVALID_PARAMS("useUpgradedAuth must be boolean");
  }
  return { authMode, useUpgradedAuth };
}

/** Adapt pure Rust simulation of all three operations to the actual SDK wire schema. */
export async function simulateTransaction(
  env: SimulationEnvironment,
  params: Record<string, unknown>,
): Promise<rpc.Api.RawSimulateTransactionResponse> {
  const options = controls(params);
  const tx = parseTransaction(params.transaction, env.networkPassphrase);
  const base = {
    id: hex(tx.hash()),
    latestLedger: env.ledger.info().sequence,
  };
  try {
    const receipt = await env.transactions.simulate(tx.toEnvelope(), options);
    return {
      ...base,
      events: receipt.diagnostics.map((event) => b64(event.toXDR())),
      transactionData: b64(receipt.transactionData.toXDR()),
      minResourceFee: String(receipt.resourceFee),
      ...(receipt.returnValue === undefined ? {} : {
        results: [{
          xdr: b64(receipt.returnValue.toXDR()),
          auth: receipt.auth.map((entry) => b64(entry.toXDR())),
        }],
      }),
      stateChanges: stateChanges(receipt),
      ...(receipt.restorePreamble === undefined ? {} : {
        restorePreamble: {
          minResourceFee: String(receipt.restorePreamble.minimumResourceFee),
          transactionData: b64(receipt.restorePreamble.transactionData.toXDR()),
        },
      }),
    };
  } catch (cause) {
    if (!(cause instanceof HostExecutionError)) throw cause;
    return {
      ...base,
      error: cause.message,
      events: ((cause.receipt.meta.diagnostics ?? []) as number[]).map((
        index,
      ) => b64(cause.receipt.blobs[index])),
    };
  }
}
