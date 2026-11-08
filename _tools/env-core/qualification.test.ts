import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { Buffer } from "node:buffer";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { stub } from "@std/testing/mock";
import {
  Account,
  Asset,
  Keypair,
  Operation,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { arch, platform, tmpdir } from "node:os";
import { join } from "node:path";
import {
  CoreEnv,
  type CoreEnvOptions,
  type CoreExecutableManifest,
  ERROR_TTO_COR as ERROR,
} from "@colibri/test-tooling/env/core";
import { createHash } from "node:crypto";
const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${
      Object.keys(value).sort().map((key) =>
        `${JSON.stringify(key)}:${
          canonical((value as Record<string, unknown>)[key])
        }`
      ).join(",")
    }}`;
  }
  return JSON.stringify(value);
}
const { describe, it } = recordColibriTests(import.meta.url);

async function options(): Promise<CoreEnvOptions> {
  const binary = Deno.env.get("COLIBRI_CORE_BINARY");
  const path = Deno.env.get("COLIBRI_CORE_MANIFEST");
  if (!binary || !path) {
    throw new Error(
      "Explicit COLIBRI_CORE_BINARY and COLIBRI_CORE_MANIFEST are required; this suite never downloads or silently selects a local binary.",
    );
  }
  const manifest = JSON.parse(
    await readFile(path, "utf8"),
  ) as CoreExecutableManifest;
  assert(
    manifest.protocols.length >= 2,
    "Upgrade qualification requires at least two explicit protocol versions.",
  );
  return { binary, manifest, protocolVersion: manifest.protocols[0] };
}
const key = (seed: number): Keypair =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(seed));
const hash = (transaction: { hash(): Uint8Array }): string =>
  Buffer.from(transaction.hash()).toString("hex");

describe("Explicitly qualified native Core provider", () => {
  it("closes after fork creation and idle virtual-clock advancement", async () => {
    const opts = await options();
    for (const protocolVersion of opts.manifest.protocols) {
      const env = await CoreEnv.create({ ...opts, protocolVersion });
      let fork: CoreEnv | undefined;
      try {
        const sender = key(182), receiver = key(183);
        await env.createAccount(sender);
        await env.createAccount(receiver);
        fork = await env.fork();
        const before = env.latest();
        await new Promise((done) => setTimeout(done, 1000));
        const tx = env.build(sender, [Operation.payment({
          destination: receiver.publicKey(),
          asset: Asset.native(),
          amount: "1",
        })]);
        assertEquals((await env.submit(tx)).status, "PENDING");
        const [left, right] = await Promise.all([env.close(), fork.close()]);
        assertEquals(left.sequence, before.sequence + 1);
        assertEquals(right.sequence, before.sequence + 1);
        assert(BigInt(left.closeTime) > BigInt(before.closeTime));
        assertEquals(env.transaction(hash(tx)).status, "SUCCESS");
        assertEquals(
          env.account(receiver.publicKey()).balance -
            fork.account(receiver.publicKey()).balance,
          10000000n,
        );
        assertEquals((await env.checkpoint()).transcript.at(-1), {
          kind: "close",
          closeTime: left.closeTime,
        });
      } finally {
        await fork?.dispose();
        await env.dispose();
      }
    }
  });

  it("enforces real signatures and multisig thresholds and applies fee bumps canonically", async () => {
    const env = await CoreEnv.create(await options());
    try {
      const signer = key(110), cosigner = key(111);
      await env.createAccount(signer);
      const wrongHint = env.build(signer, [
        Operation.bumpSequence({ bumpTo: "0" }),
      ]);
      assert(
        signer.verify(
          wrongHint.hash(),
          wrongHint.signatures[0].signature.toXdrObject(),
        ),
      );
      wrongHint.signatures[0] = new xdr.DecoratedSignature({
        hint: new Uint8Array(4).fill(255),
        signature: wrongHint.signatures[0].signature,
      });
      const rejectedHint = await env.submit(wrongHint);
      assertEquals(rejectedHint.status, "ERROR");
      assert(rejectedHint.error);
      assertEquals(
        xdr.TransactionResult.fromXDR(rejectedHint.error, "base64").result.type,
        "txBadAuth",
      );
      const source = () =>
        new Account(
          signer.publicKey(),
          String(env.account(signer.publicKey()).seqNum),
        );
      const unsigned = new TransactionBuilder(source(), {
        fee: "100",
        networkPassphrase: env.networkPassphrase,
      }).setTimeout(0).addOperation(Operation.bumpSequence({ bumpTo: "0" }))
        .build();
      assertEquals(
        (await env.server.sendTransaction(unsigned)).status,
        "ERROR",
      );
      const addSigner = env.build(signer, [
        Operation.setOptions({
          masterWeight: 1,
          lowThreshold: 2,
          medThreshold: 2,
          highThreshold: 2,
          signer: { ed25519PublicKey: cosigner.publicKey(), weight: 1 },
        }),
      ]);
      assertEquals((await env.submit(addSigner)).status, "PENDING");
      await env.close();
      const oneSignature = env.build(signer, [
        Operation.bumpSequence({ bumpTo: "0" }),
      ]);
      assertEquals((await env.submit(oneSignature)).status, "ERROR");
      oneSignature.sign(cosigner);
      const bumped = TransactionBuilder.buildFeeBumpTransaction(
        env.root,
        "500",
        oneSignature,
        env.networkPassphrase,
      );
      bumped.sign(env.root);
      assertEquals((await env.submit(bumped)).status, "PENDING");
      await env.close();
      const result = env.transaction(hash(bumped));
      assert(result.status === "SUCCESS");
      assert(result.feeBump);
      assertEquals(result.feeCharged, "200");
      assertEquals(
        (await env.server.getTransaction(hash(bumped))).status,
        "SUCCESS",
      );
      const beforeReplay = env.account(signer.publicKey());
      const replay = await env.submit(bumped);
      assert(["ERROR", "TRY_AGAIN_LATER"].includes(replay.status));
      await env.close();
      assertEquals(
        env.account(signer.publicKey()).toXDR(),
        beforeReplay.toXDR(),
      );
    } finally {
      await env.dispose();
    }
  });

  it("fails closed after a lost mutation acknowledgement without exposing a false snapshot", async () => {
    const env = await CoreEnv.create(await options());
    const realFetch = globalThis.fetch;
    const fetchStub = stub(globalThis, "fetch", async (input, init) => {
      const result = await realFetch(input, init);
      if (String(input).includes("/manualclose?")) {
        await result.text();
        throw new TypeError(
          "Injected lost acknowledgement after actual Core close",
        );
      }
      return result;
    });
    try {
      await assertRejects(() => env.close(), ERROR.ADMIN_FAILURE);
      await assertRejects(
        () => env.checkpoint(),
        ERROR.ADMIN_FAILURE,
        "uncertain",
      );
      await assertRejects(() => env.close(), ERROR.ADMIN_FAILURE, "uncertain");
      assertThrows(() => env.latest(), ERROR.ADMIN_FAILURE, "uncertain");
    } finally {
      fetchStub.restore();
      await env.dispose();
    }
  });

  it("applies real upgrades, fee competition, rollback, sequence effects and deterministic forks", async () => {
    const opts = await options();
    const env = await CoreEnv.create(opts);
    let fork: CoreEnv | undefined;
    try {
      assertEquals(env.latest().protocolVersion, opts.protocolVersion);
      const [a, b, c] = [key(81), key(82), key(83)];
      const fund = env.build(
        env.root,
        [a, b, c].map((signer) =>
          Operation.createAccount({
            destination: signer.publicKey(),
            startingBalance: "100",
          })
        ),
      );
      assertEquals((await env.submit(fund)).status, "PENDING");
      await env.close();
      assertEquals(env.account(a.publicKey()).balance, 1000000000n);
      await env.upgrade({
        protocolVersion: opts.manifest.protocols.at(-1),
        maxTxSetSize: 2,
      });
      await env.close();
      assertEquals(
        env.latest().protocolVersion,
        opts.manifest.protocols.at(-1),
      );
      assertEquals(env.latest().maxTxSetSize, 2);
      const pay = (from: Keypair, to: Keypair, amount: string, bid: string) =>
        env.build(from, [
          Operation.payment({
            destination: to.publicKey(),
            asset: Asset.native(),
            amount,
          }),
        ], bid);
      const low = pay(a, b, "1", "100"),
        middle = pay(b, c, "2", "200"),
        high = pay(c, a, "3", "300");
      for (const tx of [low, high, middle]) {
        assertEquals((await env.submit(tx)).status, "PENDING");
      }
      await env.close();
      assertEquals(env.transaction(hash(low)).status, "NOT_FOUND");
      for (const tx of [middle, high]) {
        const result = env.transaction(hash(tx));
        assert(result.status === "SUCCESS");
        assertEquals(result.feeCharged, "200");
      }
      const bad = pay(b, a, "999999", "500");
      const before = env.account(b.publicKey());
      assertEquals((await env.submit(bad)).status, "PENDING");
      await env.close();
      const failure = env.transaction(hash(bad));
      assert(failure.status === "FAILED");
      assertEquals(failure.feeCharged, "100");
      assertEquals(env.account(b.publicKey()).seqNum, before.seqNum + 1n);
      assertEquals(
        env.account(b.publicKey()).balance,
        before.balance + 10000000n - 100n,
      );
      const snapshotPath = join(env.directory, "checkpoint.json");
      await env.saveCheckpoint(snapshotPath);
      assertEquals(
        JSON.parse(await readFile(snapshotPath, "utf8")),
        await env.checkpoint(),
      );
      fork = await env.fork();
      assertEquals(fork.latest().id, env.latest().id);
      assertEquals(
        fork.account(b.publicKey()).toXDR(),
        env.account(b.publicKey()).toXDR(),
      );
      const original = env.latest();
      const closed = await Promise.all([fork.close(), fork.close()]);
      assertEquals(closed.map((item) => item.sequence), [
        original.sequence + 1,
        original.sequence + 2,
      ]);
      assertEquals(env.latest(), original);
      await assertRejects(
        () => env.upgrade({ protocolVersion: opts.protocolVersion }),
        ERROR.UNSUPPORTED_CAPABILITY,
      );
      await assertRejects(
        () => env.upgrade({ protocolVersion: 999 }),
        ERROR.UNSUPPORTED_CAPABILITY,
      );
      await assertRejects(
        () => env.close(BigInt(env.latest().closeTime)),
        ERROR.INVALID_CONFIGURATION,
      );
      assertThrows(
        () => env.build(key(100), [], "100"),
        ERROR.UNSUPPORTED_CAPABILITY,
      );
      assertThrows(
        () => env.build(env.root, [], "9007199254740993"),
        ERROR.INVALID_CONFIGURATION,
      );
      assertThrows(() => env.transaction("bad"), ERROR.INVALID_CONFIGURATION);
      assertEquals(env.capabilities.simulation, false);
      assertEquals((await env.info()).peers, {
        authenticated_count: 0,
        pending_count: 0,
      });
    } finally {
      await fork?.dispose();
      await env.dispose();
    }
    await assertRejects(() => env.close(), ERROR.DISPOSED);
    assertThrows(() => env.latest(), ERROR.DISPOSED);
    await env[Symbol.asyncDispose]();
    await assertRejects(() => readFile(join(env.directory, "core.cfg")));
  });

  it("uses the actual SDK adapter for accounts, signing, submission, status and ledger cursors", async () => {
    const env = await CoreEnv.create(await options());
    try {
      const signer = key(94);
      const funded = await env.createAccount(signer, "123");
      assertEquals(funded.balance, 1230000000n);
      const sdkAccount = await env.server.getAccount(signer.publicKey());
      assertEquals(sdkAccount.sequenceNumber(), String(funded.seqNum));
      assertEquals(
        (await env.server.getNetwork()).passphrase,
        env.networkPassphrase,
      );
      assertEquals((await env.server.getHealth()).status, "healthy");
      assertEquals(
        (await env.server.getVersionInfo()).captiveCoreVersion,
        env.version,
      );
      const transaction = new TransactionBuilder(sdkAccount, {
        fee: "100",
        networkPassphrase: env.networkPassphrase,
      }).setTimeout(0).addOperation(
        Operation.bumpSequence({ bumpTo: String(funded.seqNum + 3n) }),
      ).build();
      transaction.sign(signer);
      const sent = await env.server.sendTransaction(transaction);
      assertEquals(sent.status, "PENDING");
      assertEquals(sent.latestLedgerCloseTime, Number(env.latest().closeTime));
      assertEquals(
        (await env.server.sendTransaction(transaction)).status,
        "DUPLICATE",
      );
      await env.close();
      const included = await env.server.getTransaction(hash(transaction));
      assertEquals(included.status, "SUCCESS");
      assert(included.status !== "NOT_FOUND");
      assertEquals(included.createdAt + 1, Number(env.latest().closeTime) + 1);
      assertEquals(typeof included.latestLedgerCloseTime, "number");
      assertEquals(typeof included.oldestLedgerCloseTime, "number");
      const direct = env.transaction(hash(transaction));
      assert(direct.status !== "NOT_FOUND");
      assertEquals(typeof direct.createdAt, "string");
      const missing = await env.server.getTransaction("0".repeat(64));
      assertEquals(missing.status, "NOT_FOUND");
      assertEquals(missing.txHash, "0".repeat(64));
      assertEquals(typeof missing.latestLedgerCloseTime, "number");
      assertEquals(typeof missing.oldestLedgerCloseTime, "number");
      const latest = await env.server.getLatestLedger();
      assertEquals(latest.sequence, env.latest().sequence);
      assertEquals(
        latest.protocolVersion,
        String(env.latest().protocolVersion),
      );
      assertEquals(latest.closeTime, env.latest().closeTime);
      assertEquals(
        (await env.server.getNetwork()).protocolVersion,
        latest.protocolVersion,
      );
      const version = await env.server.getVersionInfo();
      assertEquals(version.protocolVersion, env.latest().protocolVersion);
      assertEquals(version.protocol_version, version.protocolVersion);
      assertEquals(version.captive_core_version, version.captiveCoreVersion);
      const first = await env.server.getLedgers({
        startLedger: 2,
        pagination: { limit: 1 },
      });
      const second = await env.server.getLedgers({
        pagination: { cursor: first.cursor, limit: 1 },
      });
      assertEquals(typeof first.latestLedgerCloseTime, "number");
      assertEquals(typeof first.oldestLedgerCloseTime, "number");
      assertEquals(typeof first.ledgers[0].ledgerCloseTime, "string");
      assertEquals(first.ledgers[0].sequence + 1, second.ledgers[0].sequence);
      const tail = await env.server.getLedgers({
        pagination: { cursor: String(env.latest().sequence), limit: 10 },
      });
      assertEquals(tail.ledgers, []);
      assertEquals(tail.cursor, String(env.latest().sequence));
      await assertRejects(() => env.server.simulateTransaction(transaction));
      await assertRejects(
        () => env.request("getLatestLedger", { xdrFormat: "json" }),
        ERROR.UNSUPPORTED_CAPABILITY,
      );
      for (
        const [method, params] of [
          ["sendTransaction", {}],
          ["getTransaction", {}],
          ["getLedgerEntries", {}],
          ["getLedgerEntries", { keys: ["invalid"] }],
          ["getLedgers", { startLedger: 1 }],
          ["getLedgers", { pagination: { limit: 201 } }],
          ["getLedgers", { startLedger: 2, pagination: { cursor: "2" } }],
        ] as const
      ) {
        await assertRejects(
          () => env.request(method, params),
          ERROR.INVALID_CONFIGURATION,
        );
      }
      await assertRejects(
        () => env.submit("malformed"),
        ERROR.INVALID_CONFIGURATION,
      );
      assertThrows(
        () => env.account(key(99).publicKey()),
        ERROR.UNSUPPORTED_CAPABILITY,
      );
    } finally {
      await env.dispose();
    }
  });

  it("keeps failed candidate replays atomic and independent worlds isolated", async () => {
    const parentDirectory = await mkdtemp(join(tmpdir(), "core-replay-tests-"));
    const opts = { ...await options(), parentDirectory };
    const env = await CoreEnv.create(opts);
    try {
      await env.createAccount(key(96));
      const snapshot = await env.checkpoint();
      const before = env.latest();
      const files = await readdir(parentDirectory);
      await assertRejects(
        () =>
          CoreEnv.fromCheckpoint(
            { ...snapshot, checksum: "0".repeat(64) },
            opts,
          ),
        ERROR.INVALID_CHECKPOINT,
      );
      await assertRejects(
        () =>
          CoreEnv.fromCheckpoint(snapshot, {
            ...opts,
            manifest: {
              ...opts.manifest,
              provenance: {
                ...opts.manifest.provenance,
                qualification: "different",
              },
            },
          }),
        ERROR.INVALID_CHECKPOINT,
      );
      const wrongHash = { ...snapshot, ledgerHash: "0".repeat(64) };
      const { checksum: _checksum, ...body } = wrongHash;
      wrongHash.checksum = digest(canonical(body));
      await assertRejects(
        () => CoreEnv.fromCheckpoint(wrongHash, opts),
        ERROR.INVALID_CHECKPOINT,
        "ledger hash diverged",
      );
      const wrongStatus = structuredClone(snapshot);
      const submit = wrongStatus.transcript.find((step) =>
        step.kind === "submit"
      );
      assert(submit?.kind === "submit");
      submit.status = "ERROR";
      const { checksum: _other, ...otherBody } = wrongStatus;
      wrongStatus.checksum = digest(canonical(otherBody));
      await assertRejects(
        () => CoreEnv.fromCheckpoint(wrongStatus, opts),
        ERROR.INVALID_CHECKPOINT,
        "queue response diverged",
      );
      assertEquals(await readdir(parentDirectory), files);
      assertEquals(env.latest(), before);
      const other = await CoreEnv.create({
        ...opts,
        networkPassphrase: "independent isolated network",
      });
      try {
        assert(env.root.publicKey() !== other.root.publicKey());
        const wrongNetwork = env.build(env.root, [
          Operation.createAccount({
            destination: key(97).publicKey(),
            startingBalance: "100",
          }),
        ]);
        assertEquals((await other.submit(wrongNetwork)).status, "ERROR");
        const closures = [other.close(), other.close()];
        const disposing = other.dispose();
        await Promise.all(closures);
        await disposing;
        assertEquals(env.latest(), before);
      } finally {
        await other.dispose();
      }
    } finally {
      await env.dispose();
      await rm(parentDirectory, { recursive: true, force: true });
    }
  });

  it("cleans stock-process startup failures and supports explicit diagnostic retention", async () => {
    const parent = await mkdtemp(join(tmpdir(), "core-startup-tests-"));
    try {
      for (const action of ["exit 4", "while :; do :; done"]) {
        const script =
          `#!/bin/sh\ncase "$1" in\nversion) echo v29.0.0; echo 'ledger protocol version: 29';;\nnew-db) exit 0;;\nrun) ${action};;\nesac\n`;
        const binary = join(parent, "process-fixture");
        await writeFile(binary, script, { mode: 0o700 });
        const manifest: CoreExecutableManifest = {
          schema: 1,
          version: "v29.0.0",
          sha256: digest(script),
          platform: platform() as "darwin" | "linux",
          architecture: arch() as "arm64" | "x64",
          protocols: [29],
          provenance: {
            repository: "https://github.com/stellar/stellar-core",
            revision: "v29.0.0",
            qualification: "Lifecycle fixture only",
          },
        };
        await assertRejects(
          () =>
            CoreEnv.create({
              binary,
              manifest,
              protocolVersion: 29,
              parentDirectory: parent,
              startupTimeoutMs: 100,
              requestTimeoutMs: 30,
            }),
          ERROR.PROCESS_FAILURE,
        );
        assertEquals(await readdir(parent), ["process-fixture"]);
      }
      const env = await CoreEnv.create({
        ...await options(),
        parentDirectory: parent,
        keepDirectory: true,
      });
      await env.dispose();
      assert(
        (await readFile(join(env.directory, "process-stderr.log"), "utf8"))
          .includes("v22.4.1") || env.version === "v29.0.0",
      );
      await assertRejects(() => readFile(join(env.directory, "core.cfg")));
      assert((await readdir(env.directory)).includes("meta.xdr"));
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});
