/** Real creation near Core's manual ledger ceiling, with explicit synthetic preparation. */
import { assert, assertEquals } from "@std/assert";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  Account,
  Keypair,
  Memo,
  Operation,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { createEngineProfile, Env } from "@colibri/test-tooling/env";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import { readEntries } from "colibri-native-core-internal/entries.ts";
import {
  ledger,
  parseMetadata,
} from "colibri-native-core-internal/metadata.ts";
import { verifyQuerySnapshot } from "colibri-native-core-internal/query.ts";
import {
  CoreProcess,
  loopbackPorts,
  stageExecutable,
} from "colibri-native-core-internal/runtime.ts";
import { writeStateFiles } from "colibri-native-core-internal/state.ts";
import { b64, unb64 } from "colibri-env-internal/engine/codec.ts";
import {
  coreChangeGroups,
  coreMetadata,
} from "colibri-internal/tests/env/core-comparison.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

const configPath = Deno.args[0];
assert(
  configPath,
  "explicit isolated native runtime and pinned profile required",
);
const config = JSON.parse(await Deno.readTextFile(configPath)) as {
  synthetic: boolean;
  options: CoreEnvOptions;
  profileManifest: string;
  profileWasm: string;
  outputPath: string;
};
assertEquals(config.synthetic, true);
const profile = createEngineProfile(
  JSON.parse(await Deno.readTextFile(config.profileManifest)),
  async () => b64(await Deno.readFile(config.profileWasm)),
);
assertEquals(config.options.protocolVersion, profile.protocol);
assert(profile.protocol === 28 || profile.protocol === 29);
const MAX = 2_147_483_647;
const PREPARATION = MAX - 3, FIRST = MAX - 2, SECOND = MAX - 1;
const network = "Colibri isolated near-limit native account creation";
const firstAccount = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(234));
const secondAccount = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(235));
const encode = (entries: readonly (xdr.LedgerEntry | null)[]) =>
  entries.map((entry) => entry?.toXDR("base64") ?? null);
const results: Record<string, unknown>[] = [];
const { describe, it, afterAll } = recordColibriTests(import.meta.url);
type AdminReply = {
  message?: string;
  exception?: string;
  status?: string;
  error?: string;
  info?: {
    network: string;
    ledger: { hash: string; num: number; closeTime: number };
  };
};

function transaction(
  source: Keypair,
  sequence: bigint,
  destination: Keypair,
  amount: string,
  payer: Keypair,
  wrapped: boolean,
  stale = false,
) {
  const builder = new TransactionBuilder(
    new Account(source.publicKey(), String(sequence)),
    {
      fee: "100",
      networkPassphrase: network,
    },
  ).addOperation(
    Operation.createAccount({
      destination: destination.publicKey(),
      startingBalance: amount,
    }),
  )
    .setTimeout(0);
  if (stale) builder.addMemo(Memo.text("distinct stale seq probe"));
  const inner = builder.build();
  inner.sign(source);
  if (!wrapped) return inner;
  const outer = TransactionBuilder.buildFeeBumpTransaction(
    payer,
    "100",
    inner,
    network,
  );
  outer.sign(payer);
  return outer;
}

