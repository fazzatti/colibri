import { hash } from "stellar-sdk";
import * as ERROR from "@/env/error.ts";

/** Encode binary bytes as canonical base64 without a Node runtime dependency. */
export function b64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
  }
  return btoa(chunks.join(""));
}

/** Decode canonical padded base64, rejecting ignored whitespace and trailing bits. */
export function unb64(value: string): Uint8Array {
  try {
    const bytes = Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
    if (b64(bytes) !== value) {
      throw new ERROR.InvalidArgument("Noncanonical base64");
    }
    return bytes;
  } catch (cause) {
    throw new ERROR.InvalidArgument("Expected canonical base64", cause);
  }
}

/** Encode binary bytes as lowercase hexadecimal. */
export function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Compute a detached SHA-256 byte array using the SDK's portable primitive. */
export function sha(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(hash(bytes));
}

/** Encode an already-XDR-encoded vector with its big-endian element count. */
export function vector(items: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(4 + items.reduce((n, b) => n + b.length, 0));
  new DataView(out.buffer).setUint32(0, items.length);
  let offset = 4;
  for (const item of items) {
    out.set(item, offset);
    offset += item.length;
  }
  return out;
}

/** Validate a bounded safe integer before passing JSON controls to Rust. */
export function integer(
  value: unknown,
  name: string,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  if (
    !Number.isSafeInteger(value) || (value as number) < 0 ||
    (value as number) > maximum
  ) {
    throw new ERROR.InvalidArgument(
      `${name} must be an integer between 0 and ${maximum}`,
    );
  }
  return value as number;
}

/** Validate a nonnegative bigint with an exact protocol-width upper bound. */
export function unsigned(
  value: unknown,
  name: string,
  maximum: bigint,
): bigint {
  if (typeof value !== "bigint" || value < 0n || value > maximum) {
    throw new ERROR.InvalidArgument(
      `${name} must be a bigint between 0 and ${maximum}`,
    );
  }
  return value;
}

/** Validate a nonempty bounded string used in deterministic identity derivation. */
export function textOption(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) {
    throw new ERROR.InvalidArgument(
      `${name} must be a nonempty string of at most 4096 characters`,
    );
  }
  return value;
}
