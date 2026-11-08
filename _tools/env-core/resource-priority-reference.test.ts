/** Original T10/T11/T14/T15: actual Core priority excludes resource allowance. */
import { assert, assertEquals } from "@std/assert";
import {
  type CoreEnv,
  type CoreEnvOptions,
} from "@colibri/test-tooling/env/core";
import { hash, type Keypair, TransactionBuilder, xdr } from "stellar-sdk";
import {
  accountKey,
  configuration,
  contents,
  createFixture,
  hex,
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

function candidate(
  core: CoreEnv,
  who: Keypair,
  sequence: bigint,
  resourceFee: bigint,
  inclusion: number,
  wrapped: boolean,
) {
  const tx = new xdr.Transaction({
    sourceAccount: xdr.MuxedAccount.keyTypeEd25519(who.rawPublicKey()),
    seqNum: sequence,
    fee: Number(resourceFee) + (wrapped ? 100 : inclusion),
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
        resourceFee,
        resources: new xdr.SorobanResources({
          instructions: 0,
          diskReadBytes: 0,
          writeBytes: 0,
          footprint: new xdr.LedgerFootprint({ readOnly: [], readWrite: [] }),
        }),
      }),
    ),
  });
  const inner = new xdr.TransactionV1Envelope({
    tx,
    signatures: [signature(
      who,
      contents(
        core,
        xdr.TransactionSignaturePayloadTaggedTransaction.envelopeTypeTx(tx),
      ),
    )],
  });
  let envelope: xdr.TransactionEnvelope = xdr.TransactionEnvelope
    .envelopeTypeTx(inner);
  if (wrapped) {
    const outer = new xdr.FeeBumpTransaction({
      feeSource: xdr.MuxedAccount.keyTypeEd25519(payer.rawPublicKey()),
      fee: resourceFee + BigInt(inclusion),
      innerTx: xdr.FeeBumpTransactionInnerTx.envelopeTypeTx(inner),
      ext: xdr.FeeBumpTransactionExt.v0(),
    });
    envelope = xdr.TransactionEnvelope.envelopeTypeTxFeeBump(
      new xdr.FeeBumpTransactionEnvelope({
        tx: outer,
        signatures: [signature(
          payer,
          contents(
            core,
            xdr.TransactionSignaturePayloadTaggedTransaction
              .envelopeTypeTxFeeBump(outer),
          ),
        )],
      }),
    );
  }
  const parsed = TransactionBuilder.fromXDR(
    envelope.toXDR("base64"),
    core.networkPassphrase,
  );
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
    new Set([source, payer, operationSource].map((who) => who.publicKey()))
      .size,
    3,
  );
  console.log("PASS_RESOURCE_PRIORITY_INPUT_PREFLIGHT_NO_CORE");
  Deno.exit(0);
}
const { describe, it } = recordColibriTests(import.meta.url);
for (const protocol of [28, 29] as const) {
  describe(`Actual Core resource-independent priority P${protocol}`, () => {
    for (const wrapped of [false, true]) {
      for (const reverse of [false, true]) {
        const name = `${wrapped ? "fee-bump" : "ordinary"}-${
          reverse ? "reversed" : "original"
        }`;
        it(name, async () => {
          const fixture = await createFixture(
            input.options.binary!,
            input.options.manifest,
            protocol,
            {
              parentDirectory: input.options.parentDirectory,
              emitClassicEvents: true,
              initialConfiguration: (entries) =>
                entries.flatMap((entry) =>
                  entry.type === "configSettingContractExecutionLanes"
                    ? [
                      xdr.ConfigSettingEntry
                        .configSettingContractExecutionLanes(
                          new xdr.ConfigSettingContractExecutionLanesV0({
                            ledgerMaxTxCount: wrapped ? 2 : 1,
                          }),
                        ),
                    ]
                    : []
                ),
            },
          );
          const core = fixture.core;
          try {
            const settings = await configuration(core);
            const before = (await core.readLedgerEntries(
              [source, operationSource, payer].map(accountKey),
            )).entries;
            const a = before[0], b = before[1];
            assert(a?.data.type === "account" && b?.data.type === "account");
            const opening = core.latest();
            // The lower rate has the larger full fee. For the wrapper, 201/2
            // is below101: integer division must not replace rate comparison.
            const lowInclusion = wrapped ? 201 : 100;
            const candidates = [
              candidate(
                core,
                source,
                a.data.value.seqNum + 1n,
                1_000_000n,
                lowInclusion,
                wrapped,
              ),
              candidate(
                core,
                operationSource,
                b.data.value.seqNum + 1n,
                1_000n,
                101,
                false,
              ),
            ];
            const originals = candidates.map((tx) => tx.toXDR());
            const order = reverse ? [1, 0] : [0, 1];
            for (const index of order) {
              const reply = await core.submit(candidates[index]);
              await record({
                stage: "admission",
                protocol,
                name,
                index,
                envelopeXdr: originals[index],
                reply,
              });
              assertEquals(
                reply.status,
                "PENDING",
                "Both original signed candidates must reach the queue before nomination",
              );
            }
            const closed = await core.close(BigInt(opening.closeTime) + 1n);
            const meta = xdr.LedgerCloseMeta.fromXDR(
              closed.metadataXdr,
              "base64",
            );
            const set = xdr.GeneralizedTransactionSet.fromXDR(
              meta.value.txSet.toXDR(),
            );
            const closedHeader = xdr.LedgerHeader.fromXDR(
              closed.headerXdr,
              "base64",
            );
            const selected = set.value.phases.flatMap((phase) =>
              phase.type === "v0Components"
                ? phase.value.flatMap((component) => component.value.txs)
                : phase.value.executionStages.flat(2)
            ).map((tx) => tx.toXDR("base64"));
            const outcomes = candidates.map((tx) =>
              core.transaction(hex(tx.hash()))
            );
            const after = (await core.readLedgerEntries(
              [source, operationSource, payer].map(accountKey),
            )).entries;
            await record({
              stage: "resource-priority-set",
              protocol,
              name,
              wrapped,
              reverse,
              networkPassphrase: core.networkPassphrase,
              openingHeaderXdr: opening.headerXdr,
              headerXdr: closed.headerXdr,
              metadataXdr: closed.metadataXdr,
              generalizedSetXdr: set.toXDR("base64"),
              contentsHash: hex(hash(set.toXDR())),
              candidates: originals,
              selected,
              expected: [originals[1]],
              outcomes,
              lowInclusion,
              lowResourceAllowance: 1_000_000,
              highInclusion: 101,
              highResourceAllowance: 1_000,
              configuration: settings.map((entry) => entry.toXDR("base64")),
              before: before.map((entry) => entry!.toXDR("base64")),
              after: after.map((entry) => entry!.toXDR("base64")),
              scope:
                "Actual production queue and canonical close; original signed envelopes, no forced set or skipped validation.",
            });
            assertEquals(
              hex(hash(set.toXDR())),
              hex(closedHeader.scpValue.txSetHash.toXdrObject()),
            );
            assertEquals(
              selected,
              [originals[1]],
              "Resource allowance cannot buy nomination priority",
            );
            assertEquals(outcomes[1].status, "SUCCESS");
            assertEquals(candidates.map((tx) => tx.toXDR()), originals);
            for (const index of [0, 2]) {
              assertEquals(
                after[index]?.toXDR(),
                before[index]?.toXDR(),
                "Deferred source and wrapper payer have no fee or sequence effect",
              );
            }
          } finally {
            await core.dispose();
          }
        });
      }
    }
  });
}
