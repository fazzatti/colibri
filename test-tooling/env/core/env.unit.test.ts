import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { Buffer } from "node:buffer";
import { stub } from "@std/testing/mock";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Keypair, Operation, rpc, TransactionBuilder, xdr } from "stellar-sdk";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { arch, platform, tmpdir } from "node:os";
import fixture from "colibri-tools/env-core/fixtures/metadata.json" with {
  type: "json",
};
import { CoreEnv } from "@/env/core/env.ts";
import { CoreProcess } from "@/env/core/runtime.ts";
import * as ERROR from "@/env/core/error.ts";
import type {
  CoreEnvOptions,
  CoreExecutableManifest,
} from "@/env/core/types.ts";
import { canonical, digest } from "@/env/core/validation.ts";
const { describe, it } = recordColibriTests(import.meta.url);

/** Canned stock-protocol transport responses. This fixture performs no Stellar execution. */
async function controlled(slowVersion = false) {
  const parent = await mkdtemp(join(tmpdir(), "core-adapter-fixture-"));
  const binary = join(parent, "fixture");
  const source =
    '#!/bin/sh\ncase "$1" in\nversion) echo v29.0.0-fixture; echo "ledger protocol version: 29";;\nnew-db) exit 0;;\nrun) exec /bin/sleep 300;;\nesac\n'
      .replace(
        "version) echo",
        slowVersion ? "version) /bin/sleep 0.20; echo" : "version) echo",
      );
  await writeFile(binary, source, { mode: 0o700 });
  const manifest: CoreExecutableManifest = {
    schema: 1,
    version: "v29.0.0-fixture",
    sha256: digest(source),
    platform: platform() as "darwin" | "linux",
    architecture: arch() as "arm64" | "x64",
    protocols: [20, 29],
    provenance: {
      repository: "https://github.com/stellar/stellar-core",
      revision: "controlled-transport",
      qualification:
        "Canned adapter fixture; no canonical execution or Core29 qualification",
    },
  };
  const worlds = new Map<
    string,
    {
      directory: string;
      sequence: number;
      time: number;
      protocol: number;
      frames: Uint8Array[];
      hash: string;
      network: string;
    }
  >();
  let override:
    | ((
      method: string,
      url: URL,
    ) => Response | undefined | Promise<Response | undefined>)
    | undefined;
  const fetchStub = stub(globalThis, "fetch", async (input) => {
    const url = new URL(String(input)), method = url.pathname.slice(1);
    const replacement = await override?.(method, url);
    if (replacement) return replacement;
    let world = worlds.get(url.port);
    if (!world) {
      for (const item of await readdir(parent, { withFileTypes: true })) {
        if (!item.isDirectory()) continue;
        const directory = join(parent, item.name);
        const config = await readFile(join(directory, "core.cfg"), "utf8");
        if (!config.includes(`HTTP_PORT=${url.port}\n`)) continue;
        let persisted = {};
        try {
          persisted = JSON.parse(
            await readFile(join(directory, "core.db"), "utf8"),
          );
        } catch { /* a fresh controlled world has no fake database */ }
        world = {
          sequence: 1,
          time: 0,
          protocol: 0,
          hash: "0".repeat(64),
          ...persisted,
          directory,
          frames: [],
          network: JSON.parse(/^NETWORK_PASSPHRASE=(.*)$/m.exec(config)![1]),
        };
        worlds.set(url.port, world);
      }
    }
    if (!world) throw new Error("Unrecognized controlled port");
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), {
        headers: { "content-type": "application/json" },
      });
    if (method === "info") {
      if ((await readFile(join(world.directory, "meta.xdr"))).length === 0) {
        world.frames = [];
      }
      return json({
        info: {
          network: world.network,
          ledger: {
            hash: world.hash,
            num: world.sequence,
            version: world.protocol,
            closeTime: world.time,
          },
          fixtureOnly: true,
        },
      });
    }
    if (method === "upgrades") {
      world.protocol = Number(
        url.searchParams.get("protocolversion") ?? world.protocol,
      );
      return new Response("");
    }
    if (method === "tx") return json({ status: "PENDING" });
    if (method === "manualclose") {
      world.sequence = Number(url.searchParams.get("ledgerSeq"));
      // Canned Core-selected time for adapter tests; no native clock is modeled.
      world.time = Number(
        url.searchParams.get("closeTime") ?? world.time + 1000,
      );
      const record = xdr.LedgerCloseMeta.fromXDR(
        world.sequence === 3 ? fixture.funded : fixture.empty,
        "base64",
      ).toXdrObject();
      const content = record.v === 0
        ? record.v0
        : record.v === 1
        ? record.v1
        : record.v2;
      content.ledgerHeader.header.ledgerSeq = world.sequence;
      content.ledgerHeader.header.scpValue.closeTime = BigInt(world.time);
      content.ledgerHeader.header.ledgerVersion = world.protocol;
      const bytes = xdr.LedgerCloseMeta.fromXdrObject(record).toXDR();
      const frame = new Uint8Array(4 + bytes.length);
      new DataView(frame.buffer).setUint32(0, 0x80000000 | bytes.length);
      frame.set(bytes, 4);
      world.frames.push(frame);
      world.hash = Buffer.from(content.ledgerHeader.hash).toString("hex");
      // JSON fake databases exercise adapter lifecycle only, never SQLite/Core semantics.
      await writeFile(
        join(world.directory, "core.db"),
        JSON.stringify({
          sequence: world.sequence,
          time: world.time,
          protocol: world.protocol,
          hash: world.hash,
        }),
      );
      await writeFile(
        join(world.directory, "core-misc.db"),
        "controlled provider fixture",
      );
      await mkdir(join(world.directory, "buckets"), { recursive: true });
      await writeFile(
        join(world.directory, "meta.xdr"),
        Buffer.concat(world.frames),
      );
      return new Response("Closed fixture ledger");
    }
    throw new Error(`Unsupported controlled route ${method}`);
  });
  const opts: CoreEnvOptions = {
    binary,
    manifest,
    protocolVersion: 20,
    parentDirectory: parent,
    requestTimeoutMs: 50,
  };
  return {
    options: opts,
    async create(patch: Partial<CoreEnvOptions> = {}): Promise<CoreEnv> {
      try {
        return await CoreEnv.create({ ...opts, ...patch });
      } catch (cause) {
        fetchStub.restore();
        await rm(parent, { recursive: true, force: true });
        throw cause;
      }
    },
    setOverride(value: typeof override) {
      override = value;
    },
    async dispose() {
      fetchStub.restore();
      await rm(parent, { recursive: true, force: true });
    },
  };
}

