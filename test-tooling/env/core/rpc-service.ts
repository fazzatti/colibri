import { mkdir, readFile, writeFile } from "node:fs/promises";
import { arch, platform } from "node:os";
import { join } from "node:path";
import * as ERROR from "@/env/core/error.ts";
import { CoreHistory, shellPath } from "@/env/core/history.ts";
import { command, CoreProcess, loopbackPorts } from "@/env/core/runtime.ts";
import type { OverlayAdmin, OverlayLedger } from "@/env/core/overlay.ts";
import type { CoreEnvOptions, CoreRpcOptions } from "@/env/core/types.ts";
import { digest, validateRpcManifest } from "@/env/core/validation.ts";

/** Validate identity and compatibility before any Core or RPC process starts. */
export async function readRpcExecutable(options: CoreEnvOptions): Promise<
  { options: CoreRpcOptions; bytes: Uint8Array } | undefined
> {
  if (options.rpc === undefined) return;
  if (
    !options.rpc || typeof options.rpc.binary !== "string" ||
    !options.rpc.binary
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Owned RPC requires an explicit binary and manifest.",
    );
  }
  const manifest = validateRpcManifest(options.rpc.manifest);
  if (
    options.manifest.testRuntime !== "colibri-overlay-v1" ||
    !manifest.protocols.includes(options.protocolVersion)
  ) {
    throw new ERROR.UNSUPPORTED_CAPABILITY(
      "Owned RPC requires a qualified overlay runtime and protocol.",
    );
  }
  if (manifest.platform !== platform() || manifest.architecture !== arch()) {
    throw new ERROR.EXECUTABLE_MISMATCH(
      "RPC executable target differs from this runtime.",
    );
  }
  let bytes: Uint8Array;
  try {
    bytes = await readFile(options.rpc.binary);
  } catch (cause) {
    throw new ERROR.EXECUTABLE_MISMATCH(
      "Cannot read the explicitly configured RPC executable.",
      cause,
    );
  }
  if (digest(bytes) !== manifest.sha256) {
    throw new ERROR.EXECUTABLE_MISMATCH(
      "RPC executable SHA-256 differs from its manifest; nothing was executed.",
    );
  }
  return { options: { binary: options.rpc.binary, manifest }, bytes };
}

/** Own upstream RPC, its captive Core process group and a loopback history server. */
export class CoreRpcService {
  readonly history: CoreHistory;
  #process?: CoreProcess;
  #port = 0;
  #captivePort = 0;
  #started = false;
  constructor(
    private readonly directory: string,
    private readonly core: string,
    private readonly options: CoreEnvOptions,
    private readonly environment: Record<string, string>,
    private readonly api: OverlayAdmin,
  ) {
    this.history = new CoreHistory(join(directory, "history"));
  }

  async stage(bytes: Uint8Array): Promise<void> {
    const binary = join(this.directory, "stellar-rpc");
    await writeFile(binary, bytes, { flag: "wx", mode: 0o700 });
    const version = await command(
      binary,
      ["version"],
      this.directory,
      this.options.startupTimeoutMs!,
      this.environment,
    );
    if (
      version.stdout.trim().split(/\r?\n/)[0] !==
        this.options.rpc!.manifest.version
    ) {
      throw new ERROR.EXECUTABLE_MISMATCH(
        "RPC version differs from the executable manifest.",
      );
    }
  }

