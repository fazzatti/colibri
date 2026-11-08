/** Pinned Core transaction-domain, stale-signature and LOW/HIGH threshold edges. */
import { assert, assertEquals } from "@std/assert";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import {
  Account,
  hash,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

const config = JSON.parse(await Deno.readTextFile(Deno.args[0])) as {
  synthetic: true;
  protocol: 28 | 29;
  options: CoreEnvOptions;
  outputPath: string;
};
assertEquals(config.synthetic, true);
assertEquals(config.options.protocolVersion, config.protocol);
assertEquals(
  config.options.manifest.sha256,
  "1555378719cc9688a781fd40a749b027a6d3a0316a7bbd2cbe9aa74a80c91ab0",
);
const network =
  "Colibri signature domain edges; isolated synthetic ledger only";
const identity = (n: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n));
const signers = [211, 212, 213, 214].map(identity);
const wrong = identity(215);
const guest = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
const definitions = [
  { name: "low-extension-valid", code: "txSuccess" },
  { name: "low-restoration-valid", code: "txSuccess" },
  { name: "higher-medium-refused", code: "txFailed" },
  { name: "wrong-network", code: "txBadAuth" },
  { name: "wrong-transaction-hash", code: "txBadAuth" },
  { name: "mutated-fee", code: "txBadAuth" },
  { name: "mutated-sequence", code: "txBadSeq" },
  { name: "mutated-source", code: "txBadSeq" },
  { name: "mutated-operation", code: "txBadAuth" },
  { name: "mutated-argument", code: "txBadAuth" },
  { name: "mutated-resources", code: "txBadAuth" },
  { name: "mutated-precondition", code: "txBadAuth" },
  { name: "missing-signature", code: "txBadAuth" },
  { name: "empty-signature", code: "txBadAuth" },
  { name: "truncated-signature", code: "txBadAuth" },
  { name: "bit-flipped-signature", code: "txBadAuth" },
  { name: "invalid-hint", code: "txBadAuth" },
  { name: "unrelated-key", code: "txBadAuth" },
  { name: "high-below", code: "txFailed" },
  { name: "high-exact", code: "txSuccess" },
  { name: "high-above", code: "txSuccess" },
  { name: "disabled-master", code: "txBadAuth" },
] as const;
type Definition = typeof definitions[number];
function setup() {
  return [
    ...signers.map((key, index) =>
      Operation.setOptions({
        signer: { ed25519PublicKey: key.publicKey(), weight: index + 1 },
      })
    ),
    Operation.setOptions({
      masterWeight: 0,
      lowThreshold: 1,
      medThreshold: 2,
      highThreshold: 3,
    }),
  ];
}
function target(
  owner: Keypair,
  other: Keypair,
  sequence: bigint,
  closeTime: bigint,
  index: number,
  definition: Definition,
) {
  const classic = definition.name.startsWith("high-");
  const operation = classic
    ? Operation.setOptions({ highThreshold: 3 })
    : definition.name === "low-restoration-valid"
    ? Operation.restoreFootprint({})
    : definition.name === "higher-medium-refused"
    ? Operation.uploadContractWasm({ wasm: guest })
    : Operation.extendFootprintTtl({ extendTo: 100 });
  const builder = new TransactionBuilder(
    new Account(owner.publicKey(), sequence.toString()),
    { networkPassphrase: network, fee: classic ? "100" : "1000100" },
  )
    .addOperation(operation).setTimebounds(
      0,
      Number(closeTime + 100_000n + BigInt(index)),
    );
  if (!classic) {
    builder.setSorobanData(
      new SorobanDataBuilder().setResources(0, 0, 0).setResourceFee(1_000_000n)
        .build(),
    );
  }
  const unsigned = builder.build();
  const chosen = definition.name === "high-exact"
    ? signers[2]
    : definition.name === "high-above"
    ? signers[3]
    : definition.name === "unrelated-key"
    ? wrong
    : definition.name === "disabled-master"
    ? owner
    : signers[0];
  const digest = definition.name === "wrong-network"
    ? TransactionBuilder.fromXDR(
      unsigned.toEnvelope().toXDR("base64"),
      network + " wrong",
    ).hash()
    : definition.name === "wrong-transaction-hash"
    ? hash(unsigned.hash())
    : unsigned.hash();
  let signature = chosen.sign(digest);
  if (definition.name === "empty-signature") signature = new Uint8Array();
  if (definition.name === "truncated-signature") {
    signature = signature.slice(0, 63);
  }
  if (definition.name === "bit-flipped-signature") {
    signature = signature.slice();
    signature[0] ^= 1;
  }
  const hint = chosen.signatureHint();
  if (definition.name === "invalid-hint") hint[0] ^= 1;
  const original = unsigned.toEnvelope();
  assert(original.type === "envelopeTypeTx");
  const signed = xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({
      tx: original.value.tx,
      signatures: definition.name === "missing-signature"
        ? []
        : [new xdr.DecoratedSignature({ hint, signature })],
    }),
  );
  const wire = signed.toXDR("base64");
  const object = signed.toXdrObject();
  assert(object.type === 2);
  if (definition.name === "mutated-fee") object.v1.tx.fee += 1;
  if (definition.name === "mutated-sequence") object.v1.tx.seqNum += 1n;
  if (definition.name === "mutated-source") {
    object.v1.tx.sourceAccount = { type: 0, ed25519: other.rawPublicKey() };
  }
  if (definition.name === "mutated-operation") {
    object.v1.tx.operations[0] = Operation.restoreFootprint({}).toXdrObject();
  }
  if (definition.name === "mutated-argument") {
    object.v1.tx.operations[0] = Operation.extendFootprintTtl({ extendTo: 101 })
      .toXdrObject();
  }
  if (definition.name === "mutated-resources") {
    assert(object.v1.tx.ext.v === 1);
    object.v1.tx.ext.sorobanData.resources.instructions += 1;
  }
  if (definition.name === "mutated-precondition") {
    assert(object.v1.tx.cond.type === 1);
    object.v1.tx.cond.timeBounds.maxTime += 1n;
  }
  const envelope = xdr.TransactionEnvelope.fromXdrObject(object);
  assertEquals(signed.toXDR("base64"), wire);
  if (definition.name.startsWith("mutated-")) {
    assert(envelope.toXDR("base64") !== wire);
    assert(envelope.type === "envelopeTypeTx");
    assertEquals(
      envelope.value.signatures.map((proof) => proof.toXDR()),
      signed.value.signatures.map((proof) => proof.toXDR()),
    );
    assertEquals(
      chosen.verify(
        TransactionBuilder.fromXDR(envelope.toXDR("base64"), network).hash(),
        signature,
      ),
      false,
    );
  }
  return { envelope, classic, originalSigned: wire };
}
const settingIds = [
  xdr.ConfigSettingId.configSettingContractMaxSizeBytes,
  xdr.ConfigSettingId.configSettingContractComputeV0,
  xdr.ConfigSettingId.configSettingContractLedgerCostV0,
  xdr.ConfigSettingId.configSettingContractLedgerCostExtV0,
  xdr.ConfigSettingId.configSettingContractHistoricalDataV0,
  xdr.ConfigSettingId.configSettingContractEventsV0,
  xdr.ConfigSettingId.configSettingContractBandwidthV0,
  xdr.ConfigSettingId.configSettingStateArchival,
  xdr.ConfigSettingId.configSettingContractCostParamsCpuInstructions,
  xdr.ConfigSettingId.configSettingContractCostParamsMemoryBytes,
  xdr.ConfigSettingId.configSettingLiveSorobanStateSizeWindow,
  xdr.ConfigSettingId.configSettingContractDataKeySizeBytes,
  xdr.ConfigSettingId.configSettingContractDataEntrySizeBytes,
];

