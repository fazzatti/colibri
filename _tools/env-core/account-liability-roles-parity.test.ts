/** Real Core offers/payments establish account liabilities and affordability boundaries.
 * Captured native account entries qualify CreateAccount only; native offer setup
 * does not claim portable offer execution or complete-ledger import support.
 */
import assert from "node:assert/strict";
import {
  Account,
  Asset,
  Keypair,
  Operation,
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
  "Colibri liability payer and funder comparison; synthetic local ledger";
const actors = [201, 202, 203, 204, 205].map((seed) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(seed))
);
const keys = actors.map((actor) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: actor.xdrAccountId() }),
  )
);
const roles = [
  { name: "ordinary-shared", wrapped: false, payer: 0, funder: 0 },
  { name: "ordinary-distinct", wrapped: false, payer: 0, funder: 1 },
  { name: "wrapped-shared", wrapped: true, payer: 2, funder: 2 },
  { name: "wrapped-distinct", wrapped: true, payer: 2, funder: 1 },
];
const cases = (["buying", "selling"] as const).flatMap((liability) =>
  roles.flatMap((role) =>
    (["fee", "funding"] as const).flatMap((focus) =>
      [137, 1000].flatMap((bid) =>
        [-1n, 0n, 1n].map((delta) => {
          const reject = focus === "fee"
            ? delta < 0n
            : role.payer === role.funder && bid > 137;
          const success = !reject &&
            !(focus === "fee" && role.payer === role.funder && bid === 137) &&
            !(focus === "funding" && delta < 0n);
          return {
            ...role,
            liability,
            focus,
            bid,
            delta,
            reject,
            success,
            destination: 3,
            amount: 14n,
            name: `${liability}-${role.name}-${focus}-bid${bid}-delta${delta}`,
          };
        })
      )
    )
  )
);
assert.equal(cases.length, 96);
assert.equal(new Set(cases.map((row) => row.name)).size, 96);
const encode = (entries: readonly (xdr.LedgerEntry | null)[]) =>
  entries.map((entry) => entry?.toXDR("base64") ?? null);
const results: { name: string; status: string; error?: string }[] = [];
const baselines: Partial<Record<"buying" | "selling", CoreStateSnapshot>> = {};
const auxiliaryKeys: Partial<Record<"buying" | "selling", xdr.LedgerKey[]>> =
  {};
const asset = new Asset("LIA", actors[4].publicKey());

function amount(stroops: bigint): string {
  assert(stroops >= 0n);
  return `${stroops / 10_000_000n}.${
    String(stroops % 10_000_000n).padStart(7, "0")
  }`;
}

async function nativeOperation(
  core: CoreEnv,
  actor: Keypair,
  operations: xdr.Operation[],
) {
  const tx = core.build(actor, operations);
  const sent = await core.submit(tx);
  assert.equal(sent.status, "PENDING");
  await core.close(BigInt(core.latest().closeTime) + 1n);
  assert.equal(core.transaction(sent.hash).status, "SUCCESS");
}

const { describe, it, beforeAll, afterAll } = recordColibriTests(
  import.meta.url,
);

function transaction(test: typeof cases[number], sequence: bigint) {
  const built = new TransactionBuilder(
    new Account(actors[0].publicKey(), String(sequence)),
    { fee: String(test.bid), networkPassphrase: network },
  ).addOperation(Operation.createAccount({
    source: actors[test.funder].publicKey(),
    destination: actors[test.destination].publicKey(),
    startingBalance: "0.0000014",
  })).setTimeout(0).build();
  const inner = built;
  inner.sign(
    ...(test.funder === 0 ? [actors[0]] : [actors[0], actors[test.funder]]),
  );
  if (!test.wrapped) return inner;
  const outer = TransactionBuilder.buildFeeBumpTransaction(
    actors[test.payer],
    String(test.bid),
    inner,
    network,
  );
  outer.sign(actors[test.payer]);
  return outer;
}

