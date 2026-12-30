/** Stable errors exposed by the in-memory Stellar test environment. */
export enum Code {
  INVALID_CONFIGURATION = "TTO_ENV_001",
  HOST_ERROR = "TTO_ENV_002",
  RPC_ERROR = "TTO_ENV_003",
  ENV_CLOSED = "TTO_ENV_004",
  SERVER_ERROR = "TTO_ENV_005",
}

/** A local test environment failure, including its stable Colibri code. */
export abstract class EnvironmentError extends Error {
  /** Distinguishes local failures from a Stellar transaction result. */
  readonly code: Code;

  /** Preserves the underlying error for diagnostics. */
  protected constructor({ code, message, cause }: {
    code: Code;
    message: string;
    cause?: unknown;
  }) {
    super(message, { cause });
    this.code = code;
    this.name = new.target.name;
  }
}

/** Invalid numeric input, port, or conflicting configuration. */
export class INVALID_CONFIGURATION extends EnvironmentError {
  /** Describe which setting must change.
   * @param message - The rejected setting and its required range.
   */
  constructor(message: string) {
    super({ code: Code.INVALID_CONFIGURATION, message });
  }
}

/** The Rust host rejected a fixture, envelope, or ledger operation. */
export class HOST_ERROR extends EnvironmentError {
  /** Preserve a Rust host diagnostic.
   * @param message - The original host diagnostic.
   */
  constructor(message: string) {
    super({ code: Code.HOST_ERROR, message });
  }
}

/** JSON-RPC error returned by the local dispatcher. */
export class RPC_ERROR extends EnvironmentError {
  /** Numeric JSON-RPC error code from the response. */
  readonly rpcCode: number;
  /** Preserve a JSON-RPC failure.
   * @param rpcCode - Server code.
   * @param message - Server diagnostic.
   */
  constructor(rpcCode: number, message: string) {
    super({ code: Code.RPC_ERROR, message });
    this.rpcCode = rpcCode;
  }
}

/** An operation addressed a disposed ledger. */
export class ENV_CLOSED extends EnvironmentError {
  /** Create an error for use after disposal. */
  constructor() {
    super({
      code: Code.ENV_CLOSED,
      message: "The in-memory Stellar environment is closed.",
    });
  }
}

/** The local loopback listener could not start. */
export class SERVER_ERROR extends EnvironmentError {
  /** Wrap a listener startup error.
   * @param cause - The socket error returned by the runtime.
   */
  constructor(cause: unknown) {
    super({
      code: Code.SERVER_ERROR,
      message: "Could not start the local Stellar RPC server.",
      cause,
    });
  }
}
