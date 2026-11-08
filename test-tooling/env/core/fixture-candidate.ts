import { Buffer } from "node:buffer";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hash, Keypair, xdr } from "stellar-sdk";
import * as ERROR from "@/env/core/error.ts";
import { vector } from "@/env/engine/codec.ts";
import { inspectEntries } from "@/env/core/storage.ts";
import type { CoreStorageFixtureResult } from "@/env/core/fixture-types.ts";
import { readEntries } from "@/env/core/entries.ts";
import type {
  CapturedInput,
  hostDelta,
  HostInput,
} from "@/env/core/fixture-host.ts";
import { seedFixtureRpc } from "@/env/core/fixture-rpc.ts";
import { createCoreFixtureSnapshot } from "@/env/core/fixture-state.ts";
import { captureStateFiles, writeStateFiles } from "@/env/core/state.ts";
import {
  command,
  CoreProcess,
  loopbackPorts,
  stageExecutable,
} from "@/env/core/runtime.ts";
import { digest } from "@/env/core/validation.ts";
import type {
  CoreCheckpoint,
  CoreEnvOptions,
  CoreStateSnapshot,
  CoreStorageEntry,
} from "@/env/core/types.ts";
import type { CoreFixtureSnapshot } from "@/env/core/fixture-types.ts";

