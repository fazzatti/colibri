import type { xdr } from "stellar-sdk";

/** Stable failures from the optional local Stellar Core provider. */
export enum Code {
  INVALID_CONFIGURATION = "TTO_COR_001",
  EXECUTABLE_MISMATCH = "TTO_COR_002",
  PROCESS_FAILURE = "TTO_COR_003",
  DISPOSED = "TTO_COR_004",
  UNSUPPORTED_CAPABILITY = "TTO_COR_005",
  INVALID_CHECKPOINT = "TTO_COR_006",
  INVALID_METADATA = "TTO_COR_007",
  ADMIN_FAILURE = "TTO_COR_008",
  RPC_FAILURE = "TTO_COR_009",
  UNCAPTURED_FIXTURE_KEYS = "TTO_COR_010",
}

/** Common metadata for a local Core provider failure. */
export abstract class CoreProviderError extends Error {
  /** Stable error code. */
  readonly code: Code;
  /** Library-owned error domain. */
  readonly domain = "tools";
  /** Public source of this failure. */
  readonly source = "@colibri/test-tooling/env/core";
  /** Error details safe for diagnostics; no node secrets. */
  readonly details: string;
  /** Structured cause and additional context. */
  readonly meta: { cause: unknown; data: Record<string, unknown> };

  /** Construct one concrete provider failure. */
  constructor(args: {
    code: Code;
    details: string;
    cause?: unknown;
    data?: Record<string, unknown>;
  }) {
    super(args.details, { cause: args.cause });
    this.name = `CoreProviderError ${args.code}`;
    this.code = args.code;
    this.details = args.details;
    this.meta = { cause: args.cause, data: args.data ?? {} };
  }
}

/** A provider option or value is malformed. */
export class INVALID_CONFIGURATION extends CoreProviderError {
  /** Create an invalid configuration failure. */
  constructor(details: string, cause?: unknown) {
    super({ code: Code.INVALID_CONFIGURATION, details, cause });
  }
}
/** The bytes, runtime target, version or protocol do not match the manifest. */
export class EXECUTABLE_MISMATCH extends CoreProviderError {
  /** Create an executable verification failure. */
  constructor(details: string, cause?: unknown) {
    super({ code: Code.EXECUTABLE_MISMATCH, details, cause });
  }
}
/** A Core subprocess failed, exited early or exceeded its deadline. */
export class PROCESS_FAILURE extends CoreProviderError {
  /** Create a subprocess failure. */
  constructor(details: string, cause?: unknown) {
    super({ code: Code.PROCESS_FAILURE, details, cause });
  }
}
/** A closed world was used. */
export class DISPOSED extends CoreProviderError {
  /** Create a closed-world failure. */
  constructor() {
    super({ code: Code.DISPOSED, details: "The Core world is disposed." });
  }
}
/** An operation needs a capability this bounded provider does not have. */
export class UNSUPPORTED_CAPABILITY extends CoreProviderError {
  /** Create a capability failure. */
  constructor(details: string) {
    super({ code: Code.UNSUPPORTED_CAPABILITY, details });
  }
}
/** Saved ledger state is malformed, incompatible, unavailable to queries or diverges during replay. */
export class INVALID_CHECKPOINT extends CoreProviderError {
  /** Create a checkpoint failure. */
  constructor(details: string, cause?: unknown) {
    super({ code: Code.INVALID_CHECKPOINT, details, cause });
  }
}
/** Core's XDR metadata stream is malformed or uses an unsupported schema. */
export class INVALID_METADATA extends CoreProviderError {
  /** Create a metadata failure. */
  constructor(details: string, cause?: unknown) {
    super({ code: Code.INVALID_METADATA, details, cause });
  }
}
/** The local administrative API rejected an operation. */
export class ADMIN_FAILURE extends CoreProviderError {
  /** Create an administrative API failure. */
  constructor(details: string, cause?: unknown) {
    super({ code: Code.ADMIN_FAILURE, details, cause });
  }
}

/** Exact structured error returned by the owned upstream JSON-RPC service. */
export interface RpcFailureResponse {
  /** Upstream JSON-RPC numeric code, distinct from the provider's stable code. */
  code: number;
  /** Upstream error message. */
  message: string;
  /** Optional upstream diagnostic data. */
  data?: unknown;
}

/** A well-formed upstream RPC error, preserved through the SDK transport. */
export class RPC_FAILURE extends CoreProviderError {
  /** Detached upstream error code, message and data. */
  readonly rpc: RpcFailureResponse;
  /** Create a typed provider failure without rewriting the upstream error. */
  constructor(response: RpcFailureResponse) {
    super({ code: Code.RPC_FAILURE, details: response.message });
    this.rpc = structuredClone(response);
  }
}

/** Actual host execution discovered keys absent from the captured fixture read set. */
export class UncapturedFixtureKeys extends CoreProviderError {
  /** Exact missing ledger keys used by the bounded fixture capture retry. */
  readonly keys: xdr.LedgerKey[];

  /** Retain the exact missing keys for the bounded fixture capture retry. */
  constructor(keys: xdr.LedgerKey[]) {
    super({
      code: Code.UNCAPTURED_FIXTURE_KEYS,
      details: "host accessed an uncaptured key; import refused",
      data: { keyCount: keys.length },
    });
    this.keys = keys;
  }
}

/** Concrete stable error registry for the Core provider. */
export const ERROR_TTO_COR = {
  [Code.INVALID_CONFIGURATION]: INVALID_CONFIGURATION,
  [Code.EXECUTABLE_MISMATCH]: EXECUTABLE_MISMATCH,
  [Code.PROCESS_FAILURE]: PROCESS_FAILURE,
  [Code.DISPOSED]: DISPOSED,
  [Code.UNSUPPORTED_CAPABILITY]: UNSUPPORTED_CAPABILITY,
  [Code.INVALID_CHECKPOINT]: INVALID_CHECKPOINT,
  [Code.INVALID_METADATA]: INVALID_METADATA,
  [Code.ADMIN_FAILURE]: ADMIN_FAILURE,
  [Code.RPC_FAILURE]: RPC_FAILURE,
  [Code.UNCAPTURED_FIXTURE_KEYS]: UncapturedFixtureKeys,
} as const;
