/** Stable RPC model errors. JSON-RPC error numbers remain a separate wire field. */
export enum Code {
  INVALID_REQUEST = "TTO_RPC_001",
  INVALID_PARAMS = "TTO_RPC_002",
  METHOD_NOT_FOUND = "TTO_RPC_003",
  UNSUPPORTED_CAPABILITY = "TTO_RPC_004",
  DISPOSED = "TTO_RPC_005",
  BUSY = "TTO_RPC_006",
  INVALID_CONFIGURATION = "TTO_RPC_007",
  INVALID_SNAPSHOT = "TTO_RPC_008",
  TRANSPORT_FAILURE = "TTO_RPC_009",
  INJECTED_FAILURE = "TTO_RPC_010",
  INTERNAL_FAILURE = "TTO_RPC_011",
  STATE_CONFLICT = "TTO_RPC_012",
  HTTP_FAILURE = "TTO_RPC_013",
  INGESTION_BACKLOG_LIMIT = "TTO_RPC_014",
}

/** Base for model-owned failures, distinct from errors returned by the host. */
export abstract class RpcModelError extends Error {
  /** Stable package error source. */
  readonly source = "@colibri/test-tooling/env/rpc";
  /** Error domain. */
  readonly domain = "tools";
  /** Stable Colibri code. */
  readonly code: Code;
  /** Error number returned by JSON-RPC dispatch. */
  readonly rpcCode: number;
  /** Diagnostic detail. */
  readonly details: string;
  /** Original cause, when present. */
  readonly meta: { cause: unknown };
  /** Preserve the diagnostic cause and wire error number. */
  constructor(code: Code, rpcCode: number, message: string, cause?: unknown) {
    super(message, { cause });
    this.name = new.target.name;
    this.code = code;
    this.rpcCode = rpcCode;
    this.details = message;
    this.meta = { cause };
  }
}

/** Malformed JSON-RPC envelope. */
export class INVALID_REQUEST extends RpcModelError {
  /** Describe the malformed request. */
  constructor(message: string, cause?: unknown) {
    super(Code.INVALID_REQUEST, -32600, message, cause);
  }
}
/** Invalid method parameters. */
export class INVALID_PARAMS extends RpcModelError {
  /** Describe the invalid field. */
  constructor(message: string, cause?: unknown) {
    super(Code.INVALID_PARAMS, -32602, message, cause);
  }
}
/** Unknown RPC method. */
export class METHOD_NOT_FOUND extends RpcModelError {
  /** Name the unsupported method. */
  constructor(method: string) {
    super(Code.METHOD_NOT_FOUND, -32601, `Unknown RPC method ${method}`);
  }
}
/** Requested semantics require a different provider. */
export class UNSUPPORTED_CAPABILITY extends RpcModelError {
  /** Explain the missing semantic capability. */
  constructor(message: string) {
    super(Code.UNSUPPORTED_CAPABILITY, -32004, message);
  }
}
/** Work attempted after disposal began. */
export class DISPOSED extends RpcModelError {
  /** Identify the disposed model. */
  constructor() {
    super(Code.DISPOSED, -32005, "The RPC model is disposed");
  }
}
/** Synchronous control attempted while an asynchronous operation is queued. */
export class BUSY extends RpcModelError {
  /** Explain how to serialize controls. */
  constructor() {
    super(Code.BUSY, -32006, "Await RPC work before changing model controls");
  }
}
/** Unsupported or malformed model/listener options. */
export class INVALID_CONFIGURATION extends RpcModelError {
  /** Describe the invalid option. */
  constructor(message: string) {
    super(Code.INVALID_CONFIGURATION, -32602, message);
  }
}
/** Incompatible, corrupt, or inconsistent persisted model state. */
export class INVALID_SNAPSHOT extends RpcModelError {
  /** Describe the failed snapshot invariant. */
  constructor(message: string, cause?: unknown) {
    super(Code.INVALID_SNAPSHOT, -32602, message, cause);
  }
}
/** Intentionally injected connection loss. */
export class TRANSPORT_FAILURE extends RpcModelError {
  /** Describe whether acceptance preceded the loss. */
  constructor(message: string) {
    super(Code.TRANSPORT_FAILURE, -32000, message);
  }
}
/** Intentionally injected JSON-RPC failure. */
export class INJECTED_FAILURE extends RpcModelError {
  /** Create a reproducible RPC error. */
  constructor() {
    super(Code.INJECTED_FAILURE, -32000, "Injected RPC fault");
  }
}
/** Unexpected implementation or host-boundary error. */
export class INTERNAL_FAILURE extends RpcModelError {
  /** Preserve the original failure for diagnosis. */
  constructor(cause: unknown) {
    super(Code.INTERNAL_FAILURE, -32603, "RPC model operation failed", cause);
  }
}
/** Direct Env mutation invalidated model ledger continuity. */
export class STATE_CONFLICT extends RpcModelError {
  /** Explain the violated continuity invariant. */
  constructor(message: string) {
    super(Code.STATE_CONFLICT, -32007, message);
  }
}
/** Local HTTP listener startup, request, or cleanup failure. */
export class HTTP_FAILURE extends RpcModelError {
  /** Preserve the local runtime error. */
  constructor(message: string, cause?: unknown) {
    super(Code.HTTP_FAILURE, -32000, message, cause);
  }
}

/** Paused ingestion has reached its configured finite history limit. */
export class INGESTION_BACKLOG_LIMIT extends RpcModelError {
  /** Explain how to release backlog capacity without dropping history. */
  constructor(limit: number) {
    super(
      Code.INGESTION_BACKLOG_LIMIT,
      -32008,
      `Paused ingestion reached ${limit} ledgers; resume ingestion before closing another ledger`,
    );
  }
}

/** Concrete error registry, keyed by stable Colibri code. */
export const ERROR_TTO_RPC = {
  [Code.INVALID_REQUEST]: INVALID_REQUEST,
  [Code.INVALID_PARAMS]: INVALID_PARAMS,
  [Code.METHOD_NOT_FOUND]: METHOD_NOT_FOUND,
  [Code.UNSUPPORTED_CAPABILITY]: UNSUPPORTED_CAPABILITY,
  [Code.DISPOSED]: DISPOSED,
  [Code.BUSY]: BUSY,
  [Code.INVALID_CONFIGURATION]: INVALID_CONFIGURATION,
  [Code.INVALID_SNAPSHOT]: INVALID_SNAPSHOT,
  [Code.TRANSPORT_FAILURE]: TRANSPORT_FAILURE,
  [Code.INJECTED_FAILURE]: INJECTED_FAILURE,
  [Code.INTERNAL_FAILURE]: INTERNAL_FAILURE,
  [Code.STATE_CONFLICT]: STATE_CONFLICT,
  [Code.HTTP_FAILURE]: HTTP_FAILURE,
  [Code.INGESTION_BACKLOG_LIMIT]: INGESTION_BACKLOG_LIMIT,
};