/** Validated fixed-ledger fixture context. @internal */
export interface FixtureContext {
  previous: CoreStateSnapshot | CoreFixtureSnapshot;
  config: CoreCheckpoint;
  before: { id: string; sequence: number; closeTime: string };
  envelope: xdr.LedgerCloseMeta;
}
/** Disposable standalone importer. Publication only returns a stopped snapshot. @internal */
export class FixtureCandidate {
  private process?: CoreProcess;
  private port = 0;
  private peer = 0;
  private query = 0;
  private constructor(
    private readonly context: FixtureContext,
    private readonly options: CoreEnvOptions,
    private readonly staged: Awaited<ReturnType<typeof stageExecutable>>,
  ) {}
  static async create(
    context: FixtureContext,
    options: CoreEnvOptions,
  ): Promise<FixtureCandidate> {
    const candidate = new FixtureCandidate(
      context,
      options,
      await stageExecutable(options),
    );
    try {
      await candidate.initialize();
      return candidate;
    } catch (cause) {
      await candidate.dispose();
      throw cause;
    }
  }
  private async initialize(): Promise<void> {
    const version = await command(
      this.staged.binary,
      ["version"],
      this.staged.directory,
      this.options.startupTimeoutMs!,
      this.staged.environment,
    );
    if (
      version.stdout.trim().split(/\r?\n/)[0] !== this.options.manifest.version
    ) {
      throw new ERROR.EXECUTABLE_MISMATCH(
        "Fixture Core version differs from manifest.",
      );
    }
    await writeStateFiles(this.staged.directory, this.context.previous.files);
    [this.port, this.query, this.peer] = await loopbackPorts(3);
    const node = Keypair.fromRawEd25519Seed(
      Buffer.from(
        digest(this.context.config.networkPassphrase + "/node"),
        "hex",
      ),
    );
    const configuration = `TESTING_SOROBAN_HIGH_LIMIT_OVERRIDE=${
      this.context.config.testingHighLimits ?? false
    }
NETWORK_PASSPHRASE=${JSON.stringify(this.context.config.networkPassphrase)}
NODE_SEED=${JSON.stringify(node.secret() + " self")}
NODE_IS_VALIDATOR=true
RUN_STANDALONE=true
MANUAL_CLOSE=true
UNSAFE_QUORUM=true
FAILURE_SAFETY=0
PEER_PORT=${this.peer}
HTTP_PORT=${this.port}
HTTP_QUERY_PORT=${this.query}
PUBLIC_HTTP_PORT=false
DATABASE=${
      JSON.stringify("sqlite3://" + join(this.staged.directory, "core.db"))
    }
BUCKET_DIR_PATH=${JSON.stringify(join(this.staged.directory, "buckets"))}
LOG_FILE_PATH=${JSON.stringify(join(this.staged.directory, "core.log"))}
[QUORUM_SET]
THRESHOLD_PERCENT=100
VALIDATORS=["$self"]
`;
    await writeFile(join(this.staged.directory, "core.cfg"), configuration, {
      mode: 0o600,
    });
    await this.start(this.context.before.id);
  }
  async api(
    method: string,
    params: Record<string, string> = {},
  ): Promise<
    {
      exception?: string;
      oldHash?: string;
      newHash?: string;
      ledger?: number;
      closeTime?: number;
      requiresRestart?: boolean;
      changedCount?: number;
      operation?: string;
      settlement?: string;
      info?: {
        network?: string;
        ledger?: { hash?: string; num?: number; closeTime?: number };
      };
    }
  > {
    const response = await fetch(
      `http://127.0.0.1:${this.port}/${method}?${new URLSearchParams(params)}`,
      { signal: AbortSignal.timeout(this.options.requestTimeoutMs!) },
    );
    if (!response.ok) {
      throw new ERROR.ADMIN_FAILURE("Fixture Core HTTP failure.");
    }
    const result = await response.json();
    if (result.exception) {
      throw new ERROR.ADMIN_FAILURE(String(result.exception));
    }
    return result;
  }
  async start(expected: string): Promise<void> {
    this.process = new CoreProcess(
      this.staged.binary,
      [
        "run",
        "--colibri-explicit-clock",
        "--conf",
        join(this.staged.directory, "core.cfg"),
        "--ll",
        "ERROR",
      ],
      this.staged.directory,
      this.staged.environment,
    );
    const deadline = performance.now() + this.options.startupTimeoutMs!;
    for (;;) {
      if (this.process.exited()) {
        throw new ERROR.PROCESS_FAILURE(
          "Fixture candidate exited.",
          this.process.exited(),
        );
      }
      let info;
      try {
        info = await this.api("info");
      } catch { /* startup readiness */ }
      if (info?.info?.ledger?.hash === expected) {
        if (
          info.info.network !== this.context.config.networkPassphrase ||
          info.info.ledger.num !== this.context.before.sequence ||
          String(info.info.ledger.closeTime) !== this.context.before.closeTime
        ) {
          throw new ERROR.INVALID_CHECKPOINT(
            "Fixture candidate changed network, ledger or time.",
          );
        }
        return;
      }
      if (performance.now() >= deadline) {
        throw new ERROR.PROCESS_FAILURE(
          "Fixture candidate readiness deadline.",
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  async input(
    keys: xdr.LedgerKey[],
    source: xdr.AccountId,
    fn: xdr.HostFunction,
  ): Promise<HostInput> {
    return { ...await this.capture(keys), source, function: fn };
  }
  async capture(keys: xdr.LedgerKey[]): Promise<CapturedInput> {
    const entries = await readEntries(
      this.query,
      keys,
      this.context.before.sequence,
      this.options.requestTimeoutMs!,
    );
    const absentPersistent = keys.filter((key, index) =>
      !entries[index] &&
      (key.type === "contractCode" || (key.type === "contractData" &&
        key.value.durability === xdr.ContractDataDurability.persistent))
    );
    if (
      absentPersistent.length &&
      (await inspectEntries(
        this.query,
        absentPersistent,
        this.context.before.sequence,
        this.options.requestTimeoutMs!,
      ))
        .some((entry) => entry.state === "archived")
    ) {
      throw new ERROR.UNSUPPORTED_CAPABILITY(
        "Restore archived storage before a resident fixture call.",
      );
    }
    const ttls = await readEntries(
      this.query,
      keys.filter((k) => k.type === "contractData" || k.type === "contractCode")
        .map((k) =>
          xdr.LedgerKey.ttl(new xdr.LedgerKeyTtl({ keyHash: hash(k.toXDR()) }))
        ),
      this.context.before.sequence,
      this.options.requestTimeoutMs!,
    );
    const settingKeys = Object.values(xdr.ConfigSettingId).filter((v) =>
      v && typeof v === "object" && "value" in v
    ).map((configSettingId) =>
      xdr.LedgerKey.configSetting(
        new xdr.LedgerKeyConfigSetting({
          configSettingId: configSettingId as xdr.ConfigSettingId,
        }),
      )
    );
    const settings = (await readEntries(
      this.query,
      settingKeys,
      this.context.before.sequence,
      this.options.requestTimeoutMs!,
    ))
      .filter((v): v is xdr.LedgerEntry => v !== null);
    let ti = 0;
    return {
      sequence: this.context.before.sequence,
      timestamp: BigInt(this.context.before.closeTime),
      networkPassphrase: this.context.config.networkPassphrase,
      settings,
      entries: keys.map((key, n) => ({
        key,
        entry: entries[n],
        ...((key.type === "contractData" || key.type === "contractCode")
          ? { ttlEntry: ttls[ti++] }
          : {}),
      })),
    };
  }
  async apply(
    delta: Pick<Awaited<ReturnType<typeof hostDelta>>, "changes" | "entries">,
  ): Promise<CoreFixtureSnapshot> {
    const receipt = await this.api("colibri-import-delta", {
      changes: Buffer.from(delta.changes).toString("base64"),
      expectedHash: this.context.before.id,
      revision: "1",
    });
    if (
      typeof receipt.newHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(receipt.newHash) ||
      receipt.oldHash !== this.context.before.id ||
      receipt.newHash === this.context.before.id ||
      receipt.ledger !== this.context.before.sequence ||
      String(receipt.closeTime) !== this.context.before.closeTime ||
      receipt.requiresRestart !== true
    ) throw new ERROR.INVALID_METADATA("Invalid native fixture delta receipt.");
    await this.process!.stop();
    await this.start(receipt.newHash!);
    const actual = await readEntries(
      this.query,
      delta.entries.map((e) => e.key),
      this.context.before.sequence,
      this.options.requestTimeoutMs!,
    );
    if (
      actual.some((e, n) =>
        e?.toXDR("base64") !== delta.entries[n].after?.toXDR("base64")
      )
    ) {
      throw new ERROR.INVALID_CHECKPOINT(
        "Native fixture entries differ from host effects.",
      );
    }
    return await this.publish(receipt.newHash!);
  }
  private async publish(newHash: string): Promise<CoreFixtureSnapshot> {
    await this.process!.stop();
    const changed = await captureStateFiles(this.staged.directory);
    // Captive Core starts from the same exact stopped validator state.
    const captive = changed.map((file) => ({
      ...file,
      path: "rpc/captive/captive-core/" +
        (file.path.startsWith("core")
          ? file.path.replace(/^core/, "stellar")
          : file.path),
    }));
    await rm(join(this.staged.directory, "rpc/captive/captive-core"), {
      recursive: true,
      force: true,
    });
    await writeStateFiles(this.staged.directory, captive);
    const header = await seedFixtureRpc(
      join(this.staged.directory, "rpc/rpc.sqlite"),
      join(this.staged.directory, "core.db"),
      this.context.envelope,
      newHash,
    );
    const snapshot = createCoreFixtureSnapshot({
      previous: this.context.previous,
      checkpointHeaderXdr: header,
      files: await captureStateFiles(this.staged.directory, true),
    });
    return snapshot;
  }
  async maintain(
    operation: "archiveExpired" | "restore",
    keys: xdr.LedgerKey[],
  ): Promise<CoreStorageFixtureResult> {
    const inspect = () =>
      inspectEntries(
        this.query,
        keys,
        this.context.before.sequence,
        this.options.requestTimeoutMs!,
      );
    const before = await inspect();
    if (
      operation === "restore" && keys.some((key) => !persistentFixtureKey(key))
    ) {
      throw new ERROR.INVALID_CONFIGURATION(
        "Temporary storage cannot be restored.",
      );
    }
    const expectedCount =
      before.filter((entry) =>
        selectedFixtureTransition(operation, entry.state)
      ).length;
    const receipt = await this.api("colibri-storage-fixture", {
      operation,
      keys: Buffer.from(vector(keys.map((key) => key.toXDR()))).toString(
        "base64",
      ),
      expectedHash: this.context.before.id,
    });
    const newHash = fixtureStorageReceipt(
      receipt,
      this.context.before,
      operation,
      expectedCount,
    );
    if (!expectedCount) {
      return {
        changedCount: 0,
        snapshot: this.context.previous,
        settlement: { kind: "none" },
      };
    }
    await this.process!.stop();
    await this.start(newHash);
    const after = await inspect();
    verifyFixtureStorageTransition(operation, before, after);
    return {
      changedCount: expectedCount,
      snapshot: await this.publish(newHash),
      settlement: { kind: "none" },
    };
  }
  async dispose(): Promise<void> {
    await this.process?.stop();
    if (!this.options.keepDirectory) {
      await rm(this.staged.directory, { recursive: true, force: true });
    }
  }
}

function persistentFixtureKey(key: xdr.LedgerKey): boolean {
  return key.type === "contractCode" ||
    (key.type === "contractData" &&
      key.value.durability === xdr.ContractDataDurability.persistent);
}
function selectedFixtureTransition(
  operation: "archiveExpired" | "restore",
  state: CoreStorageEntry["state"],
): boolean {
  return operation === "archiveExpired"
    ? state === "expired"
    : state === "expired" || state === "archived";
}
function fixtureStorageReceipt(
  receipt: Awaited<ReturnType<FixtureCandidate["api"]>>,
  expected: FixtureContext["before"],
  operation: "archiveExpired" | "restore",
  expectedCount: number,
): string {
  if (
    receipt.oldHash !== expected.id ||
    typeof receipt.newHash !== "string" ||
    !/^[a-f0-9]{64}$/.test(receipt.newHash) ||
    receipt.ledger !== expected.sequence ||
    String(receipt.closeTime) !== expected.closeTime ||
    receipt.changedCount !== expectedCount ||
    receipt.operation !== operation ||
    receipt.settlement !== "none" ||
    receipt.requiresRestart !== (expectedCount > 0) ||
    (receipt.newHash !== expected.id) !== (expectedCount > 0)
  ) {
    throw new ERROR.INVALID_METADATA(
      "Invalid native storage fixture receipt.",
    );
  }
  return receipt.newHash;
}
function verifyFixtureStorageTransition(
  operation: "archiveExpired" | "restore",
  before: readonly CoreStorageEntry[],
  after: readonly CoreStorageEntry[],
): void {
  for (const [index, old] of before.entries()) {
    const current = after[index];
    const changes = selectedFixtureTransition(operation, old.state);
    const expectedState = !changes
      ? old.state
      : operation === "restore"
      ? "live"
      : persistentFixtureKey(old.key)
      ? "archived"
      : "missing";
    if (
      current.state !== expectedState ||
      (old.state !== "missing" && current.state !== "missing" &&
        current.entry.data.toXDR("base64") !== old.entry.data.toXDR("base64"))
    ) {
      throw new ERROR.INVALID_CHECKPOINT(
        "Native storage fixture differs from requested transition.",
      );
    }
  }
}
