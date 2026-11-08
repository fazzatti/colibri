/** Actual frozen-key governance, strict CreateAccount admission and application. */
import assert from "node:assert/strict";
import { hash, Operation, TransactionBuilder, xdr } from "stellar-sdk";
import { createEngineProfile, Env } from "@colibri/test-tooling/env";
import type { CoreEnvOptions } from "@colibri/test-tooling/env/core";
import { b64, unb64 } from "colibri-env-internal/engine/codec.ts";
import {
  coreChangeGroups,
  coreMetadata,
} from "colibri-internal/tests/env/core-comparison.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  accountKey,
  admin,
  configuration,
  contents,
  createFixture,
  destination,
  operationSource,
  payer,
  signature,
  source,
} from "colibri-internal/env-engine/scripts/core-freeze-fixture.ts";

type FrozenRole = "source" | "operation" | "destination" | "payer";
interface Case {
  name: string;
  wrapped: boolean;
  freeze: FrozenRole[];
  allow: "none" | "contents" | "inner" | "signed-envelope";
  missingInner?: boolean;
  expected: "PENDING" | "ERROR";
}
const all: FrozenRole[] = ["source", "operation", "destination", "payer"];
const cases: Case[] = [
  {
    name: "ordinary-control",
    wrapped: false,
    freeze: [],
    allow: "none",
    expected: "PENDING",
  },
  {
    name: "ordinary-source",
    wrapped: false,
    freeze: ["source"],
    allow: "none",
    expected: "ERROR",
  },
  {
    name: "ordinary-operation-source",
    wrapped: false,
    freeze: ["operation"],
    allow: "none",
    expected: "ERROR",
  },
  {
    name: "ordinary-destination",
    wrapped: false,
    freeze: ["destination"],
    allow: "none",
    expected: "ERROR",
  },
  {
    name: "ordinary-unrelated-account",
    wrapped: false,
    freeze: ["payer"],
    allow: "none",
    expected: "PENDING",
  },
  {
    name: "ordinary-protocol-contents-exception",
    wrapped: false,
    freeze: all,
    allow: "contents",
    expected: "PENDING",
  },
  {
    name: "ordinary-exception-missing-proof",
    wrapped: false,
    freeze: all,
    allow: "contents",
    missingInner: true,
    expected: "ERROR",
  },
  {
    name: "ordinary-wrong-signed-envelope-hash",
    wrapped: false,
    freeze: all,
    allow: "signed-envelope",
    expected: "ERROR",
  },
  {
    name: "wrapped-control",
    wrapped: true,
    freeze: [],
    allow: "none",
    expected: "PENDING",
  },
  {
    name: "wrapped-payer",
    wrapped: true,
    freeze: ["payer"],
    allow: "none",
    expected: "ERROR",
  },
  {
    name: "wrapped-inner-source",
    wrapped: true,
    freeze: ["source"],
    allow: "none",
    expected: "ERROR",
  },
  {
    name: "wrapped-operation-source",
    wrapped: true,
    freeze: ["operation"],
    allow: "none",
    expected: "ERROR",
  },
  {
    name: "wrapped-destination",
    wrapped: true,
    freeze: ["destination"],
    allow: "none",
    expected: "ERROR",
  },
  {
    name: "wrapped-parent-contents-exception",
    wrapped: true,
    freeze: all,
    allow: "contents",
    expected: "PENDING",
  },
  {
    name: "wrapped-inner-hash-is-insufficient",
    wrapped: true,
    freeze: all,
    allow: "inner",
    expected: "ERROR",
  },
  {
    name: "wrapped-exception-missing-inner-proof",
    wrapped: true,
    freeze: all,
    allow: "contents",
    missingInner: true,
    expected: "ERROR",
  },
];
assert.equal(cases.length, 16);
assert.equal(new Set(cases.map((row) => row.name)).size, 16);
const configPath = Deno.args[0];
assert(
  configPath,
  "explicit synthetic native runtime and pinned profile required",
);
const config = JSON.parse(await Deno.readTextFile(configPath)) as {
  synthetic: boolean;
  options: CoreEnvOptions;
  profileManifest: string;
  profileWasm: string;
  outputPath: string;
};
assert.equal(config.synthetic, true);
const binary = config.options.binary;
assert(binary, "explicit Core binary required");
assert(config.options.manifest, "explicit Core manifest required");
assert(config.options.parentDirectory, "owned native parent required");
const profile = createEngineProfile(
  JSON.parse(await Deno.readTextFile(config.profileManifest)),
  async () => b64(await Deno.readFile(config.profileWasm)),
);
assert.equal(profile.protocol, config.options.protocolVersion);
assert(profile.protocol === 28 || profile.protocol === 29);
const identities = { source, operation: operationSource, destination, payer };
const keys = [source, payer, operationSource, destination, admin].map(
  accountKey,
);
const results: { name: string; status: string; error?: string }[] = [];
const encode = (entries: readonly (xdr.LedgerEntry | null)[]) =>
  entries.map((entry) => entry?.toXDR("base64") ?? null);
