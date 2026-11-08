/** Retained original ordinary malformed-shape Core admission witnesses through public Env. */
import { assert, assertEquals } from "@std/assert";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { coreBytes } from "colibri-internal/tests/env/core-comparison.ts";
import { xdr } from "stellar-sdk";
import { Env } from "@/env/env.ts";
import { b64, hex, sha } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";

interface Witness {
  protocol: number;
  name: string;
  networkIdHex: string;
  envelopeHex: string;
  status: "PENDING" | "ERROR" | "TRY_AGAIN_LATER";
  resultHex: string | null;
  beforeTransaction: { keyHex: string; entryHex: string }[];
  configuration: { settingHex: string; entryHex: string }[];
  admission: { ledger: number; validationLedger: number; headerHex: string };
}
const bytes = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/soroban-admission-core.json",
    ),
  ),
);
assertEquals(
  hex(sha(bytes)),
  "275a448f5321a03a5f72413755a97b6028aaadb426b46cab39063150bd85470a",
);
const corpus = JSON.parse(new TextDecoder().decode(bytes)) as {
  schema: number;
  coreRevision: string;
  coreSha256: string;
  testingHighLimits: boolean;
  casesPerProtocol: number;
  caseNames: string[];
  cases: Witness[];
};
assertEquals(corpus.schema, 1);
assertEquals(corpus.coreRevision, "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7");
assertEquals(
  corpus.coreSha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
assertEquals(corpus.testingHighLimits, false);
assertEquals(corpus.casesPerProtocol, 127);
assertEquals(corpus.cases.length, 254);
const network =
  "Colibri original ordinary Soroban admission; isolated synthetic ledger only";
// Exact original malformed containers; do not change actors, signatures or operations.
const names = [
  "invoke-memo",
  "invoke-source-muxed",
  "invoke-operation-muxed",
  "invoke-two-soroban-ops",
  "invoke-mixed-ops",
];
for (const name of names) assert(corpus.caseNames.includes(name));
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const profiles = root
  ? await Promise.all(
    ([[28, "28.0.2"], [29, "29.0.1"]] as const).map(
      async ([protocol, version]) => {
        const stem = `${root}/artifacts-p${protocol}/host-${
          version.replaceAll(".", "-")
        }`;
        const manifest = JSON.parse(
          await Deno.readTextFile(`${stem}.json`),
        ) as EngineManifest;
        assertEquals(manifest.protocol, protocol);
        const compressed = await Deno.readFile(`${stem}.wasm.gz`);
        return createEngineProfile(manifest, () =>
          Promise.resolve(b64(compressed)));
      },
    ),
  )
  : [host28Engine, currentEngine];
const { describe, it, beforeAll, afterAll } = recordColibriTests(
  import.meta.url,
);
for (const profile of profiles) {
  describe(`Original public ordinary Soroban shape rejections P${profile.protocol}`, () => {
    let env: Env;
    beforeAll(async () => {
      env = await Env.create({
        profile,
        networkPassphrase: network,
        enforceTimeout: false,
      });
    });
    afterAll(async () => {
      await env?.dispose();
    });
    const selected = corpus.cases.filter((row) =>
      row.protocol === profile.protocol && names.includes(row.name)
    );
    assertEquals(selected.map((row) => row.name), names);
    for (
      const row of selected
    ) {
      it(row.name, async () => {
        // Core captured each admission in a fresh world. In particular, missing
        // payer/source witnesses must not inherit an account from an earlier row.
        await env.reset();
        assertEquals(
          hex(sha(new TextEncoder().encode(network))),
          row.networkIdHex,
        );
        const header = xdr.LedgerHeader.fromXDR(
          coreBytes(row.admission.headerHex),
        );
        assertEquals(header.ledgerVersion, profile.protocol);
        assertEquals(header.ledgerSeq + 1, row.admission.validationLedger);
        await env.testing.ledger.set({
          sequence: header.ledgerSeq,
          timestamp: header.scpValue.closeTime,
        });
        await env.testing.network.configure({
          base_fee: BigInt(header.baseFee),
          base_reserve: BigInt(header.baseReserve),
        });
        const entries = row.configuration.map((value) =>
          xdr.LedgerEntry.fromXDR(coreBytes(value.entryHex))
        );
        assertEquals(entries.length, 13);
        await env.testing.network.loadConfiguration({
          configSettingEntries: entries.map((entry) => {
            assert(entry.data.type === "configSetting");
            return entry.data.value;
          }),
          ledgerEntries: entries,
          provenance: {
            label: "Retained original Core ordinary admission",
            ledger: header.ledgerSeq,
          },
        });
        for (const record of row.beforeTransaction) {
          const entry = xdr.LedgerEntry.fromXDR(coreBytes(record.entryHex));
          assert(entry.data.type === "account");
          const key = xdr.LedgerKey.account(
            new xdr.LedgerKeyAccount({ accountId: entry.data.value.accountId }),
          );
          assertEquals(hex(key.toXDR()), record.keyHex);
          await env.accounts.import(entry, { onExists: "replace" });
        }
        const envelope = xdr.TransactionEnvelope.fromXDR(
          coreBytes(row.envelopeHex),
        );
        assert(envelope.type === "envelopeTypeTx");
        const before = await env.snapshots.capture();
        const validation = await env.transactions.validate(
          envelope,
          "admission",
        );
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
        assertEquals(hex(envelope.toXDR()), row.envelopeHex);
        assertEquals(row.status, "ERROR");
        assertEquals(validation.accepted, false);
        assert(!validation.accepted);
        assert(row.resultHex);
        const core = xdr.TransactionResult.fromXDR(coreBytes(row.resultHex));
        assertEquals(validation.admissionFeeQuote, core.feeCharged);
        const expected = new xdr.TransactionResult({
          feeCharged: 0n,
          result: core.result,
          ext: core.ext,
        });
        assertEquals(validation.transactionResult.toXDR(), expected.toXDR());
        const rejected = await env.transactions.apply(envelope);
        assertEquals(rejected.phase, "rejected");
        assert(!rejected.success);
        assertEquals(rejected.transactionResult.toXDR(), expected.toXDR());
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
      });
    }
  });
}
