import { Buffer } from "node:buffer";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  Account,
  Address,
  Asset,
  Keypair,
  Operation,
  rpc,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import * as ERROR from "@/env/core/error.ts";
import { coreEnvelopeHash } from "@/env/core/envelope.ts";
import { verifyQuerySnapshot } from "@/env/core/query.ts";
import { submitHttp } from "@/env/core/admin-submit.ts";
import { copyEntryKeys, readEntries } from "@/env/core/entries.ts";
import {
  copyStorageKeys,
  inspectEntries,
  rpcStorageEntries,
} from "@/env/core/storage.ts";
import { rejectedCloseTime } from "@/env/core/clock.ts";
import { CoreRpcService, readRpcExecutable } from "@/env/core/rpc-service.ts";
import { type OverlayLedger, OverlayReader } from "@/env/core/overlay.ts";
import { submitViaRpc } from "@/env/core/rpc-submission.ts";
import {
  assertSettled,
  captureStateFiles,
  validateState,
  writeStateFiles,
} from "@/env/core/state.ts";
import {
  accounts,
  base64,
  ledger,
  parseMetadata,
  transactionResult,
} from "@/env/core/metadata.ts";
import {
  command,
  CoreProcess,
  loopbackPorts,
  stageExecutable,
} from "@/env/core/runtime.ts";
import {
  CORE_CAPABILITIES,
  type CoreAccountEntry,
  type CoreCapabilities,
  type CoreCheckpoint,
  type CoreEnvOptions,
  type CoreExecutableManifest,
  type CoreFeeBumpTransaction,
  type CoreInfo,
  type CoreKeypair,
  type CoreLedger,
  type CoreLedgerEntries,
  type CoreLedgerKey,
  type CoreOperation,
  type CoreReplayStep,
  type CoreRpcServer,
  type CoreSignedTransaction,
  type CoreStateSnapshot,
  type CoreStorageEntries,
  type CoreTransaction,
  type CoreUpgrade,
} from "@/env/core/types.ts";
import {
  canonical,
  digest,
  isolatedNetwork,
  timestamp,
  uint32,
  validateCheckpoint,
  validateManifest,
  validateRpcManifest,
  validateUpgrade,
} from "@/env/core/validation.ts";

type JsonObject = Record<string, unknown>;
const DEFAULT_NETWORK =
  "Colibri isolated Core test ledger ; never a public network";
const pause = (ms: number): Promise<void> =>
  new Promise((done) => setTimeout(done, ms));
const upgradeFields: Record<keyof CoreUpgrade, string> = {
  protocolVersion: "protocolversion",
  baseFee: "basefee",
  baseReserve: "basereserve",
  maxTxSetSize: "maxtxsetsize",
  maxSorobanTxSetSize: "maxsorobantxsetsize",
  configUpgradeSetKey: "configupgradesetkey",
};

/** Validate local configuration before executable reads or process creation. */
function normalizeOptions(options: CoreEnvOptions): CoreEnvOptions {
  const manifest = validateManifest(options.manifest);
  if (
    options.testingHighLimits !== undefined &&
    typeof options.testingHighLimits !== "boolean"
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      "testingHighLimits must be a boolean.",
    );
  }
  if (
    options.emitClassicEvents !== undefined &&
    typeof options.emitClassicEvents !== "boolean"
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      "emitClassicEvents must be a boolean.",
    );
  }
  uint32(options.protocolVersion, "protocolVersion");
  if (!manifest.protocols.includes(options.protocolVersion)) {
    throw new ERROR.UNSUPPORTED_CAPABILITY(
      "Selected protocol is not explicitly listed in the Core executable manifest.",
    );
  }
  const normalized: CoreEnvOptions = {
    ...options,
    manifest,
    networkPassphrase: isolatedNetwork(
      options.networkPassphrase ?? DEFAULT_NETWORK,
    ),
    firstCloseTime: BigInt(timestamp(options.firstCloseTime ?? 1700000000n)),
    startupTimeoutMs: uint32(
      options.startupTimeoutMs ?? 10000,
      "startupTimeoutMs",
    ),
    requestTimeoutMs: uint32(
      options.requestTimeoutMs ?? 5000,
      "requestTimeoutMs",
    ),
  };
  if (
    normalized.startupTimeoutMs! > 0x7fffffff ||
    normalized.requestTimeoutMs! > 0x7fffffff
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Process/request deadlines must fit a positive signed 32-bit millisecond interval.",
    );
  }
  return normalized;
}

function rpcNumber(value: string, field: string): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result)) {
    throw new ERROR.UNSUPPORTED_CAPABILITY(
      `Cannot represent ${field} as an exact SDK number; use the exact direct Core result.`,
    );
  }
  return result;
}

function ledgerPagination(
  params: JsonObject,
): { cursor?: string; limit?: number } | undefined {
  const pagination = params.pagination as
    | { cursor?: string; limit?: number }
    | undefined;
  if (
    pagination !== undefined &&
    (!pagination || typeof pagination !== "object" ||
      Array.isArray(pagination))
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Ledger pagination must be an object.",
    );
  }
  if (
    pagination?.cursor !== undefined &&
    (typeof pagination.cursor !== "string" ||
      !/^(0|[1-9][0-9]*)$/.test(pagination.cursor))
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Ledger cursor must be a canonical decimal string.",
    );
  }
  if (
    pagination?.cursor !== undefined && params.startLedger !== undefined
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Use startLedger or a ledger cursor, not both.",
    );
  }

  return pagination;
}

/**
 * An isolated, manually closed Stellar Core subprocess using stock interfaces.
 * All transactions, signatures, fees and metadata come from the verified Core
 * executable. This is a single standalone validator, not a network emulator.
 * No binary is downloaded and no protocol is selected implicitly.
 */