const { describe, it, afterAll } = recordColibriTests(import.meta.url);

describe(`Actual Core${profile.protocol} frozen-key CreateAccount containers and application`, () => {
  afterAll(async () => {
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          protocol: profile.protocol,
          status: results.length === 16 && results.every((r) =>
              r.status === "PASS"
            )
            ? "PASS"
            : "INCOMPLETE",
          results,
          canonicalGovernanceAndSignatureEnforcement: true,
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
      let fixture: Awaited<ReturnType<typeof createFixture>> | undefined;
      let env: Env | undefined;
      try {
        fixture = await createFixture(
          binary,
          config.options.manifest,
          profile.protocol,
          {
            parentDirectory: config.options.parentDirectory,
            emitClassicEvents: true,
          },
        );
        const core = fixture.core;
        const built = core.build(source, [Operation.createAccount({
          source: operationSource.publicKey(),
          destination: destination.publicKey(),
          startingBalance: "2",
        })]);
        const value = built.toEnvelope();
        assert(value.type === "envelopeTypeTx");
        const innerHash = contents(
          core,
          xdr.TransactionSignaturePayloadTaggedTransaction.envelopeTypeTx(
            value.value.tx,
          ),
        );
        const inner = new xdr.TransactionV1Envelope({
          tx: value.value.tx,
          signatures: test.missingInner ? [] : [
            ...value.value.signatures,
            signature(operationSource, innerHash),
          ],
        });
        let envelope: xdr.TransactionEnvelope = xdr.TransactionEnvelope
          .envelopeTypeTx(inner);
        let contentsHash = innerHash;
        if (test.wrapped) {
          const parent = new xdr.FeeBumpTransaction({
            feeSource: xdr.MuxedAccount.keyTypeEd25519(payer.rawPublicKey()),
            fee: 200n,
            innerTx: xdr.FeeBumpTransactionInnerTx.envelopeTypeTx(inner),
            ext: xdr.FeeBumpTransactionExt.v0(),
          });
          contentsHash = contents(
            core,
            xdr.TransactionSignaturePayloadTaggedTransaction
              .envelopeTypeTxFeeBump(parent),
          );
          envelope = xdr.TransactionEnvelope.envelopeTypeTxFeeBump(
            new xdr.FeeBumpTransactionEnvelope({
              tx: parent,
              signatures: [signature(payer, contentsHash)],
            }),
          );
        }
        const allowed = test.allow === "none" ? [] : [
          test.allow === "contents"
            ? contentsHash
            : test.allow === "inner"
            ? innerHash
            : hash(envelope.toXDR()),
        ];
        await fixture.set(
          test.freeze.map((role) => accountKey(identities[role])),
          allowed,
        );
        const initial = core.latest();
        assert.equal(initial.protocolVersion, profile.protocol);
        const header = xdr.LedgerHeader.fromXDR(initial.headerXdr, "base64");
        assert.equal(header.baseFee, 100);
        assert.equal(header.baseReserve, 5_000_000);
        const before = (await core.readLedgerEntries(keys)).entries;
        const settings = await configuration(core);
        const submitted = await core.submit(envelope.toXDR("base64"));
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
            originalEnvelopeXdr: envelope.toXDR("base64"),
            initialHeaderXdr: initial.headerXdr,
            configurationXdr: settings.map((entry) => entry.toXDR("base64")),
            before: encode(before),
            after: encode(after),
            submitted,
            closedMetadataXdr: record?.toXDR("base64") ?? null,
          }) + "\n",
          { append: true },
        );
        assert.equal(submitted.status, test.expected);
        if (test.expected === "ERROR") {
          assert(submitted.error);
          const rejected =
            xdr.TransactionResult.fromXDR(submitted.error, "base64").result;
          if (
            test.wrapped &&
            (test.missingInner || !test.freeze.includes("payer"))
          ) {
            assert.equal(rejected.type, "txFeeBumpInnerFailed");
            assert(rejected.type === "txFeeBumpInnerFailed");
            assert.equal(
              rejected.value.result.result.type,
              test.missingInner ? "txBadAuth" : "txFrozenKeyAccessed",
            );
          } else {assert.equal(
              rejected.type,
              test.missingInner ? "txBadAuth" : "txFrozenKeyAccessed",
            );}
          assert.equal(record, undefined);
          assert.deepEqual(encode(after), encode(before));
        } else {
          assert(record);
          assert.equal(record.value.txProcessing.length, 1);
          assert.equal(core.transaction(submitted.hash).status, "SUCCESS");
          assert.equal(
            record.value.txProcessing[0].result.result.feeCharged,
            test.wrapped ? 200n : 100n,
          );
        }
        env = await Env.create({
          profile,
          networkPassphrase: core.networkPassphrase,
          seed: "native-frozen-create",
          rpc: { autoClose: false },
        });
        assert.equal(env.auth.envelope, "enforce");
        await env.testing.ledger.set({
          sequence: initial.sequence,
          timestamp: BigInt(initial.closeTime),
        });
        await env.testing.network.loadConfiguration({
          configSettingEntries: settings.map((entry) => {
            assert(entry.data.type === "configSetting");
            return entry.data.value;
          }),
          ledgerEntries: settings,
          provenance: {
            label: "Actual local Core frozen-key governance",
            ledger: initial.sequence,
          },
        });
        await env.testing.network.configure({
          base_fee: BigInt(header.baseFee),
          base_reserve: BigInt(header.baseReserve),
        });
        for (const entry of before) {
          if (entry) {
            const imported = await env.accounts.import(entry);
            assert.throws(() => imported.account.signer());
          }
        }
        const server = env.rpc.server;
        const savedBefore = await env.snapshots.capture();
        const sent = await server.sendTransaction(
          TransactionBuilder.fromXDR(envelope, core.networkPassphrase),
        );
        assert.equal(sent.status, submitted.status);
        if (submitted.status === "ERROR") {
          assert(sent.errorResult && submitted.error);
          assert.deepEqual(
            sent.errorResult.toXDR(),
            xdr.TransactionResult.fromXDR(submitted.error, "base64").toXDR(),
          );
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
          const native = record.value.txProcessing[0];
          assert.deepEqual(actual.envelopeXdr.toXDR(), envelope.toXDR());
          assert.deepEqual(
            actual.resultXdr.toXDR(),
            native.result.result.toXDR(),
          );
          assert.deepEqual(
            coreMetadata(actual.resultMetaXdr),
            coreMetadata(native.txApplyProcessing),
          );
          const replay =
            (await env.rpc.snapshot()).ledgers[0].transactions[0].classicReplay;
          assert(replay);
          assert.deepEqual(
            coreChangeGroups(
              xdr.decodeArray(xdr.LedgerEntryChange, unb64(replay.feeChanges)),
            ),
            coreChangeGroups(native.feeProcessing),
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
        row.status = "PASS";
      } catch (error) {
        row.status = "FAIL";
        row.error = error instanceof Error ? error.stack : String(error);
        throw error;
      } finally {
        await env?.dispose();
        await fixture?.core.dispose();
        await Deno.writeTextFile(
          config.outputPath + ".receipts.jsonl",
          JSON.stringify(row) + "\n",
          { append: true },
        );
      }
    });
  }
});
