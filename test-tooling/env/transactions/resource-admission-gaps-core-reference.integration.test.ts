/** Exact Core admission witnesses; admitted restoration is not proof of applied restoration. */
import { assert, assertEquals } from "@std/assert";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Keypair, Transaction, xdr } from "stellar-sdk";
import { Env } from "@/env/env.ts";
import { b64, hex, sha } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";

interface Witness {
  protocol: 28 | 29;
  name: string;
  requirement: "T12" | "T23" | "T33";
  envelopeXdr: string;
  envelopeSha256: string;
  headerXdr: string;
  sourceBefore: string;
  status: "PENDING" | "ERROR";
  errorXdr: string | null;
  applicationClaimed: false;
}
const packed = await Deno.readFile(
  new URL(import.meta.resolve(
    "colibri-internal/env-engine/fixtures/mainnet-resource-admission-gaps-core-reference.json.gz",
  )),
);
assertEquals(
  hex(sha(packed)),
  "aaf95693708636ca428a2476a108011eccb631cff89ff82f64b92316d6ed33b3",
);
const bytes = new Uint8Array(
  await new Response(
    new Blob([new Uint8Array(packed)]).stream().pipeThrough(
      new DecompressionStream("gzip"),
    ),
  ).arrayBuffer(),
);
const corpus = JSON.parse(new TextDecoder().decode(bytes)) as {
  schema: number;
  coreRevision: string;
  coreSha256: string;
  mainnetSourceLedger: number;
  testingHighLimits: boolean;
  networkPassphrase: string;
  applicationClaimed: boolean;
  contexts: Record<string, { protocol: number; configuration: string[] }>;
  cases: Witness[];
};
assertEquals(corpus.schema, 1);
assertEquals(corpus.coreRevision, "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7");
assertEquals(
  corpus.coreSha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
assertEquals(corpus.mainnetSourceLedger, 65073731);
assertEquals(corpus.testingHighLimits, false);
assertEquals(corpus.applicationClaimed, false);
assertEquals(corpus.cases.length, 28);
assertEquals(
  new Set(corpus.cases.map((r) => `${r.protocol}:${r.name}`)).size,
  28,
);
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const profiles = root
  ? await Promise.all(([[28, "28-0-2"], [29, "29-0-1"]] as const).map(
    async ([protocol, version]) => {
      const stem = `${root}/artifacts-p${protocol}/host-${version}`;
      const manifest = JSON.parse(
        await Deno.readTextFile(stem + ".json"),
      ) as EngineManifest;
      assertEquals(manifest.protocol, protocol);
      const compressed = await Deno.readFile(stem + ".wasm.gz");
      return createEngineProfile(
        manifest,
        () => Promise.resolve(b64(compressed)),
      );
    },
  ))
  : [host28Engine, currentEngine];
const { describe, it, beforeAll, afterAll } = recordColibriTests(
  import.meta.url,
);
for (const profile of profiles) {
  describe(`Core restoration, key and inclusion-bid admissions P${profile.protocol}`, () => {
    let env: Env;
    beforeAll(async () => {
      env = await Env.create({
        profile,
        networkPassphrase: corpus.networkPassphrase,
      });
    });
    afterAll(async () => {
      await env?.dispose();
    });
    const selected = corpus.cases.filter((row) =>
      row.protocol === profile.protocol
    );
    assertEquals(selected.length, 14);
    assertEquals(selected.filter((row) => row.requirement === "T12").length, 6);
    assertEquals(selected.filter((row) => row.requirement === "T23").length, 4);
    assertEquals(selected.filter((row) => row.requirement === "T33").length, 4);
    for (const row of selected) {
      it(row.name, async () => {
        await env.reset();
        assertEquals(row.applicationClaimed, false);
        const header = xdr.LedgerHeader.fromXDR(row.headerXdr, "base64");
        assertEquals(header.ledgerVersion, profile.protocol);
        await env.testing.ledger.set({
          sequence: header.ledgerSeq,
          timestamp: header.scpValue.closeTime,
        });
        await env.testing.network.configure({
          base_fee: BigInt(header.baseFee),
          base_reserve: BigInt(header.baseReserve),
        });
        const context = corpus.contexts[String(profile.protocol)];
        assertEquals(context.protocol, profile.protocol);
        const entries = context.configuration.map((entry) =>
          xdr.LedgerEntry.fromXDR(entry, "base64")
        );
        assertEquals(entries.length, 19);
        await env.testing.network.loadConfiguration({
          configSettingEntries: entries.map((entry) => {
            assert(entry.data.type === "configSetting");
            return entry.data.value;
          }),
          ledgerEntries: entries,
          provenance: {
            label: "Actual Core Mainnet resources and current-state window",
            ledger: header.ledgerSeq,
          },
        });
        const source = xdr.LedgerEntry.fromXDR(row.sourceBefore, "base64");
        assert(source.data.type === "account");
        await env.accounts.import(source);
        assertEquals(env.inspect().config.envelope_auth, "enforce");
        assertEquals(env.inspect().config.contract_auth, "enforce");
        const envelope = xdr.TransactionEnvelope.fromXDR(
          row.envelopeXdr,
          "base64",
        );
        assertEquals(hex(sha(envelope.toXDR())), row.envelopeSha256);
        const transaction = new Transaction(
          row.envelopeXdr,
          corpus.networkPassphrase,
        );
        const signer = Keypair.fromPublicKey(transaction.source);
        assertEquals(transaction.signatures.length, 1);
        assert(
          signer.verify(
            transaction.hash(),
            transaction.signatures[0].signature,
          ),
        );
        const before = await env.snapshots.capture();
        const validation = await env.transactions.validate(
          envelope,
          "admission",
        );
        assertEquals(validation.accepted, row.status === "PENDING");
        if (row.status === "ERROR") {
          assert(!validation.accepted && row.errorXdr);
          const result = xdr.TransactionResult.fromXDR(row.errorXdr, "base64");
          assertEquals(validation.admissionFeeQuote, result.feeCharged);
          assertEquals(
            validation.transactionResult.result.toXDR(),
            result.result.toXDR(),
          );
          assertEquals(validation.transactionResult.feeCharged, 0n);
        } else assertEquals(row.errorXdr, null);
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
        assertEquals(envelope.toXDR("base64"), row.envelopeXdr);
      });
    }
  });
}
