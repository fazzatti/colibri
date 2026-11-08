/** Actual production Core nomination with a shared payer across both phases. */
import { assert, assertEquals } from "@std/assert";
import {
  type CoreEnv,
  type CoreEnvOptions,
} from "@colibri/test-tooling/env/core";
import {
  hash,
  type Keypair,
  Operation,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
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
  soroban: boolean,
  bid: bigint,
) {
  const tx = new xdr.Transaction({
    sourceAccount: xdr.MuxedAccount.keyTypeEd25519(who.rawPublicKey()),
    seqNum: sequence,
    fee: soroban ? 1_000_100 : 100,
    cond: xdr.Preconditions.precondNone(),
    memo: xdr.Memo.memoNone(),
    operations: [
      soroban
        ? new xdr.Operation({
          sourceAccount: null,
          body: xdr.OperationBody.extendFootprintTtl(
            new xdr.ExtendFootprintTtlOp({
              ext: xdr.ExtensionPoint.v0(),
              extendTo: 1,
            }),
          ),
        })
        : Operation.setOptions({}),
    ],
    ext: soroban
      ? xdr.TransactionExt.sorobanData(
        new xdr.SorobanTransactionData({
          ext: xdr.SorobanTransactionDataExt.v0(),
          resourceFee: 1_000_000n,
          resources: new xdr.SorobanResources({
            instructions: 0,
            diskReadBytes: 0,
            writeBytes: 0,
            footprint: new xdr.LedgerFootprint({ readOnly: [], readWrite: [] }),
          }),
        }),
      )
      : xdr.TransactionExt.v0(),
  });
  const inner = new xdr.TransactionV1Envelope({
    tx,
    signatures: [
      signature(
        who,
        contents(
          core,
          xdr.TransactionSignaturePayloadTaggedTransaction.envelopeTypeTx(tx),
        ),
      ),
    ],
  });
  const outer = new xdr.FeeBumpTransaction({
    feeSource: xdr.MuxedAccount.keyTypeEd25519(payer.rawPublicKey()),
    fee: bid,
    innerTx: xdr.FeeBumpTransactionInnerTx.envelopeTypeTx(inner),
    ext: xdr.FeeBumpTransactionExt.v0(),
  });
  const envelope = xdr.TransactionEnvelope.envelopeTypeTxFeeBump(
    new xdr.FeeBumpTransactionEnvelope({
      tx: outer,
      signatures: [
        signature(
          payer,
          contents(
            core,
            xdr.TransactionSignaturePayloadTaggedTransaction
              .envelopeTypeTxFeeBump(outer),
          ),
        ),
      ],
    }),
  );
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
  console.log("PASS_MIXED_PAYER_CORE_INPUT_PREFLIGHT_NO_CORE");
  Deno.exit(0);
}
const { describe, it } = recordColibriTests(import.meta.url);
for (const protocol of [28, 29] as const) {
  describe(`Actual Core cross-phase payer P${protocol}`, () => {
    for (
      const name of ["affordable", "overcommitted", "classic-deferred"] as const
    ) {
      it(name, async () => {
        const fixture = await createFixture(
          input.options.binary!,
          input.options.manifest,
          protocol,
          {
            parentDirectory: input.options.parentDirectory,
            emitClassicEvents: true,
            // Core counts the wrapper operation in the Soroban lane. The
            // stock isolated fixture has only one slot, so it would defer
            // every wrapped candidate independently of payer affordability.
            initialConfiguration: (entries) =>
              entries.flatMap((entry) =>
                entry.type === "configSettingContractExecutionLanes"
                  ? [xdr.ConfigSettingEntry.configSettingContractExecutionLanes(
                    new xdr.ConfigSettingContractExecutionLanesV0({
                      ledgerMaxTxCount: 2,
                    }),
                  )]
                  : []
              ),
          },
        );
        const core = fixture.core;
        try {
          if (name === "classic-deferred") {
            await core.upgrade({ maxTxSetSize: 1 });
            await core.close(BigInt(core.latest().closeTime) + 1n);
          }
          const settings = await configuration(core);
          const lanes = settings.find((entry) =>
            entry.data.type === "configSetting" &&
            entry.data.value.type === "configSettingContractExecutionLanes"
          );
          assert(
            lanes?.data.type === "configSetting" &&
              lanes.data.value.type === "configSettingContractExecutionLanes",
          );
          assertEquals(lanes.data.value.value.ledgerMaxTxCount, 2);
          const before = (await core.readLedgerEntries(
            [source, operationSource, payer].map(accountKey),
          )).entries;
          const a = before[0], b = before[1], p = before[2];
          assert(
            a?.data.type === "account" && b?.data.type === "account" &&
              p?.data.type === "account",
          );
          const opening = core.latest();
          const header = xdr.LedgerHeader.fromXDR(opening.headerXdr, "base64");
          const available = p.data.value.balance -
            2n * BigInt(header.baseReserve);
          assert(available > 10_000_000n);
          assertEquals(p.data.value.numSubEntries, 0);
          const bid = name === "affordable"
            ? available / 3n
            : available * 3n / 5n;
          const candidates = [
            candidate(core, source, a.data.value.seqNum + 1n, false, bid),
            candidate(
              core,
              operationSource,
              b.data.value.seqNum + 1n,
              true,
              bid,
            ),
          ];
          const originals = candidates.map((tx) => tx.toXDR());
          for (const [index, tx] of candidates.entries()) {
            const reply = await core.submit(tx);
            await record({
              stage: "admission",
              protocol,
              name,
              index,
              envelopeXdr: tx.toXDR(),
              reply,
            });
            assertEquals(
              reply.status,
              "PENDING",
              "Both native queues must admit the original wrapper before nomination",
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
          const expected = name === "affordable"
            ? originals
            : name === "overcommitted"
            ? [originals[0]]
            : [];
          const outcomes = candidates.map((tx) =>
            core.transaction(hex(tx.hash()))
          );
          const after = (await core.readLedgerEntries(
            [source, operationSource, payer].map(accountKey),
          )).entries;
          await record({
            stage: "mixed-payer-set",
            protocol,
            name,
            networkPassphrase: core.networkPassphrase,
            openingHeaderXdr: opening.headerXdr,
            headerXdr: closed.headerXdr,
            metadataXdr: closed.metadataXdr,
            generalizedSetXdr: set.toXDR("base64"),
            contentsHash: hex(hash(set.toXDR())),
            available,
            fullBid: bid,
            candidates: originals,
            selected,
            expected,
            outcomes,
            configuration: settings.map((entry) => entry.toXDR("base64")),
            before: before.map((entry) => entry!.toXDR("base64")),
            after: after.map((entry) => entry!.toXDR("base64")),
            scope:
              "Actual production queue admission and canonical nomination/close; no forced set, skipped validation or substituted actor.",
          });
          assertEquals(
            hex(hash(set.toXDR())),
            hex(closedHeader.scpValue.txSetHash.toXdrObject()),
          );
          assertEquals(selected.toSorted(), expected.toSorted());
          assertEquals(candidates.map((tx) => tx.toXDR()), originals);
          for (const [index, original] of originals.entries()) {
            if (expected.includes(original)) {
              assertEquals(outcomes[index].status, "SUCCESS");
            } else {assertEquals(
                after[index]?.toXDR(),
                before[index]?.toXDR(),
                "Excluded source has no fee, sequence or operation effect",
              );}
          }
          if (name === "classic-deferred") {
            assertEquals(
              after[2]?.toXDR(),
              before[2]?.toXDR(),
              "No selected transaction may debit shared payer",
            );
          }
        } finally {
          await core.dispose();
        }
      });
    }
  });
}
