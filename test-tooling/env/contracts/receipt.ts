import { scValToNative, xdr } from "stellar-sdk";
import * as ERROR from "@/env/error.ts";
import type { Packet } from "@/env/engine/packet.ts";
import type { Receipt } from "@/env/contracts/types.ts";
import * as response from "@/env/engine/response.ts";
import { decodeStorageEffects } from "@/env/storage/receipt.ts";

function blob(packet: Packet, index: unknown): Uint8Array {
  if (
    !Number.isSafeInteger(index) || (index as number) < 0 ||
    (index as number) >= packet.blobs.length
  ) {
    throw new ERROR.BridgeFailure("Receipt contains an invalid XDR blob index");
  }
  return packet.blobs[index as number];
}
function list<T>(
  packet: Packet,
  name: string,
  decode: (bytes: Uint8Array) => T,
): T[] {
  const indexes = packet.meta[name];
  if (!Array.isArray(indexes)) {
    throw new ERROR.BridgeFailure(`Receipt is missing ${name}`);
  }
  return indexes.map((index: unknown) => decode(blob(packet, index)));
}
function metric(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new ERROR.BridgeFailure(
      "Receipt contains an invalid resource metric",
    );
  }
  return value as number;
}
function fee(value: unknown): bigint | undefined {
  if (value == null) return undefined;
  if (
    typeof value !== "string" || !/^(0|[1-9]\d{0,18})$/.test(value) ||
    BigInt(value) > 0x7fffffffffffffffn
  ) {
    throw new ERROR.BridgeFailure("Receipt contains an invalid resource fee");
  }
  return BigInt(value);
}

/** Validate the successful bridge response schema and decode exact native XDR values. */
export function decodeReceipt(packet: Packet): Receipt {
  try {
    if (packet.meta.success !== true) {
      throw new ERROR.BridgeFailure("Expected a successful invocation receipt");
    }
    if (
      !Number.isSafeInteger(packet.meta.sequence) ||
      (packet.meta.sequence as number) < 0 ||
      (packet.meta.sequence as number) > 0xffffffff
    ) {
      throw new ERROR.BridgeFailure(
        "Receipt contains an invalid ledger sequence",
      );
    }
    const valueXdr = xdr.ScVal.fromXDR(blob(packet, packet.meta.value));
    const settlement = response.object(packet.meta.settlement, "settlement");
    return {
      value: scValToNative(valueXdr),
      valueXdr,
      auth: list(
        packet,
        "auth",
        (bytes) => xdr.SorobanAuthorizationEntry.fromXDR(bytes),
      ),
      events: list(
        packet,
        "events",
        (bytes) => xdr.ContractEvent.fromXDR(bytes),
      ),
      diagnostics: list(
        packet,
        "diagnostics",
        (bytes) => xdr.DiagnosticEvent.fromXDR(bytes),
      ),
      instructions: metric(packet.meta.instructions),
      memory: metric(packet.meta.memory),
      packet,
      resourceFee: fee(packet.meta.resourceFee),
      transactionData: packet.meta.transactionData == null
        ? undefined
        : xdr.SorobanTransactionData.fromXDR(
          blob(packet, packet.meta.transactionData),
        ),
      effects: decodeStorageEffects(packet),
      rentFee: response.amount(packet.meta.rentFee, "rentFee"),
      configurationFingerprint: response.fingerprint(
        packet.meta.configurationFingerprint,
      ),
      settlement: {
        kind: response.variant(settlement.kind, ["none"], "settlement"),
      },
      quote: packet.meta.quote === undefined
        ? undefined
        : response.quote(packet.meta.quote),
    };
  } catch (cause) {
    if (cause instanceof ERROR.BridgeFailure) throw cause;
    throw new ERROR.BridgeFailure("Receipt contains invalid XDR", cause);
  }
}
