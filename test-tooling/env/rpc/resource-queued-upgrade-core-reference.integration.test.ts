/** Replay the original Core pending transaction across its captured resource upgrade. */
import { assert, assertEquals } from "@std/assert";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { StrKey, Transaction, xdr } from "stellar-sdk";
import { Env } from "@/env/env.ts";
import { b64, hex, sha } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";

interface Witness {
  protocol: 28 | 29;
  revalidation: {
    originalEnvelopeXdr: string;
    originalHash: string;
    sourceBefore: string;
    sourceAfter: string;
    beforeHeaderXdr: string;
    beforeSettings: string[];
    afterSettings: string[];
    validationResultXdr: string;
    laterHeaderXdr: string;
  };
  upgrade: {
    headerXdr: string;
    target: { status: string };
    competitor: {
      envelopeXdr: string;
      resultXdr: string;
      resultMetaXdr: string;
      txHash: string;
    };
  };
  recovery: {
    envelopeXdr: string;
    sourceAfter: string;
    core: {
      status: string;
      resultXdr: string;
      ledger: number;
      createdAt: string;
    };
  };
}
const bytes = await Deno.readFile(
  new URL(import.meta.resolve(
    "colibri-internal/env-engine/fixtures/resource-queued-upgrade-core-reference.json",
  )),
);
assertEquals(
  hex(sha(bytes)),
  "a700a603aa992b743d5cf51817b1458c38b209fa418036e8a3bf383f7c7fa428",
);
const corpus = JSON.parse(new TextDecoder().decode(bytes)) as {
  schema: number;
  networkPassphrase: string;
  cases: Witness[];
};
assertEquals(corpus.schema, 1);
assertEquals(corpus.cases.map((row) => row.protocol), [28, 29]);
interface FixedSetWitness {
  protocol: number;
  label: string;
  header: number[];
  set: number[];
  hash: number[];
  originalEnvelope: number[];
}
const selectedBytes = await Deno.readFile(
  new URL(import.meta.resolve(
    "colibri-internal/env-engine/fixtures/fixed-generalized-set-core-reference.json",
  )),
);
assertEquals(
  hex(sha(selectedBytes)),
  "9f5c9fc36908b8ef9d720e1d52e255adfc08affded77e259074ac330408890f0",
);
const selected = JSON.parse(new TextDecoder().decode(selectedBytes)) as {
  cases: FixedSetWitness[];
};
const artifactRoot = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
async function profile(protocol: 28 | 29) {
  if (!artifactRoot) return protocol === 28 ? host28Engine : currentEngine;
  const version = protocol === 28 ? "28-0-2" : "29-0-1";
  const stem = `${artifactRoot}/artifacts-p${protocol}/host-${version}`;
  const manifest = JSON.parse(
    await Deno.readTextFile(stem + ".json"),
  ) as EngineManifest;
  assertEquals(manifest.protocol, protocol);
  const compressed = await Deno.readFile(stem + ".wasm.gz");
  return createEngineProfile(manifest, () => Promise.resolve(b64(compressed)));
}
const { describe, it } = recordColibriTests(import.meta.url);
for (const row of corpus.cases) {
  for (const native of [false, true]) {
    describe(`Original Core queued-resource upgrade P${row.protocol} ${native ? "native mixed fee parity" : "legacy revalidation"}`, () => {
      it("drops the unchanged pending input without fees and accepts the distinct signed recovery", async () => {
        const env = await Env.create({
          ...(native
            ? { profile: await profile(row.protocol) }
            : row.protocol === 28
            ? { profile: host28Engine }
            : {}),
          networkPassphrase: corpus.networkPassphrase,
          rpc: { autoClose: false, maxTransactions: native ? 100 : 1 },
        });
        try {
          const witness = row.revalidation;
          const opening = xdr.LedgerHeader.fromXDR(
            witness.beforeHeaderXdr,
            "base64",
          );
          await env.testing.ledger.set({
            sequence: opening.ledgerSeq,
            timestamp: opening.scpValue.closeTime,
          });
          await env.testing.network.configure({
            base_fee: BigInt(opening.baseFee),
            base_reserve: BigInt(opening.baseReserve),
          });
          const install = async (encoded: string[]) => {
            const entries = encoded.map((value) =>
              xdr.LedgerEntry.fromXDR(value, "base64")
            );
            await env.testing.network.loadConfiguration({
              configSettingEntries: entries.map((entry) => {
                assert(entry.data.type === "configSetting");
                return entry.data.value;
              }),
              ledgerEntries: entries,
              provenance: { label: "Original Core queued resource witness" },
            });
          };
          await install(witness.beforeSettings);
          const competitorSet = selected.cases.find((item) =>
            item.protocol === row.protocol &&
            item.label === "original-competitor"
          );
          const recoverySet = selected.cases.find((item) =>
            item.protocol === row.protocol &&
            item.label !== "original-competitor"
          );
          assert(competitorSet && recoverySet);
          assertEquals(
            b64(new Uint8Array(competitorSet.originalEnvelope)),
            row.upgrade.competitor.envelopeXdr,
          );
          assertEquals(
            b64(new Uint8Array(competitorSet.header)),
            row.upgrade.headerXdr,
          );
          const nativeContext = async (closing: xdr.LedgerHeader) => {
            if (!native) return;
            // Real captured predecessor/context, never caller-selected prices or indices.
            // The provider does not manufacture a complete consensus header.
            await env.testing.network.configure({
              classic_planning_context: {
                ledger_sequence: closing.ledgerSeq - 1,
                previous_hash: [...closing.previousLedgerHash.toXdrObject()],
                maximum_operations: closing.maxTxSetSize,
                maximum_bytes: 2 * 1024 * 1024,
                comparison_seed: Array(8).fill(7),
              },
              parallel_planning_context: {
                minimum_stages: 1,
                maximum_stages: 4,
                byte_allowance: 2 * 1024 * 1024,
                hash_key: Array(16).fill(0),
                comparison_seed: Array(8).fill(7),
              },
            });
          };
          await nativeContext(
            xdr.LedgerHeader.fromXDR(row.upgrade.headerXdr, "base64"),
          );
          const source = xdr.LedgerEntry.fromXDR(
            witness.sourceBefore,
            "base64",
          );
          assert(source.data.type === "account");
          await env.accounts.import(source);
          const competitor = new Transaction(
            row.upgrade.competitor.envelopeXdr,
            corpus.networkPassphrase,
          );
          assertEquals(hex(competitor.hash()), row.upgrade.competitor.txHash);
          const meta = xdr.TransactionMeta.fromXDR(
            row.upgrade.competitor.resultMetaXdr,
            "base64",
          );
          assert(meta.type === "v4");
          const payerState = meta.value.txChangesBefore.find((change) =>
            change.type === "ledgerEntryState" &&
            change.value.data.type === "account"
          );
          assert(payerState?.type === "ledgerEntryState");
          const payer = xdr.LedgerEntry.fromXDR(payerState.value.toXDR());
          assert(payer.data.type === "account");
          assertEquals(
            StrKey.encodeEd25519PublicKey(
              payer.data.value.accountId.value.toBytes(),
            ),
            competitor.source,
          );
          // Core records txChangesBefore after its fee debit. In this exact
          // retained fixture, core-freeze-fixture.ts creates the untouched payer
          // with1000XLM at ledger5; no intervening payer operation occurs. Restore
          // that known pre-fee input, never a successful operation poststate.
          assertEquals(payer.data.value.seqNum, 5n << 32n);
          assertEquals(payer.data.value.ext.type, "v0");
          assertEquals(payer.data.value.signers.length, 0);
          const payerBalance = payer.data.value.balance +
            BigInt(competitor.fee);
          assertEquals(payerBalance, 10_000_000_000n);
          await env.accounts.import(
            xdr.LedgerEntry.fromXdrObject({
              ...payer.toXdrObject(),
              lastModifiedLedgerSeq: 5,
              data: {
                type: 0,
                account: {
                  ...payer.data.value.toXdrObject(),
                  balance: payerBalance,
                },
              },
            }),
          );
          const address = StrKey.encodeEd25519PublicKey(
            source.data.value.accountId.value.toBytes(),
          );
          const original = new Transaction(
            witness.originalEnvelopeXdr,
            corpus.networkPassphrase,
          );
          assertEquals(hex(original.hash()), witness.originalHash);
          assertEquals(
            (await env.rpc.server.sendTransaction(original)).status,
            "PENDING",
          );
          assertEquals(
            (await env.rpc.server.sendTransaction(competitor)).status,
            "PENDING",
          );
          const pending = await env.rpc.snapshots.capture();
          await env.rpc.snapshots.restore(
            await env.rpc.snapshots.import(
              await env.rpc.snapshots.export(pending),
            ),
          );
          assertEquals(await env.rpc.snapshots.capture(), pending);

          // Replay Core's competitor close, then install the exact configuration
          // it activated. Governance execution remains the retained Core witness.
          const upgraded = xdr.LedgerHeader.fromXDR(
            row.upgrade.headerXdr,
            "base64",
          );
          assertEquals(row.upgrade.target.status, "NOT_FOUND");
          const competitorClose = await env.rpc.close({
            timestamp: upgraded.scpValue.closeTime,
            ...(native ? { nativeMetadata: { feeEvents: true } } : {}),
          });
          assertEquals(competitorClose.included, [hex(competitor.hash())]);
          const competitorResult = await env.rpc.server.getTransaction(
            hex(competitor.hash()),
          );
          assert(competitorResult.status === "SUCCESS");
          // The competitor establishes occupancy, as in the original Core
          // resource-upgrade test. Full Soroban congestion-fee parity belongs to
          // task1115: the retained comparison charges10424 in Core and524 here.
          // Do not present this control as matching component-fee settlement.
          const nativeCompetitor = xdr.TransactionResult.fromXDR(
            row.upgrade.competitor.resultXdr,
            "base64",
          );
          assertEquals(
            competitorResult.resultXdr.result.toXDR("base64"),
            nativeCompetitor.result.toXDR("base64"),
          );
          if (native) {
            assert(competitorClose.nativeLedger);
            assertEquals(
              competitorResult.resultXdr.toXDR("base64"),
              row.upgrade.competitor.resultXdr,
            );
            assertEquals(competitorResult.resultXdr.feeCharged, 10_424n);
            assertEquals(competitorClose.nativeLedger.sorobanBaseFee, "10000");
            assertEquals(
              competitorClose.nativeLedger.transactionSetXdr,
              b64(new Uint8Array(competitorSet.set)),
            );
            assertEquals(
              competitorClose.nativeLedger.setHash,
              hex(new Uint8Array(competitorSet.hash)),
            );
            assertEquals(competitorClose.nativeLedger.feePoolDelta, "10424");
            assertEquals(
              competitorResult.resultMetaXdr.toXDR("base64"),
              row.upgrade.competitor.resultMetaXdr,
            );
            // Core keeps final refunds in postTxApplyFeeProcessing, outside
            // TransactionMetaV4.txChangesAfter. Derive the final payer from its
            // captured preapply account and the exact captured net fee. This
            // is not presented as a separately captured Core final-entry blob.
            const preapply = meta.value.txChangesBefore.find((change) =>
              change.type === "ledgerEntryUpdated" &&
              change.value.data.type === "account"
            );
            assert(preapply?.type === "ledgerEntryUpdated");
            assert(preapply.value.data.type === "account");
            const expectedPayer = xdr.LedgerEntry.fromXdrObject({
              ...preapply.value.toXdrObject(),
              data: {
                type: 0,
                account: {
                  ...preapply.value.data.value.toXdrObject(),
                  balance: preapply.value.data.value.balance +
                    BigInt(competitor.fee) - nativeCompetitor.feeCharged,
                },
              },
            });
            assert(expectedPayer.data.type === "account");
            assertEquals(
              expectedPayer.data.value.balance,
              payerBalance - 10_424n,
            );
            assertEquals(
              expectedPayer.data.value.seqNum,
              BigInt(competitor.sequence),
            );
            assertEquals(
              (await env.accounts.get(competitor.source))?.toXDR(),
              expectedPayer.toXDR(),
            );
            assertEquals(
              (await env.accounts.get(address))?.toXDR("base64"),
              witness.sourceBefore,
            );
          }

          assertEquals(
            (await env.rpc.snapshots.capture()).pending.map((entry) =>
              entry.envelope
            ),
            [witness.originalEnvelopeXdr],
          );
          await install(witness.afterSettings);
          const before = await env.snapshots.capture();
          const validation = await env.transactions.validate(
            original.toEnvelope(),
            "collection",
          );
          assert(!validation.accepted);
          assertEquals(
            validation.transactionResult.toXDR("base64"),
            witness.validationResultXdr,
          );
          assertEquals((await env.snapshots.capture()).bytes, before.bytes);
          const later = xdr.LedgerHeader.fromXDR(
            witness.laterHeaderXdr,
            "base64",
          );
          await nativeContext(later);
          const dropped = await env.rpc.close({
            timestamp: later.scpValue.closeTime,
          });
          if (native) {
            assert(dropped.nativeLedger);
            assertEquals(dropped.nativeLedger.feePoolDelta, "0");
            // Core TransactionFrame::checkValidImpl retains getFee(applying=false)
            // even on rejection. This nominal quote is not a fee debit; the
            // separate collection result above and fee-pool/account assertions
            // retain their zero-charge contract. Do not equate the two phases.
            const envelope = original.toEnvelope();
            assert(envelope.type === "envelopeTypeTx");
            assert(envelope.value.tx.ext.type === "sorobanData");
            const quote = envelope.value.tx.ext.value.resourceFee +
              BigInt(later.baseFee) *
                BigInt(Math.max(1, original.operations.length));
            const expectedRejection = new xdr.TransactionResult({
              feeCharged: quote,
              result: validation.transactionResult.result,
              ext: validation.transactionResult.ext,
            });
            assertEquals(
              dropped.nativeLedger.rejected.map((
                entry,
              ) => [entry.hash, entry.resultXdr]),
              [[witness.originalHash, expectedRejection.toXDR("base64")]],
            );
          }
          assertEquals(dropped.included, []);
          assertEquals(dropped.remaining, []);
          assertEquals((await env.rpc.snapshots.capture()).pending, []);
          assertEquals(
            (await env.rpc.server.getTransaction(witness.originalHash)).status,
            "NOT_FOUND",
          );
          assertEquals(
            (await env.accounts.get(address))?.toXDR("base64"),
            witness.sourceBefore,
          );
          assertEquals(witness.sourceAfter, witness.sourceBefore);
          assertEquals(original.toXDR(), witness.originalEnvelopeXdr);

          const recovery = new Transaction(
            row.recovery.envelopeXdr,
            corpus.networkPassphrase,
          );
          const sent = await env.rpc.server.sendTransaction(recovery);
          assertEquals(sent.status, "PENDING");
          await nativeContext(
            xdr.LedgerHeader.fromXDR(new Uint8Array(recoverySet.header)),
          );
          const closed = await env.rpc.close({
            timestamp: BigInt(row.recovery.core.createdAt),
          });
          assertEquals(closed.included, [sent.hash]);
          if (native) {
            assert(closed.nativeLedger);
            assertEquals(
              closed.nativeLedger.transactionSetXdr,
              b64(new Uint8Array(recoverySet.set)),
            );
            assertEquals(
              closed.nativeLedger.setHash,
              hex(new Uint8Array(recoverySet.hash)),
            );
            assertEquals(closed.nativeLedger.sorobanBaseFee, "100");
          }
          const found = await env.rpc.server.getTransaction(sent.hash);
          assert(found.status === "SUCCESS");
          assertEquals(found.status, row.recovery.core.status);
          assertEquals(found.ledger, row.recovery.core.ledger);
          assertEquals(
            found.resultXdr.toXDR("base64"),
            row.recovery.core.resultXdr,
          );
          assertEquals(
            (await env.accounts.get(address))?.toXDR("base64"),
            row.recovery.sourceAfter,
          );
          assertEquals(recovery.toXDR(), row.recovery.envelopeXdr);
          const settled = await env.rpc.snapshots.capture();
          await env.rpc.snapshots.restore(
            await env.rpc.snapshots.import(
              await env.rpc.snapshots.export(settled),
            ),
          );
          assertEquals(await env.rpc.snapshots.capture(), settled);
          assertEquals(env.inspect().config.envelope_auth, "enforce");
          assertEquals(env.inspect().config.contract_auth, "enforce");
        } finally {
          await env.dispose();
        }
      });
    });
  }
}
