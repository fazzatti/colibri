import * as ERROR from "@/env/error.ts";
export { HostExecutionError, Unsupported } from "@/env/error.ts";

import type { Packet } from "@/env/engine/packet.ts";
import { diagnostic } from "@/env/engine/diagnostic.ts";
export type { Packet } from "@/env/engine/packet.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const MAX_FRAME = 16 * 1024 * 1024;
const MAX_METADATA = 2 * 1024 * 1024;
const MAX_BLOBS = 65536;

function encodeMeta(
  meta: Record<string, unknown>,
  blobs: readonly Uint8Array[],
): Uint8Array {
  if (blobs.length > MAX_BLOBS) {
    throw new ERROR.BridgeFailure("Packet exceeds 65536 blobs");
  }
  try {
    const result = encoder.encode(
      JSON.stringify({ ...meta, blobLengths: blobs.map((b) => b.length) }),
    );
    if (result.length > MAX_METADATA) {
      throw new ERROR.BridgeFailure("Packet metadata exceeds 2 MiB");
    }
    return result;
  } catch (cause) {
    throw new ERROR.BridgeFailure("Unable to encode packet metadata", cause);
  }
}

/** Encode one bounded host request or response. */
export function pack(
  meta: Record<string, unknown>,
  blobs: readonly Uint8Array[] = [],
): Uint8Array {
  const header = encodeMeta(meta, blobs);
  const size = 4 + header.length + blobs.reduce((n, b) => n + b.length, 0);
  if (size > MAX_FRAME) throw new ERROR.BridgeFailure("Packet exceeds 16 MiB");
  const out = new Uint8Array(size);
  new DataView(out.buffer).setUint32(0, header.length, true);
  out.set(header, 4);
  let offset = 4 + header.length;
  for (const blob of blobs) {
    out.set(blob, offset);
    offset += blob.length;
  }
  return out;
}

function decodeMeta(bytes: Uint8Array): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(decoder.decode(bytes));
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new ERROR.BridgeFailure("Packet metadata must be an object");
    }
    return value as Record<string, unknown>;
  } catch (cause) {
    throw new ERROR.BridgeFailure("Invalid packet metadata", cause);
  }
}

/** Decode a complete bounded frame, validating offsets, lengths and trailing bytes. */
export function unpack(bytes: Uint8Array): Packet {
  if (bytes.length < 4 || bytes.length > MAX_FRAME) {
    throw new ERROR.BridgeFailure("Invalid packet size");
  }
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .getUint32(0, true);
  if (length > MAX_METADATA || length > bytes.length - 4) {
    throw new ERROR.BridgeFailure("Invalid packet metadata size");
  }
  const meta = decodeMeta(bytes.subarray(4, 4 + length));
  if (!Array.isArray(meta.blobLengths)) {
    throw new ERROR.BridgeFailure("Missing packet blob lengths");
  }
  if (meta.blobLengths.length > MAX_BLOBS) {
    throw new ERROR.BridgeFailure("Packet exceeds 65536 blobs");
  }
  let offset = 4 + length;
  const blobs = meta.blobLengths.map((n: unknown) => {
    if (
      !Number.isSafeInteger(n) || (n as number) < 0 ||
      (n as number) > bytes.length - offset
    ) {
      throw new ERROR.BridgeFailure("Invalid packet blob length");
    }
    const blob = bytes.slice(offset, offset + (n as number));
    offset += n as number;
    return blob;
  });
  if (offset !== bytes.length) {
    throw new ERROR.BridgeFailure("Trailing packet bytes");
  }
  return { meta, blobs };
}

interface Exports {
  memory: WebAssembly.Memory;
  env_alloc(n: number): number;
  env_free(p: number, n: number): void;
  env_request(p: number, n: number): bigint;
}

function requestFailure(operation: unknown, error: unknown): never {
  const transactionOperation = typeof operation === "string" && [
    "simulate_transaction",
    "validate_transaction",
    "apply_transaction",
  ].includes(operation);
  if (
    transactionOperation && typeof error === "string" &&
    error.startsWith("UNSUPPORTED_TRANSACTION: ")
  ) {
    throw new ERROR.Unsupported(error);
  }
  throw new ERROR.BridgeFailure(String(error));
}

/** Owns one isolated Rust host instance and its linear memory. */
export class WasmHost {
  private constructor(
    private instance: WebAssembly.Instance | undefined,
    /** Startup measurements; no host-call data is converted to base64. */
    readonly timings: Readonly<Record<string, number>>,
  ) {}

  /** Compile and instantiate one explicitly supplied engine. */
  static async create(bytes: Uint8Array): Promise<WasmHost> {
    const started = performance.now();
    try {
      const mod = await WebAssembly.compile(bytes.slice().buffer);
      const compiled = performance.now();
      const imports: WebAssembly.Imports = {};
      for (const imp of WebAssembly.Module.imports(mod)) {
        if (imp.kind !== "function") {
          throw new ERROR.Unsupported(`WASM import ${imp.kind}`);
        }
        (imports[imp.module] ??= {})[imp.name] = () => {
          throw new ERROR.Unsupported(
            `Unimplemented WASM tooling import ${imp.name}`,
          );
        };
      }
      const instance = await WebAssembly.instantiate(mod, imports);
      const e = instance.exports;
      if (
        !(e.memory instanceof WebAssembly.Memory) ||
        [e.env_alloc, e.env_free, e.env_request].some((value) =>
          typeof value !== "function"
        )
      ) {
        throw new ERROR.EngineError(
          "Engine does not implement the Env binary ABI",
        );
      }
      return new WasmHost(
        instance,
        Object.freeze({
          compileMs: compiled - started,
          instantiateMs: performance.now() - compiled,
          wasmBytes: bytes.length,
        }),
      );
    } catch (cause) {
      throw new ERROR.EngineError(
        "Unable to instantiate the selected engine",
        cause,
      );
    }
  }

  /** Exchange a single XDR packet and free input/output allocations on all paths. */
  request(
    meta: Record<string, unknown>,
    blobs: readonly Uint8Array[] = [],
  ): Packet {
    if (!this.instance) throw new ERROR.Disposed();
    const e = this.instance.exports as unknown as Exports;
    try {
      return this.exchange(e, meta, blobs);
    } catch (cause) {
      if (cause instanceof ERROR.EnvError) throw cause;
      throw new ERROR.BridgeFailure("The engine binary ABI failed", cause);
    }
  }
  private exchange(
    e: Exports,
    meta: Record<string, unknown>,
    blobs: readonly Uint8Array[],
  ): Packet {
    const bytes = pack(meta, blobs);
    const ptr = e.env_alloc(bytes.length);
    let result: bigint;
    try {
      new Uint8Array(e.memory.buffer).set(bytes, ptr);
      result = e.env_request(ptr, bytes.length);
    } finally {
      e.env_free(ptr, bytes.length);
    }
    const outPtr = Number(result >> 32n);
    const outLen = Number(result & 0xffffffffn);
    let packet: Packet;
    try {
      packet = unpack(new Uint8Array(e.memory.buffer, outPtr, outLen));
    } finally {
      e.env_free(outPtr, outLen);
    }
    if (!packet.meta.ok) {
      requestFailure(meta.op, diagnostic(packet));
    }
    return packet;
  }
  /** Release this instance; calling dispose again is harmless. */
  dispose(): void {
    this.instance = undefined;
  }
  /** Current linear memory size, or zero after disposal. */
  get memoryBytes(): number {
    return this.instance
      ? (this.instance.exports.memory as WebAssembly.Memory).buffer.byteLength
      : 0;
  }
}