export class CoreEnv implements AsyncDisposable {
  /** Provider discriminant for capability-aware fixtures. */
  readonly kind = "core-process" as const;
  /** Declared runtime capabilities, including explicitly configured upstream RPC. */
  readonly capabilities: Readonly<CoreCapabilities>;
  /** Isolated passphrase used to derive the disposable genesis account. */
  readonly networkPassphrase: string;
  /** Disposable genesis signer. Never use this deterministic key on a public network. */
  readonly root: CoreKeypair;
  /** Real SDK client with per-instance serialized native or bounded RPC transport. */
  readonly server: CoreRpcServer;
  /** Private directory owned by this world. Removed on dispose by default. */
  readonly directory: string;
  /** Exact validated executable version. */
  readonly version: string;
  #manifest: CoreExecutableManifest;
  #options: CoreEnvOptions;
  #binary: string;
  #environment: Record<string, string>;
  #port = 0;
  #peerPort = 0;
  #rpc?: CoreRpcService;
  #queryPort = 0;
  #overlay?: OverlayReader;
  #process?: CoreProcess;
  #accepting = true;
  #disposed = false;
  #uncertain = false;
  #tail: Promise<unknown> = Promise.resolve();
  #disposal?: Promise<void>;
  #transcript: CoreReplayStep[] = [];
  #envelopes = new Map<string, string>();
  #records: xdr.LedgerCloseMeta[] = [];
  #recordPrefix: xdr.LedgerCloseMeta[] = [];
  #accounts = new Map<string, xdr.LedgerEntry>();

  private constructor(
    options: CoreEnvOptions,
    directory: string,
    binary: string,
    environment: Record<string, string>,
  ) {
    this.#options = options;
    this.#manifest = options.manifest;
    this.capabilities = Object.freeze({
      ...CORE_CAPABILITIES,
      consensus: options.manifest.testRuntime === "colibri-overlay-v1"
        ? "single-validator-overlay"
        : "single-standalone-validator",
      clock: options.manifest.testRuntime ? "explicit-ledger" : "core-virtual",
      restoredQueries: Boolean(options.manifest.testRuntime),
      fullRpc: Boolean(options.rpc),
      simulation: Boolean(options.rpc),
    });
    this.directory = directory;
    this.#binary = binary;
    this.#environment = environment;
    this.version = options.manifest.version;
    this.networkPassphrase = options.networkPassphrase!;
    this.root = Keypair.fromRawEd25519Seed(
      Buffer.from(digest(this.networkPassphrase), "hex"),
    );
    this.server = new rpc.Server("http://colibri-core.invalid", {
      allowHttp: true,
    });
    this.server.httpClient.defaults.adapter = async (config) => {
      const request =
        (typeof config.data === "string"
          ? JSON.parse(config.data)
          : config.data) as {
            id: string | number;
            method: string;
            params?: JsonObject;
          };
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

  /**
   * Verify executable bytes/target/version, initialize private SQLite state,
   * start stock Core without peers, then close the first configured ledger.
   * Startup failures terminate the child and remove the owned directory.
   */
  static create(options: CoreEnvOptions): Promise<CoreEnv> {
    return CoreEnv.#create(options);
  }

  static async #create(
    options: CoreEnvOptions,
    state?: ReturnType<typeof validateState>,
  ): Promise<CoreEnv> {
    const normalized = normalizeOptions(options);
    const manifest = normalized.manifest;
    const rpc = await readRpcExecutable(normalized);
    if (rpc) normalized.rpc = rpc.options;
    const staged = await stageExecutable(normalized);
    const env = new CoreEnv(
      normalized,
      staged.directory,
      staged.binary,
      staged.environment,
    );
    try {
      if (rpc) {
        env.#rpc = new CoreRpcService(
          staged.directory,
          staged.binary,
          normalized,
          staged.environment,
          (port, method, params) => env.#api(method, params, port),
        );
        await env.#rpc.stage(rpc.bytes);
      }
      const version = await command(
        staged.binary,
        ["version"],
        staged.directory,
        normalized.startupTimeoutMs!,
        staged.environment,
      );
      const first = version.stdout.trim().split(/\r?\n/)[0];
      const protocol = /^ledger protocol version:\s*([0-9]+)\s*$/m.exec(
        version.stdout,
      );
      if (
        first !== manifest.version || !protocol ||
        manifest.protocols.some((p) => p > Number(protocol[1]))
      ) {
        throw new ERROR.EXECUTABLE_MISMATCH(
          "Core version or maximum protocol does not match the executable manifest.",
        );
      }
      await env.#initialize(state);
      return env;
    } catch (cause) {
      try {
        await env.dispose();
      } catch (cleanup) {
        throw new ERROR.PROCESS_FAILURE(
          "Core startup and disposal failed.",
          new AggregateError([cause, cleanup]),
        );
      }
      if (cause instanceof ERROR.CoreProviderError) throw cause;
      throw new ERROR.PROCESS_FAILURE("Core startup failed.", cause);
    }
  }

