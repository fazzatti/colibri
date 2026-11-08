/** Public CreateAccount admission against original native governance witnesses. */
import assert from "node:assert/strict";
import { TransactionBuilder, xdr } from "stellar-sdk";
import { createEngineProfile, Env } from "@colibri/test-tooling/env";
import { b64, hex, sha } from "colibri-env-internal/engine/codec.ts";
import { coreBytes } from "colibri-internal/tests/env/core-comparison.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

interface Witness {
  protocol: number;
  name: string;
  kind: string;
  networkIdHex: string;
  envelopeHex: string;
  beforeTransaction: { keyHex: string; entryHex: string | null }[];
  configuration: { entryHex: string; settingHex: string }[];
  admission: { ledger: number; headerHex: string };
  status: string;
  resultHex: string | null;
}
const configPath = Deno.args[0];
assert(
  configPath,
  "explicit pinned engine profile and original corpus required",
);
const config = JSON.parse(await Deno.readTextFile(configPath)) as {
  protocol: number;
  profileManifest: string;
  profileWasm: string;
  corpusPath: string;
  corpusSha256: string;
  outputPath: string;
};
const profile = createEngineProfile(
  JSON.parse(await Deno.readTextFile(config.profileManifest)),
  async () => b64(await Deno.readFile(config.profileWasm)),
);
assert.equal(profile.protocol, config.protocol);
assert(profile.protocol === 28 || profile.protocol === 29);
const encoded = await Deno.readFile(config.corpusPath);
assert.equal(hex(sha(encoded)), config.corpusSha256);
const corpus = JSON.parse(new TextDecoder().decode(encoded)) as {
  schema: number;
  coreRevision: string;
  coreSha256: string;
  testingHighLimits: boolean;
  casesPerProtocol: number;
  cases: Witness[];
};
assert.equal(corpus.schema, 1);
assert.equal(corpus.coreRevision, "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7");
assert.equal(
  corpus.coreSha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
assert.equal(corpus.testingHighLimits, false);
assert.equal(corpus.casesPerProtocol, 73);
assert.equal(corpus.cases.length, 146);
const names = [
  "create-control",
  "create-source",
  "create-operation-source",
  "create-destination",
];
const cases = corpus.cases.filter((row) =>
  row.protocol === profile.protocol && row.kind === "create"
);
assert.deepEqual(cases.map((row) => row.name), names);
const network = "Colibri CAP77 actual Core; isolated synthetic ledger only";
const results: { name: string; status: string; error?: string }[] = [];
const { describe, it, afterAll } = recordColibriTests(import.meta.url);

describe(`Core${profile.protocol} original CreateAccount frozen-key admission`, () => {
  afterAll(async () => {
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          protocol: profile.protocol,
          status: results.length === 4 && results.every((r) =>
              r.status === "PASS"
            )
            ? "PASS"
            : "INCOMPLETE",
          originalCoreWitnessesCompared: results.length,
          scope:
            "Admission only; no application result or new native run claimed",
          results,
          fullTaskAccepted: false,
        },
        null,
        2,
      ) + "\n",
    );
  });
  for (const row of cases) {
    it(row.name, async () => {
      const result: typeof results[number] = {
        name: row.name,
        status: "INCOMPLETE",
      };
      results.push(result);
      const env = await Env.create({
        profile,
        networkPassphrase: network,
        seed: "original-frozen-create-account",
        rpc: { autoClose: false },
      });
      try {
        assert.equal(env.auth.envelope, "enforce");
        assert.equal(
          row.networkIdHex,
          hex(sha(new TextEncoder().encode(network))),
        );
        const header = xdr.LedgerHeader.fromXDR(
          coreBytes(row.admission.headerHex),
        );
        assert.equal(header.ledgerVersion, profile.protocol);
        assert.equal(header.ledgerSeq, row.admission.ledger);
        await env.testing.ledger.set({
          sequence: header.ledgerSeq,
          timestamp: BigInt(String(header.scpValue.closeTime)),
        });
        assert.equal(row.configuration.length, 19);
        const settings = row.configuration.map((r) =>
          xdr.ConfigSettingEntry.fromXDR(coreBytes(r.settingHex))
        );
        const entries = row.configuration.map((r) =>
          xdr.LedgerEntry.fromXDR(coreBytes(r.entryHex))
        );
        await env.testing.network.loadConfiguration({
          configSettingEntries: settings,
          ledgerEntries: entries,
          provenance: {
            label: "Original Core governance admission witness",
            ledger: header.ledgerSeq,
          },
        });
        await env.testing.network.configure({
          base_fee: BigInt(header.baseFee),
          base_reserve: BigInt(header.baseReserve),
        });
        const retained = await env.testing.network.getConfiguration();
        const sort = (values: readonly xdr.ConfigSettingEntry[]) =>
          values.map((entry) => entry.toXDR("base64")).sort();
        assert.deepEqual(sort(retained.configSettingEntries), sort(settings));
        for (const entry of row.beforeTransaction) {
          if (entry.entryHex !== null) {
            const native = xdr.LedgerEntry.fromXDR(coreBytes(entry.entryHex));
            assert(native.data.type === "account");
            const imported = await env.accounts.import(native);
            assert.throws(() => imported.account.signer());
          }
        }
        const original = xdr.TransactionEnvelope.fromXDR(
          coreBytes(row.envelopeHex),
        );
        assert(original.type === "envelopeTypeTx");
        assert.equal(original.value.tx.operations.length, 1);
        assert.equal(
          original.value.tx.operations[0].body.type,
          "createAccount",
        );
        const keys = row.beforeTransaction.map((entry) =>
          xdr.LedgerKey.fromXDR(coreBytes(entry.keyHex))
        );
        const server = env.rpc.server;
        const before = await env.snapshots.capture();
        const ledgerBefore = env.ledger.info();
        const sent = await server.sendTransaction(
          TransactionBuilder.fromXDR(original, network),
        );
        assert.equal(sent.status, row.status);
        if (row.status === "ERROR") {
          assert(row.resultHex !== null && sent.errorResult);
          assert.deepEqual(sent.errorResult.toXDR(), coreBytes(row.resultHex));
          assert.equal(sent.errorResult.result.type, "txFrozenKeyAccessed");
          assert.deepEqual(await env.snapshots.capture(), before);
        } else {
          assert.equal(row.status, "PENDING");
          assert.equal(row.resultHex, null);
          const pending = await env.snapshots.capture();
          await env.snapshots.restore(pending);
          assert.deepEqual(await env.snapshots.capture(), pending);
          assert.equal(
            (await env.rpc.server.getTransaction(sent.hash)).status,
            "NOT_FOUND",
          );
        }
        assert.deepEqual(env.ledger.info(), ledgerBefore);
        const state = await env.storage.inspect(keys);
        assert.deepEqual(
          state.map((entry) =>
            entry.state === "missing" ? null : entry.entry.toXDR("hex")
          ),
          row.beforeTransaction.map((entry) => entry.entryHex),
        );
        result.status = "PASS";
      } catch (error) {
        result.status = "FAIL";
        result.error = error instanceof Error ? error.stack : String(error);
        throw error;
      } finally {
        await env.dispose();
      }
    });
  }
});
