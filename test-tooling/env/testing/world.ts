import type { Call, Controls, Receipt } from "@/env/contracts/types.ts";
import type { HostConfig } from "@/env/world/types.ts";
import type { OperationWorld } from "@/env/world/request.ts";

/** Invocation tied to the active raw-world scope token. @internal */
export type ScopedInvoke = (call: Call, controls?: Controls) => Receipt;

/** Raw lifecycle stays in the world; test adapters select explicit policies. @internal */
export interface TestingWorld extends OperationWorld {
  check(): void;
  config(): HostConfig;
  withScope<T>(
    callback: (invoke: ScopedInvoke) => T | Promise<T>,
    rollbackOnError?: boolean,
  ): Promise<T>;
}