describe(`Actual Core${profile.protocol} near-limit account creation`, () => {
  afterAll(async () => {
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          status: results.length === 2 ? "PASS" : "INCOMPLETE",
          protocol: profile.protocol,
          results,
          preparation:
            "Stock native manual header advance; intervening history is not replayed",
          applicationLedgers: [FIRST, SECOND],
          nativeManualCeiling: SECOND,
          maxInt32ApplicationProved: false,
          upstreamRpcQualified: false,
          fullTaskAccepted: false,
        },
        null,
        2,
      ) + "\n",
    );
  });
  for (const wrapped of [false, true]) {
    it(`${wrapped ? "wrapped" : "ordinary"} applies at both near-limit ledgers, signs from the new account and rejects stale sequence without effects`, async () => {
      const core = await CoreEnv.create({
        ...config.options,
        networkPassphrase: network,
        testingHighLimits: false,
        emitClassicEvents: true,
        keepDirectory: false,
      });
      let env: Env | undefined;
      let staged: Awaited<ReturnType<typeof stageExecutable>> | undefined;
      let native: CoreProcess | undefined;
      let directory = core.directory;
      let completed = false;
      const observe = async (phase: string, value: Record<string, unknown>) =>
        await Deno.writeTextFile(
          config.outputPath + ".observations.jsonl",
          JSON.stringify({
            protocol: profile.protocol,
            wrapped,
            phase,
            ...value,
          }) + "\n",
          { append: true },
        );
      try {
        await core.upgrade({ baseReserve: 5_000_000 });
        await core.close(BigInt(core.latest().closeTime) + 1n);
        const low = core.latest();
        const keys = [core.root, firstAccount, secondAccount].map((account) =>
          xdr.LedgerKey.account(
            new xdr.LedgerKeyAccount({ accountId: account.xdrAccountId() }),
          )
        );
        const originalRoot = (await core.readLedgerEntries(keys)).entries[0];
        assert(originalRoot?.data.type === "account");
        const cfg = await Deno.readTextFile(join(core.directory, "core.cfg"));
        const admin = /^HTTP_PORT=(\d+)$/m.exec(cfg);
        const query = /^HTTP_QUERY_PORT=(\d+)$/m.exec(cfg);
        assert(admin && query);
        let adminPort = parseInt(admin[1], 10);
        let queryPort = parseInt(query[1], 10);
        const api = async (
          method: string,
          parameters: Record<string, string>,
        ) => {
          const url = new URL(`http://127.0.0.1:${adminPort}/${method}`);
          for (const [key, value] of Object.entries(parameters)) {
            url.searchParams.set(key, value);
          }
          const response = await fetch(url, {
            signal: AbortSignal.timeout(10000),
            redirect: "error",
          });
          const text = await response.text();
          await observe("native-admin-reply", { method, responseText: text });
          assertEquals(response.status, 200);
          if (
            method === "manualclose" &&
            text.startsWith("Manually closed ledger ")
          ) {
            return { message: text } as AdminReply;
          }
          return JSON.parse(text) as AdminReply;
        };
        const metadata = async (expected: number) => {
          const deadline = performance.now() + 5000;
          for (;;) {
            const last = parseMetadata(
              await Deno.readFile(join(directory, "meta.xdr")),
            ).at(-1);
            if (last?.value.ledgerHeader.header.ledgerSeq === expected) {
              return last;
            }
            assert(performance.now() < deadline, "native metadata deadline");
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        };
        const stopNative = async (phase: string) => {
          assert(native);
          const stopped = await native.stop();
          await observe(phase, {
            code: stopped.code,
            stdout: stopped.stdout,
            stderr: stopped.stderr,
          });
          native = undefined;
        };
        const startNative = async (expected: ReturnType<typeof ledger>) => {
          assert(staged && !native);
          native = new CoreProcess(
            staged.binary,
            [
              "run",
              "--colibri-explicit-clock",
              "--conf",
              join(directory, "core.cfg"),
              "--metadata-output-stream",
              join(directory, "meta.xdr"),
              "--ll",
              "ERROR",
            ],
            directory,
            staged.environment,
          );
          const deadline = performance.now() + 10000;
          for (;;) {
            assert(!native.exited(), "native fixture exited during bootstrap");
            let reply: AdminReply | undefined;
            try {
              reply = await api("info", {});
            } catch { /* bounded bootstrap readiness */ }
            if (reply?.info?.ledger.hash === expected.id) {
              assertEquals(reply.info.network, network);
              assertEquals(reply.info.ledger.num, expected.sequence);
              assertEquals(
                String(reply.info.ledger.closeTime),
                expected.closeTime,
              );
              return;
            }
            assert(
              performance.now() < deadline,
              "native fixture bootstrap deadline",
            );
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        };
        const snapshot = await core.captureState();
        const frozenSource = JSON.stringify(snapshot);
        await core.dispose();
        staged = await stageExecutable(config.options);
        directory = staged.directory;
        assertEquals(dirname(directory), config.options.parentDirectory);
        await writeStateFiles(directory, snapshot.files);
        const ports = await loopbackPorts(3);
        adminPort = ports[0];
        queryPort = ports[1];
        const relocated = cfg.replaceAll(core.directory, directory)
          .replace(/^HTTP_PORT=\d+$/m, `HTTP_PORT=${adminPort}`)
          .replace(/^PEER_PORT=\d+$/m, `PEER_PORT=${ports[2]}`);
        // A synthetic gap cannot feed an already running sequential query cache.
        // Prepare with that optional listener absent; bootstrap the same physical
        // state with strict query snapshots enabled before any tested transaction.
        await Deno.writeTextFile(
          join(directory, "core.cfg"),
          relocated.replace(/^HTTP_QUERY_PORT=\d+$/m, "HTTP_QUERY_PORT=0"),
          { mode: 0o600 },
        );
        await startNative(low);
        const prepareReply = await api("manualclose", {
          ledgerSeq: String(PREPARATION),
          closeTime: String(BigInt(low.closeTime) + 1n),
        });
        await observe("native-header-preparation-reply", { prepareReply });
        assert(!prepareReply.exception);
        const prepared = await metadata(PREPARATION);
        const initial = ledger(prepared);
        await observe("native-preparation-closed", {
          initial,
          sourceChecksum: snapshot.checksum,
        });
        await stopNative("native-preparation-stopped");
        await Deno.writeTextFile(
          join(directory, "core.cfg"),
          relocated.replace(
            /^HTTP_QUERY_PORT=\d+$/m,
            `HTTP_QUERY_PORT=${queryPort}`,
          ),
          { mode: 0o600 },
        );
        await startNative(initial);
        assertEquals(JSON.stringify(snapshot), frozenSource);
        assert(
          (await Deno.readTextFile(join(directory, "core.cfg"))).includes(
            `HTTP_QUERY_PORT=${queryPort}\n`,
          ),
        );
        await verifyQuerySnapshot(
          queryPort,
          core.root.rawPublicKey(),
          PREPARATION,
          originalRoot,
          10000,
        );
        const before = await readEntries(
          queryPort,
          keys,
          PREPARATION,
          10000,
        );
        await observe("native-prepared-state", {
          initial,
          before: encode(before),
        });
        assertEquals(initial.protocolVersion, profile.protocol);
        assertEquals(prepared.value.txProcessing, []);
        assertEquals(encode(before), [
          originalRoot.toXDR("base64"),
          null,
          null,
        ]);

        // These are native administrative bounds, not protocol transaction results.
        const manualGuardReplies: Record<string, unknown>[] = [];
        for (const target of [MAX, MAX + 1]) {
          const bytes = await Deno.readFile(join(directory, "meta.xdr"));
          const reply = await api("manualclose", {
            ledgerSeq: String(target),
            closeTime: String(BigInt(initial.closeTime) + 1n),
          });
          await observe("native-manual-bound", { target, reply });
          assert(typeof reply.exception === "string");
          assert(reply.exception.includes(`beyond max (${SECOND})`));
          assertEquals(
            await Deno.readFile(join(directory, "meta.xdr")),
            bytes,
          );
          assertEquals(
            encode(
              await readEntries(queryPort, keys, PREPARATION, 10000),
            ),
            encode(before),
          );
          manualGuardReplies.push({ target, reply });
        }
        env = await Env.create({
          profile,
          networkPassphrase: network,
          rpc: { autoClose: false },
        });
        assertEquals(env.auth.envelope, "enforce");
        await env.testing.ledger.set({
          sequence: PREPARATION,
          timestamp: BigInt(initial.closeTime),
        });
        const header = xdr.LedgerHeader.fromXDR(initial.headerXdr, "base64");
        await env.testing.network.configure({
          base_fee: BigInt(header.baseFee),
          base_reserve: BigInt(header.baseReserve),
        });
        await env.accounts.import(originalRoot);
        const rpc = env.rpc;
        await rpc.server.getLatestLedger();
        const comparisons: Record<string, unknown>[] = [];
        let prior = before;
        for (const [index, applicationLedger] of [FIRST, SECOND].entries()) {
          const source = index === 0 ? core.root : firstAccount;
          const sourceEntry = prior[index];
          assert(sourceEntry?.data.type === "account");
          const tx = transaction(
            source,
            sourceEntry.data.value.seqNum,
            index === 0 ? firstAccount : secondAccount,
            index === 0 ? "3" : "1",
            core.root,
            wrapped,
          );
          const original = tx.toXDR();
          const nativeSubmitted = await api("tx", { blob: original });
          const submitted = await rpc.server.sendTransaction(tx);
          await observe("admission", {
            applicationLedger,
            original,
            nativeSubmitted,
            submitted,
          });
          assertEquals(nativeSubmitted.status, "PENDING");
          assertEquals(submitted.status, "PENDING");
          const timestamp = BigInt(initial.closeTime) + BigInt(index + 1);
          const reply = await api("manualclose", {
            ledgerSeq: String(applicationLedger),
            closeTime: String(timestamp),
          });
          assert(!reply.exception);
          const native = await metadata(applicationLedger);
          const actualLedger = ledger(native);
          await verifyQuerySnapshot(
            queryPort,
            core.root.rawPublicKey(),
            applicationLedger,
            undefined,
            10000,
          );
          const after = await readEntries(
            queryPort,
            keys,
            applicationLedger,
            10000,
          );
          await observe("native-application", {
            original,
            actualLedger,
            after: encode(after),
          });
          assertEquals(native.value.txProcessing.length, 1);
          assertEquals(actualLedger.protocolVersion, profile.protocol);
          const processed = native.value.txProcessing[0];
          assertEquals(
            processed.result.result.result.type,
            wrapped ? "txFeeBumpInnerSuccess" : "txSuccess",
          );
          assertEquals(
            processed.result.result.feeCharged,
            wrapped ? 200n : 100n,
          );
          const created = after[index + 1];
          assert(created?.data.type === "account");
          assertEquals(created.lastModifiedLedgerSeq, applicationLedger);
          assertEquals(
            created.data.value.seqNum,
            BigInt(applicationLedger) << 32n,
          );
          if (index === 1) {
            assert(after[1]?.data.type === "account");
            assertEquals(
              after[1].data.value.seqNum,
              (BigInt(FIRST) << 32n) + 1n,
            );
          }
          const closed = await rpc.close({ timestamp });
          assertEquals(closed.ledger, applicationLedger);
          assertEquals(closed.included, [submitted.hash]);
          const actual = await rpc.server.getTransaction(submitted.hash);
          assertEquals(actual.status, "SUCCESS");
          assert(actual.status !== "NOT_FOUND");
          assertEquals(actual.envelopeXdr.toXDR("base64"), original);
          assertEquals(
            actual.resultXdr.toXDR(),
            processed.result.result.toXDR(),
          );
          assertEquals(
            coreMetadata(actual.resultMetaXdr),
            coreMetadata(processed.txApplyProcessing),
          );
          const recorded = (await rpc.snapshot()).ledgers.at(-1);
          const replay = recorded?.transactions[0].classicReplay;
          assert(replay);
          assertEquals(
            coreChangeGroups(
              xdr.decodeArray(xdr.LedgerEntryChange, unb64(replay.feeChanges)),
            ),
            coreChangeGroups(processed.feeProcessing),
          );
          assertEquals(
            (await env.storage.inspect(keys)).map((entry) =>
              entry.state === "missing" ? null : entry.entry.toXDR("base64")
            ),
            encode(after),
          );
          const snapshot = await env.snapshots.capture();
          await env.snapshots.restore(snapshot);
          assertEquals(await env.snapshots.capture(), snapshot);
          comparisons.push({
            applicationLedger,
            original,
            metadataXdr: native.toXDR("base64"),
            before: encode(prior),
            after: encode(after),
            chargedFee: String(actual.resultXdr.feeCharged),
          });
          prior = after;
        }
        const stale = transaction(
          firstAccount,
          BigInt(FIRST) << 32n,
          secondAccount,
          "1",
          core.root,
          wrapped,
          true,
        );
        const frozen = await env.snapshots.capture();
        const nativeError = await api("tx", { blob: stale.toXDR() });
        const rejected = await rpc.server.sendTransaction(stale);
        await observe("stale-sequence", {
          original: stale.toXDR(),
          nativeError,
          rejected,
        });
        assertEquals(nativeError.status, "ERROR");
        assert(typeof nativeError.error === "string" && rejected.errorResult);
        const expected = xdr.TransactionResult.fromXDR(
          nativeError.error,
          "base64",
        );
        const result = expected.result.type === "txFeeBumpInnerFailed"
          ? expected.result.value.result.result
          : expected.result;
        assertEquals(result.type, "txBadSeq");
        assertEquals(rejected.status, "ERROR");
        assertEquals(rejected.errorResult.toXDR(), expected.toXDR());
        assertEquals(await env.snapshots.capture(), frozen);
        assertEquals(
          encode(await readEntries(queryPort, keys, SECOND, 10000)),
          encode(prior),
        );
        results.push({
          wrapped,
          applicationLedgers: [FIRST, SECOND],
          comparisons,
          manualGuardReplies,
          staleResultXdr: expected.toXDR("base64"),
          exactOriginalEnvelopesCompared: true,
          snapshotsRestored: true,
          querySnapshotGuardsEnabledForAllApplications: true,
          sourceSnapshotUnchanged: true,
        });
        completed = true;
      } finally {
        try {
          await env?.dispose();
        } finally {
          try {
            if (native) {
              const stopped = await native.stop();
              await observe("native-application-process-stopped", {
                code: stopped.code,
                stdout: stopped.stdout,
                stderr: stopped.stderr,
              });
            }
          } finally {
            await core.dispose();
            if (staged && completed) {
              await rm(staged.directory, { recursive: true });
            } else if (staged) {
              await observe("native-diagnostic-state-retained", {
                directory: staged.directory,
              });
            }
          }
        }
      }
    });
  }
});
