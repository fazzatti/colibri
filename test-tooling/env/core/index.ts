/**
 * Optional Node/Deno Stellar Core subprocess provider. Executable installation
 * and qualification are explicit; no current binary is bundled or downloaded.
 * @module
 */
export { CoreEnv } from "@/env/core/env.ts";
export { CoreFixtureEnv } from "@/env/core/fixture-env.ts";
export type { CoreFixtureRestoreOptions } from "@/env/core/fixture-env.ts";
export { createCoreFixtureSnapshot } from "@/env/core/fixture-state.ts";
export {
  produceCoreAccountFixture,
  produceCoreFixture,
  produceCoreStorageFixture,
} from "@/env/core/fixture-producer.ts";
export type {
  CoreAccountFixtureOptions,
  CoreFixtureCall,
  CoreFixtureExecution,
  CoreFixtureProducerOptions,
  CoreFixtureResult,
  CoreStorageFixtureOptions,
  CoreStorageFixtureResult,
} from "@/env/core/fixture-producer.ts";
export type {
  CoreFixtureClosedLedger,
  CoreFixtureHead,
  CoreFixtureLedger,
  CoreFixtureSnapshot,
  CoreFixtureSnapshotInput,
} from "@/env/core/fixture-types.ts";
export { cacheCoreExecutable } from "@/env/core/runtime.ts";
export { CORE_CAPABILITIES } from "@/env/core/types.ts";
export type {
  CoreAccountEntry,
  CoreAccountId,
  CoreCapabilities,
  CoreCheckpoint,
  CoreEnvOptions,
  CoreExecutableManifest,
  CoreFeeBumpTransaction,
  CoreHostFunction,
  CoreInfo,
  CoreKeypair,
  CoreLedger,
  CoreLedgerEntries,
  CoreLedgerEntry,
  CoreLedgerKey,
  CoreNativeLibrary,
  CoreOperation,
  CoreReplayStep,
  CoreRpcManifest,
  CoreRpcOptions,
  CoreRpcServer,
  CoreScAddress,
  CoreSignedTransaction,
  CoreSorobanAuthorizationEntry,
  CoreSorobanAuthorizedInvocation,
  CoreStateFile,
  CoreStateSnapshot,
  CoreStorageEntries,
  CoreStorageEntry,
  CoreTransaction,
  CoreUpgrade,
} from "@/env/core/types.ts";
/** Stable Core provider failure constructors and error registry. */
export * as ERROR_TTO_COR from "@/env/core/error.ts";
