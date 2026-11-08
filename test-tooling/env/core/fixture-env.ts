import { Buffer } from "node:buffer";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Keypair, rpc, xdr } from "stellar-sdk";
import * as ERROR from "@/env/core/error.ts";
import type { CoreEnvOptions, CoreRpcServer } from "@/env/core/types.ts";
import type {
  CoreFixtureLedger,
  CoreFixtureSnapshot,
} from "@/env/core/fixture-types.ts";
import {
  fixtureConfiguration,
  fixtureHead,
  fixtureLatest,
  validateFixtureState,
} from "@/env/core/fixture-state.ts";
import { captureStateFiles, writeStateFiles } from "@/env/core/state.ts";
import {
  command,
  CoreProcess,
  loopbackPorts,
  stageExecutable,
} from "@/env/core/runtime.ts";
import { CoreRpcService, readRpcExecutable } from "@/env/core/rpc-service.ts";
import type { OverlayLedger } from "@/env/core/overlay.ts";
import {
  canonical,
  digest,
  timestamp,
  uint32,
  validateManifest,
  validateRpcManifest,
} from "@/env/core/validation.ts";

type JsonObject = Record<string, unknown>;

/** Explicit offline binaries and lifecycle settings for a fixture restore. */
export type CoreFixtureRestoreOptions = Omit<
  CoreEnvOptions,
  | "protocolVersion"
  | "networkPassphrase"
  | "firstCloseTime"
  | "testingHighLimits"
>;

/**
 * Restore an explicit synthetic fixture revision with actual Core and RPC.
 * No transaction, clock advance, host execution or history rewrite occurs on
 * import. Subsequent signed transactions execute in Core at explicit close().
 * Requires a qualified paired overlay runtime; never downloads executables.
 */
export class CoreFixtureEnv {
  /** Separate provider identity; this is not ordinary canonical history. */
  readonly kind = "core-fixture-process" as const;
  /** Immutable fixture lineage identity, stable across capture and later closes. */
  readonly revision: string;
  /** Exact isolated network captured by the original world. */
  readonly networkPassphrase: string;
  /** Owned scratch directory; removed after awaited disposal by default. */
  readonly directory: string;
  /** Actual SDK client using this instance's serialized revision-aware transport. */
  readonly server: CoreRpcServer;
  #state: CoreFixtureSnapshot;
  #options: CoreEnvOptions;
  #binary: string;
  #environment: Record<string, string>;
  #rpc: CoreRpcService;
  #process?: CoreProcess;
  #port = 0;
  #peer = 0;
  #tail: Promise<unknown> = Promise.resolve();
  #disposal?: Promise<void>;
  #accepting = true;
  #uncertain = false;
  #pending = new Set<string>();

