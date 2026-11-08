/** Actual Core muxed CreateAccount envelopes, memo events and failure metadata. */
import assert from "node:assert/strict";
import {
  Account,
  Keypair,
  Memo,
  MuxedAccount,
  Operation,
  Transaction,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { createEngineProfile, Env } from "@colibri/test-tooling/env";
import {
  CoreEnv,
  type CoreEnvOptions,
  type CoreStateSnapshot,
} from "@colibri/test-tooling/env/core";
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
assert.equal(config.synthetic, true);
const profile = createEngineProfile(
  JSON.parse(await Deno.readTextFile(config.profileManifest)),
  async () => b64(await Deno.readFile(config.profileWasm)),
);
assert.equal(config.options.protocolVersion, profile.protocol);
assert(profile.protocol === 28 || profile.protocol === 29);
const network =
  "Colibri muxed account event comparison; synthetic local ledger";
const actors = [201, 202, 203, 204].map((seed) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(seed))
);
const keys = actors.map((actor) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: actor.xdrAccountId() }),
  )
);
const modes = [
  {
    name: "muxed-implicit-source",
    muxedSource: true,
    explicit: false,
    funder: 0,
  },
  {
    name: "muxed-operation-source",
    muxedSource: false,
    explicit: true,
    funder: 1,
  },
  { name: "muxed-both-sources", muxedSource: true, explicit: true, funder: 1 },
];
const memoKinds = ["none", "id", "text", "hash", "return-hash"] as const;
type MemoKind = typeof memoKinds[number];
const cases = [false, true].flatMap((wrapped) =>
  modes.flatMap((mode) => [
    ...memoKinds.map((memo) => ({
      ...mode,
      wrapped,
      memo,
      name: `${wrapped ? "wrapped" : "ordinary"}-${mode.name}-success-${memo}`,
      destination: 3,
      amount: 14n,
      malformed: false,
    })),
    ...[
      {
        outcome: "already-exists",
        destination: 2,
        amount: 14n,
        malformed: false,
      },
      { outcome: "low-reserve", destination: 3, amount: 0n, malformed: false },
      { outcome: "negative", destination: 3, amount: -1n, malformed: true },
    ].map((failure) => ({
      ...mode,
      ...failure,
      wrapped,
      memo: "none" as const,
      name: `${
        wrapped ? "wrapped" : "ordinary"
      }-${mode.name}-${failure.outcome}`,
    })),
  ])
);
assert.equal(cases.length, 48);
assert.equal(new Set(cases.map((row) => row.name)).size, 48);
const encode = (entries: readonly (xdr.LedgerEntry | null)[]) =>
  entries.map((entry) => entry?.toXDR("base64") ?? null);
const results: { name: string; status: string; error?: string }[] = [];
let baseline: CoreStateSnapshot;
const { describe, it, beforeAll, afterAll } = recordColibriTests(
  import.meta.url,
);

function memoValue(kind: MemoKind) {
  switch (kind) {
    case "none":
      return Memo.none();
    case "id":
      return Memo.id("18446744073709551615");
    case "text":
      return Memo.text("á".repeat(14));
    case "hash":
      return Memo.hash("ab".repeat(32));
    case "return-hash":
      return Memo.return("cd".repeat(32));
  }
}

function muxedAddress(index: number, id: string) {
  // This wrapper's sequence is not encoded in an operation or outer fee source.
  return new MuxedAccount(new Account(actors[index].publicKey(), "0"), id)
    .accountId();
}

function transaction(test: typeof cases[number], sequence: bigint) {
  const account = new Account(actors[0].publicKey(), String(sequence));
  const source = test.muxedSource ? new MuxedAccount(account, "17") : account;
  const built = new TransactionBuilder(source, {
    fee: "137",
    networkPassphrase: network,
  })
    .addOperation(Operation.createAccount({
      ...(test.explicit
        ? { source: muxedAddress(1, "18446744073709551615") }
        : {}),
      destination: actors[test.destination].publicKey(),
      startingBalance: "0.0000014",
    })).addMemo(memoValue(test.memo)).setTimeout(0).build();
  const wire = built.toEnvelope().toXdrObject();
  assert(wire.type === 2);
  const operation = wire.v1.tx.operations[0].body;
  assert(operation.type === 0);
  operation.createAccountOp.startingBalance = test.amount;
  const inner = new Transaction(
    xdr.TransactionEnvelope.fromXdrObject(wire),
    network,
  );
  inner.sign(...(test.explicit ? [actors[0], actors[1]] : [actors[0]]));
  if (!test.wrapped) return inner;
  const outer = TransactionBuilder.buildFeeBumpTransaction(
    muxedAddress(2, "99"),
    "137",
    inner,
    network,
  );
  outer.sign(actors[2]);
  return outer;
}

