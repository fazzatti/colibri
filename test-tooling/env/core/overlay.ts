import { Buffer } from "node:buffer";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Keypair } from "stellar-sdk";
import * as ERROR from "@/env/core/error.ts";
import { command, CoreProcess, loopbackPorts } from "@/env/core/runtime.ts";
import { writeStateFiles } from "@/env/core/state.ts";
import type { CoreStateFile } from "@/env/core/types.ts";
import { digest } from "@/env/core/validation.ts";

/** Exact native identity used by the validator and reader barriers. @internal */
export interface OverlayLedger {
  hash?: string;
  num: number;
  version: number;
  closeTime: number;
}

/** The provider's existing bounded administrative transport. @internal */
export type OverlayAdmin = (
  port: number,
  method: string,
  params?: Record<string, string | number>,
) => Promise<unknown>;

/** Package-owned reader driven by the validator's real signed SCP messages. @internal */
export class OverlayReader {
  #process?: CoreProcess;
  private constructor(
    readonly directory: string,
    readonly publicKey: string,
    private readonly binary: string,
    private readonly port: number,
    private readonly validatorPeer: number,
    private readonly network: string,
    private readonly timeout: number,
    private readonly api: OverlayAdmin,
    private readonly environment: Record<string, string>,
  ) {}

  static async configure(
    directory: string,
    binary: string,
    network: string,
    validator: string,
    validatorPeer: number,
    queryPort: number,
    timeout: number,
    api: OverlayAdmin,
    environment: Record<string, string> = {},
    testingHighLimits = false,
    excludedPorts: readonly number[] = [],
    emitClassicEvents?: boolean,
  ): Promise<OverlayReader> {
    const root = join(directory, "reader");
    await mkdir(root, { recursive: true, mode: 0o700 });
    const [port, peer] = await loopbackPorts(2, [
      ...new Set([queryPort, validatorPeer, ...excludedPorts]),
    ]);
    const node = Keypair.fromRawEd25519Seed(
      Buffer.from(digest(`${network}/reader`), "hex"),
    );
    const config = `TESTING_SOROBAN_HIGH_LIMIT_OVERRIDE=${testingHighLimits}\n${
      emitClassicEvents === undefined
        ? ""
        : `EMIT_CLASSIC_EVENTS=${emitClassicEvents}\n`
    }NETWORK_PASSPHRASE=${JSON.stringify(network)}
NODE_SEED=${JSON.stringify(node.secret())}
NODE_IS_VALIDATOR=false
RUN_STANDALONE=false
MANUAL_CLOSE=false
UNSAFE_QUORUM=true
FAILURE_SAFETY=0
PEER_PORT=${peer}
HTTP_PORT=${port}
PUBLIC_HTTP_PORT=false
HTTP_QUERY_PORT=${queryPort}
PREFERRED_PEERS_ONLY=true
PREFERRED_PEER_KEYS=[${JSON.stringify(validator)}]
DATABASE=${JSON.stringify(`sqlite3://${root}/core.db`)}
BUCKET_DIR_PATH=${JSON.stringify(join(root, "buckets"))}
LOG_FILE_PATH=${JSON.stringify(join(root, "core.log"))}
[QUORUM_SET]
THRESHOLD_PERCENT=100
VALIDATORS=[${JSON.stringify(validator)}]
[HISTORY.local]
get="false"
`;
    await writeFile(join(root, "core.cfg"), config, { mode: 0o600 });
    return new OverlayReader(
      root,
      node.publicKey(),
      binary,
      port,
      validatorPeer,
      network,
      timeout,
      api,
      environment,
    );
  }

  #args(): string[] {
    return ["--conf", join(this.directory, "core.cfg"), "--ll", "ERROR"];
  }

  async initialize(files?: readonly CoreStateFile[]): Promise<void> {
    if (files) await writeStateFiles(this.directory, files);
    else {
      await command(
        this.binary,
        ["new-db", ...this.#args()],
        this.directory,
        this.timeout,
        this.environment,
      );
    }
  }

  async #info(): Promise<OverlayLedger> {
    const result = await this.api(this.port, "info") as {
      info?: { network?: string; ledger?: OverlayLedger };
    };
    const ledger = result?.info?.ledger;
    if (
      result?.info?.network !== this.network || !ledger ||
      typeof ledger.hash !== "string" ||
      !Number.isSafeInteger(ledger.num) ||
      !Number.isSafeInteger(ledger.version) ||
      !Number.isSafeInteger(ledger.closeTime)
    ) {
      throw new ERROR.INVALID_METADATA(
        "Overlay reader returned an invalid ledger/network.",
      );
    }
    return ledger;
  }

  #assertRunning(): void {
    const exited = this.#process?.exited();
    if (exited) {
      throw new ERROR.PROCESS_FAILURE(
        `Overlay reader exited (${exited.code}): ${exited.stderr}`,
        exited.error,
      );
    }
  }

  async start(expected: OverlayLedger): Promise<void> {
    this.#process = new CoreProcess(
      this.binary,
      [
        "run",
        "--colibri-ledger-clock",
        ...this.#args(),
        "--metadata-output-stream",
        join(this.directory, "meta.xdr"),
      ],
      this.directory,
      this.environment,
    );
    await this.waitFor(expected);
    await this.api(this.port, "connect", {
      peer: "127.0.0.1",
      port: this.validatorPeer,
    });
    const deadline = performance.now() + this.timeout;
    for (;;) {
      this.#assertRunning();
      const peers = await this.api(this.port, "peers") as {
        authenticated_peers?: { outbound?: unknown[] };
      };
      if (peers?.authenticated_peers?.outbound?.length) return;
      if (performance.now() >= deadline) {
        throw new ERROR.PROCESS_FAILURE(
          "Overlay reader peer authentication deadline exceeded.",
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  async waitFor(expected: OverlayLedger): Promise<void> {
    const deadline = performance.now() + this.timeout;
    let cause: unknown;
    for (;;) {
      this.#assertRunning();
      try {
        const actual = await this.#info();
        if (
          actual.hash === expected.hash && actual.num === expected.num &&
          actual.version === expected.version &&
          actual.closeTime === expected.closeTime
        ) return;
        cause = actual;
      } catch (error) {
        cause = error;
      }
      if (performance.now() >= deadline) {
        throw new ERROR.INVALID_METADATA(
          "Overlay reader did not apply the exact validator ledger before its deadline.",
          cause,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  async prepare(before: OverlayLedger, nextTime: string): Promise<void> {
    await this.waitFor(before);
    const response = await this.api(this.port, "manualclose", {
      prepare: "true",
      ledgerSeq: before.num + 1,
      closeTime: nextTime,
    });
    if (response !== "Prepared fixture ledger time; no ledger was applied") {
      throw new ERROR.ADMIN_FAILURE(
        "Overlay reader did not acknowledge time preparation.",
      );
    }
  }

  async stop(): Promise<void> {
    await this.#process?.stop();
  }

  async dispose(): Promise<void> {
    await this.stop();
    await rm(join(this.directory, "core.cfg"), { force: true });
  }
}