  async start(
    validator: string,
    peer: number,
    admin: number,
    expected: OverlayLedger,
  ): Promise<void> {
    const root = join(this.directory, "rpc");
    await mkdir(root, { recursive: true, mode: 0o700 });
    const archive = await this.history.start();
    const ports = await loopbackPorts(4, [peer, admin]);
    [this.#port, this.#captivePort] = ports;
    const [query, captivePeer] = ports.slice(2);
    const config = join(root, "captive.cfg"),
      launcher = join(root, "core-launcher.sh");
    await writeFile(
      config,
      `TESTING_SOROBAN_HIGH_LIMIT_OVERRIDE=${
        this.options.testingHighLimits ?? false
      }\nUNSAFE_QUORUM=true\nFAILURE_SAFETY=0\nPUBLIC_HTTP_PORT=false\nPEER_PORT=${captivePeer}\nPREFERRED_PEERS=["127.0.0.1:${peer}"]\n[QUORUM_SET]\nTHRESHOLD_PERCENT=100\nVALIDATORS=[${
        JSON.stringify(validator)
      }]\n${this.history.configuration(true)}`,
      { mode: 0o600 },
    );
    await writeFile(
      launcher,
      `#!/bin/sh\nfor argument in "$@"; do\n  if [ "$argument" = run ]; then exec ${
        shellPath(this.core)
      } "$@" --colibri-ledger-clock; fi\ndone\nexec ${
        shellPath(this.core)
      } "$@"\n`,
      { mode: 0o700 },
    );
    this.#process = new CoreProcess(
      join(this.directory, "stellar-rpc"),
      [
        "--endpoint",
        `127.0.0.1:${this.#port}`,
        "--stellar-core-binary-path",
        launcher,
        "--stellar-core-url",
        `http://127.0.0.1:${admin}`,
        "--captive-core-config-path",
        config,
        "--captive-core-storage-path",
        join(root, "captive"),
        "--stellar-captive-core-http-port",
        String(this.#captivePort),
        "--stellar-captive-core-http-query-port",
        String(query),
        "--stellar-captive-core-http-query-thread-pool-size",
        "1",
        "--history-archive-urls",
        archive,
        "--network-passphrase",
        this.options.networkPassphrase!,
        "--db-path",
        join(root, "rpc.sqlite"),
        "--max-healthy-ledger-latency",
        "2562047h47m16.854775807s",
        "--preflight-worker-count",
        "1",
        "--preflight-worker-queue-size",
        "4",
        "--ingestion-timeout",
        `${this.options.startupTimeoutMs}ms`,
        "--log-level",
        "error",
      ],
      root,
      this.environment,
      { processGroup: true, stopTimeoutMs: this.options.startupTimeoutMs },
    );
    this.#started = true;
    await this.waitFor(expected, true);
    const network = await this.request("getNetwork", {}) as {
      passphrase?: unknown;
    };
    if (network.passphrase !== this.options.networkPassphrase) {
      throw new ERROR.INVALID_METADATA(
        "RPC network differs from its validator.",
      );
    }
  }

  async request(
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const exited = this.#process?.exited();
    if (!this.#started || exited) {
      throw new ERROR.PROCESS_FAILURE(
        `Owned RPC is not running: ${exited?.stderr ?? "not started"}`,
        exited?.error,
      );
    }
    const response = await fetch(`http://127.0.0.1:${this.#port}/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(this.options.requestTimeoutMs!),
      redirect: "error",
    });
    if (!response.ok) {
      throw new ERROR.ADMIN_FAILURE(
        `Owned RPC returned HTTP ${response.status}.`,
      );
    }
    const value = await response.json();
    if (
      value?.jsonrpc !== "2.0" || value.id !== 1 ||
      ("error" in value) === ("result" in value)
    ) throw new ERROR.ADMIN_FAILURE("Malformed upstream RPC response.");
    if ("error" in value) {
      const error = value.error;
      if (
        !error || typeof error !== "object" ||
        !Number.isInteger(error.code) || typeof error.message !== "string"
      ) throw new ERROR.ADMIN_FAILURE("Malformed upstream RPC error.");
      throw new ERROR.RPC_FAILURE(error);
    }
    return value.result;
  }

  async #info(): Promise<OverlayLedger> {
    const result = await this.api(this.#captivePort, "info") as {
      info?: { network?: string; ledger?: OverlayLedger };
    };
    if (
      result?.info?.network !== this.options.networkPassphrase ||
      !result.info?.ledger
    ) {
      throw new ERROR.INVALID_METADATA(
        "Captive Core returned an invalid network or ledger.",
      );
    }
    return result.info.ledger;
  }

  async #prepare(sequence: number, time: string): Promise<void> {
    const result = await this.api(this.#captivePort, "manualclose", {
      prepare: "true",
      ledgerSeq: sequence,
      closeTime: time,
    });
    if (result !== "Prepared fixture ledger time; no ledger was applied") {
      throw new ERROR.ADMIN_FAILURE(
        "Captive Core did not acknowledge the next fixture time.",
      );
    }
  }

  async prepare(before: OverlayLedger, time: string): Promise<void> {
    if (!this.#started) return;
    await this.waitFor(before);
    await this.#prepare(before.num + 1, time);
  }

  async waitFor(expected: OverlayLedger, bootstrap = false): Promise<void> {
    if (!this.#started) return;
    const end = performance.now() + this.options.startupTimeoutMs!;
    let cause: unknown;
    for (;;) {
      const exited = this.#process!.exited();
      if (exited) {
        throw new ERROR.PROCESS_FAILURE(
          `Owned RPC exited (${exited.code}): ${exited.stderr}`,
          exited.error,
        );
      }
      try {
        const captive = await this.#info();
        if (bootstrap && captive.num < expected.num) {
          await this.#prepare(captive.num + 1, String(expected.closeTime));
        }
        const latest = await this.request("getLatestLedger", {}) as {
          id?: string;
          sequence?: number;
          protocolVersion?: number;
        };
        if (
          latest.id === expected.hash && latest.sequence === expected.num &&
          latest.protocolVersion === expected.version &&
          captive.hash === expected.hash && captive.num === expected.num &&
          captive.version === expected.version &&
          captive.closeTime === expected.closeTime
        ) return;
        cause = { latest, captive, expected };
      } catch (error) {
        cause = error;
      }
      if (performance.now() >= end) {
        throw new ERROR.INVALID_METADATA(
          "RPC/captive Core did not reach the exact validator ledger before the deadline.",
          cause,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  async stop(requireClean = false): Promise<void> {
    this.#started = false;
    const child = this.#process;
    let result;
    try {
      result = await child?.stop();
    } finally {
      await this.history.stop();
    }
    if (result && this.options.keepDirectory) {
      await writeFile(
        join(this.directory, "rpc-process.log"),
        result.stdout + result.stderr,
        { mode: 0o600 },
      );
    }
    if (requireClean && result && (result.code !== 0 || child!.forcedStop())) {
      throw new ERROR.INVALID_CHECKPOINT(
        "RPC did not stop cleanly; its physical state cannot be captured.",
      );
    }
  }
}
