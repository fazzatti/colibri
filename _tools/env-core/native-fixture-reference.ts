import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Keypair, xdr } from "stellar-sdk";
import { vector } from "colibri-env-internal/engine/codec.ts";
import { readEntries } from "colibri-native-core-internal/entries.ts";
import {
  ledger,
  parseMetadata,
} from "colibri-native-core-internal/metadata.ts";
import {
  CoreProcess,
  loopbackPorts,
  stageExecutable,
} from "colibri-native-core-internal/runtime.ts";
import { writeStateFiles } from "colibri-native-core-internal/state.ts";
import type {
  CoreEnvOptions,
  CoreStateSnapshot,
} from "colibri-native-core-internal/types.ts";

/** Incomplete startup replies wait; a matching hash must also match ledger and clock. */
export function fixtureReady(
  value: unknown,
  expected: { id: string; sequence: number; closeTime: string },
): boolean {
  const object = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined;
  const info = object(object(value)?.info);
  const ledger = object(info?.ledger);
  if (ledger?.hash !== expected.id) return false;
  assert.equal(ledger.num, expected.sequence);
  assert.equal(String(ledger.closeTime), expected.closeTime);
  return true;
}

/** Internal actual-Core observer. Synthetic revisions never claim canonical history. */
export class NativeFixtureReference {
  private process?: CoreProcess;
  private head: ReturnType<typeof ledger>;
  private readonly diagnostics: unknown[] = [];
  private constructor(
    private readonly staged: Awaited<ReturnType<typeof stageExecutable>>,
    private readonly ports: number[],
    state: CoreStateSnapshot,
  ) {
    this.head = ledger(
      xdr.LedgerCloseMeta.fromXDR(state.recordsXdr.at(-1)!, "base64"),
    );
  }

