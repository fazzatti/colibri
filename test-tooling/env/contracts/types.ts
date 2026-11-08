import type {
  ContractEvent,
  DiagnosticEvent,
  ScVal,
  SorobanAuthorizationEntry,
  SorobanTransactionData,
} from "@/env/native-types.ts";
import type { Packet } from "@/env/engine/packet.ts";
import type {
  NoFeeSettlement,
  SimulationFeeQuote,
  StorageEffect,
} from "@/env/storage/types.ts";

/** A direct host contract invocation. This is not a Stellar transaction envelope. */
export interface Call {
  /** Contract C-address. */ contract: string;
  /** Exported contract function name. */ method: string;
  /** Typed XDR arguments. */ args?: ScVal[];
  /** Classic G-address used as source-account authorization. */ source?:
    string;
  /** Real authorization entries to verify; absent entries never globally bypass auth. */ auth?:
    SorobanAuthorizationEntry[];
}
/** Exact authorization tree permitted by one explicit recorded mock. */
export interface ExpectedAuth {
  /** Address expected to require authorization. */ address: string;
  /** Root authorized invocation. */ invocation: Call;
  /** Ordered authorized sub-invocations. */ children?: ExpectedAuth[];
}
/** Installed WASM deployment options. */
export interface DeployOptions {
  /** SHA-256 returned by contracts.install. */ code: Uint8Array;
  /** Source G-address; defaults to the world's deterministic source. */ source?:
    string;
  /** Exactly32 deterministic salt bytes; otherwise uses a success-only counter. */ salt?:
    Uint8Array;
  /** Arguments for the actual WASM constructor. */ constructorArgs?: ScVal[];
}
/** Result and diagnostics produced by the real host or simulation crate. */
export interface Receipt {
  /** SDK-decoded return value. */ value: unknown;
  /** Exact return value XDR. */ valueXdr: ScVal;
  /** Enforced or recorded authorization entries. */ auth:
    SorobanAuthorizationEntry[];
  /** Contract events from this invocation. */ events: ContractEvent[];
  /** Host diagnostics, including failed calls. */ diagnostics:
    DiagnosticEvent[];
  /** Metered CPU instructions under the selected configured table. */ instructions:
    number;
  /** Metered memory bytes. */ memory: number;
  /** Original detached binary host response. */ packet: Packet;
  /** Simulation resource fee quote; direct host calls never settle account fees. */ resourceFee?:
    bigint;
  /** Simulation-generated Soroban transaction data. */ transactionData?:
    SorobanTransactionData;
  /** Actual or predicted storage effects, separate from contract events. */ effects:
    readonly StorageEffect[];
  /** Pinned rent calculation for actual or predicted storage effects. */ rentFee:
    bigint;
  /** Exact normalized network configuration used by the host. */ configurationFingerprint:
    string;
  /** Direct host calls never have an implicit transaction payer. */ settlement:
    NoFeeSettlement;
  /** Raw simulation helper quote and any measured named correction, when provided. */ quote?:
    SimulationFeeQuote;
}
/** Explicit invocation controls used by adapters and scoped fixtures. */
export interface Controls {
  /** Protocol-supported upgraded authorization format. */ useUpgradedAuth?:
    boolean;
  /** Exact expected auth tree for a recorded mock. */ expected?:
    ExpectedAuth[];
  /** Enforce by default; recording must be explicit. */ authMode?:
    | "record"
    | "record_allow_nonroot"
    | "enforce";
}
/** Execution settings for an XDR host function. */
export interface ExecuteOptions {
  /** Source G-address. */ source?: string;
  /** Verified authorization entries. */ auth?: SorobanAuthorizationEntry[];
  /** Use actual soroban-simulation without committing. */ simulate?: boolean;
  /** Whether a successful direct invocation is committed. Default true. */ commit?:
    boolean;
  /** Explicit test controls. */ controls?: Controls;
}
/** Actual guest-WASM operations on this world. */
export interface Contracts {
  /** Validate and install contract WASM, returning its SHA-256. */ install(
    wasm: Uint8Array,
  ): Promise<Uint8Array>;
  /** Deploy installed code and run its constructor. */ deploy(
    options: DeployOptions,
  ): Promise<{ address: string }>;
  /** Execute with real authorization and atomic host storage. */ invoke(
    call: Call,
  ): Promise<Receipt>;
  /** Record authorization/resources using the real simulation crate; never commits. */ simulate(
    call: Call,
  ): Promise<Receipt>;
}