describe(`Actual Core${profile.protocol} liability payer and funding roles`, () => {
  beforeAll(async () => {
    for (const kind of ["buying", "selling"] as const) {
      const core = await CoreEnv.create({
        ...config.options,
        networkPassphrase: network,
        testingHighLimits: false,
        emitClassicEvents: true,
      });
      try {
        await core.upgrade({ baseFee: 137, baseReserve: 7 });
        await core.close(BigInt(core.latest().closeTime) + 1n);
        for (const index of [0, 1, 2, 4]) {
          await core.createAccount(actors[index], "100");
        }
        const aux: xdr.LedgerKey[] = [];
        for (const actor of actors.slice(0, 3)) {
          await nativeOperation(core, actor, [
            Operation.changeTrust({ asset, limit: "1000" }),
          ]);
          await nativeOperation(core, actors[4], [Operation.payment({
            destination: actor.publicKey(),
            asset,
            amount: "0.0001000",
          })]);
          await nativeOperation(core, actor, [Operation.manageSellOffer({
            selling: kind === "selling" ? Asset.native() : asset,
            buying: kind === "buying" ? Asset.native() : asset,
            amount: "0.0000500",
            price: "1",
          })]);
          const record = xdr.LedgerCloseMeta.fromXDR(
            (await core.captureState()).recordsXdr.at(-1)!,
            "base64",
          );
          const meta = record.value.txProcessing[0].txApplyProcessing;
          assert(meta.type === "v4");
          const created = meta.value.operations.flatMap((operation) =>
            operation.changes
          ).find((change) =>
            change.type === "ledgerEntryCreated" &&
            change.value.data.type === "offer"
          );
          assert(
            created?.type === "ledgerEntryCreated" &&
              created.value.data.type === "offer",
          );
          aux.push(
            xdr.LedgerKey.offer(
              new xdr.LedgerKeyOffer({
                sellerId: actor.xdrAccountId(),
                offerId: created.value.data.value.offerId,
              }),
            ),
            xdr.LedgerKey.trustline(
              new xdr.LedgerKeyTrustLine({
                accountId: actor.xdrAccountId(),
                asset: asset.toTrustLineXDRObject(),
              }),
            ),
          );
        }
        const entries = (await core.readLedgerEntries(keys)).entries;
        for (const entry of entries.slice(0, 3)) {
          assert(entry?.data.type === "account");
          assert.equal(entry.data.value.numSubEntries, 2);
          const ext = entry.data.value.ext;
          assert(ext.type === "v1");
          assert.equal(ext.value.liabilities[kind], 500n);
          assert.equal(
            ext.value.liabilities[kind === "buying" ? "selling" : "buying"],
            0n,
          );
        }
        assert.equal(aux.length, 6);
        auxiliaryKeys[kind] = aux;
        baselines[kind] = await core.captureState();
      } finally {
        await core.dispose();
      }
    }
    await Deno.writeTextFile(
      config.outputPath + ".baselines.json",
      JSON.stringify(baselines),
    );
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
          actualOffersAndPayments: true,
          portableScope:
            "Captured native accounts for CreateAccount; not offer execution or full-ledger import",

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
      const baseline = baselines[test.liability];
      const auxKeys = auxiliaryKeys[test.liability];
      assert(baseline && auxKeys);
      const original = JSON.stringify(baseline);
      let core: CoreEnv | undefined;
      let env: Env | undefined;
      try {
        core = await CoreEnv.fromState(baseline, config.options);
        const initialAccounts = (await core.readLedgerEntries(keys)).entries;
        const prepared =
          initialAccounts[test.focus === "fee" ? test.payer : test.funder];
        assert(prepared?.data.type === "account");
        assert.equal(prepared.data.value.numSubEntries, 2);
        const ext = prepared.data.value.ext;
        assert(ext.type === "v1");
        assert.equal(ext.value.liabilities[test.liability], 500n);
        const nativeAuxBefore = (await core.readLedgerEntries(auxKeys)).entries;
        assert(nativeAuxBefore.every((entry) => entry !== null));
        // Select fixture inputs only; Core decides admission and application outcomes.
        const charged = test.wrapped ? 274n : 137n;
        const fullBid = BigInt(test.bid) * (test.wrapped ? 2n : 1n);
        const retained = 28n + ext.value.liabilities.selling;
        const targetBalance = retained + (test.focus === "fee"
          ? fullBid
          : 14n + (test.payer === test.funder ? charged : 0n)) +
          test.delta;
        const withdrawal = prepared.data.value.balance - targetBalance - 137n;
        await nativeOperation(
          core,
          actors[test.focus === "fee" ? test.payer : test.funder],
          [Operation.payment({
            destination: actors[4].publicKey(),
            asset: Asset.native(),
            amount: amount(withdrawal),
          })],
        );
        const initial = core.latest();
        const header = xdr.LedgerHeader.fromXDR(initial.headerXdr, "base64");
        assert.equal(header.baseFee, 137);
        assert.equal(header.baseReserve, 7);
        const before = (await core.readLedgerEntries(keys)).entries;
        assert(before[0]?.data.type === "account");
        assert.equal(before[3], null);
        const target = before[test.focus === "fee" ? test.payer : test.funder];
        assert(target?.data.type === "account");
        assert.equal(target.data.value.balance, targetBalance);
        assert.deepEqual(
          encode((await core.readLedgerEntries(auxKeys)).entries),
          encode(nativeAuxBefore),
        );
        const tx = transaction(test, before[0].data.value.seqNum);
        assert.equal(BigInt(tx.fee), fullBid);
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
            keysXdr: keys.map((key) =>
              key.toXDR("base64")
            ),
            before: encode(before),
            after: encode(after),
            submitted,
            actualNativeOfferStateBefore: encode(nativeAuxBefore),
            actualNativeOfferStateAfter: encode(
              (await core.readLedgerEntries(auxKeys)).entries,
            ),
            targetBalance: String(targetBalance),
            fullFeeBid: String(fullBid),
            closedMetadataXdr: record?.toXDR("base64") ?? null,
          }) + "\n",
          { append: true },
        );
        assert.equal(submitted.status, test.reject ? "ERROR" : "PENDING");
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
        const success = test.success;
        if (test.reject) assert.equal(outer.type, "txInsufficientBalance");
        else {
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
              "createAccountUnderfunded",
            );
          }
        }
        if (test.reject) {
          assert.equal(record, undefined);
          assert.deepEqual(encode(after), encode(before));
        } else {
          assert(record);
          assert.equal(record.value.txProcessing.length, 1);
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
                (index === test.payer ? fee : 0n) -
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
        assert.equal(after[4]?.toXDR("base64"), before[4]?.toXDR("base64"));
        assert.deepEqual(
          encode((await core.readLedgerEntries(auxKeys)).entries),
          encode(nativeAuxBefore),
        );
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
        if (test.reject) {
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