describe(`Actual Core${profile.protocol} muxed account events and failure metadata`, () => {
  beforeAll(async () => {
    const core = await CoreEnv.create({
      ...config.options,
      networkPassphrase: network,
      testingHighLimits: false,
      emitClassicEvents: true,
    });
    try {
      await core.upgrade({ baseFee: 137, baseReserve: 7 });
      await core.close(BigInt(core.latest().closeTime) + 1n);
      for (const actor of actors.slice(0, 3)) {
        await core.createAccount(actor, "100");
      }
      baseline = await core.captureState();
      await Deno.writeTextFile(
        config.outputPath + ".baseline.json",
        JSON.stringify(baseline),
      );
    } finally {
      await core.dispose();
    }
  });
  afterAll(async () => {
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          protocol: profile.protocol,
          status: results.length === cases.length && results.every((row) =>
              row.status === "PASS"
            )
            ? "PASS"
            : "INCOMPLETE",
          expectedCases: cases.map((test) => test.name),
          results,
          actualNativePrestate: true,
          canonicalMuxedEnvelopesAndMemoEvents: true,
          fullTaskAccepted: false,
        },
        null,
        2,
      ) + "\n",
    );
  });
  for (const test of cases) {
    it(test.name, async () => {
      const row: typeof results[number] = {
        name: test.name,
        status: "INCOMPLETE",
      };
      results.push(row);
      const original = JSON.stringify(baseline);
      let core: CoreEnv | undefined;
      let env: Env | undefined;
      try {
        core = await CoreEnv.fromState(baseline, config.options);
        const initial = core.latest();
        const header = xdr.LedgerHeader.fromXDR(initial.headerXdr, "base64");
        assert.equal(header.baseFee, 137);
        assert.equal(header.baseReserve, 7);
        const before = (await core.readLedgerEntries(keys)).entries;
        assert(before[0]?.data.type === "account");
        assert.equal(before[3], null);
        const tx = transaction(test, before[0].data.value.seqNum);
        const submitted = await core.submit(tx);
        assert.deepEqual(core.latest(), initial);
        assert.deepEqual(
          encode((await core.readLedgerEntries(keys)).entries),
          encode(before),
        );
        let record: xdr.LedgerCloseMeta | undefined;
        if (submitted.status === "PENDING") {
          await core.close(BigInt(initial.closeTime) + 1n);
          record = xdr.LedgerCloseMeta.fromXDR(
            (await core.captureState()).recordsXdr.at(-1)!,
            "base64",
          );
        }
        const after = (await core.readLedgerEntries(keys)).entries;
        await Deno.writeTextFile(
          config.outputPath + ".observations.jsonl",
          JSON.stringify({
            protocol: profile.protocol,
            name: test.name,
            envelopeXdr: tx.toXDR(),
            initialHeaderXdr: initial.headerXdr,
            keysXdr: keys.map((key) => key.toXDR("base64")),
            before: encode(before),
            after: encode(after),
            submitted,
            closedMetadataXdr: record?.toXDR("base64") ?? null,
          }) + "\n",
          { append: true },
        );
        assert.equal(submitted.status, test.malformed ? "ERROR" : "PENDING");
        let nativeResult: xdr.TransactionResult;
        if (record) nativeResult = record.value.txProcessing[0].result.result;
        else {
          assert(submitted.error);
          nativeResult = xdr.TransactionResult.fromXDR(
            submitted.error,
            "base64",
          );
        }
        const outer = nativeResult.result;
        const success = !test.malformed && test.destination === 3 &&
          test.amount === 14n;
        if (test.wrapped) {
          assert.equal(
            outer.type,
            success ? "txFeeBumpInnerSuccess" : "txFeeBumpInnerFailed",
          );
        }
        const result = outer.type === "txFeeBumpInnerFailed" ||
            outer.type === "txFeeBumpInnerSuccess"
          ? outer.value.result.result
          : outer;
        assert.equal(result.type, success ? "txSuccess" : "txFailed");
        if (!success) {
          assert(result.type === "txFailed");
          const operation = result.value[0];
          assert(
            operation.type === "opInner" &&
              operation.value.type === "createAccount",
          );
          assert.equal(
            operation.value.value.type,
            test.malformed
              ? "createAccountMalformed"
              : test.destination < 3
              ? "createAccountAlreadyExist"
              : "createAccountLowReserve",
          );
        }
        if (test.malformed) {
          assert.equal(record, undefined);
          assert.deepEqual(encode(after), encode(before));
        } else {
          assert(record);
          assert.equal(record.value.txProcessing.length, 1);
          const metadata = record.value.txProcessing[0].txApplyProcessing;
          assert(metadata.type === "v4");
          assert.equal(
            metadata.value.operations.flatMap((operation) => operation.events)
              .length,
            success ? 1 : 0,
          );
          const fee = test.wrapped ? 274n : 137n;
          assert.equal(nativeResult.feeCharged, fee);
          for (let index = 0; index < 3; index++) {
            const old = before[index], next = after[index];
            assert(
              old?.data.type === "account" && next?.data.type === "account",
            );
            assert.equal(
              next.data.value.balance,
              old.data.value.balance -
                (index === (test.wrapped ? 2 : 0) ? fee : 0n) -
                (success && index === test.funder ? test.amount : 0n),
            );
            assert.equal(
              next.data.value.seqNum,
              old.data.value.seqNum + (index === 0 ? 1n : 0n),
            );
          }
          if (success) {
            assert(after[3]?.data.type === "account");
            assert.equal(after[3].data.value.balance, test.amount);
          } else assert.equal(after[3], null);
        }
        env = await Env.create({
          profile,
          networkPassphrase: network,
          rpc: { autoClose: false },
        });
        assert.equal(env.auth.envelope, "enforce");
        await env.testing.ledger.set({
          sequence: initial.sequence,
          timestamp: BigInt(initial.closeTime),
        });
        await env.testing.network.configure({
          base_fee: 137n,
          base_reserve: 7n,
        });
        for (const entry of before) if (entry) await env.accounts.import(entry);
        const server = env.rpc.server;
        const savedBefore = await env.snapshots.capture();
        const sent = await server.sendTransaction(tx);
        assert.equal(sent.status, submitted.status);
        if (test.malformed) {
          assert(sent.errorResult && submitted.error);
          assert.deepEqual(sent.errorResult.toXDR(), nativeResult.toXDR());
          assert.deepEqual(await env.snapshots.capture(), savedBefore);
        } else {
          assert(record);
          assert.deepEqual(
            (await env.storage.inspect(keys)).map((entry) =>
              entry.state === "missing" ? null : entry.entry.toXDR("base64")
            ),
            encode(before),
          );
          const closed = await env.rpc.close({
            timestamp: BigInt(
              String(record.value.ledgerHeader.header.scpValue.closeTime),
            ),
          });
          assert.deepEqual(closed.included, [sent.hash]);
          assert.equal(
            closed.ledger,
            record.value.ledgerHeader.header.ledgerSeq,
          );
          const actual = await server.getTransaction(sent.hash);
          assert(actual.status !== "NOT_FOUND");
          const processed = record.value.txProcessing[0];
          assert.deepEqual(actual.envelopeXdr.toXDR(), tx.toEnvelope().toXDR());
          assert.deepEqual(actual.resultXdr.toXDR(), nativeResult.toXDR());
          assert.deepEqual(
            coreMetadata(actual.resultMetaXdr),
            coreMetadata(processed.txApplyProcessing),
          );
          const replay =
            (await env.rpc.snapshot()).ledgers[0].transactions[0].classicReplay;
          assert(replay);
          assert.deepEqual(
            coreChangeGroups(
              xdr.decodeArray(xdr.LedgerEntryChange, unb64(replay.feeChanges)),
            ),
            coreChangeGroups(processed.feeProcessing),
          );
        }
        assert.deepEqual(
          (await env.storage.inspect(keys)).map((entry) =>
            entry.state === "missing" ? null : entry.entry.toXDR("base64")
          ),
          encode(after),
        );
        const saved = await env.snapshots.capture();
        await env.snapshots.restore(saved);
        assert.deepEqual(await env.snapshots.capture(), saved);
        assert.equal(JSON.stringify(baseline), original);
        row.status = "PASS";
      } catch (error) {
        row.status = "FAIL";
        row.error = error instanceof Error ? error.stack : String(error);
        throw error;
      } finally {
        if (env) await env.dispose();
        if (core) await core.dispose();
        await Deno.writeTextFile(
          config.outputPath + ".receipts.jsonl",
          JSON.stringify(row) + "\n",
          { append: true },
        );
      }
    });
  }
});
