/** Actual selected-protocol counter execution against an explicit P28/P29 fixture adapter. */
import assert from "node:assert/strict";
import {
  Account,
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
import { b64 } from "colibri-env-internal/engine/codec.ts";
import { ledger } from "colibri-native-core-internal/metadata.ts";
import {
  coreChangeGroups,
  coreMetadata,
} from "colibri-internal/tests/env/core-comparison.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { NativeFixtureReference } from "colibri-tools/env-core/native-fixture-reference.ts";

const configPath = Deno.args[0];
assert(configPath, "an explicit synthetic reference configuration is required");
const config = JSON.parse(await Deno.readTextFile(configPath)) as {
  synthetic: boolean;
  options: CoreEnvOptions;
  profileManifest: string;
  profileWasm: string;
  outputPath: string;
  baselineOutputPath: string;
};
assert.equal(config.synthetic, true);
const manifest = JSON.parse(await Deno.readTextFile(config.profileManifest));
const profile = createEngineProfile(
  manifest,
  async () => b64(await Deno.readFile(config.profileWasm)),
);
assert(profile.protocol === 28 || profile.protocol === 29);
assert(config.options.manifest.protocols.includes(profile.protocol));
assert.equal(config.options.protocolVersion, profile.protocol);
const network =
  "Colibri Core counter reference; synthetic isolated ledger only";
const identity = (n: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n));
const source = identity(230),
  sponsor = identity(231),
  destination = identity(232);
const key = (who: Keypair) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: who.xdrAccountId() }),
  );
const keys = [key(source), key(sponsor), key(destination)];
const rows: Record<string, unknown>[] = [];
let baseline: CoreStateSnapshot;
const { describe, it, beforeAll, afterAll } = recordColibriTests(
  import.meta.url,
);

function changedSponsor(
  before: xdr.LedgerEntry,
  count: number,
  subentries: number,
  balance: bigint,
) {
  const object = before.toXdrObject();
  assert(object.data.type === 0);
  object.data.account.balance = balance;
  object.data.account.numSubEntries = subentries;
  object.data.account.ext = xdr.AccountEntryExt.fromXdrObject({
    v: 1,
    v1: {
      liabilities: { buying: 0n, selling: 0n },
      ext: {
        v: 2,
        v2: {
          numSponsored: 0,
          numSponsoring: count,
          signerSponsoringIDs: [],
          ext: { v: 0 },
        },
      },
    },
  }).toXdrObject();
  return xdr.LedgerEntry.fromXdrObject(object);
}

async function comparePublic(
  before: (xdr.LedgerEntry | null)[],
  after: (xdr.LedgerEntry | null)[],
  native: xdr.LedgerCloseMeta,
  transaction: ReturnType<TransactionBuilder["build"]>,
) {
  const original = ledger(
    xdr.LedgerCloseMeta.fromXDR(baseline.recordsXdr.at(-1)!, "base64"),
  );
  const closed = ledger(native);
  const header = native.value.ledgerHeader.header;
  const env = await Env.create({
    profile,
    networkPassphrase: network,
    rpc: { autoClose: false },
    seed: "counter-reference",
  });
  try {
    await env.testing.ledger.set({
      sequence: original.sequence,
      timestamp: BigInt(original.closeTime),
    });
    await env.testing.network.configure({
      base_reserve: BigInt(header.baseReserve),
      base_fee: BigInt(header.baseFee),
    });
    for (const entry of before) if (entry) await env.accounts.import(entry);
    const submitted = await env.rpc.server.sendTransaction(transaction);
    assert.equal(submitted.status, "PENDING");
    assert.deepEqual(
      (await env.rpc.close({ timestamp: BigInt(closed.closeTime) })).included,
      [submitted.hash],
    );
    const actual = await env.rpc.server.getTransaction(submitted.hash);
    assert(actual.status !== "NOT_FOUND");
    const processed = native.value.txProcessing[0];
    assert.deepEqual(
      actual.envelopeXdr.toXDR(),
      transaction.toEnvelope().toXDR(),
    );
    assert.deepEqual(actual.resultXdr.toXDR(), processed.result.result.toXDR());
    assert.deepEqual(
      coreMetadata(actual.resultMetaXdr),
      coreMetadata(processed.txApplyProcessing),
    );
    const savedRpc = await env.rpc.snapshot();
    const replay = savedRpc.ledgers[0].transactions[0].classicReplay;
    assert(replay);
    assert.deepEqual(
      coreChangeGroups(
        xdr.decodeArray(
          xdr.LedgerEntryChange,
          Uint8Array.from(atob(replay.feeChanges), (c) => c.charCodeAt(0)),
        ),
      ),
      coreChangeGroups(processed.feeProcessing),
    );
    const state = await env.storage.inspect(keys);
    assert.deepEqual(
      state.map((entry) =>
        entry.state === "missing" ? null : entry.entry.toXDR("base64")
      ),
      after.map((entry) => entry?.toXDR("base64") ?? null),
    );
    const saved = await env.snapshots.capture();
    await env.snapshots.restore(saved);
    assert.deepEqual(await env.snapshots.capture(), saved);
  } finally {
    await env.dispose();
  }
}

