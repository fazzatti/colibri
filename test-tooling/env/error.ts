import type { Packet } from "@/env/engine/packet.ts";

/** Stable failure codes for the portable contract environment. */
export enum Code {
  INVALID_ARGUMENT = "TTO_ENV_001",
  UNSUPPORTED = "TTO_ENV_002",
  DISPOSED = "TTO_ENV_003",
  BUSY = "TTO_ENV_004",
  BRIDGE = "TTO_ENV_005",
  HOST_EXECUTION = "TTO_ENV_006",
  SNAPSHOT = "TTO_ENV_007",
  ENGINE = "TTO_ENV_008",
  AUTH_MOCK = "TTO_ENV_009",
}

/** Base error for portable Env operations. Inspect the stable code, not message text. */
export abstract class EnvError extends Error {
  /** Stable package source. */
  readonly source = "@colibri/test-tooling/env";
  /** Stable error domain. */
  readonly domain = "tools";
  /** Construct a concrete Env failure. */
  constructor(readonly code: Code, message: string, cause?: unknown) {
    super(message, { cause });
    this.name = new.target.name;
  }
}

/** An option or value is malformed, unsafe, or outside its documented range. */
export class InvalidArgument extends EnvError {
  /** Construct an argument failure. */
  constructor(message: string, cause?: unknown) {
    super(Code.INVALID_ARGUMENT, message, cause);
  }
}
/** The selected provider does not implement a requested capability. */
export class Unsupported extends EnvError {
  /** Construct an explicit capability failure. */
  constructor(message: string) {
    super(Code.UNSUPPORTED, message);
  }
}
/** The environment or WASM instance has already been disposed. */
export class Disposed extends EnvError {
  /** Construct a lifecycle failure. */
  constructor() {
    super(Code.DISPOSED, "The environment is disposed");
  }
}
/** A conflicting operation attempted to enter an exclusive environment scope. */
export class Busy extends EnvError {
  /** Construct an exclusive-operation failure. */
  constructor() {
    super(Code.BUSY, "The environment has an active operation or scope");
  }
}
/** A binary frame, ABI operation or host control request failed. */
export class BridgeFailure extends EnvError {
  /** Construct a bridge failure with its original cause when available. */
  constructor(message: string, cause?: unknown) {
    super(Code.BRIDGE, message, cause);
  }
}
/** A real Soroban host invocation failed; the packet retains diagnostic XDR. */
export class HostExecutionError extends EnvError {
  /** Construct an execution failure without discarding its receipt. */
  constructor(readonly receipt: Packet) {
    super(
      Code.HOST_EXECUTION,
      String(receipt.meta.error ?? "Soroban operation failed"),
    );
  }
}
/** Snapshot integrity, schema, profile or ledger data validation failed. */
export class SnapshotError extends EnvError {
  /** Construct a rejected-snapshot failure. */
  constructor(message: string, cause?: unknown) {
    super(Code.SNAPSHOT, message, cause);
  }
}
/** Engine bytes, compatibility metadata, compilation or instantiation failed. */
export class EngineError extends EnvError {
  /** Construct an engine qualification failure. */
  constructor(message: string, cause?: unknown) {
    super(Code.ENGINE, message, cause);
  }
}
/** An exact recorded-authorization scope was unused or used more than once. */
export class AuthMockError extends EnvError {
  /** Construct an authorization fixture failure. */
  constructor(message: string) {
    super(Code.AUTH_MOCK, message);
  }
}

/** Concrete portable Env error constructors. */
export const ERROR_TTO_ENV = {
  InvalidArgument,
  Unsupported,
  Disposed,
  Busy,
  BridgeFailure,
  HostExecutionError,
  SnapshotError,
  EngineError,
  AuthMockError,
} as const;
