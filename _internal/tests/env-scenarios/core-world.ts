import {
  CoreEnv,
  type CoreEnvOptions,
  ERROR_TTO_COR,
} from "@colibri/test-tooling/env/core";
import type { NativeWorldBackend } from "colibri-internal/tests/env-scenarios/native-world.ts";

/**
 * Actual qualified Core storage with the configured bounded facade or owned RPC.
 * Simulation and event indexes require explicitly supplied RPC options.
 * Its declared native extension verifies restored query state and holds time.
 */
export class CoreFacadeWorldBackend implements NativeWorldBackend {
  readonly networkPassphrase: string;
  private readonly options: CoreEnvOptions;

  private constructor(readonly core: CoreEnv, options: CoreEnvOptions) {
    this.networkPassphrase = core.networkPassphrase;
    this.options = structuredClone(options);
  }

  static async create(
    options: CoreEnvOptions,
  ): Promise<CoreFacadeWorldBackend> {
    if (
      options.manifest.testRuntime !== "colibri-standalone-v1" &&
      options.manifest.testRuntime !== "colibri-overlay-v1"
    ) {
      throw new Error(
        "Core world lifecycle requires the qualified native clock extension",
      );
    }
    const copy = structuredClone(options);
    return new CoreFacadeWorldBackend(await CoreEnv.create(copy), copy);
  }

  async forward(body: Uint8Array, signal?: AbortSignal) {
    // Cancel only before dispatch. Once a mutation starts its result must remain
    // observed by the lifecycle queue even if the HTTP client disconnects.
    signal?.throwIfAborted();
    let id: string | number | null = null;
    let response;
    try {
      const input = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(body),
      );
      if (
        input?.jsonrpc !== "2.0" || typeof input.method !== "string" ||
        !["string", "number"].includes(typeof input.id)
      ) {
        throw new Error("Expected one JSON-RPC request with a method and id");
      }
      id = input.id;
      response = {
        result: await this.core.request(input.method, input.params ?? {}),
      };
    } catch (error) {
      response = {
        error: error instanceof ERROR_TTO_COR.RPC_FAILURE ? error.rpc : {
          code: error instanceof ERROR_TTO_COR.UNSUPPORTED_CAPABILITY
            ? -32601
            : -32602,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
    return {
      status: 200,
      body: new TextEncoder().encode(
        JSON.stringify({ jsonrpc: "2.0", id, ...response }),
      ),
    };
  }

  async capture(): Promise<Uint8Array> {
    return new TextEncoder().encode(
      JSON.stringify(await this.core.captureState()),
    );
  }

  async fork(bytes: Uint8Array): Promise<CoreFacadeWorldBackend> {
    const state = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    const core = await CoreEnv.fromState(state, this.options);
    return new CoreFacadeWorldBackend(core, this.options);
  }

  dispose(): Promise<void> {
    return this.core.dispose();
  }
}
