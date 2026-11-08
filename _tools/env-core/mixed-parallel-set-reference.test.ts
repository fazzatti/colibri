/** Actual Core fixed mixed-set/order witness; no portable nomination substitute. */
import { assert, assertEquals } from "@std/assert";
import {
  type CoreEnv,
  type CoreEnvOptions,
} from "@colibri/test-tooling/env/core";
import {
  hash,
  type Keypair,
  Operation,
  Transaction,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import {
  accountKey,
  admin,
  configuration,
  contents,
  createFixture,
  destination,
  hex,
  key,
  operationSource,
  payer,
  signature,
  source,
} from "colibri-internal/env-engine/scripts/core-freeze-fixture.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

interface Input {
  options: CoreEnvOptions;
  outputPath: string;
}
const input = JSON.parse(await Deno.readTextFile(Deno.args[0])) as Input;
assert(input.options.binary && input.options.parentDirectory);
assertEquals(
  input.options.manifest.sha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);

function signed(core: CoreEnv, who: Keypair, tx: xdr.Transaction) {
  const message = contents(
    core,
    xdr.TransactionSignaturePayloadTaggedTransaction.envelopeTypeTx(tx),
  );
  const envelope = xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({
      tx,
      signatures: [signature(who, message)],
    }),
  );
  const parsed = TransactionBuilder.fromXDR(
    envelope.toXDR("base64"),
    core.networkPassphrase,
  );
  assert(parsed instanceof Transaction);
  assertEquals(parsed.toEnvelope().toXDR(), envelope.toXDR());
  return parsed;
}

async function record(row: Record<string, unknown>) {
  await Deno.writeTextFile(
    input.outputPath,
    JSON.stringify(
      row,
      (_, value) => typeof value === "bigint" ? value.toString() : value,
    ) + "\n",
    { append: true },
  );
}

