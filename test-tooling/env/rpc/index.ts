/**
 * Portable real-host RPC test model. Explicit native mixed-ledger profiles own
 * selection, settlement and metadata; legacy closure and ingestion remain modeled.
 * Rust applies the supported Soroban subset
 * and a separate Classic account-creation/sponsorship subset. Consensus is absent.
 *
 * @module @colibri/test-tooling/env/rpc
 */
import type { Env } from "@/env/env.ts";
import {
  RpcModel as Model,
  type RpcSnapshots as ModelSnapshots,
} from "@/env/rpc/model.ts";

/** Host-backed transaction/RPC model preserving the complete public Env identity. */
export const RpcModel: typeof Model<RpcEnv> = Model<RpcEnv>;
/** The instance type of the public Env-specialized model constructor. */
export type RpcModel = Model<RpcEnv>;
/** The complete host environment owned by one model. */
export type RpcEnv = Env;
/** Full RPC/Env snapshot persistence and independent fork operations. */
export type RpcSnapshots = ModelSnapshots<RpcEnv>;
export type { RpcTesting } from "@/env/rpc/model.ts";
export { createRpcHandler, type RpcDispatcher } from "@/env/rpc/http.ts";
export { eventCursor, transactionCursor } from "@/env/rpc/query.ts";
export * from "@/env/rpc/types.ts";
/** Stable typed model error family. */
export * as ERROR_TTO_RPC from "@/env/rpc/error.ts";
