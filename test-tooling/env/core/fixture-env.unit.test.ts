import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { stub } from "@std/testing/mock";
import { Buffer } from "node:buffer";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { arch, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  candidate,
  reseal,
  seal,
} from "colibri-tools/env-core/fixtures/fixture-state.ts";
import {
  CoreFixtureEnv,
  type CoreFixtureRestoreOptions,
} from "@/env/core/fixture-env.ts";
import { fixtureHead } from "@/env/core/fixture-state.ts";
import { CoreRpcService } from "@/env/core/rpc-service.ts";
import { CoreProcess } from "@/env/core/runtime.ts";
import { canonical, digest } from "@/env/core/validation.ts";
import * as ERROR from "@/env/core/error.ts";
import type { CoreStateSnapshot } from "@/env/core/types.ts";
const { describe, it } = recordColibriTests(import.meta.url);

/** Process lifecycle and transport double only; actual protocol checks run separately. */
async function controlled(mode = "normal") {
  const root = await mkdtemp(join(tmpdir(), "fixture-provider-test-"));
  let core =
    '#!/bin/sh\nif [ "$1" = version ]; then echo v29.0.0-fixture; echo "ledger protocol version: 29"; else exec /bin/sleep 300; fi\n';
  if (mode === "version") {
    core = core.replace("echo v29.0.0-fixture", "echo v29.1.0-wrong");
  }
  if (mode === "exit") core = core.replace("exec /bin/sleep 300", "exit 3");
  const rpc = '#!/bin/sh\necho "stellar-rpc 29.0.1 fixture"\n';
  await writeFile(join(root, "core"), core, { mode: 0o700 });
  await writeFile(join(root, "rpc"), rpc, { mode: 0o700 });
  const state = candidate(), previous = state.previous as CoreStateSnapshot;
  previous.checkpoint.manifest = {
    ...previous.checkpoint.manifest,
    version: "v29.0.0-fixture",
    sha256: digest(core),
    platform: platform() as "darwin" | "linux",
    architecture: arch() as "arm64" | "x64",
  };
  previous.checkpoint.rpcManifest = {
    ...previous.checkpoint.rpcManifest!,
    sha256: digest(rpc),
    platform: platform() as "darwin" | "linux",
    architecture: arch() as "arm64" | "x64",
  };
  const { checksum: _, ...checkpoint } = previous.checkpoint;
  previous.checkpoint.checksum = digest(canonical(checkpoint));
  state.previous = seal(previous);
  state.files.push({
    path: "rpc/captive/captive-core/buckets/bucket-fixture.xdr",
    dataBase64: Buffer.from("fixture").toString("base64"),
    sha256: digest("fixture"),
  });
  const snapshot = reseal(state),
    checkpointHead = fixtureHead(snapshot.checkpointHeaderXdr);
  let head = {
    hash: checkpointHead.id,
    num: checkpointHead.sequence,
    version: checkpointHead.protocolVersion,
    closeTime: Number(checkpointHead.closeTime),
  };
  let metadata = "", pendingStatus = "NOT_FOUND", lastStart: unknown;
  let override:
    | ((method: string, params: Record<string, unknown>) => unknown)
    | undefined;
  let infoOverride: unknown, adminOverride: Response | undefined;
  let holdClose = false;
  let timeOffset = 0n, transportFailure = false;
  const fetchStub = stub(
    globalThis,
    "fetch",
    (input) =>
      Promise.resolve().then(() => {
        if (transportFailure) throw new Error("controlled transport failure");
        const url = new URL(String(input));
        if (url.pathname === "/info") {
          return Response.json(
            infoOverride ??
              {
                info: {
                  network: previous.checkpoint.networkPassphrase,
                  ledger: head,
                },
              },
          );
        }
        if (adminOverride) return adminOverride.clone();
        assertEquals(url.pathname, "/manualclose");
        if (!holdClose) {
          const frame = xdr.LedgerCloseMeta.fromXDR(
            previous.recordsXdr[0],
            "base64",
          ).toXdrObject();
          const body = frame.v === 0
            ? frame.v0
            : frame.v === 1
            ? frame.v1
            : frame.v2;
          const header = body.ledgerHeader.header;
          header.previousLedgerHash = Buffer.from(head.hash, "hex");
          header.ledgerSeq = Number(url.searchParams.get("ledgerSeq"));
          header.scpValue.closeTime =
            BigInt(url.searchParams.get("closeTime")!) +
            timeOffset;
          body.ledgerHeader.hash = Buffer.from(
            digest(xdr.LedgerHeader.fromXdrObject(header).toXDR()),
            "hex",
          );
          metadata = xdr.LedgerCloseMeta.fromXdrObject(frame).toXDR("base64");
          head = {
            hash: Buffer.from(body.ledgerHeader.hash).toString("hex"),
            num: header.ledgerSeq,
            version: header.ledgerVersion,
            closeTime: Number(header.scpValue.closeTime),
          };
          pendingStatus = "SUCCESS";
        }
        return new Response("Closed fixture ledger");
      }),
  );
  const stubs = [
    fetchStub,
    stub(CoreRpcService.prototype, "stage", () => Promise.resolve()),
    stub(
      CoreRpcService.prototype,
      "start",
      (_validator, _peer, _admin, expected) => {
        lastStart = expected;
        return Promise.resolve();
      },
    ),
    stub(CoreRpcService.prototype, "stop", () => Promise.resolve()),
    stub(CoreRpcService.prototype, "prepare", () => Promise.resolve()),
    stub(CoreRpcService.prototype, "waitFor", () => Promise.resolve()),
    stub(CoreRpcService.prototype, "request", async (method, params) => {
      if (override) return await override(method, params);
      if (method === "sendTransaction") {
        return { status: "PENDING", hash: "f".repeat(64) };
      }
      if (method === "getTransaction") {
        return { status: pendingStatus };
      }
      if (method === "getLatestLedger") {
        return {
          id: head.hash,
          sequence: head.num,
          protocolVersion: head.version,
          headerXdr: xdr.LedgerHeaderHistoryEntry.fromXDR(
            snapshot.checkpointHeaderXdr,
            "base64",
          ).header.toXDR("base64"),
          metadataXdr: metadata,
        };
      }
      if (method === "getLedgers") {
        return { ledgers: [{ metadataXdr: metadata }] };
      }
      return { passphrase: previous.checkpoint.networkPassphrase };
    }),
  ];
  const options: CoreFixtureRestoreOptions = {
    binary: join(root, "core"),
    manifest: previous.checkpoint.manifest,
    rpc: {
      binary: join(root, "rpc"),
      manifest: previous.checkpoint.rpcManifest!,
    },
    parentDirectory: root,
    startupTimeoutMs: 1000,
    requestTimeoutMs: 100,
  };
  return {
    root,
    snapshot,
    options,
    create: () => CoreFixtureEnv.fromState(snapshot, options),
    override(value: typeof override) {
      override = value;
    },
    info(value: unknown) {
      infoOverride = value;
    },
    admin(value: Response) {
      adminOverride = value;
    },
    hold() {
      holdClose = true;
    },
    offset(value: bigint) {
      timeOffset = value;
    },
    failTransport() {
      transportFailure = true;
    },
    get lastStart() {
      return lastStart;
    },
    async dispose() {
      for (const item of stubs.reverse()) item.restore();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe("Explicit fixture process lifecycle (controlled transport, no protocol emulation)", () => {
  it("restores without closes, suppresses seed metadata, applies explicit closes and captures settled history", async () => {
    const test = await controlled();
    let env: CoreFixtureEnv | undefined;
    try {
      env = await test.create();
      const before = env.latest();
      assertEquals(before.kind, "fixture-checkpoint");
      assertEquals(test.lastStart, {
        hash: before.id,
        num: before.sequence,
        version: before.protocolVersion,
        closeTime: Number(before.closeTime),
      });
      assertEquals(
        (await env.request("getLatestLedger") as Record<string, unknown>)
          .metadataXdr,
        undefined,
      );
      await assertRejects(
        () => env!.server.getLatestLedger(),
        ERROR.UNSUPPORTED_CAPABILITY,
      );
      assertEquals(
        (await env.server.getNetwork()).passphrase,
        env.networkPassphrase,
      );
      const revision = await env.request("getFixtureRevision") as {
        revision: string;
      };
      assertEquals(revision.revision, env.revision);
      await assertRejects(
        () => env!.request("getFeeStats"),
        ERROR.UNSUPPORTED_CAPABILITY,
      );
      for (
        const params of [{}, { startLedger: before.sequence }, {
          startLedger: before.sequence + 1,
          pagination: { cursor: "1" },
        }, { startLedger: before.sequence + 1, cursor: "1" }]
      ) {
        await assertRejects(
          () => env!.request("getEvents", params),
          ERROR.UNSUPPORTED_CAPABILITY,
        );
      }
      await assertRejects(
        () => env!.close(BigInt(before.closeTime)),
        ERROR.INVALID_CONFIGURATION,
      );
      await env.request("sendTransaction", { transaction: "canned" });
      await assertRejects(() => env!.captureState(), ERROR.INVALID_CHECKPOINT);
      const after = await env.close(BigInt(before.closeTime) + 1n);
      assertEquals(after.kind, "closed-ledger");
      assertEquals(after.sequence, before.sequence + 1);
      assertEquals((await env.server.getLatestLedger()).id, after.id);
      const captured = await env.captureState();
      assertEquals(captured.recordsXdr.length, 1);
      assertEquals(captured.previous, test.snapshot.previous);
      const parent = env.previousState();
      parent.files.length = 0;
      assert(env.previousState().files.length > 0);
      await env.dispose();
      assertThrows(() => env!.latest(), ERROR.DISPOSED);
      await assertRejects(
        () => env!.request("getLatestLedger"),
        ERROR.DISPOSED,
      );
      assertEquals(env.dispose(), env.dispose());
      await env[Symbol.asyncDispose]();
      assertEquals((await readdir(test.root)).sort(), ["core", "rpc"]);
    } finally {
      await env?.dispose();
      await test.dispose();
    }
  });
  it("drains accepted asynchronous work before disposal and refuses new work", async () => {
    const test = await controlled();
    let env: CoreFixtureEnv | undefined;
    try {
      env = await test.create();
      let release!: () => void;
      let entered!: () => void;
      const inside = new Promise<void>((resolve) => entered = resolve),
        wait = new Promise<void>((resolve) => release = resolve);
      test.override(async () => {
        entered();
        await wait;
        return { passphrase: "delayed" };
      });
      const request = env.request("getNetwork");
      await inside;
      let disposed = false;
      const disposal = env.dispose().then(() => {
        disposed = true;
      });
      await assertRejects(() => env!.request("getNetwork"), ERROR.DISPOSED);
      assertEquals(disposed, false);
      release();
      assertEquals(
        (await request as { passphrase: string }).passphrase,
        "delayed",
      );
      await disposal;
      assert(disposed);
    } finally {
      await env?.dispose();
      await test.dispose();
    }
  });
  it("preserves upstream errors and rejects transactions from an earlier revision", async () => {
    const test = await controlled();
    let env: CoreFixtureEnv | undefined;
    try {
      env = await test.create();
      const failure = new ERROR.RPC_FAILURE({
        code: -32000,
        message: "controlled upstream refusal",
        data: { detail: 1 },
      });
      test.override(() => Promise.reject(failure));
      assertEquals(
        await assertRejects(
          () => env!.request("simulateTransaction"),
          ERROR.RPC_FAILURE,
        ),
        failure,
      );
      const sdkFailure = await env.server.getNetwork().then(() => {
        throw new Error("Expected RPC rejection");
      }, (cause: unknown) => cause);
      assertEquals(sdkFailure, failure.rpc);
      test.override(() => ({
        status: "SUCCESS",
        ledger: env!.latest().sequence,
      }));
      await assertRejects(
        () => env!.request("getTransaction", { hash: "a" }),
        ERROR.UNSUPPORTED_CAPABILITY,
      );
      test.override(() => ({ status: "ERROR" }));
      await env.request("sendTransaction", { transaction: "canned" });
      assertEquals(env.latest().kind, "fixture-checkpoint");
    } finally {
      await env?.dispose();
      await test.dispose();
    }
  });
  it("poisons uncertain submissions and malformed admission acknowledgements", async () => {
    for (const mode of ["transport", "hash"] as const) {
      const test = await controlled();
      let env: CoreFixtureEnv | undefined;
      try {
        env = await test.create();
        test.override(() => {
          if (mode === "transport") throw new Error("lost acknowledgement");
          return { status: "PENDING" };
        });
        await assertRejects(() =>
          env!.request("sendTransaction", { transaction: "canned" })
        );
        assertThrows(() => env!.latest(), ERROR.PROCESS_FAILURE);
        await assertRejects(() => env!.captureState(), ERROR.PROCESS_FAILURE);
      } finally {
        await env?.dispose();
        await test.dispose();
      }
    }
  });
  it("cleans failed startup, retains cleanup errors and does not expose a mismatched native world", async () => {
    for (const mode of ["identity", "info", "cleanup"] as const) {
      const test = await controlled();
      try {
        test.info(
          mode === "info" ? { info: { network: "wrong" } } : {
            info: {
              network: (test.snapshot.previous as CoreStateSnapshot).checkpoint
                .networkPassphrase,
              ledger: {
                hash: "0".repeat(64),
                num: 1,
                version: 20,
                closeTime: 1,
              },
            },
          },
        );
        if (mode === "cleanup") {
          const original = CoreProcess.prototype.stop;
          using _stop = stub(CoreProcess.prototype, "stop", async function () {
            await original.call(this);
            throw new Error("controlled cleanup failure");
          });
          const failure = await assertRejects(
            () => test.create(),
            ERROR.PROCESS_FAILURE,
          );
          assert(failure.cause instanceof AggregateError);
        } else {await assertRejects(
            () => test.create(),
            mode === "info" ? ERROR.PROCESS_FAILURE : ERROR.INVALID_CHECKPOINT,
          );}
      } finally {
        await test.dispose();
      }
    }
  });
  it("poisons a rejected close or a stalled ledger without manufacturing successful metadata", async () => {
    for (const mode of ["rejection", "timeout", "metadata"] as const) {
      const test = await controlled();
      let env: CoreFixtureEnv | undefined;
      try {
        env = await test.create();
        if (mode === "rejection") {
          test.admin(Response.json({ exception: "controlled close failure" }));
        } else if (mode === "timeout") test.hold();
        else test.override(() => ({ ledgers: [] }));
        await assertRejects(() =>
          env!.close(BigInt(env!.latest().closeTime) + 1n)
        );
        assertThrows(() => env!.latest(), ERROR.PROCESS_FAILURE);
      } finally {
        await env?.dispose();
        await test.dispose();
      }
    }
  });
  it("keeps diagnostic storage when requested and removes its private configuration", async () => {
    const test = await controlled();
    let env: CoreFixtureEnv | undefined;
    try {
      env = await CoreFixtureEnv.fromState(test.snapshot, {
        ...test.options,
        keepDirectory: true,
      });
      const path = env.directory;
      await env.dispose();
      assert((await readdir(path)).includes("core.db"));
      await assertRejects(() => readFile(join(path, "core.cfg")));
    } finally {
      await env?.dispose();
      await test.dispose();
    }
  });
  it("reports executable mismatch, an early process exit and transport startup failure", async () => {
    for (const mode of ["version", "exit", "transport"]) {
      const test = await controlled(mode);
      try {
        if (mode === "exit") test.info({});
        if (mode === "transport") test.failTransport();
        await assertRejects(
          () => test.create(),
          mode === "version"
            ? ERROR.EXECUTABLE_MISMATCH
            : ERROR.PROCESS_FAILURE,
        );
      } finally {
        await test.dispose();
      }
    }
  });
  it("maps unsupported and non-Error failures through SDK and object-envelope adapters", async () => {
    const test = await controlled();
    let env: CoreFixtureEnv | undefined;
    try {
      env = await CoreFixtureEnv.fromState(test.snapshot, {
        ...test.options,
        startupTimeoutMs: undefined,
        requestTimeoutMs: undefined,
      });
      const adapter = env.server.httpClient.defaults.adapter as unknown as (
        config: { data: unknown },
      ) => Promise<{ data: { error: { code: number; message: string } } }>;
      await adapter({ data: JSON.stringify({ id: 6, method: "getNetwork" }) });
      const unsupported = await adapter({ data: { id: 7, method: "unknown" } });
      assertEquals(unsupported.data.error.code, -32601);
      test.override(() => {
        throw "controlled non-Error failure";
      });
      const generic = await adapter({ data: { id: 8, method: "getNetwork" } });
      assertEquals(generic.data.error, {
        code: -32602,
        message: "controlled non-Error failure",
      });
    } finally {
      await env?.dispose();
      await test.dispose();
    }
  });
  it("rejects inconsistent close time and unrelated close metadata", async () => {
    for (const mode of ["time", "metadata"]) {
      const test = await controlled();
      let env: CoreFixtureEnv | undefined;
      try {
        env = await test.create();
        if (mode === "time") test.offset(1n);
        else {test.override(() => ({
            ledgers: [{
              metadataXdr:
                (test.snapshot.previous as CoreStateSnapshot).recordsXdr[0],
            }],
          })
          );}
        await assertRejects(
          () => env!.close(BigInt(env!.latest().closeTime) + 1n),
          ERROR.INVALID_METADATA,
        );
        assertThrows(() => env!.latest(), ERROR.PROCESS_FAILURE);
      } finally {
        await env?.dispose();
        await test.dispose();
      }
    }
  });
  it("poisons an unsafe stopped capture and retains disposal filesystem failures", async () => {
    for (const mode of ["capture", "dispose"]) {
      const test = await controlled();
      let env: CoreFixtureEnv | undefined;
      try {
        env = await CoreFixtureEnv.fromState(test.snapshot, {
          ...test.options,
          keepDirectory: true,
        });
        if (mode === "capture") {
          await rm(join(env.directory, "core.db"));
          await symlink(test.options.binary!, join(env.directory, "core.db"));
          await assertRejects(
            () => env!.captureState(),
            ERROR.INVALID_CHECKPOINT,
          );
          assertThrows(() => env!.latest(), ERROR.PROCESS_FAILURE);
        } else {
          await rm(join(env.directory, "core.cfg"));
          await mkdir(join(env.directory, "core.cfg"));
          await assertRejects(() => env!.dispose(), ERROR.PROCESS_FAILURE);
        }
      } finally {
        await env?.dispose().catch(() => {});
        await test.dispose();
      }
    }
  });
});