if (Deno.args[1] === "preflight") {
  assertEquals(
    new Set(
      [source, payer, operationSource, admin, destination].map((who) =>
        who.publicKey()
      ),
    ).size,
    5,
  );
  console.log("PASS_MIXED_PARALLEL_CORE_INPUT_PREFLIGHT_NO_CORE");
  Deno.exit(0);
}
const { describe, it } = recordColibriTests(import.meta.url);
for (const protocol of [28, 29] as const) {
  describe(`Actual Core mixed parallel set P${protocol}`, () => {
    it("keeps distinct phase prices and canonical mixed/independent cluster ordering", async () => {
      const fixture = await createFixture(
        input.options.binary!,
        input.options.manifest,
        protocol,
        {
          parentDirectory: input.options.parentDirectory,
          createDestination: true,
          emitClassicEvents: true,
          initialConfiguration: (entries) =>
            entries.flatMap<xdr.ConfigSettingEntry>((entry) => {
              if (entry.type === "configSettingContractComputeV0") {
                const value = entry.value.toXdrObject();
                assert(
                  value.ledgerMaxInstructions > 0n &&
                    value.ledgerMaxInstructions <= 0xffffffffn,
                );
                return [xdr.ConfigSettingEntry.configSettingContractComputeV0(
                  new xdr.ConfigSettingContractComputeV0({
                    ...value,
                    txMaxInstructions: value.ledgerMaxInstructions,
                  }),
                )];
              }
              if (entry.type === "configSettingContractExecutionLanes") {
                return [
                  xdr.ConfigSettingEntry.configSettingContractExecutionLanes(
                    new xdr.ConfigSettingContractExecutionLanesV0({
                      ledgerMaxTxCount: 4,
                    }),
                  ),
                ];
              }
              if (entry.type === "configSettingContractParallelComputeV0") {
                return [
                  xdr.ConfigSettingEntry.configSettingContractParallelComputeV0(
                    new xdr.ConfigSettingContractParallelComputeV0({
                      ledgerMaxDependentTxClusters: 4,
                    }),
                  ),
                ];
              }
              return [];
            }),
        },
      );
      const core = fixture.core;
      try {
        const settings = await configuration(core);
        const lanes = settings.find((entry) =>
          entry.data.type === "configSetting" &&
          entry.data.value.type === "configSettingContractExecutionLanes"
        );
        assert(
          lanes?.data.type === "configSetting" &&
            lanes.data.value.type === "configSettingContractExecutionLanes",
        );
        assertEquals(lanes.data.value.value.ledgerMaxTxCount, 4);
        const parallelConfig = settings.find((entry) =>
          entry.data.type === "configSetting" &&
          entry.data.value.type === "configSettingContractParallelComputeV0"
        );
        assert(
          parallelConfig?.data.type === "configSetting" &&
            parallelConfig.data.value.type ===
              "configSettingContractParallelComputeV0",
        );
        assertEquals(
          parallelConfig.data.value.value.ledgerMaxDependentTxClusters,
          4,
        );
        const compute = settings.find((entry) =>
          entry.data.type === "configSetting" &&
          entry.data.value.type === "configSettingContractComputeV0"
        );
        assert(
          compute?.data.type === "configSetting" &&
            compute.data.value.type === "configSettingContractComputeV0",
        );
        const instructions = Number(
          compute.data.value.value.ledgerMaxInstructions,
        );
        assertEquals(
          compute.data.value.value.txMaxInstructions,
          BigInt(instructions),
        );
        const actors = [source, payer, operationSource, admin, destination];
        const before =
          (await core.readLedgerEntries(actors.map(accountKey))).entries;
        assert(before.every((entry) => entry?.data.type === "account"));
        const candidates: Transaction[] = [];
        for (const [index, who] of actors.slice(0, 4).entries()) {
          const entry = before[index];
          assert(entry?.data.type === "account");
          candidates.push(signed(
            core,
            who,
            new xdr.Transaction({
              sourceAccount: xdr.MuxedAccount.keyTypeEd25519(
                who.rawPublicKey(),
              ),
              seqNum: entry.data.value.seqNum + 1n,
              fee: 1_000_000_000 + [30_000, 20_000, 10_000, 5_000][index],
              cond: xdr.Preconditions.precondNone(),
              memo: xdr.Memo.memoNone(),
              operations: [
                new xdr.Operation({
                  sourceAccount: null,
                  body: xdr.OperationBody.extendFootprintTtl(
                    new xdr.ExtendFootprintTtlOp({
                      ext: xdr.ExtensionPoint.v0(),
                      extendTo: 1,
                    }),
                  ),
                }),
              ],
              ext: xdr.TransactionExt.sorobanData(
                new xdr.SorobanTransactionData({
                  ext: xdr.SorobanTransactionDataExt.v0(),
                  resourceFee: 1_000_000_000n,
                  resources: new xdr.SorobanResources({
                    footprint: new xdr.LedgerFootprint({
                      readOnly: [],
                      readWrite: [],
                    }),
                    instructions,
                    diskReadBytes: 0,
                    writeBytes: 0,
                  }),
                }),
              ),
            }),
          ));
        }
        const classicSource = before[4];
        assert(classicSource?.data.type === "account");
        candidates.push(signed(
          core,
          destination,
          new xdr.Transaction({
            sourceAccount: xdr.MuxedAccount.keyTypeEd25519(
              destination.rawPublicKey(),
            ),
            seqNum: classicSource.data.value.seqNum + 1n,
            fee: 1000,
            cond: xdr.Preconditions.precondNone(),
            memo: xdr.Memo.memoNone(),
            operations: [
              Operation.createAccount({
                destination: key(142).publicKey(),
                startingBalance: "100",
              }),
            ],
            ext: xdr.TransactionExt.v0(),
          }),
        ));
        const originals = candidates.map((tx) => tx.toXDR());
        const opening = core.latest();
        for (const tx of candidates) {
          const reply = await core.submit(tx);
          await record({
            stage: "admission",
            protocol,
            envelopeXdr: tx.toXDR(),
            reply,
          });
          assertEquals(reply.status, "PENDING");
        }
        const closed = await core.close(BigInt(opening.closeTime) + 1n);
        const meta = xdr.LedgerCloseMeta.fromXDR(closed.metadataXdr, "base64");
        const set = xdr.GeneralizedTransactionSet.fromXDR(
          meta.value.txSet.toXDR(),
        );
        const header = xdr.LedgerHeader.fromXDR(closed.headerXdr, "base64");
        const contentsHash = hex(hash(set.toXDR()));
        assertEquals(
          contentsHash,
          hex(header.scpValue.txSetHash.toXdrObject()),
        );
        const classic = set.value.phases[0], parallel = set.value.phases[1];
        assertEquals(classic.type, "v0Components");
        assertEquals(parallel.type, "parallelTxsComponent");
        assert(parallel.type === "parallelTxsComponent");
        assertEquals(parallel.value.executionStages.length, 1);
        assertEquals(parallel.value.executionStages[0].length, 4);
        assert(
          parallel.value.executionStages[0].every((cluster) =>
            cluster.length === 1
          ),
        );
        assertEquals(parallel.value.baseFee, BigInt(header.baseFee));
        const outcomes = candidates.map((tx) =>
          core.transaction(hex(tx.hash()))
        );
        for (const outcome of outcomes) assertEquals(outcome.status, "SUCCESS");
        assertEquals(candidates.map((tx) => tx.toXDR()), originals);
        const after =
          (await core.readLedgerEntries(actors.map(accountKey))).entries;
        await record({
          stage: "mixed-fixed-set",
          protocol,
          openingHeaderXdr: opening.headerXdr,
          headerXdr: closed.headerXdr,
          metadataXdr: closed.metadataXdr,
          generalizedSetXdr: set.toXDR("base64"),
          contentsHash,
          configuration: settings.map((entry) => entry.toXDR("base64")),
          candidates: originals,
          outcomes,
          before: before.map((entry) => entry!.toXDR("base64")),
          after: after.map((entry) => entry!.toXDR("base64")),
          localPolicy:
            "Unchanged production Core min/max stage options (1/4); four dependent-cluster slots and four Soroban transactions are actual governance fixture settings. No forced inclusion or skipped validation.",
          scope:
            "Actual mixed set, four independent clusters and canonical metadata order. Empty-footprint TTL extension does not establish PRNG/contract-event equivalence or conflicting-cluster packing.",
        });
      } finally {
        await core.dispose();
      }
    });
  });
}
