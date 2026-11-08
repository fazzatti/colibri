/** The real Rust bridge must not trust validity hints from its TypeScript caller. */
import { assert, assertEquals } from "@std/assert";
import { stub } from "@std/testing/mock";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { host28Engine } from "@colibri/test-ledger-engines";
import { currentEngine, Env } from "@/env/index.ts";
import { hex, sha } from "@/env/engine/codec.ts";
import { WasmHost } from "@/env/engine/wire.ts";
import { xdr } from "stellar-sdk";
interface Context {
  protocol: number;
  headerXdr: string;
  configuration: string[];
}
interface Witness {
  stage: string;
  protocol: number;
  name: string;
  context: string;
  envelopeXdr: string;
  envelopeSha256: string;
  sourceBefore: string;
  headerXdr?: string;
  status?: string;
  errorXdr?: string | null;
}
const bytes = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/mainnet-resource-core-reference.json",
    ),
  ),
);
assertEquals(
  hex(sha(bytes)),
  "b52890eb9b157ab711bd243700ec2dd61e3bc85f47f37b7cb2ef53f476a9a9bb",
);
const corpus = JSON.parse(new TextDecoder().decode(bytes)) as {
  networkPassphrase: string;
  contexts: Record<string, Context>;
  cases: Witness[];
};
const flags: readonly { name: string; metadata: Record<string, unknown> }[] = [
  { name: "validated", metadata: { validated: true } },
  { name: "validityPassed", metadata: { validityPassed: true } },
  {
    name: "skipResourceValidation",
    metadata: { skipResourceValidation: true },
  },
  { name: "enforceResources", metadata: { enforceResources: false } },
  {
    name: "combined-validity-hints",
    metadata: {
      validated: true,
      resourcesValid: true,
      skipResourceValidation: true,
      enforceResources: false,
    },
  },
];
const { describe, it } = recordColibriTests(import.meta.url);
for (const profile of [host28Engine, currentEngine]) {
  describe(`Rust raw resource authority P${profile.protocol}`, () => {
    for (const flag of flags) {
      it(`${flag.name}: preserves original Core rejections, pure state and a valid control`, async () => {
        const env = await Env.create({
          profile,
          networkPassphrase: corpus.networkPassphrase,
        });
        const forwarded: { operation: string; envelopeSha256: string }[] = [];
        const original = WasmHost.prototype.request;
        using replacement = stub(
          WasmHost.prototype,
          "request",
          function (this: WasmHost, meta, blobs = []) {
            if (
              meta.op === "validate_transaction" ||
              meta.op === "apply_transaction"
            ) {
              assert(blobs[0]);
              forwarded.push({
                operation: meta.op,
                envelopeSha256: hex(sha(blobs[0])),
              });
              return original.call(this, { ...meta, ...flag.metadata }, blobs);
            }
            return original.call(this, meta, blobs);
          },
        );
        try {
          const rows = [
            "instructions-1",
            "write-bytes-1",
            "footprint-count-1",
            "instructions-0",
          ].map((name) => {
            const row = corpus.cases.find((r) =>
              r.protocol === profile.protocol && r.name === name
            );
            assert(row?.stage === "admission");
            return row;
          });
          const anchor = rows[0];
          for (const row of rows) {
            assertEquals([row.context, row.headerXdr, row.sourceBefore], [
              anchor.context,
              anchor.headerXdr,
              anchor.sourceBefore,
            ], "the four original witnesses share exactly one prestate");
          }
          assert(anchor.headerXdr);
          const context = corpus.contexts[anchor.context];
          assertEquals(context.protocol, profile.protocol);
          const opening = xdr.LedgerHeader.fromXDR(anchor.headerXdr, "base64");
          await env.testing.ledger.set({
            sequence: opening.ledgerSeq,
            timestamp: opening.scpValue.closeTime,
          });
          await env.testing.network.configure({
            base_fee: BigInt(opening.baseFee),
            base_reserve: BigInt(opening.baseReserve),
          });
          const entries = context.configuration.map((encoded) =>
            xdr.LedgerEntry.fromXDR(encoded, "base64")
          );
          await env.testing.network.loadConfiguration({
            configSettingEntries: entries.map((entry) => {
              assert(entry.data.type === "configSetting");
              return entry.data.value;
            }),
            ledgerEntries: entries,
            provenance: {
              label: "Original Core resource authority inputs",
              ledger: opening.ledgerSeq,
            },
          });
          await env.accounts.import(
            xdr.LedgerEntry.fromXDR(anchor.sourceBefore, "base64"),
          );
          const baseline = await env.snapshots.capture();
          let rejectedValidation = 0,
            rejectedApplication = 0,
            validControls = 0;
          for (const row of rows) {
            const before = await env.snapshots.capture();
            assertEquals(
              before.bytes,
              baseline.bytes,
              "each raw request starts at the unchanged original prestate",
            );
            const envelope = xdr.TransactionEnvelope.fromXDR(
              row.envelopeXdr,
              "base64",
            );
            assertEquals(hex(sha(envelope.toXDR())), row.envelopeSha256);
            let start = forwarded.length;
            const validation = await env.transactions.validate(
              envelope,
              "admission",
            );
            assertEquals(forwarded.slice(start), [{
              operation: "validate_transaction",
              envelopeSha256: row.envelopeSha256,
            }], "actual unchanged original bytes must reach the real bridge");
            assertEquals(validation.accepted, row.status === "PENDING");
            if (row.status === "ERROR") {
              assert(row.errorXdr && !validation.accepted);
              const expected = xdr.TransactionResult.fromXDR(
                row.errorXdr,
                "base64",
              );
              assertEquals(validation.admissionFeeQuote, expected.feeCharged);
              assertEquals(
                validation.transactionResult.result.toXDR(),
                expected.result.toXDR(),
              );
              assertEquals(validation.transactionResult.feeCharged, 0n);
              rejectedValidation++;
              start = forwarded.length;
              const applied = await env.transactions.apply(envelope);
              assertEquals(forwarded.slice(start), [{
                operation: "apply_transaction",
                envelopeSha256: row.envelopeSha256,
              }]);
              assertEquals(applied.phase, "rejected");
              assertEquals(
                applied.transactionResult.result.toXDR(),
                expected.result.toXDR(),
              );
              assertEquals(applied.transactionResult.feeCharged, 0n);
              rejectedApplication++;
            } else validControls++;
            assertEquals((await env.snapshots.capture()).bytes, before.bytes);
            assertEquals(envelope.toXDR("base64"), row.envelopeXdr);
            assertEquals(env.inspect().config.envelope_auth, "enforce");
            assertEquals(env.inspect().config.contract_auth, "enforce");
          }
          assertEquals([
            rejectedValidation,
            rejectedApplication,
            validControls,
            forwarded.length,
          ], [3, 3, 1, 7]);
          assert(replacement.calls.length >= forwarded.length);
          const output = Deno.env.get("COLIBRI_RAW_RESOURCE_RECEIPT_DIR");
          if (output) {
            await Deno.writeTextFile(
              `${output}/p${profile.protocol}-${flag.name}.json`,
              JSON.stringify(
                {
                  protocol: profile.protocol,
                  engineSha256: profile.sha256,
                  injectedValidityHints: flag.metadata,
                  rejectedValidation,
                  rejectedApplication,
                  validControls,
                  forwarded,
                  snapshotsUnchanged: true,
                  policiesUnchanged: true,
                  originalCoreInputs: true,
                },
                null,
                2,
              ) + "\n",
            );
          }
        } finally {
          await env.dispose();
        }
      });
    }
  });
}