describe(`Actual Core${profile.protocol} sponsorship-counter CreateAccount parity`, () => {
  beforeAll(async () => {
    const core = await CoreEnv.create({
      ...config.options,
      protocolVersion: profile.protocol,
      networkPassphrase: network,
      testingHighLimits: false,
      emitClassicEvents: true,
    });
    try {
      const actualConfiguration = await Deno.readTextFile(
        `${core.directory}/core.cfg`,
      );
      assert.match(
        actualConfiguration,
        /^TESTING_SOROBAN_HIGH_LIMIT_OVERRIDE=false$/m,
      );
      assert.match(actualConfiguration, /^EMIT_CLASSIC_EVENTS=true$/m);
      await core.createAccount(source, "100");
      await core.createAccount(sponsor, "100");
      baseline = await core.captureState();
      // The validated checkpoint stores true only; disabled high limits are omitted.
      assert.equal(baseline.checkpoint.testingHighLimits, undefined);
      assert.equal(baseline.checkpoint.emitClassicEvents, true);
      await Deno.writeTextFile(
        config.baselineOutputPath,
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
          syntheticCounterPrestate: true,
          testingHighLimits: false,
          status: rows.length === 4 && rows.every((row) =>
              row.status === "PASS"
            )
            ? "PASS"
            : "INCOMPLETE",
          rows,
          qualificationScope:
            "Four counter cases on this selected protocol, not complete protocol or task acceptance",
          fullTaskAccepted: false,
        },
        null,
        2,
      ) + "\n",
    );
  });
  const cases = [
    {
      name: "raw counter overflow",
      count: 0xffffffff,
      subentries: 0,
      balance: 0x7fffffffffffffffn,
      error: "opTooManySponsoring",
    },
    {
      name: "combined counter overflow",
      count: 0xfffffffd,
      subentries: 1,
      balance: 0x7fffffffffffffffn,
      error: "opTooManySponsoring",
    },
    {
      name: "reserve failure precedes counter overflow",
      count: 0xffffffff,
      subentries: 0,
      balance: 0n,
      error: "createAccountLowReserve",
    },
    {
      name: "exact sponsoring capacity",
      count: 0xfffffffd,
      subentries: 0,
      balance: 0x7fffffffffffffffn,
      error: undefined,
    },
  ];
  for (const test of cases) {
    it(`preserves the original signed envelope and Core effects for ${test.name}`, async () => {
      const original = JSON.stringify(baseline);
      const reference = await NativeFixtureReference.create(
        baseline,
        config.options,
      );
      const row: Record<string, unknown> = {
        name: test.name,
        status: "INCOMPLETE",
      };
      rows.push(row);
      try {
        const initial = await reference.entries(keys);
        const nativeSponsor = initial[1];
        assert(nativeSponsor?.data.type === "account");
        const changed = changedSponsor(
          nativeSponsor,
          test.count,
          test.subentries,
          test.balance,
        );
        if (test.name === "raw counter overflow") {
          row.importGuards = await reference.verifyRejectedChanges(
            nativeSponsor,
            changed,
          );
        }
        row.fixture = await reference.replace(nativeSponsor, changed);
        const before = await reference.entries(keys);
        assert.equal(
          before[1]?.toXDR("base64"),
          changed.toXDR("base64"),
          "restart must expose the exact synthetic counter prestate",
        );
        assert(before[0]?.data.type === "account");
        const transaction = new TransactionBuilder(
          new Account(source.publicKey(), String(before[0].data.value.seqNum)),
          { fee: "100", networkPassphrase: network },
        )
          .addOperation(
            Operation.beginSponsoringFutureReserves({
              sponsoredId: destination.publicKey(),
              source: sponsor.publicKey(),
            }),
          )
          .addOperation(
            Operation.createAccount({
              destination: destination.publicKey(),
              startingBalance: "0",
            }),
          )
          .addOperation(
            Operation.endSponsoringFutureReserves({
              source: destination.publicKey(),
            }),
          ).setTimeout(0).build();
        transaction.sign(source, sponsor, destination);
        row.envelopeXdr = transaction.toXDR();
        row.before = before.map((entry) => entry?.toXDR("base64") ?? null);
        const applied = await reference.apply(transaction.toXDR());
        const after = await reference.entries(keys);
        const processed = applied.value.txProcessing[0];
        Object.assign(row, {
          metadataXdr: applied.toXDR("base64"),
          after: after.map((entry) => entry?.toXDR("base64") ?? null),
        });
        // Persist actual observations before comparing protocol outcomes or portable execution.
        await Deno.writeTextFile(
          config.outputPath + ".observations.json",
          JSON.stringify(rows, null, 2),
        );
        assert.deepEqual(
          [...processed.result.transactionHash.toXdrObject()],
          [...transaction.hash()],
        );
        assert.equal(processed.result.result.feeCharged, 300n);
        const result = processed.result.result.result;
        assert.equal(result.type, test.error ? "txFailed" : "txSuccess");
        if (test.error) {
          assert(result.type === "txFailed");
          const operation = result.value[1];
          if (test.error === "opTooManySponsoring") {
            assert.equal(operation.type, test.error);
          } else {
            assert(
              operation.type === "opInner" &&
                operation.value.type === "createAccount",
            );
            assert.equal(operation.value.value.type, test.error);
          }
          assert.equal(after[1]?.toXDR("base64"), before[1]?.toXDR("base64"));
          assert.equal(after[2], null);
        } else {
          assert(
            after[1]?.data.type === "account" &&
              after[2]?.data.type === "account",
          );
          const sponsorExtension = after[1].data.value.ext;
          assert(
            sponsorExtension.type === "v1" &&
              sponsorExtension.value.ext.type === "v2",
          );
          assert.equal(
            sponsorExtension.value.ext.value.numSponsoring,
            0xffffffff,
          );
          const destinationExtension = after[2].data.value.ext;
          assert(
            destinationExtension.type === "v1" &&
              destinationExtension.value.ext.type === "v2",
          );
          assert.equal(destinationExtension.value.ext.value.numSponsored, 2);
        }
        await comparePublic(before, after, applied, transaction);
        assert.equal(JSON.stringify(baseline), original);
        row.status = "PASS";
      } catch (error) {
        row.error = error instanceof Error ? error.stack : String(error);
        throw error;
      } finally {
        row.processDiagnostics = await reference.dispose();
      }
    });
  }
});