  async #configure(): Promise<string[]> {
    const ports = await loopbackPorts(this.#manifest.testRuntime ? 3 : 2);
    this.#port = ports[0];
    if (this.#manifest.testRuntime) this.#queryPort = ports[2];
    const node = Keypair.fromRawEd25519Seed(
      Buffer.from(digest(`${this.networkPassphrase}/node`), "hex"),
    );
    const peerPort = this.#peerPort = ports[1];
    if (this.#manifest.testRuntime === "colibri-overlay-v1") {
      this.#overlay = await OverlayReader.configure(
        this.directory,
        this.#binary,
        this.networkPassphrase,
        node.publicKey(),
        peerPort,
        this.#queryPort,
        this.#options.startupTimeoutMs!,
        (port, method, params) => this.#api(method, params, port),
        this.#environment,
        this.#options.testingHighLimits,
        ports,
        this.#options.emitClassicEvents,
      );
    }
    const config = `TESTING_SOROBAN_HIGH_LIMIT_OVERRIDE=${
      this.#options.testingHighLimits ?? false
    }\n${
      this.#options.emitClassicEvents === undefined
        ? ""
        : `EMIT_CLASSIC_EVENTS=${this.#options.emitClassicEvents}\n`
    }NETWORK_PASSPHRASE=${JSON.stringify(this.networkPassphrase)}
NODE_SEED=${JSON.stringify(`${node.secret()} self`)}
NODE_IS_VALIDATOR=true
RUN_STANDALONE=${!this.#overlay}
MANUAL_CLOSE=true
UNSAFE_QUORUM=true
FAILURE_SAFETY=0
PEER_PORT=${peerPort}
HTTP_PORT=${this.#port}
PUBLIC_HTTP_PORT=false
${
      this.#overlay
        ? `PREFERRED_PEERS_ONLY=${!this.#rpc}\nPREFERRED_PEER_KEYS=[${
          JSON.stringify(this.#overlay.publicKey)
        }]\n`
        : this.#queryPort
        ? `HTTP_QUERY_PORT=${this.#queryPort}\n`
        : ""
    }DATABASE=${JSON.stringify(`sqlite3://${this.directory}/core.db`)}
BUCKET_DIR_PATH=${JSON.stringify(`${this.directory}/buckets`)}
LOG_FILE_PATH=${JSON.stringify(`${this.directory}/core.log`)}
[QUORUM_SET]
THRESHOLD_PERCENT=100
VALIDATORS=["$self"]
${
      this.#rpc
        ? this.#rpc.history.configuration()
        : this.#overlay
        ? '[HISTORY.local]\nget="false"\n'
        : ""
    }
`;
    await writeFile(join(this.directory, "core.cfg"), config, { mode: 0o600 });
    return ["--conf", join(this.directory, "core.cfg"), "--ll", "ERROR"];
  }

  async #initialize(state?: ReturnType<typeof validateState>): Promise<void> {
    const args = await this.#configure();
    if (state) {
      await writeStateFiles(this.directory, state.snapshot.files);
      this.#records = state.records;
      this.#transcript = structuredClone(state.snapshot.checkpoint.transcript);
      for (const step of this.#transcript) {
        if (step.kind === "submit") {
          this.#envelopes.set(
            coreEnvelopeHash(step.envelopeXdr, this.networkPassphrase),
            step.envelopeXdr,
          );
        }
      }
    } else {
      await command(
        this.#binary,
        ["new-db", ...args],
        this.directory,
        this.#options.startupTimeoutMs!,
        this.#environment,
      );
    }
    if (this.#rpc && !state) {
      await mkdir(this.#rpc.history.directory, {
        recursive: true,
        mode: 0o700,
      });
      await command(
        this.#binary,
        ["new-hist", ...args, "local"],
        this.directory,
        this.#options.startupTimeoutMs!,
        this.#environment,
      );
    }
    await this.#overlay?.initialize(
      state?.snapshot.files.filter((file) =>
        !file.path.startsWith("rpc/") && !file.path.startsWith("history/")
      ),
    );
    await this.#start(args);
    if (state) await this.#verifyStoredLedger();
    else {
      await this.#upgrade({ protocolVersion: this.#options.protocolVersion });
      await this.#close(this.#options.firstCloseTime!);
      await this.#verifyQueryState();
      if (this.#rpc) {
        while (this.latest().sequence < 65) {
          await this.#close(BigInt(this.latest().closeTime) + 1n);
        }
        await this.#rpc.history.published(63, this.#options.startupTimeoutMs!);
      }
    }
    await this.#startRpc();
  }

  async #startRpc(): Promise<void> {
    if (!this.#rpc) return;
    const node = Keypair.fromRawEd25519Seed(
      Buffer.from(digest(`${this.networkPassphrase}/node`), "hex"),
    );
    await this.#rpc.start(
      node.publicKey(),
      this.#peerPort,
      this.#port,
      (await this.#info()).ledger,
    );
  }

  async #start(args: string[]): Promise<void> {
    this.#recordPrefix = [...this.#records];
    await writeFile(
      join(this.#overlay?.directory ?? this.directory, "meta.xdr"),
      new Uint8Array(),
      {
        mode: 0o600,
      },
    );
    this.#process = new CoreProcess(
      this.#binary,
      [
        "run",
        ...(this.#overlay
          ? ["--colibri-ledger-clock"]
          : this.#manifest.testRuntime
          ? ["--colibri-explicit-clock"]
          : []),
        ...args,
        ...(this.#overlay ? [] : [
          "--metadata-output-stream",
          join(this.directory, "meta.xdr"),
        ]),
      ],
      this.directory,
      this.#environment,
    );
    const end = performance.now() + this.#options.startupTimeoutMs!;
    for (;;) {
      const exited = this.#process.exited();
      if (exited) {
        throw new ERROR.PROCESS_FAILURE(
          `Core exited before readiness (${exited.code}): ${exited.stderr}`,
          exited.error,
        );
      }
      try {
        await this.#info();
        break;
      } catch (cause) {
        if (performance.now() >= end) {
          throw new ERROR.PROCESS_FAILURE(
            "Core startup readiness deadline exceeded.",
            cause,
          );
        }
        await pause(20);
      }
    }
    await this.#overlay?.start((await this.#info()).ledger);
  }

  async #verifyStoredLedger(): Promise<void> {
    const info = await this.#info();
    const expected = ledger(this.#records.at(-1)!);
    if (
      info.ledger.hash !== expected.id ||
      info.ledger.num !== expected.sequence ||
      String(info.ledger.closeTime) !== expected.closeTime ||
      info.ledger.version !== expected.protocolVersion ||
      info.network !== this.networkPassphrase
    ) {
      throw new ERROR.INVALID_CHECKPOINT(
        "Stored Core state does not match the captured canonical ledger/network.",
      );
    }
    this.#accounts = accounts(this.#records);
    await this.#verifyQueryState();
  }

  async #verifyQueryState(): Promise<void> {
    if (!this.#manifest.testRuntime) return;
    await verifyQuerySnapshot(
      this.#queryPort,
      this.root.rawPublicKey(),
      this.latest().sequence,
      this.#accounts.get(this.root.publicKey()),
      this.#options.startupTimeoutMs!,
    );
  }

  #assertOpen(): void {
    if (this.#disposed) throw new ERROR.DISPOSED();
    if (this.#uncertain) {
      throw new ERROR.ADMIN_FAILURE(
        "Core state is uncertain after a failed mutation acknowledgement; dispose this world and replay a prior checkpoint.",
      );
    }
  }

  #exclusive<T>(action: () => T | Promise<T>): Promise<T> {
    if (!this.#accepting) return Promise.reject(new ERROR.DISPOSED());
    const result = this.#tail.then(() => {
      this.#assertOpen();
      return action();
    });
    this.#tail = result.catch(() => {});
    return result;
  }

  async #api(
    method: string,
    params: Record<string, string | number> = {},
    port = this.#port,
  ): Promise<unknown> {
    const query = new URLSearchParams(
      Object.entries(params).map(([key, value]) => [key, String(value)]),
    );
    try {
      const response = method === "tx" && query.toString().length > 32768
        ? await submitHttp(
          port,
          query.toString(),
          this.#options.requestTimeoutMs!,
        )
        : await fetch(
          `http://127.0.0.1:${port}/${method}?${query}`,
          {
            signal: AbortSignal.timeout(this.#options.requestTimeoutMs!),
            redirect: "error",
          },
        );
      const text = await response.text();
      let result: unknown = text;
      try {
        result = JSON.parse(text);
      } catch { /* several stock admin routes return plain text */ }
      if (
        !response.ok ||
        (result && typeof result === "object" && "exception" in result)
      ) {
        throw new ERROR.ADMIN_FAILURE(
          `Core ${method} rejected the request: ${text}`,
          response.ok ? result : undefined,
        );
      }
      return result;
    } catch (cause) {
      if (cause instanceof ERROR.ADMIN_FAILURE) throw cause;
      throw new ERROR.ADMIN_FAILURE(`Core ${method} request failed.`, cause);
    }
  }

  async #mutatingApi(
    method: string,
    params: Record<string, string | number>,
  ): Promise<unknown> {
    try {
      return await this.#api(method, params);
    } catch (cause) {
      this.#uncertain = true;
      throw cause;
    }
  }

