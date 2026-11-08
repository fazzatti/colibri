/** SDK quote-to-submission replay against original included Core witnesses. */
import { assert, assertEquals } from "@std/assert";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Keypair, rpc, Transaction, xdr } from "stellar-sdk";
import { Env } from "@/env/env.ts";
import { b64, hex, sha } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import { RpcModel } from "@/env/rpc/index.ts";

interface Witness {
  protocol: number;
  name: string;
  originalUnsignedXdr: string;
  quotedUnsignedXdr: string;
  quotedTransactionDataXdr: string;
  quotedMinResourceFee: string;
  submittedMutation: null | "cpu-zero" | "write-zero";
  envelopeXdr: string;
  envelopeSha256: string;
  sourceBefore: string;
  sourceAfter: string;
  closedHeaderXdr: string;
  coreStatus: "SUCCESS" | "FAILED";
  resultXdr: string;
  codeAfter: string | null;
  ttlAfter: string | null;
}
const packed = await Deno.readFile(
  new URL(import.meta.resolve(
    "colibri-internal/env-engine/fixtures/mainnet-resource-sdk-application-core-reference.json.gz",
  )),
);
assertEquals(
  hex(sha(packed)),
  "63aef6287ef7a824b1a653b88ffc37288a8f0d89c21c1ee1affd4c1ebc333559",
);
const corpus = JSON.parse(
  await new Response(
    new Blob([packed]).stream().pipeThrough(new DecompressionStream("gzip")),
  ).text(),
) as {
  schema: number;
  coreRevision: string;
  coreSha256: string;
  testingHighLimits: boolean;
  mainnetSourceLedger: number;
  applicationClaimed: boolean;
  networkPassphrase: string;
  contexts: Record<
    string,
    { protocol: number; headerXdr: string; configuration: string[] }
  >;
  cases: Witness[];
};
assertEquals(corpus.schema, 1);
assertEquals(corpus.coreRevision, "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7");
assertEquals(
  corpus.coreSha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
assertEquals(corpus.testingHighLimits, false);
assertEquals(corpus.mainnetSourceLedger, 65073731);
assertEquals(corpus.applicationClaimed, true);
assertEquals(corpus.cases.length, 6);
assertEquals(
  new Set(corpus.cases.map((row) => row.protocol + ":" + row.name)).size,
  6,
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

const { describe, it } = recordColibriTests(import.meta.url);
for (const profile of profiles) {
  const selected = corpus.cases.filter((row) =>
    row.protocol === profile.protocol
  );
  assertEquals(selected.map((row) => row.submittedMutation), [
    null,
    "cpu-zero",
    "write-zero",
  ]);
  describe(
    "SDK resource quote and Core application P" + profile.protocol,
    () => {
      for (const row of selected) {
        it(row.name, async () => {
          const context = corpus.contexts[String(profile.protocol)];
          assertEquals(context.protocol, profile.protocol);
          const opening = xdr.LedgerHeader.fromXDR(context.headerXdr, "base64");
          const env = await Env.create({
            profile,
            networkPassphrase: corpus.networkPassphrase,
          });
          let model: RpcModel | undefined;
          try {
            await env.testing.ledger.set({
              sequence: opening.ledgerSeq,
              timestamp: opening.scpValue.closeTime,
            });
            await env.testing.network.configure({
              base_fee: BigInt(opening.baseFee),
              base_reserve: BigInt(opening.baseReserve),
            });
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
                ledger: opening.ledgerSeq,
              },
            });
            await env.accounts.import(
              xdr.LedgerEntry.fromXDR(row.sourceBefore, "base64"),
            );
            model = new RpcModel(env);
            const unsigned = new Transaction(
              row.originalUnsignedXdr,
              corpus.networkPassphrase,
            );
            const before = await env.snapshots.capture();
            const simulation = await model.server.simulateTransaction(unsigned);
            assert(rpc.Api.isSimulationSuccess(simulation));
            assertEquals((await env.snapshots.capture()).bytes, before.bytes);
            assertEquals(simulation.minResourceFee, row.quotedMinResourceFee);
            assertEquals(
              simulation.transactionData.build().toXDR("base64"),
              row.quotedTransactionDataXdr,
            );
            const assembled = rpc.assembleTransaction(unsigned, simulation)
              .build();
            assertEquals(assembled.toXDR(), row.quotedUnsignedXdr);
            const signed = new Transaction(
              row.envelopeXdr,
              corpus.networkPassphrase,
            );
            const signer = Keypair.fromPublicKey(signed.source);
            assertEquals(signed.source, unsigned.source);
            assertEquals(signed.signatures.length, 1);
            assert(
              signer.verify(signed.hash(), signed.signatures[0].signature),
            );
            assertEquals(
              hex(sha(signed.toEnvelope().toXDR())),
              row.envelopeSha256,
            );

            // Verify that the preserved negative input changes only its named
            // resource declaration and adds the original valid signature.
            const expected = assembled.toEnvelope().toXdrObject();
            const actual = signed.toEnvelope().toXdrObject();
            assert(
              expected.type === 2 && expected.v1.tx.ext.v === 1 &&
                actual.type === 2,
            );
            if (row.submittedMutation === "cpu-zero") {
              expected.v1.tx.ext.sorobanData.resources.instructions = 0;
            }
            if (row.submittedMutation === "write-zero") {
              expected.v1.tx.ext.sorobanData.resources.writeBytes = 0;
            }
            expected.v1.signatures = actual.v1.signatures;
            assertEquals(
              xdr.TransactionEnvelope.fromXdrObject(expected).toXDR("base64"),
              row.envelopeXdr,
            );
            const sent = await model.server.sendTransaction(signed);
            assertEquals(sent.status, "PENDING");
            const closed = xdr.LedgerHeader.fromXDR(
              row.closedHeaderXdr,
              "base64",
            );
            const receipt = await model.close({
              timestamp: closed.scpValue.closeTime,
            });
            assertEquals(receipt.ledger, closed.ledgerSeq);
            assertEquals(receipt.included, [sent.hash]);
            const result = await model.server.getTransaction(sent.hash);
            assert(result.status === "SUCCESS" || result.status === "FAILED");
            assertEquals(result.status, row.coreStatus);
            assertEquals(
              result.status,
              row.submittedMutation === null ? "SUCCESS" : "FAILED",
            );
            assertEquals(result.resultXdr.toXDR("base64"), row.resultXdr);
            assertEquals(
              (await env.accounts.get(signed.source))?.toXDR("base64"),
              row.sourceAfter,
            );
            const wire = signed.toEnvelope();
            assert(wire.type === "envelopeTypeTx");
            const operation = wire.value.tx.operations[0].body;
            assert(operation.type === "invokeHostFunction");
            const host = operation.value.hostFunction;
            assert(host.type === "hostFunctionTypeUploadContractWasm");
            const code = xdr.LedgerKey.contractCode(
              new xdr.LedgerKeyContractCode({ hash: sha(host.value) }),
            );
            const view = (await env.storage.inspect([code]))[0];
            assertEquals(
              view.state,
              row.coreStatus === "SUCCESS" ? "live" : "missing",
            );
            if (view.state === "live") {
              assertEquals(view.entry.toXDR("base64"), row.codeAfter);
              assertEquals(view.ttlEntry?.toXDR("base64"), row.ttlAfter);
            } else {
              assertEquals(row.codeAfter, null);
              assertEquals(row.ttlAfter, null);
            }
            assertEquals(signed.toXDR(), row.envelopeXdr);
            assertEquals(env.inspect().config.envelope_auth, "enforce");
            assertEquals(env.inspect().config.contract_auth, "enforce");
          } finally {
            if (model) await model.dispose();
            else await env.dispose();
          }
        });
      }
    },
  );
}
