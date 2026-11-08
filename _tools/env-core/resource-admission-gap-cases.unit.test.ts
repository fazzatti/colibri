/** Offline construction proof only: no Core execution or acceptance is claimed. */
import { assert, assertEquals, assertThrows } from "@std/assert";
import { hash, Keypair, xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { hex } from "colibri-env-internal/engine/codec.ts";
import {
  type AdmissionGapInput,
  resourceAdmissionGapCases,
} from "colibri-tools/env-core/resource-admission-gap-cases.ts";

const bytes = await Deno.readFile(
  new URL(import.meta.resolve(
    "colibri-internal/env-engine/fixtures/mainnet-resource-core-reference.json",
  )),
);
assertEquals(
  hex(hash(bytes)),
  "b52890eb9b157ab711bd243700ec2dd61e3bc85f47f37b7cb2ef53f476a9a9bb",
);
const corpus = JSON.parse(new TextDecoder().decode(bytes)) as {
  networkPassphrase: string;
  contexts: Record<string, { protocol: number; configuration: string[] }>;
  cases: {
    protocol: number;
    name: string;
    context: string;
    envelopeXdr: string;
    sourceBefore: string;
  }[];
};
const source = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(137));
const issuer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(141));
const { describe, it } = recordColibriTests(import.meta.url);
function input(protocol: 28 | 29): AdmissionGapInput {
  const row = corpus.cases.find((row) =>
    row.protocol === protocol && row.name === "upload-success"
  );
  assert(row);
  const original = xdr.TransactionEnvelope.fromXDR(row.envelopeXdr, "base64");
  assert(original.type === "envelopeTypeTx");
  const context = corpus.contexts[row.context];
  assertEquals(context.protocol, protocol);
  const before = xdr.LedgerEntry.fromXDR(row.sourceBefore, "base64");
  assert(before.data.type === "account");
  assert(before.data.value.balance > 2_002_000_000n);
  return {
    protocol,
    original,
    networkPassphrase: corpus.networkPassphrase,
    source,
    issuer,
    sequence: original.value.tx.seqNum,
    configuration: context.configuration.map((encoded) => {
      const entry = xdr.LedgerEntry.fromXDR(encoded, "base64");
      assert(entry.data.type === "configSetting");
      return entry.data.value;
    }),
  };
}
for (const protocol of [28, 29] as const) {
  describe(`Deferred Core resource inputs P${protocol}`, () => {
    it("binds every new variant to its source, sequence, signature and unrun provenance", async () => {
      const args = input(protocol);
      const original = args.original.toXDR();
      const cases = resourceAdmissionGapCases(args);
      assertEquals(cases.length, 14);
      assertEquals(new Set(cases.map((row) => row.name)).size, 14);
      assertEquals(
        cases.map((row) => row.requirement).sort(),
        [
          ...Array(6).fill("T12"),
          ...Array(4).fill("T23"),
          ...Array(4).fill("T33"),
        ].sort(),
      );
      const recorded = [];
      for (const row of cases) {
        assertEquals(row.protocol, protocol);
        assertEquals(row.observation, "CORE_NOT_RUN");
        assertEquals(row.applicationClaimed, false);
        assertEquals(row.originalEnvelopeSha256, hex(hash(original)));
        const encoded = row.envelope.toXDR();
        assertEquals(hex(hash(encoded)), row.envelopeSha256);
        const restored = xdr.TransactionEnvelope.fromXDR(encoded);
        assertEquals(restored.toXDR(), encoded);
        assert(restored.type === "envelopeTypeTx");
        const tx = restored.value.tx;
        assertEquals(
          tx.sourceAccount.toXDR(),
          xdr.MuxedAccount.keyTypeEd25519(source.rawPublicKey()).toXDR(),
        );
        assertEquals(tx.seqNum, args.sequence);
        assertEquals(restored.value.signatures.length, 1);
        const signature = restored.value.signatures[0];
        assertEquals(signature.hint.toBytes(), source.signatureHint());
        const payload = new xdr.TransactionSignaturePayload({
          networkId: hash(args.networkPassphrase),
          taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction
            .envelopeTypeTx(tx),
        });
        assert(source.verify(hash(payload.toXDR()), signature.signature));
        const wrongNetwork = new xdr.TransactionSignaturePayload({
          networkId: hash(args.networkPassphrase + " wrong network"),
          taggedTransaction: payload.taggedTransaction,
        });
        assertEquals(
          source.verify(hash(wrongNetwork.toXDR()), signature.signature),
          false,
        );
        const changedPayload = payload.toXDR().slice();
        changedPayload[changedPayload.length - 1] ^= 1;
        assertEquals(
          source.verify(hash(changedPayload), signature.signature),
          false,
        );
        assert(row.changedFields.length > 0);
        recorded.push({
          name: row.name,
          requirement: row.requirement,
          expectedAdmission: row.expectedAdmission,
          observation: row.observation,
          originalEnvelopeSha256: row.originalEnvelopeSha256,
          envelopeSha256: row.envelopeSha256,
          applicationClaimed: false,
        });
      }
      assertEquals(args.original.toXDR(), original);
      const output = Deno.env.get("COLIBRI_ADMISSION_GAP_PREPARATION_DIR");
      if (output) {
        await Deno.writeTextFile(
          `${output}/p${protocol}-prepared.json`,
          JSON.stringify(
            { protocol, constructionOnly: true, cases: recorded },
            null,
            2,
          ) +
            "\n",
        );
      }
    });
    it("isolates coupled restoration counts, malformed keys and higher inclusion bids", () => {
      const args = input(protocol);
      assert(args.original.type === "envelopeTypeTx");
      assert(args.original.value.tx.ext.type === "sorobanData");
      const originalData = args.original.value.tx.ext.value;
      const originalOperation = args.original.value.tx.operations[0].toXDR();
      const compute = args.configuration.find((entry) =>
        entry.type === "configSettingContractComputeV0"
      );
      assert(compute?.type === "configSettingContractComputeV0");
      const maximumInstructions = Number(compute.value.txMaxInstructions);
      assertEquals(maximumInstructions, 400000000);
      const cases = resourceAdmissionGapCases(args);
      for (const row of cases) {
        assert(row.envelope.type === "envelopeTypeTx");
        const tx = row.envelope.value.tx;
        assert(tx.ext.type === "sorobanData");
        const data = tx.ext.value;
        assertEquals(data.resourceFee, originalData.resourceFee);
        const { readOnly, readWrite } = data.resources.footprint;
        if (row.requirement === "T12") {
          const count = Number(row.name.split("-").at(-1));
          assert([199, 200, 201].includes(count));
          assertEquals(readOnly, []);
          assertEquals(readWrite.length, count);
          assert(readWrite.every((key) => key.type === "contractCode"));
          assertEquals(
            new Set(readWrite.map((key) => key.toXDR("base64"))).size,
            count,
          );
          assertEquals(data.resources.diskReadBytes, 200000);
          assertEquals(data.resources.writeBytes, 132096);
          assertEquals(
            row.expectedAdmission,
            count <= 200 ? "PENDING" : "ERROR",
          );
          if (row.name.startsWith("explicit")) {
            assertEquals(tx.operations[0].body.type, "restoreFootprint");
            assertEquals(data.ext.type, "v0");
          } else {
            assertEquals(tx.operations[0].toXDR(), originalOperation);
            assert(data.ext.type === "resourceExt");
            assertEquals(
              data.ext.value.archivedSorobanEntries,
              Array.from({ length: count }, (_, index) => index),
            );
          }
        } else if (row.requirement === "T23") {
          assertEquals(tx.operations[0].toXDR(), originalOperation);
          assertEquals(readOnly.length, 1);
          const key = readOnly[0];
          assert(key.type === "trustline");
          assertEquals(
            key.value.accountId.toXDR(),
            source.xdrAccountId().toXDR(),
          );
          if (row.name.endsWith("native-asset")) {
            assertEquals(key.value.asset.type, "assetTypeNative");
          } else {
            assert(key.value.asset.type === "assetTypeCreditAlphanum4");
            const credit = key.value.asset.value;
            assertEquals(
              credit.issuer.toXDR(),
              (row.name.endsWith("issuer-owned") ? source : issuer)
                .xdrAccountId()
                .toXDR(),
            );
            assertEquals(
              credit.assetCode.toBytes(),
              row.name.endsWith("invalid-credit-code")
                ? new Uint8Array(4)
                : new TextEncoder().encode("READ"),
            );
          }
          assertEquals(
            row.expectedAdmission,
            row.name.endsWith("valid-credit-control") ? "PENDING" : "ERROR",
          );
        } else {
          assertEquals(tx.operations[0].toXDR(), originalOperation);
          assertEquals(BigInt(tx.fee) - data.resourceFee, 1000000n);
          assertEquals(
            data.resources.instructions,
            maximumInstructions + (row.name.endsWith("instructions") ? 1 : 0),
          );
          assertEquals(
            data.resources.diskReadBytes,
            200000 + (row.name.endsWith("read-bytes") ? 1 : 0),
          );
          assertEquals(
            data.resources.writeBytes,
            132096 + (row.name.endsWith("write-bytes") ? 1 : 0),
          );
          assertEquals(
            row.expectedAdmission,
            row.name.endsWith("valid-control") ? "PENDING" : "ERROR",
          );
        }
      }
      assertThrows(() => resourceAdmissionGapCases({ ...args, sequence: 0n }));
      assertThrows(() =>
        resourceAdmissionGapCases({
          ...args,
          source: Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(144)),
        })
      );
      assertThrows(() =>
        resourceAdmissionGapCases({ ...args, configuration: [] })
      );
    });
  });
}
