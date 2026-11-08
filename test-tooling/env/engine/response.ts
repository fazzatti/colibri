import * as ERROR from "@/env/error.ts";
import type { Packet } from "@/env/engine/packet.ts";
import type {
  OperationBasis,
  SimulationFeeQuote,
} from "@/env/storage/types.ts";

/** Adapter-owned identity supplied while decoding an atomic host response. */
export interface ResponseContext {
  engineId: string;
  protocol: number;
  sequence: number;
}

/** Normalize malformed native XDR and metadata to the stable bridge error boundary. */
export function decodeResponse<T>(action: () => T): T {
  try {
    return action();
  } catch (cause) {
    if (
      cause instanceof ERROR.BridgeFailure ||
      cause instanceof ERROR.HostExecutionError
    ) throw cause;
    throw new ERROR.BridgeFailure("Invalid engine response", cause);
  }
}

/** Require a non-array JSON metadata object. */
export function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ERROR.BridgeFailure(`Invalid ${label} object`);
  }
  return value as Record<string, unknown>;
}

/** Require a bounded nonnegative integer in response metadata. */
export function count(
  value: unknown,
  label: string,
  maximum = 0xffffffff,
): number {
  if (
    !Number.isSafeInteger(value) || (value as number) < 0 ||
    (value as number) > maximum
  ) {
    throw new ERROR.BridgeFailure(`Invalid ${label} integer`);
  }
  return value as number;
}

/** Decode canonical nonnegative signed-64-bit decimal metadata without numeric rounding. */
export function amount(value: unknown, label: string): bigint {
  if (
    typeof value !== "string" || !/^(0|[1-9]\d{0,18})$/.test(value) ||
    BigInt(value) > 0x7fffffffffffffffn
  ) {
    throw new ERROR.BridgeFailure(`Invalid ${label} amount`);
  }
  return BigInt(value);
}

/** Require one explicitly supported metadata discriminator. */
export function variant<const T extends readonly string[]>(
  value: unknown,
  allowed: T,
  label: string,
): T[number] {
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new ERROR.BridgeFailure(`Invalid ${label} variant`);
  }
  return value as T[number];
}

/** Require an actual JSON array rather than substituting absent receipt fields. */
export function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new ERROR.BridgeFailure(`Missing ${label} array`);
  }
  return value;
}

/** Resolve a validated response blob index. */
export function blob(packet: Packet, index: unknown): Uint8Array {
  const value = count(index, "blob index");
  if (value >= packet.blobs.length) {
    throw new ERROR.BridgeFailure("Response blob index is out of range");
  }
  return packet.blobs[value];
}

/** Decode a named array of native XDR blob indices. */
export function list<T>(
  packet: Packet,
  field: string,
  decode: (bytes: Uint8Array) => T,
): T[] {
  return array(packet.meta[field], field).map((index) =>
    decode(blob(packet, index))
  );
}

/** Read a strict configuration fingerprint and contextual engine/ledger identity. */
export function basis(
  packet: Packet,
  context: ResponseContext,
): OperationBasis {
  return {
    engineId: context.engineId,
    protocol: context.protocol,
    configFingerprint: fingerprint(packet.meta.configurationFingerprint),
    ledger: count(packet.meta.sequence ?? context.sequence, "sequence"),
  };
}

/** Require a canonical SHA-256 digest identifying exact normalized network inputs. */
export function fingerprint(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) {
    throw new ERROR.BridgeFailure("Invalid configuration fingerprint");
  }
  return value;
}

/** Decode a pinned helper quote and its separately measured corrections. */
export function quote(value: unknown): SimulationFeeQuote {
  const raw = object(value, "quote");
  return {
    basis: variant(raw.basis, ["pinned-simulation"], "quote basis"),
    minimumResourceFee: amount(raw.minimumResourceFee, "minimumResourceFee"),
    rawMinimumResourceFee: amount(
      raw.rawMinimumResourceFee,
      "rawMinimumResourceFee",
    ),
    adjustments: array(raw.adjustments, "quote adjustments").map((value) => {
      const row = object(value, "quote adjustment");
      return {
        kind: variant(
          row.kind,
          ["restore-disk-read-entry-fee"],
          "quote adjustment",
        ),
        amount: amount(row.amount, "quote adjustment"),
      };
    }),
  };
}

/** Ordinary operation simulation/application failure retains its diagnostic packet. */
export function requireSuccess(packet: Packet): void {
  if (packet.meta.success === false) throw new ERROR.HostExecutionError(packet);
  if (packet.meta.success !== true) {
    throw new ERROR.BridgeFailure("Response is missing operation success");
  }
}