  static async create(state: CoreStateSnapshot, options: CoreEnvOptions) {
    // Checkpoints encode the normal false policy by omission; explicit false is not their schema.
    assert.equal(state.checkpoint.testingHighLimits, undefined);
    const staged = await stageExecutable(options);
    const reference = new NativeFixtureReference(
      staged,
      await loopbackPorts(3),
      state,
    );
    try {
      assert(
        reference.head.protocolVersion === 28 ||
          reference.head.protocolVersion === 29,
        "the explicitly supplied fixture adapter must support the selected P28/P29 ledger",
      );
      await writeStateFiles(staged.directory, state.files);
      const node = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(240));
      await writeFile(
        join(staged.directory, "core.cfg"),
        `TESTING_SOROBAN_HIGH_LIMIT_OVERRIDE=false
EMIT_CLASSIC_EVENTS=true
NETWORK_PASSPHRASE=${JSON.stringify(state.checkpoint.networkPassphrase)}
NODE_SEED=${JSON.stringify(node.secret() + " self")}
NODE_IS_VALIDATOR=true
RUN_STANDALONE=true
MANUAL_CLOSE=true
UNSAFE_QUORUM=true
FAILURE_SAFETY=0
HTTP_PORT=${reference.ports[0]}
HTTP_QUERY_PORT=${reference.ports[1]}
PEER_PORT=${reference.ports[2]}
PUBLIC_HTTP_PORT=false
DATABASE=${JSON.stringify("sqlite3://" + join(staged.directory, "core.db"))}
BUCKET_DIR_PATH=${JSON.stringify(join(staged.directory, "buckets"))}
LOG_FILE_PATH=${JSON.stringify(join(staged.directory, "core.log"))}
[QUORUM_SET]
THRESHOLD_PERCENT=100
VALIDATORS=["$self"]
`,
        { mode: 0o600 },
      );
      await reference.start();
      return reference;
    } catch (cause) {
      await reference.dispose();
      throw cause;
    }
  }

  private async api(
    method: string,
    params: Record<string, string> = {},
  ): Promise<unknown> {
    const response = await fetch(
      `http://127.0.0.1:${this.ports[0]}/${method}?${new URLSearchParams(
        params,
      )}`,
      {
        signal: AbortSignal.timeout(10000),
      },
    );
    assert(response.ok, `Core HTTP ${response.status}`);
    const text = await response.text();
    if (!text.trim().startsWith("{")) return text;
    const value = JSON.parse(text);
    assert(!value.exception, value.exception);
    return value;
  }

  private async start() {
    this.process = new CoreProcess(
      this.staged.binary,
      [
        "run",
        "--colibri-explicit-clock",
        "--conf",
        join(this.staged.directory, "core.cfg"),
        "--ll",
        "ERROR",
        "--metadata-output-stream",
        join(this.staged.directory, "meta.xdr"),
      ],
      this.staged.directory,
      this.staged.environment,
    );
    const deadline = performance.now() + 10000;
    for (;;) {
      assert(!this.process.exited(), JSON.stringify(this.process.exited()));
      let result: unknown;
      try {
        result = await this.api("info");
      } catch {
        /* bounded readiness, checked again against the exact ledger identity */
      }
      if (fixtureReady(result, this.head)) return;
      assert(performance.now() < deadline, "Core fixture readiness deadline");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  async entries(keys: xdr.LedgerKey[]) {
    return await readEntries(this.ports[1], keys, this.head.sequence, 10000);
  }

  /** Rejected fixture inputs must preserve the original ledger identity and entry. */
  async verifyRejectedChanges(before: xdr.LedgerEntry, after: xdr.LedgerEntry) {
    const encode = (state: xdr.LedgerEntry) =>
      btoa(String.fromCharCode(...vector([
        xdr.LedgerEntryChange.ledgerEntryState(state).toXDR(),
        xdr.LedgerEntryChange.ledgerEntryUpdated(after).toXDR(),
      ])));
    await assert.rejects(() =>
      this.api("colibri-import-delta", {
        changes: encode(before),
        expectedHash: "0".repeat(64),
        revision: "1",
      }), /Candidate identity changed or protocol unsupported/);
    const stale = before.toXdrObject();
    assert(stale.data.type === 0);
    stale.data.account.balance += 1n;
    await assert.rejects(() =>
      this.api("colibri-import-delta", {
        changes: encode(xdr.LedgerEntry.fromXdrObject(stale)),
        expectedHash: this.head.id,
        revision: "1",
      }), /Expected prior entry does not match Core/);
    const info = await this.api("info") as {
      info: { ledger: { hash: string; num: number; closeTime: number } };
    };
    assert.equal(info.info.ledger.hash, this.head.id);
    assert.equal(info.info.ledger.num, this.head.sequence);
    assert.equal(String(info.info.ledger.closeTime), this.head.closeTime);
    assert(before.data.type === "account");
    const key = xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({ accountId: before.data.value.accountId }),
    );
    assert.equal(
      (await this.entries([key]))[0]?.toXDR("base64"),
      before.toXDR("base64"),
    );
    return {
      wrongLedgerHashRejected: true,
      stalePriorEntryRejected: true,
      originalIdentityAndEntryPreserved: true,
    };
  }

  /** Match the real prestate, insert one explicitly synthetic revision, restart and reread. */
  async replace(before: xdr.LedgerEntry, after: xdr.LedgerEntry) {
    const changes = [
      xdr.LedgerEntryChange.ledgerEntryState(before),
      xdr.LedgerEntryChange.ledgerEntryUpdated(after),
    ];
    const receipt = await this.api("colibri-import-delta", {
      changes: btoa(
        String.fromCharCode(...vector(changes.map((change) => change.toXDR()))),
      ),
      expectedHash: this.head.id,
      revision: "1",
    }) as {
      oldHash: string;
      newHash: string;
      ledger: number;
      closeTime: number;
      requiresRestart: boolean;
    };
    assert.equal(receipt.oldHash, this.head.id);
    assert.notEqual(receipt.newHash, this.head.id);
    assert.match(receipt.newHash, /^[a-f0-9]{64}$/);
    assert.equal(receipt.ledger, this.head.sequence);
    assert.equal(String(receipt.closeTime), this.head.closeTime);
    assert.equal(receipt.requiresRestart, true);
    this.diagnostics.push(await this.process!.stop());
    this.head = { ...this.head, id: receipt.newHash };
    await this.start();
    return {
      changesXdr: changes.map((change) => change.toXDR("base64")),
      receipt,
    };
  }

  async apply(envelope: string) {
    const submitted = await this.api("tx", { blob: envelope }) as {
      status: string;
    };
    assert.equal(submitted.status, "PENDING", JSON.stringify(submitted));
    const sequence = this.head.sequence + 1;
    const closeTime = BigInt(this.head.closeTime) + 1n;
    await this.api("manualclose", {
      ledgerSeq: String(sequence),
      closeTime: String(closeTime),
    });
    const deadline = performance.now() + 10000;
    for (;;) {
      const records = parseMetadata(
        await readFile(join(this.staged.directory, "meta.xdr")),
      );
      const record = records.find((value) =>
        value.value.ledgerHeader.header.ledgerSeq === sequence
      );
      if (record) {
        this.head = ledger(record);
        assert.equal(this.head.closeTime, String(closeTime));
        assert.equal(record.value.txProcessing.length, 1);
        return record;
      }
      assert(!this.process!.exited(), JSON.stringify(this.process!.exited()));
      assert(performance.now() < deadline, "Core close metadata deadline");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  async dispose() {
    if (this.process) this.diagnostics.push(await this.process.stop());
    await rm(this.staged.directory, { recursive: true, force: true });
    return this.diagnostics;
  }
}