if (Deno.args[1] === "preflight") {
  assertEquals(setup().length, 5);
  for (const [index, definition] of definitions.entries()) {
    const tx = target(
      identity(100),
      identity(101),
      42n,
      1_700_000_000n,
      index,
      definition,
    );
    assertEquals(
      xdr.TransactionEnvelope.fromXDR(tx.envelope.toXDR()).toXDR(),
      tx.envelope.toXDR(),
    );
  }
  console.log(
    `Constructed all${definitions.length} signature/domain/threshold inputs; no Core process.`,
  );
  Deno.exit(0);
}
const { describe, it } = recordColibriTests(import.meta.url);
describe(`Actual Core signature domain edges P${config.protocol}`, () => {
  it("matches exact traversal, threshold, duplicate and unused-signature outcomes", async () => {
    const core = await CoreEnv.create({
      ...config.options,
      networkPassphrase: network,
      emitClassicEvents: true,
    });
    const cases: Record<string, unknown>[] = [];
    try {
      await core.upgrade({ baseReserve: 5_000_000 });
      await core.close(BigInt(core.latest().closeTime) + 1n);
      const configuration = await core.readLedgerEntries(
        settingIds.map((configSettingId) =>
          xdr.LedgerKey.configSetting(
            new xdr.LedgerKeyConfigSetting({ configSettingId }),
          )
        ),
      );
      const configurationEntries = configuration.entries.map((entry) => {
        assert(entry?.data.type === "configSetting");
        return entry.toXDR("base64");
      });
      for (const [index, definition] of definitions.entries()) {
        const owner = identity(100 + index * 2),
          other = identity(101 + index * 2);
        await core.createAccount(owner, "1000");
        await core.createAccount(other, "1000");
        const configured = await core.submit(core.build(owner, setup()));
        assertEquals(configured.status, "PENDING");
        await core.close(BigInt(core.latest().closeTime) + 1n);
        assertEquals(core.transaction(configured.hash).status, "SUCCESS");
        const keys = [owner, other].map((key) =>
          xdr.LedgerKey.account(
            new xdr.LedgerKeyAccount({ accountId: key.xdrAccountId() }),
          )
        );
        const observed = await core.readLedgerEntries(keys);
        const before = observed.entries[0];
        assert(before?.data.type === "account");
        const original = target(
          owner,
          other,
          before.data.value.seqNum,
          BigInt(core.latest().closeTime),
          index,
          definition,
        );
        const submitted = await core.submit(original.envelope.toXDR("base64"));
        assertEquals(await core.readLedgerEntries(keys), observed);
        let result: xdr.TransactionResult,
          metadata: string | null = null,
          closedHeader: string | null = null;
        if (definition.code === "txSuccess") {
          assertEquals(submitted.status, "PENDING", definition.name);
          const closed = await core.close(BigInt(core.latest().closeTime) + 1n);
          closedHeader = closed.headerXdr;
          const actual = core.transaction(submitted.hash);
          assert(actual.status !== "NOT_FOUND");
          result = xdr.TransactionResult.fromXDR(actual.resultXdr, "base64");
          metadata = actual.resultMetaXdr;
        } else {
          assertEquals(submitted.status, "ERROR", definition.name);
          assert(submitted.error);
          result = xdr.TransactionResult.fromXDR(submitted.error, "base64");
        }
        assertEquals(result.result.type, definition.code, definition.name);
        const afterEntries = (await core.readLedgerEntries(keys)).entries;
        const after = afterEntries[0];
        assert(after);
        if (definition.code !== "txSuccess") {
          assertEquals(after.toXDR(), before.toXDR());
        }
        cases.push({
          name: definition.name,
          definition,
          classic: original.classic,
          originalSigned: original.originalSigned,
          configurationEntries,
          accountsBefore: observed.entries.map((entry, index) => ({
            address: [owner, other][index].publicKey(),
            entry: entry!.toXDR("base64"),
          })),
          accountsAfter: afterEntries.map((entry, index) => ({
            address: [owner, other][index].publicKey(),
            entry: entry!.toXDR("base64"),
          })),
          address: owner.publicKey(),
          admissionHeader: observed.ledger.headerXdr,
          closedHeader,
          before: before.toXDR("base64"),
          after: after.toXDR("base64"),
          envelope: original.envelope.toXDR("base64"),
          result: result.toXDR("base64"),
          metadata,
          included: definition.code === "txSuccess",
        });
        await Deno.writeTextFile(
          config.outputPath,
          JSON.stringify(
            {
              schema: 1,
              protocol: config.protocol,
              network,
              coreRevision: config.options.manifest.provenance?.revision,
              coreSha256: config.options.manifest.sha256,
              cases,
            },
            null,
            2,
          ) + "\n",
        );
      }
      assertEquals(cases.length, definitions.length);
    } finally {
      await core.dispose();
    }
  });
});
