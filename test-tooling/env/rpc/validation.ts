import { Address, xdr } from "stellar-sdk";
import * as ERROR from "@/env/rpc/error.ts";
import type { FaultKind, RpcOptions, RpcRequest } from "@/env/rpc/types.ts";

/** Validate an object at an untrusted JSON boundary. */
export function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ERROR.INVALID_PARAMS(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

/** Validate an array at an untrusted JSON boundary. */
export function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new ERROR.INVALID_PARAMS(`${label} must be an array`);
  }
  return value;
}

/** Validate a finite integer within inclusive limits. */
export function integer(
  value: unknown,
  label: string,
  min: number,
  max: number,
): number {
  if (
    !Number.isSafeInteger(value) || (value as number) < min ||
    (value as number) > max
  ) {
    throw new ERROR.INVALID_PARAMS(
      `${label} must be an integer in ${min}..${max}`,
    );
  }
  return value as number;
}

/** Validate a string without coercing numbers or arbitrary objects. */
export function string(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new ERROR.INVALID_PARAMS(`${label} must be a string`);
  }
  return value;
}

/** Reject unimplemented options instead of silently ignoring them. */
export function fields(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const key = Object.keys(value).find((key) => !allowed.includes(key));
  if (key !== undefined) {
    throw new ERROR.INVALID_PARAMS(`Unknown ${label} field ${key}`);
  }
}

/** Require canonical base64 and allow the caller to perform typed XDR decoding. */
export function base64(value: unknown, label: string): string {
  const encoded = string(value, label);
  if (
    !encoded.length || encoded.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      encoded,
    )
  ) {
    throw new ERROR.INVALID_PARAMS(`${label} must be base64 XDR`);
  }
  return encoded;
}

/** Validate a raw ScVal topic against the actual SDK decoder. */
export function topic(value: unknown): string {
  const text = string(value, "topic");
  if (text !== "*" && text !== "**") {
    try {
      const encoded = base64(text, "topic");
      if (xdr.ScVal.fromXDR(encoded, "base64").toXDR("base64") !== encoded) {
        throw new ERROR.INVALID_PARAMS("Noncanonical topic XDR");
      }
    } catch (cause) {
      throw new ERROR.INVALID_PARAMS("Invalid ScVal topic", cause);
    }
  }
  return text;
}

/** Validate a Stellar contract address. */
export function contractAddress(value: unknown): string {
  const address = string(value, "contractId");
  try {
    if (
      Address.fromString(address).toScAddress().type !== "scAddressTypeContract"
    ) {
      throw new ERROR.INVALID_PARAMS("Expected a contract address");
    }
  } catch (cause) {
    throw new ERROR.INVALID_PARAMS("Invalid contractId", cause);
  }
  return address;
}

/** Copy and normalize configuration at the ownership boundary. */
export function options(value: RpcOptions): Required<RpcOptions> {
  try {
    const source = object(value, "options");
    fields(
      source,
      ["maxTransactions", "retentionLedgers", "maxBacklogLedgers", "autoClose"],
      "options",
    );
    if (
      source.autoClose !== undefined && typeof source.autoClose !== "boolean"
    ) {
      throw new ERROR.INVALID_PARAMS("autoClose must be boolean");
    }
    return {
      maxTransactions: integer(
        source.maxTransactions ?? 100,
        "maxTransactions",
        1,
        1_048_575,
      ),
      retentionLedgers: integer(
        source.retentionLedgers ?? 16,
        "retentionLedgers",
        1,
        1_000_000,
      ),
      maxBacklogLedgers: integer(
        source.maxBacklogLedgers ?? 1024,
        "maxBacklogLedgers",
        1,
        1_000_000,
      ),
      autoClose: source.autoClose ?? false,
    };
  } catch (cause) {
    throw new ERROR.INVALID_CONFIGURATION(
      cause instanceof Error ? cause.message : String(cause),
    );
  }
}

/** Validate a JSON-RPC request before executing a method or consuming a fault. */
export function request(
  value: unknown,
): RpcRequest & { params: Record<string, unknown> } {
  try {
    const source = object(value, "request");
    fields(source, ["jsonrpc", "id", "method", "params"], "request");
    if (source.jsonrpc !== undefined && source.jsonrpc !== "2.0") {
      throw new ERROR.INVALID_PARAMS("jsonrpc must be 2.0");
    }
    if (
      source.id !== undefined && source.id !== null &&
      typeof source.id !== "string" && !Number.isSafeInteger(source.id)
    ) {
      throw new ERROR.INVALID_PARAMS(
        "id must be null, a string, or a safe integer",
      );
    }
    const method = string(source.method, "method");
    const params = source.params === undefined || source.params === null
      ? {}
      : structuredClone(object(source.params, "params"));
    return {
      jsonrpc: "2.0",
      id: source.id as RpcRequest["id"],
      method,
      params,
    };
  } catch (cause) {
    throw new ERROR.INVALID_REQUEST("Invalid JSON-RPC request", cause);
  }
}

/** Validate supported fault names at the JavaScript boundary. */
export function faultKind(value: unknown): FaultKind {
  if (
    value !== "transport" && value !== "rpc" && value !== "busy" &&
    value !== "dropAfterAccept"
  ) {
    throw new ERROR.INVALID_CONFIGURATION("Invalid fault kind");
  }
  return value;
}