  private constructor(
    state: CoreFixtureSnapshot,
    options: CoreEnvOptions,
    staged: Awaited<ReturnType<typeof stageExecutable>>,
  ) {
    this.#state = state;
    this.#options = options;
    this.directory = staged.directory;
    this.#binary = staged.binary;
    this.#environment = staged.environment;
    this.networkPassphrase = options.networkPassphrase!;
    this.revision = digest(
      canonical({
        previous: state.previous.checksum,
        header: state.checkpointHeaderXdr,
      }),
    );
    this.#rpc = new CoreRpcService(
      this.directory,
      this.#binary,
      options,
      staged.environment,
      (port, method, params) => this.#api(port, method, params),
    );
    this.server = new rpc.Server("http://colibri-core-fixture.invalid", {
      allowHttp: true,
    });
    const parsedLatest = this.server.getLatestLedger.bind(this.server);
    this.server.getLatestLedger = () => {
      if (this.latest().kind === "fixture-checkpoint") {
        return Promise.reject(
          new ERROR.UNSUPPORTED_CAPABILITY(
            "SDK getLatestLedger requires actual close metadata; use latest() or request('getLatestLedger') at a synthetic fixture checkpoint.",
          ),
        );
      }
      return parsedLatest();
    };
    this.server.httpClient.defaults.adapter = async (config) => {
      const request = typeof config.data === "string"
        ? JSON.parse(config.data)
        : config.data;
      let body: JsonObject;
      try {
        body = {
          jsonrpc: "2.0",
          id: request.id,
          result: await this.request(request.method, request.params ?? {}),
        };
      } catch (error) {
        body = {
          jsonrpc: "2.0",
          id: request.id,
          error: error instanceof ERROR.RPC_FAILURE ? error.rpc : {
            code: error instanceof ERROR.UNSUPPORTED_CAPABILITY
              ? -32601
              : -32602,
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
      return { data: body, status: 200, statusText: "OK", headers: {}, config };
    };
  }

  /** Validate all files/ancestry/pins, restore privately, verify Core/RPC identity, then expose. */
  static async fromState(
    value: unknown,
    options: CoreFixtureRestoreOptions,
  ): Promise<CoreFixtureEnv> {
    const state = validateFixtureState(value);
    const checkpoint = fixtureConfiguration(state),
      latest = fixtureLatest(state);
    if (
      canonical(validateManifest(options.manifest)) !==
        canonical(checkpoint.manifest) ||
      !options.rpc ||
      canonical(validateRpcManifest(options.rpc.manifest)) !==
        canonical(checkpoint.rpcManifest)
    ) {
      throw new ERROR.INVALID_CHECKPOINT(
        "Fixture restore requires the exact captured Core and RPC manifests.",
      );
    }
    const startupTimeoutMs = uint32(
      options.startupTimeoutMs ?? 10000,
      "startupTimeoutMs",
    );
    const requestTimeoutMs = uint32(
      options.requestTimeoutMs ?? 5000,
      "requestTimeoutMs",
    );
    if (startupTimeoutMs > 0x7fffffff || requestTimeoutMs > 0x7fffffff) {
      throw new ERROR.INVALID_CONFIGURATION(
        "Fixture deadlines must fit positive signed 32-bit milliseconds.",
      );
    }
    const normalized: CoreEnvOptions = {
      ...options,
      startupTimeoutMs,
      requestTimeoutMs,
      protocolVersion: latest.protocolVersion,
      networkPassphrase: checkpoint.networkPassphrase,
      firstCloseTime: BigInt(checkpoint.firstCloseTime),
      testingHighLimits: checkpoint.testingHighLimits,
    };
    const rpc = (await readRpcExecutable(normalized))!;
    const staged = await stageExecutable(normalized);
    const env = new CoreFixtureEnv(state, normalized, staged);
    try {
      const version = await command(
        staged.binary,
        ["version"],
        staged.directory,
        startupTimeoutMs,
        staged.environment,
      );
      const maximum = /^ledger protocol version:\s*([0-9]+)\s*$/m.exec(
        version.stdout,
      );
      if (
        version.stdout.trim().split(/\r?\n/)[0] !== options.manifest.version ||
        !maximum || options.manifest.protocols.some((p) =>
          p > Number(maximum[1])
        )
      ) {
        throw new ERROR.EXECUTABLE_MISMATCH(
          "Core version or maximum protocol differs from its manifest.",
        );
      }
      await env.#rpc.stage(rpc.bytes);
      await writeStateFiles(env.directory, state.files);
      await env.#start();
      return env;
    } catch (cause) {
      try {
        await env.dispose();
      } catch (cleanup) {
        throw new ERROR.PROCESS_FAILURE(
          "Fixture restore and disposal failed.",
          new AggregateError([cause, cleanup]),
        );
      }
      throw cause;
    }
  }

  #exclusive<T>(action: () => Promise<T>): Promise<T> {
    if (!this.#accepting) return Promise.reject(new ERROR.DISPOSED());
    const result = this.#tail.then(() => {
      if (this.#uncertain) {
        throw new ERROR.PROCESS_FAILURE(
          "Fixture state is uncertain; dispose and restore a saved snapshot.",
        );
      }
      return action();
    });
    this.#tail = result.catch(() => {});
    return result;
  }