  async #info(): Promise<
    JsonObject & {
      ledger: {
        num: number;
        version: number;
        closeTime: number;
        hash?: string;
      };
    }
  > {
    const response = await this.#api("info") as {
      info?: JsonObject & {
        ledger: {
          num: number;
          version: number;
          closeTime: number;
          hash?: string;
        };
      };
    };
    const info = response?.info;
    if (
      !info?.ledger || !Number.isSafeInteger(info.ledger.num) ||
      !Number.isSafeInteger(info.ledger.version) ||
      !Number.isSafeInteger(info.ledger.closeTime)
    ) {
      throw new ERROR.ADMIN_FAILURE(
        "Core info did not contain an exact ledger description.",
      );
    }
    return info;
  }

  /** Read Core's current administrative info without predicting ledger state. */
  info(): Promise<CoreInfo> {
    return this.#exclusive(() => this.#info());
  }

  async #upgrade(patch: CoreUpgrade): Promise<void> {
    const checked = validateUpgrade(patch);
    if (
      this.#options.rpc && checked.protocolVersion !== undefined &&
      !this.#options.rpc.manifest.protocols.includes(checked.protocolVersion)
    ) {
      return Promise.reject(
        new ERROR.UNSUPPORTED_CAPABILITY(
          "The owned RPC manifest does not qualify this protocol upgrade.",
        ),
      );
    }
    if (checked.protocolVersion !== undefined) {
      if (
        !this.#manifest.protocols.includes(checked.protocolVersion) ||
        checked.protocolVersion <= (await this.#info()).ledger.version
      ) {
        throw new ERROR.UNSUPPORTED_CAPABILITY(
          "Protocol upgrade must advance to an explicitly supported manifest protocol.",
        );
      }
    }
    const values = Object.fromEntries(
      Object.entries(checked).map((
        [key, value],
      ) => [upgradeFields[key as keyof CoreUpgrade], value]),
    );
    const result = await this.#mutatingApi("upgrades", {
      mode: "set",
      upgradetime: "1970-01-01T00:00:00Z",
      ...values,
    });
    if (
      typeof result === "string" &&
      /error|could not|invalid|unsupported/i.test(result)
    ) throw new ERROR.ADMIN_FAILURE(`Core rejected the upgrade: ${result}`);
  }

  /** Queue a real Core upgrade for the next closed ledger. No host-version emulation. */
  upgrade(patch: CoreUpgrade): Promise<void> {
    const checked = validateUpgrade(patch);
    return this.#exclusive(async () => {
      await this.#upgrade(checked);
      this.#transcript.push({ kind: "upgrade", patch: checked });
    });
  }

  async #submit(
    envelopeXdr: string,
  ): Promise<{ hash: string; status: string; error?: string }> {
    let hash: string;
    try {
      hash = coreEnvelopeHash(envelopeXdr, this.networkPassphrase);
    } catch (cause) {
      throw new ERROR.INVALID_CONFIGURATION(
        "Invalid transaction envelope XDR.",
        cause,
      );
    }
    const result = await this.#mutatingApi("tx", { blob: envelopeXdr }) as {
      status?: unknown;
      error?: unknown;
    };
    if (
      typeof result?.status !== "string" ||
      !["PENDING", "DUPLICATE", "ERROR", "TRY_AGAIN_LATER", "FILTERED"]
        .includes(result.status)
    ) {
      this.#uncertain = true;
      throw new ERROR.ADMIN_FAILURE(
        "Core returned an unknown transaction submission status.",
      );
    }
    this.#envelopes.set(hash, envelopeXdr);
    return {
      hash,
      status: result.status,
      ...(typeof result.error === "string" ? { error: result.error } : {}),
    };
  }

  /**
   * Submit signed SDK transactions or original signed envelope XDR to Core.
   * Wire decoding occurs locally; Core returns protocol validity/proof errors,
   * including structurally decodable operations rejected by SDK builders.
   */
  submit(
    transaction: CoreSignedTransaction | CoreFeeBumpTransaction | string,
  ): Promise<{ hash: string; status: string; error?: string }> {
    const envelopeXdr = typeof transaction === "string"
      ? transaction
      : transaction.toXDR();
    return this.#exclusive(async () => {
      const result = await this.#submit(envelopeXdr);
      this.#transcript.push({
        kind: "submit",
        envelopeXdr,
        status: result.status,
      });
      return result;
    });
  }

  async #automaticClose(sequence: number, lastClose: bigint): Promise<void> {
    const end = performance.now() + this.#options.requestTimeoutMs!;
    let requested = lastClose + 1000n;
    if (this.#manifest.testRuntime) {
      await this.#mutatingApi("manualclose", {
        ledgerSeq: sequence,
        closeTime: timestamp(requested),
      });
      return;
    }
    for (;;) {
      try {
        await this.#api("manualclose", {
          ledgerSeq: sequence,
          closeTime: timestamp(requested),
        });
        return;
      } catch (cause) {
        const next = rejectedCloseTime(cause, requested, lastClose);
        if (next === undefined || performance.now() >= end) {
          this.#uncertain = true;
          throw cause;
        }
        requested = next;
      }
    }
  }

  async #waitForValidator(
    sequence: number,
    end: number,
  ): Promise<string | undefined> {
    for (;;) {
      const applied = (await this.#info()).ledger;
      if (applied.num === sequence) return applied.hash;
      if (performance.now() >= end) {
        throw new ERROR.INVALID_METADATA(
          "Overlay validator application deadline exceeded.",
        );
      }
      await pause(10);
    }
  }

  async #readCloseMetadata(sequence: number, end: number): Promise<CoreLedger> {
    for (;;) {
      this.#records = [
        ...this.#recordPrefix,
        ...parseMetadata(
          await readFile(
            join(this.#overlay?.directory ?? this.directory, "meta.xdr"),
          ),
        ),
      ];
      if (
        this.#records.at(-1)?.value.ledgerHeader.header.ledgerSeq === sequence
      ) break;
      if (performance.now() >= end) {
        throw new ERROR.INVALID_METADATA(
          "Core closed a ledger but its metadata did not arrive before the deadline.",
        );
      }
      await pause(10);
    }
    this.#accounts = accounts(this.#records);
    return ledger(this.#records.at(-1)!);
  }

  async #prepareClose(
    before: OverlayLedger,
    exact: bigint | undefined,
  ): Promise<void> {
    if (this.#overlay) {
      try {
        await this.#rpc?.prepare(
          before,
          timestamp(exact ?? BigInt(before.closeTime) + 1000n),
        );
        await this.#overlay.prepare(
          before,
          timestamp(exact ?? BigInt(before.closeTime) + 1000n),
        );
      } catch (cause) {
        this.#uncertain = true;
        throw cause;
      }
    }
  }

  async #close(time?: bigint): Promise<CoreLedger> {
    const before = await this.#info();
    const exact = time === undefined ? undefined : BigInt(timestamp(time));
    if (exact !== undefined && exact <= BigInt(before.ledger.closeTime)) {
      throw new ERROR.INVALID_CONFIGURATION(
        "Core close time must strictly advance.",
      );
    }
    uint32(before.ledger.num + 1, "next ledger sequence");
    await this.#prepareClose(before.ledger, exact);
    if (exact === undefined) {
      await this.#automaticClose(
        before.ledger.num + 1,
        BigInt(before.ledger.closeTime),
      );
    } else {
      await this.#mutatingApi("manualclose", {
        ledgerSeq: before.ledger.num + 1,
        closeTime: String(exact),
      });
    }
    const end = performance.now() + this.#options.requestTimeoutMs!;
    try {
      const validatorHash = this.#overlay
        ? await this.#waitForValidator(before.ledger.num + 1, end)
        : undefined;
      const closed = await this.#readCloseMetadata(before.ledger.num + 1, end);
      if (this.#overlay) {
        if (
          closed.id !== validatorHash ||
          closed.closeTime !==
            String(exact ?? BigInt(before.ledger.closeTime) + 1000n)
        ) {
          throw new ERROR.INVALID_METADATA(
            "Overlay reader metadata differs from validator application or requested time.",
          );
        }
        await this.#overlay.waitFor({
          hash: closed.id,
          num: closed.sequence,
          version: closed.protocolVersion,
          closeTime: Number(closed.closeTime),
        });
        await this.#verifyQueryState();
      }
      await this.#rpc?.waitFor({
        hash: closed.id,
        num: closed.sequence,
        version: closed.protocolVersion,
        closeTime: Number(closed.closeTime),
      });
      return closed;
    } catch (cause) {
      this.#uncertain = true;
      if (cause instanceof ERROR.CoreProviderError) throw cause;
      throw new ERROR.INVALID_METADATA(
        "Cannot read Core close metadata.",
        cause,
      );
    }
  }

  /**
   * Close exactly one ledger. Default times adapt to Core's explicit pre-apply
   * clock rejection within the request deadline. Explicit Unix seconds pass
   * unchanged; concurrent calls serialize. The declared standalone extension
   * holds idle time and defaults to exactly +1000 seconds without adaptive retries.
   */
  close(time?: bigint): Promise<CoreLedger> {
    return this.#exclusive(async () => {
      const result = await this.#close(time);
      this.#transcript.push({ kind: "close", closeTime: result.closeTime });
      return result;
    });
  }

  /** Read a copy of the last canonical closed ledger. */
  latest(): CoreLedger {
    this.#assertOpen();
    return ledger(this.#records.at(-1)!);
  }

  /**
   * Read up to 200 exact resident entries, including standalone TTL records,
   * at one held ledger. Requires the declared standalone query extension.
   * Preserves input order and duplicates; null means absent from resident
   * storage, not absent from the hot archive. Never restores or closes a ledger.
   * This direct test control is separate from Stellar RPC, which rejects TTL keys.
   */
  async readLedgerEntries(
    keys: readonly CoreLedgerKey[],
  ): Promise<CoreLedgerEntries> {
    this.#assertOpen();
    const copied = copyEntryKeys(keys);
    return await this.#exclusive(async () => {
      if (!this.#manifest.testRuntime) {
        throw new ERROR.UNSUPPORTED_CAPABILITY(
          "Exact resident entry reads require the qualified standalone query extension.",
        );
      }
      const ledger = this.latest();
      const entries = await readEntries(
        this.#queryPort,
        copied,
        ledger.sequence,
        this.#options.requestTimeoutMs!,
      );
      return { ledger, entries };
    });
  }

  /**
   * Inspect up to 200 native resident and hot-archive entries at one closed
   * ledger. Requires the declared standalone query extension. Expired resident
   * entries retain their exact TTL; archived entries expose no invented prior
   * TTL or eviction timestamp. Reads never restore, sweep or close a ledger.
   * Standalone TTL keys use readLedgerEntries instead.
   */
  async inspectStorage(
    keys: readonly CoreLedgerKey[],
  ): Promise<CoreStorageEntries> {
    this.#assertOpen();
    const copied = copyStorageKeys(keys);
    return await this.#exclusive(() =>
      this.#inspectStorage(copied, this.latest())
    );
  }

  async #inspectStorage(
    keys: readonly CoreLedgerKey[],
    ledger: CoreLedger,
  ): Promise<CoreStorageEntries> {
    if (!this.#manifest.testRuntime) {
      throw new ERROR.UNSUPPORTED_CAPABILITY(
        "Native storage inspection requires the qualified standalone query extension.",
      );
    }
    return {
      ledger,
      entries: await inspectEntries(
        this.#queryPort,
        keys,
        ledger.sequence,
        this.#options.requestTimeoutMs!,
      ),
    };
  }

  /** Read an account actually observed in metadata. Genesis-only state is not fabricated. */
  account(address: string): CoreAccountEntry {
    this.#assertOpen();
    const entry = this.#accounts.get(address);
    if (!entry || entry.data.type !== "account") {
      throw new ERROR.UNSUPPORTED_CAPABILITY(
        "Account has not appeared in canonical metadata for this world.",
      );
    }
    return xdr.AccountEntry.fromXDR(entry.data.value.toXDR());
  }

  /**
   * Build and sign with a disposable test key using the observed committed
   * sequence. This explicit convenience does not reserve pending sequence numbers.
   * The omitted bid uses the observed ledger base fee per operation. Explicit
   * bids are preserved; Core decides admission and the eventual inclusion charge.
   */
  build(
    signer: CoreKeypair,
    operations: readonly CoreOperation[],
    fee: string = String(this.latest().baseFee),
  ): CoreSignedTransaction {
    this.#assertOpen();
    const known = this.#accounts.get(signer.publicKey());
    const sequence = known?.data.type === "account"
      ? String(known.data.value.seqNum)
      : signer.publicKey() === this.root.publicKey()
      ? "0"
      : undefined;
    if (sequence === undefined) {
      throw new ERROR.UNSUPPORTED_CAPABILITY(
        "Cannot build from an unobserved account.",
      );
    }
    if (!/^[1-9][0-9]*$/.test(fee) || BigInt(fee) > 0xffffffffn) {
      throw new ERROR.INVALID_CONFIGURATION(
        "Fee must be a positive exact uint32 decimal string.",
      );
    }
    try {
      const builder = new TransactionBuilder(
        new Account(signer.publicKey(), sequence),
        { fee, networkPassphrase: this.networkPassphrase },
      ).setTimeout(0);
      for (const operation of operations) builder.addOperation(operation);
      const tx = builder.build();
      tx.sign(signer);
      return tx;
    } catch (cause) {
      throw new ERROR.INVALID_CONFIGURATION(
        "Cannot build this transaction from the supplied disposable signer and operations.",
        cause,
      );
    }
  }

  /** Convenience: create a funded account through a signed Classic transaction and a real ledger close. */
  createAccount(
    signer: CoreKeypair,
    startingBalance = "100",
  ): Promise<CoreAccountEntry> {
    return this.#exclusive(async () => {
      let operation: CoreOperation;
      try {
        operation = Operation.createAccount({
          destination: signer.publicKey(),
          startingBalance,
        });
      } catch (cause) {
        throw new ERROR.INVALID_CONFIGURATION(
          "Invalid account creation parameters.",
          cause,
        );
      }
      const tx = this.build(this.root, [operation]);
      const submitted = await this.#submit(tx.toXDR());
      this.#transcript.push({
        kind: "submit",
        envelopeXdr: tx.toXDR(),
        status: submitted.status,
      });
      if (submitted.status !== "PENDING") {
        throw new ERROR.ADMIN_FAILURE(
          `Core did not queue the account creation (${submitted.status}).`,
        );
      }
      const closed = await this.#close();
      this.#transcript.push({ kind: "close", closeTime: closed.closeTime });
      const result = transactionResult(
        this.#records,
        submitted.hash,
        this.#envelopes,
      );
      if (result.status !== "SUCCESS") {
        throw new ERROR.ADMIN_FAILURE(
          "Core account creation did not apply successfully.",
          result,
        );
      }
      return this.account(signer.publicKey());
    });
  }

  /** Read canonical inclusion results. Queue acceptance alone is never reported as success. */
  transaction(hash: string): CoreTransaction | { status: "NOT_FOUND" } {
    this.#assertOpen();
    if (!/^[a-f0-9]{64}$/.test(hash)) {
      throw new ERROR.INVALID_CONFIGURATION(
        "Transaction hash must be lowercase hex SHA-256.",
      );
    }
    return transactionResult(this.#records, hash, this.#envelopes);
  }

  /**
   * Execute one of the explicitly supported SDK/RPC methods. Stock account
   * reads cover observed entries; the qualified runtime reads resident/archive
   * entries. Configured owned RPC forwards methods and upstream errors unchanged.
   */
  async request(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    this.#assertOpen();
    if (!params || typeof params !== "object" || Array.isArray(params)) {
      throw new ERROR.INVALID_CONFIGURATION(
        "RPC parameters must be an object.",
      );
    }
    if (this.#rpc) {
      const detached = structuredClone(params);
      return this.#exclusive(() => this.#ownedRequest(method, detached));
    }

    if (params.xdrFormat !== undefined && params.xdrFormat !== "base64") {
      throw new ERROR.UNSUPPORTED_CAPABILITY(
        "This Core facade supports base64 XDR only.",
      );
    }
    if (method === "sendTransaction") {
      if (typeof params.transaction !== "string") {
        throw new ERROR.INVALID_CONFIGURATION(
          "sendTransaction requires base64 transaction XDR.",
        );
      }
      const result = await this.submit(params.transaction);
      const latest = this.latest();
      return {
        status: result.status,
        hash: result.hash,
        latestLedger: latest.sequence,
        latestLedgerCloseTime: rpcNumber(
          latest.closeTime,
          "latestLedgerCloseTime",
        ),
        ...(result.error ? { errorResultXdr: result.error } : {}),
      };
    }
    return this.#exclusive(() => this.#readRequest(method, params));
  }

  async #ownedRequest(method: string, params: JsonObject): Promise<unknown> {
    if (method !== "sendTransaction") return this.#rpc!.request(method, params);
    const { envelopeXdr, response } = await submitViaRpc(
      this.#rpc!,
      params,
      this.networkPassphrase,
      () => {
        this.#uncertain = true;
      },
    );
    this.#envelopes.set(response.hash, envelopeXdr);
    this.#transcript.push({
      kind: "submit",
      envelopeXdr,
      status: response.status,
    });
    return response;
  }

  #rpcRange() {
    const latest = this.latest(), oldest = ledger(this.#records[0]);
    return {
      latestLedger: latest.sequence,
      latestLedgerCloseTime: rpcNumber(
        latest.closeTime,
        "latestLedgerCloseTime",
      ),
      oldestLedger: oldest.sequence,
      oldestLedgerCloseTime: rpcNumber(
        oldest.closeTime,
        "oldestLedgerCloseTime",
      ),
    };
  }

  #readRequest(method: string, params: JsonObject): unknown {
    const latest = this.latest();
    const oldest = ledger(this.#records[0]);
    switch (method) {
      case "getHealth":
        return {
          status: "healthy",
          latestLedger: latest.sequence,
          oldestLedger: oldest.sequence,
          ledgerRetentionWindow: this.#records.length,
        };
      case "getNetwork":
        return {
          passphrase: this.networkPassphrase,
          protocolVersion: String(latest.protocolVersion),
        };
      case "getVersionInfo":
        return {
          version: "colibri-core-facade",
          commitHash: "",
          buildTimestamp: "",
          captiveCoreVersion: this.version,
          protocolVersion: latest.protocolVersion,
          commit_hash: "",
          build_timestamp: "",
          captive_core_version: this.version,
          protocol_version: latest.protocolVersion,
        };
      case "getLatestLedger":
        return { ...latest, protocolVersion: String(latest.protocolVersion) };
      case "getTransaction":
        return this.#rpcTransaction(params);
      case "getLedgerEntries":
        return this.#rpcEntries(params, latest);
      case "getLedgers":
        return this.#rpcLedgers(params, latest, oldest);
      default:
        throw new ERROR.UNSUPPORTED_CAPABILITY(
          `Core facade does not implement ${method}; official stellar-rpc is not running.`,
        );
    }
  }

  #rpcTransaction(params: JsonObject): unknown {
    if (typeof params.hash !== "string") {
      throw new ERROR.INVALID_CONFIGURATION("getTransaction requires a hash.");
    }
    const result = this.transaction(params.hash);
    return {
      ...this.#rpcRange(),
      txHash: params.hash,
      ...result,
      ...(result.status === "NOT_FOUND" ? {} : {
        createdAt: rpcNumber(result.createdAt, "createdAt"),
      }),
    };
  }

  async #rpcEntries(params: JsonObject, latest: CoreLedger): Promise<unknown> {
    if (!Array.isArray(params.keys) || params.keys.length > 200) {
      throw new ERROR.INVALID_CONFIGURATION(
        "getLedgerEntries requires at most 200 keys.",
      );
    }
    const encodedKeys = params.keys.map(String);
    const keys = encodedKeys.map((value) => {
      try {
        return xdr.LedgerKey.fromXDR(String(value), "base64");
      } catch (cause) {
        throw new ERROR.INVALID_CONFIGURATION(
          "Malformed ledger key XDR.",
          cause,
        );
      }
    });
    if (this.#manifest.testRuntime) {
      const result = await this.#inspectStorage(copyStorageKeys(keys), latest);
      const entries = rpcStorageEntries(result.entries, encodedKeys);
      return { entries, latestLedger: latest.sequence };
    }
    const entries = [];
    for (const [index, key] of keys.entries()) {
      const value = encodedKeys[index];
      if (key.type !== "account") {
        throw new ERROR.UNSUPPORTED_CAPABILITY(
          "The Core facade only indexes observed account ledger entries.",
        );
      }
      const address = Address.fromScAddress(
        xdr.ScAddress.scAddressTypeAccount(key.value.accountId),
      ).toString();
      const entry = this.#accounts.get(address);
      if (entry) {
        entries.push({
          key: value,
          xdr: base64(entry.data.toXDR()),
          lastModifiedLedgerSeq: entry.lastModifiedLedgerSeq,
        });
      }
    }
    return { entries, latestLedger: latest.sequence };
  }

  #rpcLedgers(
    params: JsonObject,
    latest: CoreLedger,
    oldest: CoreLedger,
  ): unknown {
    const pagination = ledgerPagination(params);
    const start = pagination?.cursor !== undefined
      ? uint32(Number(pagination.cursor), "cursor", 0) + 1
      : uint32(params.startLedger ?? oldest.sequence, "startLedger");
    const limit = uint32(pagination?.limit ?? 50, "pagination limit");
    if (
      limit > 200 || start < oldest.sequence ||
      start > latest.sequence + 1
    ) {
      throw new ERROR.INVALID_CONFIGURATION(
        "Ledger range or pagination limit is outside retained history.",
      );
    }
    const found = this.#records.map(ledger).filter((item) =>
      item.sequence >= start
    ).slice(0, limit);
    return {
      ...this.#rpcRange(),
      ledgers: found.map((item) => ({
        sequence: item.sequence,
        hash: item.id,
        ledgerCloseTime: item.closeTime,
        headerXdr: item.headerHistoryXdr,
        metadataXdr: item.metadataXdr,
      })),
      cursor: String(found.at(-1)?.sequence ?? latest.sequence),
    };
  }

  /** Capture a detached, checksummed replay transcript at a mutation boundary. */
  checkpoint(): Promise<CoreCheckpoint> {
    return this.#exclusive(() => this.#checkpoint());
  }

  #checkpoint(): CoreCheckpoint {
    const body = {
      schema: "colibri.core.replay/1" as const,
      ...(this.#options.testingHighLimits
        ? { testingHighLimits: true as const }
        : {}),
      ...(this.#options.emitClassicEvents === undefined
        ? {}
        : { emitClassicEvents: this.#options.emitClassicEvents }),
      manifest: structuredClone(this.#manifest),
      ...(this.#options.rpc
        ? { rpcManifest: structuredClone(this.#options.rpc.manifest) }
        : {}),
      networkPassphrase: this.networkPassphrase,
      initialProtocol: this.#options.protocolVersion,
      firstCloseTime: String(this.#options.firstCloseTime),
      transcript: structuredClone(this.#transcript),
      ledgerHash: this.latest().id,
    };
    return { ...body, checksum: digest(canonical(body)) };
  }

  #assertSettled(): void {
    assertSettled(this.#checkpoint(), this.#records);
  }

  /**
   * Stop Core at a settled mutation boundary, copy its two databases/bucket files
   * and facade history, then restart and verify the original world. No ledger is
   * closed and no transaction is replayed. Pending transactions/upgrades reject.
   * A restart failure poisons the original world; disposal remains available.
   * The JSON-safe result includes owned RPC storage and excludes external services and process timers.
   * The standalone extension restores held time and verifies a native query snapshot.
   */
  captureState(): Promise<CoreStateSnapshot> {
    return this.#exclusive(async () => {
      this.#assertSettled();
      try {
        await this.#rpc?.stop(true);
      } catch (cause) {
        this.#uncertain = true;
        throw cause;
      }
      await this.#overlay?.stop();
      await this.#process!.stop();
      let snapshot: CoreStateSnapshot;
      try {
        const body = {
          schema: "colibri.core.state/1" as const,
          checkpoint: this.#checkpoint(),
          recordsXdr: this.#records.map((record) => record.toXDR("base64")),
          files: await captureStateFiles(this.directory, Boolean(this.#rpc)),
        };
        snapshot = validateState({ ...body, checksum: digest(canonical(body)) })
          .snapshot;
      } catch (cause) {
        if (cause instanceof ERROR.CoreProviderError) throw cause;
        throw new ERROR.INVALID_CHECKPOINT(
          "Cannot capture stopped Core storage.",
          cause,
        );
      } finally {
        await this.#resumeStoredLedger();
      }
      return snapshot;
    });
  }

  async #resumeStoredLedger(): Promise<void> {
    try {
      await this.#start(await this.#configure());
      await this.#verifyStoredLedger();
      await this.#startRpc();
    } catch (cause) {
      this.#uncertain = true;
      throw cause;
    }
  }

  /**
   * Validate physical state, stage the exact executable, and start a new isolated
   * world directly from captured databases/buckets. Verify the canonical ledger
   * hash before exposing the restored facade. No transcript replay takes place.
   * Failure disposes only the new world; the snapshot and source are unchanged.
   */
  static async fromState(
    value: unknown,
    options: Omit<
      CoreEnvOptions,
      | "protocolVersion"
      | "networkPassphrase"
      | "firstCloseTime"
      | "testingHighLimits"
      | "emitClassicEvents"
    >,
  ): Promise<CoreEnv> {
    const state = validateState(value);
    const checkpoint = state.snapshot.checkpoint;
    CoreEnv.#validateRpcRestore(checkpoint, options);
    if (
      canonical(validateManifest(options.manifest)) !==
        canonical(checkpoint.manifest)
    ) {
      throw new ERROR.INVALID_CHECKPOINT(
        "Physical restore requires the exact captured executable manifest.",
      );
    }
    return await CoreEnv.#create({
      ...options,
      protocolVersion: checkpoint.initialProtocol,
      networkPassphrase: checkpoint.networkPassphrase,
      firstCloseTime: BigInt(checkpoint.firstCloseTime),
      testingHighLimits: checkpoint.testingHighLimits,
      emitClassicEvents: checkpoint.emitClassicEvents,
    }, state);
  }

  static #validateRpcRestore(
    snapshot: CoreCheckpoint,
    options: Pick<CoreEnvOptions, "rpc">,
  ): void {
    const expected = snapshot.rpcManifest ?? null;
    const actual = options.rpc
      ? validateRpcManifest(options.rpc.manifest)
      : null;
    if (canonical(expected) !== canonical(actual)) {
      throw new ERROR.INVALID_CHECKPOINT(
        "Restore requires the exact captured RPC manifest or its original absence.",
      );
    }
  }

  /** Persist a JSON snapshot; the caller chooses and owns the destination. */
  async saveCheckpoint(path: string): Promise<void> {
    const snapshot = await this.checkpoint();
    try {
      await writeFile(path, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
    } catch (cause) {
      throw new ERROR.INVALID_CHECKPOINT(
        "Cannot save the Core checkpoint.",
        cause,
      );
    }
  }

  /**
   * Validate completely, create a new world and replay. Failure disposes only
   * the new world. The caller's existing world is never partly restored.
   */
  static async fromCheckpoint(
    value: unknown,
    options: Omit<
      CoreEnvOptions,
      | "protocolVersion"
      | "networkPassphrase"
      | "firstCloseTime"
      | "testingHighLimits"
      | "emitClassicEvents"
    >,
  ): Promise<CoreEnv> {
    const snapshot = validateCheckpoint(value);
    CoreEnv.#validateRpcRestore(snapshot, options);
    if (
      canonical(validateManifest(options.manifest)) !==
        canonical(snapshot.manifest)
    ) {
      throw new ERROR.INVALID_CHECKPOINT(
        "Replay requires the exact checkpoint executable manifest.",
      );
    }
    const env = await CoreEnv.create({
      ...options,
      protocolVersion: snapshot.initialProtocol,
      networkPassphrase: snapshot.networkPassphrase,
      firstCloseTime: BigInt(snapshot.firstCloseTime),
      testingHighLimits: snapshot.testingHighLimits,
      emitClassicEvents: snapshot.emitClassicEvents,
    });
    try {
      for (const step of snapshot.transcript) {
        if (step.kind === "submit") {
          const result = await env.submit(step.envelopeXdr);
          if (result.status !== step.status) {
            throw new ERROR.INVALID_CHECKPOINT(
              "Transaction queue response diverged during replay.",
            );
          }
        } else if (step.kind === "close") {
          await env.close(BigInt(step.closeTime));
        } else await env.upgrade(step.patch);
      }
      if (env.latest().id !== snapshot.ledgerHash) {
        throw new ERROR.INVALID_CHECKPOINT(
          "Canonical ledger hash diverged during checkpoint replay.",
        );
      }
      return env;
    } catch (cause) {
      try {
        await env.dispose();
      } catch (cleanup) {
        throw new ERROR.PROCESS_FAILURE(
          "Core replay and disposal failed.",
          new AggregateError([cause, cleanup]),
        );
      }
      throw cause;
    }
  }

  /** Create an independent process whose replayed canonical ledger hash matches. */
  async fork(): Promise<CoreEnv> {
    return CoreEnv.fromCheckpoint(await this.checkpoint(), {
      ...this.#options,
      binary: this.#binary,
      ...(this.#options.rpc
        ? {
          rpc: {
            ...this.#options.rpc,
            binary: join(this.directory, "stellar-rpc"),
          },
        }
        : {}),
      libraryDirectory: this.#manifest.libraries
        ? join(this.directory, "lib")
        : undefined,
      cacheDirectory: undefined,
    });
  }

  /** Idempotently drain accepted mutations, terminate Core and remove owned state. */
  dispose(): Promise<void> {
    if (this.#disposal) return this.#disposal;
    this.#accepting = false;
    this.#disposal = this.#tail.then(async () => {
      const failures: unknown[] = [];
      for (
        const stop of [
          () => this.#rpc?.stop(),
          () => this.#overlay?.dispose(),
          () => this.#process?.stop(),
        ]
      ) {
        try {
          await stop();
        } catch (cause) {
          failures.push(cause);
        }
      }
      this.#disposed = true;
      try {
        if (this.#options.keepDirectory) {
          const result = this.#process?.exited();
          try {
            if (result) {
              await writeFile(
                join(this.directory, "process-stderr.log"),
                result.stderr,
                { mode: 0o600 },
              );
            }
          } finally {
            await rm(join(this.directory, "core.cfg"), { force: true });
          }
        } else await rm(this.directory, { recursive: true, force: true });
      } catch (cause) {
        failures.push(cause);
      }
      if (failures.length) {
        throw new ERROR.PROCESS_FAILURE(
          "Core disposal encountered errors after attempting every owned resource.",
          new AggregateError(failures),
        );
      }
    });
    return this.#disposal;
  }

  /** Dispose when used with JavaScript's `await using`. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.dispose();
  }
}

export { Asset, Operation };