describe("Core adapter with controlled process boundaries (no native ledger required)", () => {
  it("forks from its private pinned libraries after caller files change", async () => {
    const test = await controlled();
    const libraryDirectory = join(test.options.parentDirectory!, "lib");
    const name = platform() === "darwin" ? "libfixture.dylib" : "libfixture.so";
    const bytes =
      "controlled companion-library bytes; not loaded by the shell fixture";
    await mkdir(libraryDirectory);
    await writeFile(join(libraryDirectory, name), bytes);
    const env = await test.create({
      libraryDirectory,
      manifest: {
        ...test.options.manifest,
        libraries: [{ name, sha256: digest(bytes) }],
      },
    });
    let child: CoreEnv | undefined;
    try {
      await writeFile(join(libraryDirectory, name), "changed caller source");
      child = await env.fork();
      assertEquals(
        await readFile(join(child.directory, "lib", name), "utf8"),
        bytes,
      );
      assertEquals(child.latest(), env.latest());
    } finally {
      await child?.dispose();
      await env.dispose();
      await test.dispose();
    }
  });

  it("finishes disposal after a stop failure and removes configuration after diagnostic failure", async () => {
    for (const mode of ["stop", "diagnostic"] as const) {
      const test = await controlled();
      const env = await test.create({ keepDirectory: mode === "diagnostic" });
      try {
        const stop = CoreProcess.prototype.stop;
        using _stop = stub(CoreProcess.prototype, "stop", async function () {
          const result = await stop.call(this);
          if (mode === "stop") throw new Error("Controlled post-stop failure");
          return result;
        });
        if (mode === "diagnostic") {
          await mkdir(join(env.directory, "process-stderr.log"));
        }
        const disposal = env.dispose();
        const error = await assertRejects(
          () => disposal,
          ERROR.PROCESS_FAILURE,
        );
        assert(error.cause instanceof AggregateError);
        assertEquals(error.cause.errors.length, 1);
        assertEquals(env.dispose(), disposal);
        assertThrows(() => env.latest(), ERROR.DISPOSED);
        await assertRejects(() => readFile(join(env.directory, "core.cfg")));
        if (mode === "stop") await assertRejects(() => readdir(env.directory));
      } finally {
        await env.dispose().catch(() => {});
        await test.dispose();
      }
    }
  });

  it("retains both the startup or replay error and a cleanup failure", async () => {
    for (const phase of ["startup", "slow-startup", "replay"] as const) {
      const test = await controlled(phase === "slow-startup");
      let env: CoreEnv | undefined;
      try {
        const checkpoint = phase === "replay"
          ? await (env = await test.create()).checkpoint()
          : undefined;
        const stop = CoreProcess.prototype.stop;
        let stopCalls = 0;
        using _stop = stub(CoreProcess.prototype, "stop", async function () {
          stopCalls++;
          await stop.call(this);
          throw new Error("Controlled cleanup failure");
        });
        if (phase !== "replay") {
          // Fail after the process is ready. A tiny startup timeout can expire
          // in the version/new-db command before there is any process to stop.
          test.setOverride((method) =>
            method === "upgrades"
              ? Response.json({
                exception: "Controlled startup upgrade failure",
              })
              : undefined
          );
        } else {
          checkpoint!.ledgerHash = "f".repeat(64);
          const { checksum: _checksum, ...body } = checkpoint!;
          checkpoint!.checksum = digest(canonical(body));
        }
        const error = await assertRejects(
          () =>
            phase !== "replay"
              ? CoreEnv.create(test.options)
              : CoreEnv.fromCheckpoint(checkpoint, test.options),
          ERROR.PROCESS_FAILURE,
        );
        assert(
          error.cause instanceof AggregateError,
          `${phase}: ${Deno.inspect(error, { depth: 6 })}`,
        );
        assertEquals(stopCalls, 1);
        assertEquals(error.cause.errors.length, 2);
        if (phase !== "replay") {
          assert(error.cause.errors[0] instanceof ERROR.ADMIN_FAILURE);
          assert(
            error.cause.errors[0].message.includes(
              "Controlled startup upgrade failure",
            ),
          );
        }
        assert(error.cause.errors[0] instanceof ERROR.CoreProviderError);
        assert(error.cause.errors[1] instanceof ERROR.PROCESS_FAILURE);
      } finally {
        await env?.dispose();
        await test.dispose();
      }
    }
  });

  it("captures physical files and restores facade history without replaying mutations", async () => {
    const test = await controlled();
    const env = await test.create();
    let restored: CoreEnv | undefined;
    try {
      const signer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(41));
      await env.createAccount(signer);
      const expected = env.latest(), before = await env.checkpoint();
      const state = await env.captureState();
      assertEquals(state.files.map((file) => file.path), [
        "core-misc.db",
        "core.db",
      ]);
      assertEquals(await env.checkpoint(), before);
      let bootingResponses = 0;
      test.setOverride((method) => {
        if (method === "info" && bootingResponses++ < 2) {
          return Response.json({ info: { state: "Booting" } });
        }
        if (
          method === "tx" || method === "manualclose" || method === "upgrades"
        ) {
          throw new Error("Physical restoration must not replay mutations");
        }
      });
      restored = await CoreEnv.fromState(
        JSON.parse(JSON.stringify(state)),
        test.options,
      );
      assertEquals(restored.latest(), expected);
      assertEquals(bootingResponses >= 3, true);
      assertEquals(await restored.checkpoint(), before);
      test.setOverride(undefined);
      assertEquals(
        (await restored.close(1700001001n)).sequence,
        expected.sequence + 1,
      );
      assertEquals(env.latest(), expected);
      const corrupt = structuredClone(state);
      corrupt.files[0].dataBase64 = "AA==";
      await assertRejects(
        () => CoreEnv.fromState(corrupt, test.options),
        ERROR.INVALID_CHECKPOINT,
      );
      await assertRejects(
        () =>
          CoreEnv.fromState(state, {
            ...test.options,
            manifest: { ...test.options.manifest, version: "v29.0.1" },
          }),
        ERROR.INVALID_CHECKPOINT,
        "exact captured",
      );
      const unobserved = env.build(signer, [
        Operation.bumpSequence({ bumpTo: "0" }),
      ]);
      test.setOverride((method) =>
        method === "tx" ? Response.json({ status: "ERROR" }) : undefined
      );
      assertEquals((await env.submit(unobserved)).status, "ERROR");
      await env.captureState();
      test.setOverride(undefined);
      assertEquals((await env.submit(unobserved)).status, "PENDING");
      await assertRejects(
        () => env.captureState(),
        ERROR.INVALID_CHECKPOINT,
        "pending",
      );
      assertEquals(env.latest(), expected);
    } finally {
      await restored?.dispose();
      await env.dispose();
      await test.dispose();
    }
  });

  it("reports a capture file failure after restarting the unchanged original facade", async () => {
    const test = await controlled();
    const env = await test.create();
    try {
      const before = env.latest();
      await rm(join(env.directory, "buckets"), { recursive: true });
      await assertRejects(
        () => env.captureState(),
        ERROR.INVALID_CHECKPOINT,
        "Cannot capture",
      );
      assertEquals(env.latest(), before);
      await mkdir(join(env.directory, "buckets"));
      const link = join(env.directory, "buckets/linked-state.xdr");
      await symlink("../core.db", link);
      await assertRejects(
        () => env.captureState(),
        ERROR.INVALID_CHECKPOINT,
        "regular files",
      );
      assertEquals(env.latest(), before);
      await rm(link);
      const snapshot = await env.captureState();
      assertEquals(snapshot.checkpoint.ledgerHash, before.id);
    } finally {
      await env.dispose();
      await test.dispose();
    }
  });

  it("rejects volatile queue/upgrade state and poisons a failed physical restart", async () => {
    const test = await controlled();
    const env = await test.create();
    try {
      await env.upgrade({ baseFee: 200 });
      await assertRejects(
        () => env.captureState(),
        ERROR.INVALID_CHECKPOINT,
        "upgrade",
      );
      await env.close();
      test.setOverride((method) =>
        method === "info"
          ? Response.json({
            info: {
              network: env.networkPassphrase,
              ledger: {
                num: env.latest().sequence,
                closeTime: Number(env.latest().closeTime),
                version: env.latest().protocolVersion,
                hash: "f".repeat(64),
              },
            },
          })
          : undefined
      );
      await assertRejects(
        () => env.captureState(),
        ERROR.INVALID_CHECKPOINT,
        "canonical ledger",
      );
      assertThrows(() => env.latest(), ERROR.ADMIN_FAILURE, "uncertain");
    } finally {
      await env.dispose();
      await test.dispose();
    }
  });

  it("rejects replay clock drift without rewriting history or retaining the failed candidate", async () => {
    const test = await controlled();
    const env = await test.create();
    try {
      await env.close(1700001000n);
      const checkpoint = await env.checkpoint();
      const files = await readdir(test.options.parentDirectory!);
      const requested: string[] = [];
      test.setOverride((method, url) => {
        if (
          method === "manualclose" &&
          url.searchParams.get("closeTime") === "1700001000"
        ) {
          requested.push(url.searchParams.get("closeTime")!);
          return Response.json({
            exception:
              "Manual close time 1700001000 too early (last close time=1700000000, now=1700010000)",
          });
        }
      });
      await assertRejects(
        () => CoreEnv.fromCheckpoint(checkpoint, test.options),
        ERROR.ADMIN_FAILURE,
        "too early",
      );
      assertEquals(requested, ["1700001000"]);
      assertEquals(await readdir(test.options.parentDirectory!), files);
      assertEquals(await env.checkpoint(), checkpoint);
      test.setOverride(undefined);
      assertEquals((await env.close()).sequence, 4);
    } finally {
      await env.dispose();
      await test.dispose();
    }
  });

  it("recovers default closes from Core clock drift and checkpoints the actual time", async () => {
    const test = await controlled();
    const env = await test.create();
    let fork: CoreEnv | undefined;
    try {
      fork = await env.fork();
      const requested: string[] = [];
      test.setOverride((method, url) => {
        if (method === "manualclose") {
          const value = url.searchParams.get("closeTime")!;
          requested.push(value);
          if (requested.length === 1) {
            return Response.json({
              exception:
                `Manual close time ${value} too early (last close time=1700000000, now=1700010000)`,
            });
          }
        }
        return undefined;
      });
      const closed = await env.close();
      assertEquals(requested, ["1700001000", "1700011000"]);
      assertEquals(closed.sequence, 3);
      assertEquals(closed.closeTime, "1700011000");
      assertEquals((await env.checkpoint()).transcript.at(-1), {
        kind: "close",
        closeTime: closed.closeTime,
      });
      test.setOverride(undefined);
      assertEquals((await fork.close()).closeTime, "1700001000");
      assertEquals((await env.close(1700020000n)).closeTime, "1700020000");
    } finally {
      await fork?.dispose();
      await env.dispose();
      await test.dispose();
    }
  });

  it("fails closed for explicit-time rejection, HTTP failure and an exhausted retry deadline", async () => {
    for (const mode of ["explicit", "http", "deadline"] as const) {
      const test = await controlled();
      const env = await test.create();
      let calls = 0;
      try {
        test.setOverride(async (method, url) => {
          if (method !== "manualclose") return undefined;
          calls++;
          if (mode === "deadline") {
            await new Promise((done) => setTimeout(done, 60));
          }
          return Response.json({
            exception: `Manual close time ${
              url.searchParams.get("closeTime")
            } too early (last close time=1700000000, now=1700010000)`,
          }, { status: mode === "http" ? 500 : 200 });
        });
        await assertRejects(
          () => env.close(mode === "explicit" ? 1700001000n : undefined),
          ERROR.ADMIN_FAILURE,
        );
        assertEquals(calls, 1);
        await assertRejects(
          () => env.checkpoint(),
          ERROR.ADMIN_FAILURE,
          "uncertain",
        );
      } finally {
        await env.dispose();
        await test.dispose();
      }
    }
  });

  it("covers complete lifecycle, SDK transport, canonical-receipt parsing, snapshots and independent replay", async () => {
    const test = await controlled();
    const env = await test.create();
    let fork: CoreEnv | undefined;
    try {
      assertEquals(env.latest().sequence, 2);
      assertEquals(env.capabilities.deterministicSnapshotBytes, false);
      const signer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(41));
      assertEquals((await env.createAccount(signer)).balance, 1000000000n);
      assertEquals(
        (await env.server.getAccount(signer.publicKey())).sequenceNumber(),
        String(env.account(signer.publicKey()).seqNum),
      );
      assertEquals(
        (await env.server.getNetwork()).passphrase,
        env.networkPassphrase,
      );
      assertEquals((await env.server.getHealth()).status, "healthy");
      assertEquals(
        (await env.server.getVersionInfo()).captiveCoreVersion,
        test.options.manifest.version,
      );
      assertEquals((await env.server.getLatestLedger()).sequence, 3);
      const included = (await env.checkpoint()).transcript.find((step) =>
        step.kind === "submit"
      );
      assert(included?.kind === "submit");
      const tx = env.build(signer, [Operation.bumpSequence({ bumpTo: "0" })]);
      assertEquals((await env.server.sendTransaction(tx)).status, "PENDING");
      const missing = await env.server.getTransaction("0".repeat(64));
      assertEquals(missing.status, "NOT_FOUND");
      const ledgers = await env.server.getLedgers({
        startLedger: 2,
        pagination: { limit: 1 },
      });
      assertEquals(ledgers.ledgers.length, 1);
      const next = await env.server.getLedgers({
        pagination: { cursor: ledgers.cursor },
      });
      assertEquals(next.ledgers[0].sequence, 3);
      assertEquals(
        (await env.server.getLedgers({ pagination: { cursor: "3" } })).ledgers,
        [],
      );
      await assertRejects(() => env.server.simulateTransaction(tx));
      await assertRejects(() => env.server.getTransaction("invalid"));
      const adapter = env.server.httpClient.defaults.adapter;
      assert(adapter);
      const objectRequest = await adapter({
        data: { id: 1, method: "getHealth" },
      });
      assertEquals(objectRequest.data.result.status, "healthy");
      const textRequest = await adapter({
        data: JSON.stringify({ id: 3, method: "getHealth" }),
      });
      assertEquals(textRequest.data.result.status, "healthy");
      {
        using _requestStub = stub(
          env,
          "request",
          () => Promise.reject("fixture non-Error rejection"),
        );
        const mapped = await adapter({ data: { id: 2, method: "getHealth" } });
        assertEquals(mapped.data.error, {
          code: -32602,
          message: "fixture non-Error rejection",
        });
      }
      await assertRejects(
        () => env.request("unknown"),
        ERROR.UNSUPPORTED_CAPABILITY,
      );
      {
        const upstream = {
          code: -32603,
          message: "upstream failure",
          data: { reason: 7 },
        };
        using _request = stub(
          env,
          "request",
          () => Promise.reject(new ERROR.RPC_FAILURE(upstream)),
        );
        const mapped = await adapter({ data: { id: 7, method: "getHealth" } });
        assertEquals(mapped.data.error, upstream);
      }
      await env.saveCheckpoint(join(env.directory, "checkpoint.json"));
      await assertRejects(
        () => env.saveCheckpoint(env.directory),
        ERROR.INVALID_CHECKPOINT,
        "Cannot save",
      );
      const snapshot = await env.checkpoint();
      assertEquals(
        JSON.parse(
          await readFile(join(env.directory, "checkpoint.json"), "utf8"),
        ),
        snapshot,
      );
      fork = await env.fork();
      assertEquals(fork.latest().id, env.latest().id);
      await env.upgrade({ protocolVersion: 29, baseFee: 200 });
      const closed = await Promise.all([env.close(), env.close()]);
      assertEquals(closed.map((item) => item.sequence), [4, 5]);
      assertEquals(fork.latest().sequence, 3);
      await assertRejects(
        () => env.close(BigInt(env.latest().closeTime)),
        ERROR.INVALID_CONFIGURATION,
      );
      await assertRejects(
        () => env.upgrade({ protocolVersion: 20 }),
        ERROR.UNSUPPORTED_CAPABILITY,
      );
      await assertRejects(
        () => env.upgrade({ protocolVersion: 30 }),
        ERROR.UNSUPPORTED_CAPABILITY,
      );
      await assertRejects(
        () =>
          CoreEnv.fromCheckpoint(
            { ...snapshot, checksum: "0".repeat(64) },
            test.options,
          ),
        ERROR.INVALID_CHECKPOINT,
      );
      await assertRejects(
        () => env.submit("invalid"),
        ERROR.INVALID_CONFIGURATION,
      );
      assertThrows(
        () =>
          env.account(
            Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(250))
              .publicKey(),
          ),
        ERROR.UNSUPPORTED_CAPABILITY,
      );
      assertThrows(
        () =>
          env.build(
            Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(250)),
            [],
          ),
        ERROR.UNSUPPORTED_CAPABILITY,
      );
      assertThrows(
        () => env.build(signer, [], "invalid"),
        ERROR.INVALID_CONFIGURATION,
      );
      assertThrows(
        () =>
          env.build(Keypair.fromPublicKey(signer.publicKey()), [
            Operation.bumpSequence({ bumpTo: "0" }),
          ]),
        ERROR.INVALID_CONFIGURATION,
      );
      assertThrows(
        () => env.transaction("invalid"),
        ERROR.INVALID_CONFIGURATION,
      );
      await env.info();
      await assertRejects(
        () => env.createAccount(signer, "invalid"),
        ERROR.INVALID_CONFIGURATION,
      );
    } finally {
      await fork?.dispose();
      await env[Symbol.asyncDispose]();
      await env.dispose();
      await test.dispose();
    }
    await assertRejects(() => env.close(), ERROR.DISPOSED);
    assertThrows(() => env.latest(), ERROR.DISPOSED);
  });

  it("matches SDK response scalar contracts while preserving exact direct Core values", async () => {
    const test = await controlled(), env = await test.create();
    try {
      const signer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(41));
      await env.createAccount(signer);
      const tx = env.build(signer, [Operation.bumpSequence({ bumpTo: "0" })]);
      const sent = await env.server.sendTransaction(tx);
      assertEquals(sent.latestLedgerCloseTime, 1700001000);
      const submitted = (await env.checkpoint()).transcript.find((step) =>
        step.kind === "submit"
      );
      assert(submitted?.kind === "submit");
      const hash = Buffer.from(
        TransactionBuilder.fromXDR(submitted.envelopeXdr, env.networkPassphrase)
          .hash(),
      ).toString("hex");
      const included = await env.server.getTransaction(hash);
      assertEquals(included.status, rpc.Api.GetTransactionStatus.SUCCESS);
      assert(included.status !== rpc.Api.GetTransactionStatus.NOT_FOUND);
      assertEquals(included.createdAt + 1, 1700001001);
      assertEquals(included.latestLedgerCloseTime, 1700001000);
      assertEquals(included.oldestLedgerCloseTime, 1700000000);
      const direct = env.transaction(hash);
      assert(direct.status !== "NOT_FOUND");
      assertEquals(direct.createdAt, "1700001000");
      const missing = await env.server.getTransaction("0".repeat(64));
      assertEquals(missing.txHash, "0".repeat(64));
      assertEquals(missing.latestLedgerCloseTime, 1700001000);
      assertEquals(missing.oldestLedgerCloseTime, 1700000000);
      assertEquals((await env.server.getNetwork()).protocolVersion, "20");
      const latest = await env.server.getLatestLedger();
      assertEquals(latest.protocolVersion, "20");
      assertEquals(latest.closeTime, "1700001000");
      assertEquals(env.latest().protocolVersion, 20);
      const version = await env.server.getVersionInfo();
      assertEquals(version.protocolVersion, 20);
      assertEquals(version.protocol_version, 20);
      assertEquals(version.commit_hash, version.commitHash);
      assertEquals(version.build_timestamp, version.buildTimestamp);
      assertEquals(version.captive_core_version, version.captiveCoreVersion);
      const ledgers = await env.server.getLedgers({ startLedger: 2 });
      assertEquals(ledgers.latestLedgerCloseTime, 1700001000);
      assertEquals(ledgers.oldestLedgerCloseTime, 1700000000);
      assertEquals(ledgers.ledgers[0].ledgerCloseTime, "1700000000");
      const accounts = await env.server.getLedgerEntries(
        xdr.LedgerKey.account(
          new xdr.LedgerKeyAccount({ accountId: signer.xdrAccountId() }),
        ),
      );
      assertEquals(typeof accounts.latestLedger, "number");
      assertEquals(typeof accounts.entries[0].lastModifiedLedgerSeq, "number");
      {
        using _transaction = stub(
          env,
          "transaction",
          () => ({ ...direct, createdAt: "9007199254740992" }),
        );
        await assertRejects(
          () => env.request("getTransaction", { hash }),
          ERROR.UNSUPPORTED_CAPABILITY,
          "exact SDK number",
        );
      }
      await env.close(9007199254740992n);
      assertEquals(env.latest().closeTime, "9007199254740992");
      assertEquals(
        (await env.server.getLatestLedger()).closeTime,
        "9007199254740992",
      );
      await assertRejects(
        () => env.request("getLedgers"),
        ERROR.UNSUPPORTED_CAPABILITY,
        "exact SDK number",
      );
    } finally {
      await env.dispose();
      await test.dispose();
    }
  });

  it("rejects divergent replay candidates without changing the original world and retains explicit diagnostics", async () => {
    const test = await controlled(),
      env = await test.create({ keepDirectory: true });
    try {
      const signer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(41));
      await env.createAccount(signer);
      await env.upgrade({ baseFee: 200 });
      const snapshot = await env.checkpoint(), before = env.latest();
      const files = await readdir(test.options.parentDirectory!);
      await assertRejects(
        () =>
          CoreEnv.fromCheckpoint(snapshot, {
            ...test.options,
            manifest: {
              ...test.options.manifest,
              provenance: {
                ...test.options.manifest.provenance,
                qualification: "another profile",
              },
            },
          }),
        ERROR.INVALID_CHECKPOINT,
        "exact checkpoint",
      );
      for (const divergence of ["ledger", "status"] as const) {
        const candidate = structuredClone(snapshot);
        if (divergence === "ledger") candidate.ledgerHash = "0".repeat(64);
        else {
          const step = candidate.transcript.find((step) =>
            step.kind === "submit"
          );
          assert(step?.kind === "submit");
          step.status = "ERROR";
        }
        const { checksum: _checksum, ...body } = candidate;
        candidate.checksum = digest(canonical(body));
        await assertRejects(
          () => CoreEnv.fromCheckpoint(candidate, test.options),
          ERROR.INVALID_CHECKPOINT,
          "diverged",
        );
        assertEquals(env.latest(), before);
        assertEquals(await readdir(test.options.parentDirectory!), files);
      }
      await env.dispose();
      assertEquals(
        await readFile(join(env.directory, "process-stderr.log"), "utf8"),
        "",
      );
      await assertRejects(() => readFile(join(env.directory, "core.cfg")));
      assert((await readdir(env.directory)).includes("meta.xdr"));
    } finally {
      await env.dispose();
      await test.dispose();
    }
  });

  it("does not report account creation success when admission has no matching included result", async () => {
    const test = await controlled(), env = await test.create();
    try {
      const anotherSigner = Keypair.fromRawEd25519Seed(
        new Uint8Array(32).fill(42),
      );
      await assertRejects(
        () => env.createAccount(anotherSigner),
        ERROR.ADMIN_FAILURE,
        "did not apply",
      );
      assertEquals(env.latest().sequence, 3);
    } finally {
      await env.dispose();
      await test.dispose();
    }
  });

  it("rejects malformed RPC requests instead of inventing unsupported RPC semantics", async () => {
    const test = await controlled(), env = await test.create();
    try {
      for (
        const [method, params] of [
          ["sendTransaction", {}],
          ["getTransaction", {}],
          ["getLedgerEntries", {}],
          ["getLedgerEntries", { keys: Array(201).fill("x") }],
          ["getLedgerEntries", { keys: ["invalid"] }],
          ["getLedgers", { startLedger: 1 }],
          ["getLedgers", { startLedger: 999 }],
          ["getLedgers", { startLedger: 2, pagination: { cursor: "2" } }],
          ["getLedgers", { pagination: { limit: 201 } }],
          ["getLedgers", { pagination: null }],
          ["getLedgers", { pagination: [] }],
          ["getLedgers", { pagination: "2" }],
          ["getLedgers", { pagination: { cursor: 2 } }],
          ["getLedgers", { pagination: { cursor: "02" } }],
          ["getLedgers", { pagination: { cursor: "1.1" } }],
          ["getLedgers", { pagination: { cursor: "4294967296" } }],
        ] as const
      ) {
        await assertRejects(
          () => env.request(method, params),
          ERROR.INVALID_CONFIGURATION,
        );
      }
      for (const params of [null, [], "2"]) {
        await assertRejects(
          () =>
            env.request(
              "getHealth",
              params as unknown as Record<string, unknown>,
            ),
          ERROR.INVALID_CONFIGURATION,
        );
      }
      await assertRejects(
        () => env.request("getLatestLedger", { xdrFormat: "json" }),
        ERROR.UNSUPPORTED_CAPABILITY,
      );
      const nonAccount = xdr.LedgerKey.contractCode(
        new xdr.LedgerKeyContractCode({ hash: new Uint8Array(32) }),
      ).toXDR("base64");
      await assertRejects(
        () => env.readLedgerEntries([]),
        ERROR.UNSUPPORTED_CAPABILITY,
      );
      await assertRejects(
        () => env.inspectStorage([]),
        ERROR.UNSUPPORTED_CAPABILITY,
      );
      await assertRejects(
        () => env.readLedgerEntries([null as unknown as xdr.LedgerKey]),
        ERROR.INVALID_CONFIGURATION,
      );
      await assertRejects(
        () => env.request("getLedgerEntries", { keys: [nonAccount] }),
        ERROR.UNSUPPORTED_CAPABILITY,
      );
      const absent = xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({
          accountId: Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(250))
            .xdrAccountId(),
        }),
      ).toXDR("base64");
      assertEquals(await env.request("getLedgerEntries", { keys: [absent] }), {
        entries: [],
        latestLedger: 2,
      });
      assertEquals(
        (await env.request("getLedgers")) as { ledgers: unknown[] },
        await env.request("getLedgers", {}),
      );
    } finally {
      await env.dispose();
      await test.dispose();
    }
  });

  it("keeps admission rejection distinct from apply failure and refuses uncertain status", async () => {
    const test = await controlled(), env = await test.create();
    try {
      const signer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(41));
      test.setOverride((method) =>
        method === "tx"
          ? new Response('{"status":"ERROR","error":"encoded-result"}')
          : undefined
      );
      await assertRejects(
        () => env.createAccount(signer),
        ERROR.ADMIN_FAILURE,
        "did not queue",
      );
      const result = await env.request("sendTransaction", {
        transaction: env.build(env.root, [
          Operation.bumpSequence({ bumpTo: "0" }),
        ]).toXDR(),
      }) as { errorResultXdr: string };
      assertEquals(result.errorResultXdr, "encoded-result");
      test.setOverride((method) =>
        method === "tx" ? new Response('{"status":"invented"}') : undefined
      );
      await assertRejects(
        () =>
          env.submit(
            env.build(env.root, [Operation.bumpSequence({ bumpTo: "0" })]),
          ),
        ERROR.ADMIN_FAILURE,
        "unknown",
      );
      await assertRejects(
        () => env.checkpoint(),
        ERROR.ADMIN_FAILURE,
        "uncertain",
      );
    } finally {
      await env.dispose();
      await test.dispose();
    }
  });

  it("fails closed on actual administrative transport errors and missing metadata", async () => {
    for (
      const failure of [
        "http",
        "exception",
        "transport",
        "metadata",
        "metadata-file",
      ] as const
    ) {
      const test = await controlled(),
        env = await test.create({ requestTimeoutMs: 25 });
      try {
        test.setOverride(async (method) => {
          if (method !== "manualclose") return undefined;
          if (failure === "http") {
            return new Response("rejected", { status: 500 });
          }
          if (failure === "exception") {
            return new Response('{"exception":"fixture rejection"}');
          }
          if (failure === "transport") {
            throw new TypeError("fixture connection lost");
          }
          if (failure === "metadata-file") {
            await rm(join(env.directory, "meta.xdr"));
          }
          return new Response("Closed without flushing metadata");
        });
        await assertRejects(
          () => env.close(),
          failure.startsWith("metadata")
            ? ERROR.INVALID_METADATA
            : ERROR.ADMIN_FAILURE,
        );
        await assertRejects(
          () => env.checkpoint(),
          ERROR.ADMIN_FAILURE,
          "uncertain",
        );
      } finally {
        await env.dispose();
        await test.dispose();
      }
    }
  });

  it("rejects malformed info and textual upgrade errors without masking their origins", async () => {
    const test = await controlled(), env = await test.create();
    try {
      test.setOverride((method) =>
        method === "info"
          ? new Response(
            '{"info":{"ledger":{"num":1,"version":29,"closeTime":9007199254740993}}}',
          )
          : undefined
      );
      await assertRejects(
        () => env.info(),
        ERROR.ADMIN_FAILURE,
        "exact ledger",
      );
      test.setOverride((method) =>
        method === "upgrades"
          ? new Response("Error setting configUpgradeSet")
          : undefined
      );
      await assertRejects(
        () => env.upgrade({ baseFee: 200 }),
        ERROR.ADMIN_FAILURE,
        "rejected the upgrade",
      );
      assertEquals(env.latest().sequence, 2);
    } finally {
      await env.dispose();
      await test.dispose();
    }
  });
});