  async #api(
    port: number,
    method: string,
    params: Record<string, string | number> = {},
  ): Promise<unknown> {
    try {
      const query = new URLSearchParams(
        Object.entries(params).map(([key, value]) => [key, String(value)]),
      );
      const response = await fetch(
        `http://127.0.0.1:${port}/${method}?${query}`,
        {
          signal: AbortSignal.timeout(this.#options.requestTimeoutMs!),
          redirect: "error",
        },
      );
      const text = await response.text();
      let value: unknown = text;
      try {
        value = JSON.parse(text);
      } catch { /* Core also returns plain text. */ }
      if (
        !response.ok ||
        (value && typeof value === "object" && "exception" in value)
      ) {
        throw new ERROR.ADMIN_FAILURE(
          `Core ${method} rejected the request: ${text}`,
        );
      }
      return value;
    } catch (cause) {
      if (cause instanceof ERROR.ADMIN_FAILURE) throw cause;
      throw new ERROR.ADMIN_FAILURE(`Core ${method} request failed.`, cause);
    }
  }

  async #info(): Promise<OverlayLedger> {
    const value = await this.#api(this.#port, "info") as {
      info?: { network?: string; ledger?: OverlayLedger };
    };
    const head = value.info?.ledger;
    if (
      value.info?.network !== this.networkPassphrase || !head ||
      !Number.isSafeInteger(head.num) ||
      !Number.isSafeInteger(head.closeTime) ||
      !Number.isSafeInteger(head.version) || typeof head.hash !== "string" ||
      !/^[a-f0-9]{64}$/.test(head.hash)
    ) {
      throw new ERROR.INVALID_METADATA(
        "Core returned an invalid fixture ledger/network.",
      );
    }
    return head;
  }

  async #start(): Promise<void> {
    [this.#port, this.#peer] = await loopbackPorts(2);
    const node = Keypair.fromRawEd25519Seed(
      Buffer.from(digest(this.networkPassphrase + "/node"), "hex"),
    );
    const config = [
      `TESTING_SOROBAN_HIGH_LIMIT_OVERRIDE=${
        this.#options.testingHighLimits ?? false
      }`,
      `NETWORK_PASSPHRASE=${JSON.stringify(this.networkPassphrase)}`,
      `NODE_SEED=${JSON.stringify(node.secret() + " self")}`,
      "NODE_IS_VALIDATOR=true",
      "RUN_STANDALONE=false",
      "MANUAL_CLOSE=true",
      "UNSAFE_QUORUM=true",
      "FAILURE_SAFETY=0",
      "PUBLIC_HTTP_PORT=false",
      "PREFERRED_PEERS_ONLY=false",
      `PEER_PORT=${this.#peer}`,
      `HTTP_PORT=${this.#port}`,
      `DATABASE=${
        JSON.stringify("sqlite3://" + join(this.directory, "core.db"))
      }`,
      `BUCKET_DIR_PATH=${JSON.stringify(join(this.directory, "buckets"))}`,
      `LOG_FILE_PATH=${JSON.stringify(join(this.directory, "core.log"))}`,
      "[QUORUM_SET]",
      "THRESHOLD_PERCENT=100",
      'VALIDATORS=["$self"]',
      this.#rpc.history.configuration(),
      "",
    ].join("\n");
    const path = join(this.directory, "core.cfg");
    await writeFile(path, config, { mode: 0o600 });
    this.#process = new CoreProcess(
      this.#binary,
      ["run", "--colibri-ledger-clock", "--conf", path, "--ll", "ERROR"],
      this.directory,
      this.#environment,
    );
    const end = performance.now() + this.#options.startupTimeoutMs!;
    let actual: OverlayLedger;
    for (;;) {
      const exited = this.#process.exited();
      if (exited) {
        throw new ERROR.PROCESS_FAILURE(
          `Fixture Core exited: ${exited.stderr}`,
          exited.error,
        );
      }
      try {
        actual = await this.#info();
        break;
      } catch (cause) {
        if (performance.now() >= end) {
          throw new ERROR.PROCESS_FAILURE(
            "Fixture Core readiness deadline exceeded.",
            cause,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    const expected = fixtureLatest(this.#state);
    if (
      actual.hash !== expected.id || actual.num !== expected.sequence ||
      String(actual.closeTime) !== expected.closeTime ||
      actual.version !== expected.protocolVersion
    ) {
      throw new ERROR.INVALID_CHECKPOINT(
        "Stored Core state differs from the explicit fixture head.",
      );
    }
    await this.#rpc.start(node.publicKey(), this.#peer, this.#port, actual);
  }

  /** Read the verified head; fixture checkpoints deliberately have no metadataXdr. */
  latest(): CoreFixtureLedger {
    if (!this.#accepting) throw new ERROR.DISPOSED();
    if (this.#uncertain) {
      throw new ERROR.PROCESS_FAILURE("Fixture state is uncertain.");
    }
    return fixtureLatest(this.#state);
  }

  /** Detached immutable parent snapshot, which can be restored as a separate world. */
  previousState(): CoreFixtureSnapshot["previous"] {
    return structuredClone(this.#state.previous);
  }

  async #requestUpstream(
    method: string,
    params: JsonObject,
  ): Promise<JsonObject> {
    let result: JsonObject;
    try {
      result = await this.#rpc.request(method, params) as JsonObject;
    } catch (cause) {
      if (
        method === "sendTransaction" && !(cause instanceof ERROR.RPC_FAILURE)
      ) this.#uncertain = true;
      throw cause;
    }
    if (
      method === "sendTransaction" &&
      ["PENDING", "DUPLICATE"].includes(String(result.status))
    ) {
      if (typeof result.hash !== "string") {
        this.#uncertain = true;
        throw new ERROR.INVALID_METADATA(
          "RPC accepted a transaction without its hash.",
        );
      }
      this.#pending.add(result.hash);
    }
    return result;
  }

  /**
   * Serialized actual upstream RPC with explicit revision boundaries. Historical
   * range calls require startLedger after the checkpoint; cursors and mixed
   * revision fee statistics are unsupported. No implicit close or signing.
   */
  request(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    const copied = structuredClone(params);
    return this.#exclusive(async () => {
      const checkpoint = fixtureHead(this.#state.checkpointHeaderXdr);
      if (method === "getFixtureRevision") {
        return {
          revision: this.revision,
          kind: "synthetic-fixture-checkpoint",
          checkpointHash: checkpoint.id,
          checkpointSequence: checkpoint.sequence,
          historyStartsAfter: checkpoint.sequence,
          parentChecksum: this.#state.previous.checksum,
          networkLedgerClose: false,
        };
      }
      if (
        ![
          "getHealth",
          "getNetwork",
          "getVersionInfo",
          "getLatestLedger",
          "getLedgerEntries",
          "simulateTransaction",
          "sendTransaction",
          "getTransaction",
          "getLedgers",
          "getTransactions",
          "getEvents",
        ].includes(method)
      ) {
        throw new ERROR.UNSUPPORTED_CAPABILITY(
          "Method is not supported by the explicit fixture facade.",
        );
      }
      if (["getLedgers", "getTransactions", "getEvents"].includes(method)) {
        const pagination = copied.pagination as
          | { cursor?: unknown }
          | undefined;
        if (
          !Number.isInteger(copied.startLedger) ||
          Number(copied.startLedger) <= checkpoint.sequence ||
          pagination?.cursor !== undefined || copied.cursor !== undefined
        ) {
          throw new ERROR.UNSUPPORTED_CAPABILITY(
            "Fixture history requires startLedger after the checkpoint and no cursor; restore previousState for earlier history.",
          );
        }
      }
      const result = await this.#requestUpstream(method, copied);
      if (
        method === "getTransaction" && typeof result.ledger === "number" &&
        result.ledger <= checkpoint.sequence
      ) {
        throw new ERROR.UNSUPPORTED_CAPABILITY(
          "That transaction belongs to an earlier fixture revision.",
        );
      }
      const response: JsonObject = {
        ...result,
        fixtureRevision: this.revision,
      };
      if (
        method === "getLatestLedger" && result.sequence === checkpoint.sequence
      ) {
        delete response.metadataXdr;
        response.fixtureCheckpoint = {
          kind: "synthetic-fixture-checkpoint",
          networkLedgerClose: false,
        };
      }
      return response;
    });
  }

  /** Close exactly one actual Core ledger at the explicitly supplied later time. */
  close(time: bigint): Promise<CoreFixtureLedger> {
    const requested = timestamp(time);
    return this.#exclusive(async () => {
      const before = await this.#info();
      if (
        BigInt(requested) <= BigInt(before.closeTime) ||
        before.num === 0xffffffff
      ) {
        throw new ERROR.INVALID_CONFIGURATION(
          "Close requires a later time and an available ledger sequence.",
        );
      }
      try {
        await this.#rpc.prepare(before, requested);
        await this.#api(this.#port, "manualclose", {
          ledgerSeq: before.num + 1,
          closeTime: requested,
        });
        const end = performance.now() + this.#options.startupTimeoutMs!;
        let after: OverlayLedger;
        for (;;) {
          after = await this.#info();
          if (after.num === before.num + 1) break;
          if (performance.now() >= end) {
            throw new ERROR.INVALID_METADATA(
              "Fixture ledger close deadline exceeded.",
            );
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        if (String(after.closeTime) !== requested) {
          throw new ERROR.INVALID_METADATA(
            "Core closed at a different fixture time.",
          );
        }
        await this.#rpc.waitFor(after);
        const history = await this.#rpc.request("getLedgers", {
          startLedger: after.num,
          pagination: { limit: 1 },
        }) as {
          ledgers?: { metadataXdr?: string }[];
        };
        const metadata = history.ledgers?.[0]?.metadataXdr;
        if (!metadata) {
          throw new ERROR.INVALID_METADATA(
            "Core/RPC omitted actual close metadata.",
          );
        }
        const record = xdr.LedgerCloseMeta.fromXDR(metadata, "base64");
        const header = record.value.ledgerHeader;
        if (
          digest(header.header.toXDR()) !== after.hash ||
          Buffer.from(header.header.previousLedgerHash.toXdrObject()).toString(
              "hex",
            ) !== before.hash ||
          header.header.ledgerSeq !== after.num
        ) {
          throw new ERROR.INVALID_METADATA(
            "Core/RPC close metadata does not descend from the fixture.",
          );
        }
        this.#state.recordsXdr.push(metadata);
        return fixtureLatest(this.#state);
      } catch (cause) {
        this.#uncertain = true;
        throw cause;
      }
    });
  }

  /** Stop both native services, capture exact settled state, then resume at the same head. */
  captureState(): Promise<CoreFixtureSnapshot> {
    return this.#exclusive(async () => {
      for (const hash of this.#pending) {
        const result = await this.#rpc.request("getTransaction", { hash }) as {
          status?: string;
        };
        if (result.status !== "SUCCESS" && result.status !== "FAILED") {
          throw new ERROR.INVALID_CHECKPOINT(
            "Cannot capture a fixture with pending or unobserved transactions.",
          );
        }
      }
      this.#pending.clear();
      try {
        await this.#rpc.stop(true);
        await this.#process!.stop();
        const files = await captureStateFiles(this.directory, true);
        const { checksum: _, ...body } = { ...this.#state, files };
        const state = validateFixtureState({
          ...body,
          checksum: digest(canonical(body)),
        });
        await this.#start();
        this.#state = state;
        return structuredClone(state);
      } catch (cause) {
        this.#uncertain = true;
        throw cause;
      }
    });
  }

  /** Drain accepted calls and stop every owned process; idempotent and awaitable. */
  dispose(): Promise<void> {
    if (this.#disposal) return this.#disposal;
    this.#accepting = false;
    this.#disposal = this.#tail.then(async () => {
      const failures: unknown[] = [];
      for (
        const stop of [() => this.#rpc.stop(), () => this.#process?.stop()]
      ) {
        try {
          await stop();
        } catch (cause) {
          failures.push(cause);
        }
      }
      try {
        if (!failures.length && !this.#options.keepDirectory) {
          await rm(this.directory, { recursive: true, force: true });
        } else await rm(join(this.directory, "core.cfg"), { force: true });
      } catch (cause) {
        failures.push(cause);
      }
      if (failures.length) {
        throw new ERROR.PROCESS_FAILURE(
          "Fixture disposal failed; owned storage was retained.",
          new AggregateError(failures),
        );
      }
    });
    return this.#disposal;
  }

  /** Awaitable explicit resource management. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.dispose();
  }
}
