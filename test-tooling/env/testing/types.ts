import type { Keypair, SorobanAuthorizationEntry } from "@/env/native-types.ts";
import type { Call, Contracts, ExpectedAuth } from "@/env/contracts/types.ts";
import type {
  LoadConfigurationOptions,
  NetworkConfigurationView,
  NetworkPatch,
} from "@/env/network/types.ts";
import type {
  MaintenanceReceipt,
  SweepExpiredOptions,
} from "@/env/storage/types.ts";

/** Only the scoped contract operation can enter an active override. */
export interface InvocationScope {
  /** Scoped contract API. */ contracts: Pick<Contracts, "invoke">;
}
/** Exact invocation tree authorized for one explicitly impersonated fixture account. */
export interface ImpersonatedInvocation {
  /** Contract, method and native arguments; no source or signature is inferred. */ readonly invocation:
    Pick<Call, "contract" | "method" | "args">;
  /** Ordered child invocations authorized by the same account. */ readonly children?:
    readonly ImpersonatedInvocation[];
}
/** A direct-host authorization mock for one public account, without signing credentials. */
export interface ImpersonateAccountOptions {
  /** One canonical G-address; registration is not required and does not grant a signer. */ readonly address:
    string;
  /** Complete exact expected trees; unmatched or unused mocks fail. */ readonly expected:
    readonly ImpersonatedInvocation[];
}
/** Temporary resource limits. */
export interface BudgetLimits {
  /** CPU instruction budget. */
  cpuInstructions?: number;
  /** Memory byte budget. */
  memoryBytes?: number;
}
/** Test controls are named explicitly to distinguish fixtures from protocol execution. */
export interface Testing {
  /** Change host ledger context. */ ledger: {
    /** Set exact host values before RPC binding; bound worlds must use model close or whole-world restore. */ set(
      value: { sequence?: number; timestamp?: bigint },
    ): Promise<void>;
  };
  /** Synthetic network inputs for host resource accounting. */ network: {
    /** Configure synthetic prices and TTL bounds. */ configure(
      patch: NetworkPatch,
    ): Promise<void>;
    /** Read the detached normalized configuration, exact cost inputs and provenance. */
    getConfiguration(): Promise<NetworkConfigurationView>;
    /** Atomically load exact supported-protocol captured configuration XDR through Rust. */
    loadConfiguration(
      options: LoadConfigurationOptions,
    ): Promise<NetworkConfigurationView>;
  };
  /** Explicit deterministic storage maintenance, separate from Core bucket scheduling. */ storage:
    {
      /** Archive expired persistent entries and permanently discard temporary entries. Default bound 100. */
      sweepExpired(options?: SweepExpiredOptions): Promise<MaintenanceReceipt>;
    };
  /** Scoped execution budgets; canonical declaration ceilings and native cost coefficients remain selected. */ budget:
    {
      /** Restore the prior override even if the callback fails. An empty request preserves native defaults. Successful writes remain committed; overrides are not strict-parity evidence. */
      withLimits<T>(
        limits: BudgetLimits,
        fn: (scope: InvocationScope) => T | Promise<T>,
      ): Promise<T>;
    };
  /** Real signing and narrow explicit auth fixtures. */ auth: {
    /** Sign a recorded entry using this world's network ID. */
    sign(
      entry: SorobanAuthorizationEntry,
      signer: Keypair,
      validUntil: number,
    ): Promise<SorobanAuthorizationEntry>;
    /** Permit one exact tree; roll back the invocation if callback or matching fails. */
    withRecordedMock<T>(
      options: { expected: ExpectedAuth[]; match: "exact" },
      fn: (scope: InvocationScope) => T | Promise<T>,
    ): Promise<T>;
    /** Permit one exact direct-host invocation as a public account; no RPC/envelope bypass. */
    withImpersonatedAccount<T>(
      options: ImpersonateAccountOptions,
      fn: (scope: InvocationScope) => T | Promise<T>,
    ): Promise<T>;
  };
}
