/** Original signed resource declarations revalidate after actual Core governance, without forced inclusion. */
import { assert, assertEquals } from "@std/assert";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import { createEngineProfile, Env } from "@colibri/test-tooling/env";
import {
  hash,
  type Keypair,
  Transaction,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { b64, hex } from "colibri-env-internal/engine/codec.ts";
import {
  accountKey,
  configuration,
  createFixture,
  payer,
  signature,
  source,
} from "colibri-internal/env-engine/scripts/core-freeze-fixture.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

interface Input {
  options: CoreEnvOptions;
  artifactRoot: string;
  outputPath: string;
  protocols?: (28 | 29)[];
}
const input = JSON.parse(await Deno.readTextFile(Deno.args[0])) as Input;
assert(input.options.binary && input.options.parentDirectory);
assertEquals(
  input.options.manifest.sha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
const protocols = input.protocols ?? [28, 29];
assert(protocols.length > 0 && new Set(protocols).size === protocols.length);
assert(protocols.every((p) => p === 28 || p === 29));
function ordinary(
  network: string,
  who: Keypair,
  sequence: bigint,
  instructions: number,
  bid: number,
) {
  const tx = new xdr.Transaction({
    sourceAccount: xdr.MuxedAccount.keyTypeEd25519(who.rawPublicKey()),
    fee: 1_000_000 + bid,
    seqNum: sequence,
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
        resourceFee: 1_000_000n,
        resources: new xdr.SorobanResources({
          footprint: new xdr.LedgerFootprint({ readOnly: [], readWrite: [] }),
          instructions,
          diskReadBytes: 0,
          writeBytes: 0,
        }),
      }),
    ),
  });
  const message = hash(
    new xdr.TransactionSignaturePayload({
      networkId: hash(network),
      taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction
        .envelopeTypeTx(tx),
    }).toXDR(),
  );
  const envelope = xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({
      tx,
      signatures: [signature(who, message)],
    }),
  );
  const parsed = TransactionBuilder.fromXDR(envelope.toXDR("base64"), network);
  assert(parsed instanceof Transaction);
  assertEquals(parsed.toEnvelope().toXDR(), envelope.toXDR());
  return parsed;
}
async function record(row: Record<string, unknown>) {
  await Deno.writeTextFile(
    input.outputPath,
    JSON.stringify(row, (_, v) => typeof v === "bigint" ? v.toString() : v) +
      "\n",
    { append: true },
  );
}
// Actual validator-produced set bytes, not a reimplementation of nomination.
// Bind them to Core's own close header before they become comparison fixtures.
function selectedSet(ledger: { headerXdr: string; metadataXdr: string }) {
  const meta = xdr.LedgerCloseMeta.fromXDR(ledger.metadataXdr, "base64");
  const header = xdr.LedgerHeader.fromXDR(ledger.headerXdr, "base64");
  assertEquals(meta.value.ledgerHeader.header.toXDR(), header.toXDR());
  const set = xdr.GeneralizedTransactionSet.fromXDR(
    meta.value.txSet.toXDR(),
  );
  const contentsHash = hex(hash(set.toXDR()));
  assertEquals(contentsHash, hex(header.scpValue.txSetHash.toXdrObject()));
  return {
    metadataXdr: ledger.metadataXdr,
    generalizedSetXdr: set.toXDR("base64"),
    contentsHash,
  };
}
async function settings(core: CoreEnv, env: Env) {
  const entries = await configuration(core);
  await env.testing.network.loadConfiguration({
    configSettingEntries: entries.map((entry) => {
      assert(entry.data.type === "configSetting");
      return entry.data.value;
    }),
    ledgerEntries: entries,
    provenance: {
      label: "Actual Core queued-resource governance",
      ledger: core.latest().sequence,
    },
  });
  return entries;
}
if (Deno.args[1] === "preflight") {
  for (const protocol of protocols) {
    const version = protocol === 28 ? "28-0-2" : "29-0-1";
    const stem = `${input.artifactRoot}/artifacts-p${protocol}/host-${version}`;
    const manifest = JSON.parse(await Deno.readTextFile(stem + ".json"));
    assertEquals(manifest.protocol, protocol);
    for (
      const [who, instructions, bid] of [[source, 5_000_000, 100], [
        payer,
        0,
        10_000,
      ]] as const
    ) ordinary("offline construction preflight", who, 1n, instructions, bid);
  }
  console.log("PASS_QUEUED_RESOURCE_INPUT_PREFLIGHT_NO_CORE");
  Deno.exit(0);
}
const { describe, it } = recordColibriTests(import.meta.url);
for (const protocol of protocols) {
  describe(`Actual queued resource upgrade P${protocol}`, () => {
    it("retains the original pending input across a real upgrade and never charges the now-invalid declaration", async () => {
      const fixture = await createFixture(
        input.options.binary!,
        input.options.manifest,
        protocol,
        {
          parentDirectory: input.options.parentDirectory,
          emitClassicEvents: true,
          // Core genesis is the 2.5m minimum. Establish a real 6m fixture
          // setting before admitting the original 5m target, then lower it.
          initialConfiguration: (entries) =>
            entries.filter((entry) =>
              entry.type === "configSettingContractComputeV0"
            ).map((entry) =>
              entry.type === "configSettingContractComputeV0"
                ? xdr.ConfigSettingEntry.configSettingContractComputeV0(
                  new xdr.ConfigSettingContractComputeV0({
                    ...entry.value.toXdrObject(),
                    txMaxInstructions: 6_000_000n,
                    ledgerMaxInstructions:
                      entry.value.ledgerMaxInstructions < 6_000_000n
                        ? 6_000_000n
                        : entry.value.ledgerMaxInstructions,
                  }),
                )
                : entry
            ),
        },
      );
      const core = fixture.core;
      let env: Env | undefined;
      try {
        const baseline = await configuration(core);
        await record({
          stage: "baseline",
          protocol,
          headerXdr: core.latest().headerXdr,
          configuration: baseline.map((entry) => entry.toXDR("base64")),
        });
        const compute = baseline.find((e) =>
          e.data.type === "configSetting" &&
          e.data.value.type === "configSettingContractComputeV0"
        );
        assert(
          compute?.data.type === "configSetting" &&
            compute.data.value.type === "configSettingContractComputeV0",
        );
        assert(compute.data.value.value.txMaxInstructions >= 5_000_000n);
        const lanes = baseline.find((e) =>
          e.data.type === "configSetting" &&
          e.data.value.type === "configSettingContractExecutionLanes"
        );
        assert(
          lanes?.data.type === "configSetting" &&
            lanes.data.value.type === "configSettingContractExecutionLanes",
        );
        assertEquals(lanes.data.value.value.ledgerMaxTxCount, 1);
        const lowered = xdr.ConfigSettingEntry.configSettingContractComputeV0(
          new xdr.ConfigSettingContractComputeV0({
            ...compute.data.value.value.toXdrObject(),
            txMaxInstructions: 2_500_000n,
          }),
        );
        // Store the governance package before admitting the target: no setup close
        // may silently consume the transaction this test intends to keep queued.
        const reference = await fixture.prepareUpgrade([lowered]);
        const header = xdr.LedgerHeader.fromXDR(
          core.latest().headerXdr,
          "base64",
        );
        const version = protocol === 28 ? "28-0-2" : "29-0-1",
          stem = `${input.artifactRoot}/artifacts-p${protocol}/host-${version}`;
        const manifest = JSON.parse(await Deno.readTextFile(stem + ".json"));
        const profile = createEngineProfile(
          manifest,
          async () => b64(await Deno.readFile(stem + ".wasm.gz")),
        );
        env = await Env.create({
          profile,
          networkPassphrase: core.networkPassphrase,
          rpc: { autoClose: false, maxTransactions: 1 },
        });
        await env.testing.ledger.set({
          sequence: header.ledgerSeq,
          timestamp: header.scpValue.closeTime,
        });
        await env.testing.network.configure({
          base_fee: BigInt(header.baseFee),
          base_reserve: BigInt(header.baseReserve),
        });
        const beforeSettings = await settings(core, env);
        const accounts = (await core.readLedgerEntries([
          accountKey(source),
          accountKey(payer),
        ])).entries;
        assert(
          accounts[0]?.data.type === "account" &&
            accounts[1]?.data.type === "account",
        );
        for (const entry of accounts) {
          assert(entry);
          await env.accounts.import(entry);
        }
        const target = ordinary(
          core.networkPassphrase,
          source,
          accounts[0].data.value.seqNum + 1n,
          5_000_000,
          100,
        );
        const competitor = ordinary(
          core.networkPassphrase,
          payer,
          accounts[1].data.value.seqNum + 1n,
          0,
          10_000,
        );
        const original = target.toXDR(), originalHash = hex(target.hash());
        const model = env.rpc;
        const before = await env.accounts.get(source.publicKey());
        for (const tx of [target, competitor]) {
          const native = await core.submit(tx);
          const portable = await model.server.sendTransaction(tx);
          await record({
            stage: "admission",
            protocol,
            envelopeXdr: tx.toXDR(),
            native,
            portable,
          });
          assertEquals(native.status, "PENDING");
          assertEquals(portable.status, "PENDING");
          assertEquals(portable.hash, hex(tx.hash()));
        }
        const pending = await model.snapshots.capture();
        assertEquals(pending.options.autoClose, false);
        assertEquals(pending.options.maxTransactions, 1);
        assert(pending.pending.some((p) => p.envelope === original));
        await core.upgrade({ configUpgradeSetKey: reference.toXDR("base64") });
        const upgraded = await core.close(BigInt(core.latest().closeTime) + 1n);
        const competitorResult = core.transaction(hex(competitor.hash()));
        await record({
          stage: "upgrade-close",
          protocol,
          referenceXdr: reference.toXDR("base64"),
          headerXdr: upgraded.headerXdr,
          selectedSet: selectedSet(upgraded),
          competitor: competitorResult,
          target: core.transaction(originalHash),
        });
        assertEquals(competitorResult.status, "SUCCESS");
        assertEquals(core.transaction(originalHash).status, "NOT_FOUND");
        const nativeAfterUpgrade =
          (await core.readLedgerEntries([accountKey(source)])).entries[0];
        assert(nativeAfterUpgrade);
        assertEquals(nativeAfterUpgrade.toXDR(), accounts[0].toXDR());
        const closed = await model.close({
          timestamp: BigInt(upgraded.closeTime),
        });
        assertEquals(closed.included, [hex(competitor.hash())]);
        assertEquals(
          (await model.snapshots.capture()).pending.map((p) => p.envelope),
          [original],
        );
        const afterSettings = await settings(core, env);
        const actualCompute = afterSettings.find((e) =>
          e.data.type === "configSetting" &&
          e.data.value.type === "configSettingContractComputeV0"
        );
        assert(
          actualCompute?.data.type === "configSetting" &&
            actualCompute.data.value.type === "configSettingContractComputeV0",
        );
        assertEquals(
          actualCompute.data.value.value.txMaxInstructions,
          2_500_000n,
        );
        const validation = await env.transactions.validate(
          target.toEnvelope(),
          "collection",
        );
        assert(!validation.accepted);
        assertEquals(
          validation.transactionResult.result.type,
          "txSorobanInvalid",
        );
        assertEquals(validation.transactionResult.feeCharged, 0n);
        const later = await core.close(BigInt(core.latest().closeTime) + 1n);
        const dropped = await model.close({
          timestamp: BigInt(later.closeTime),
        });
        assertEquals(dropped.included, []);
        assertEquals(dropped.remaining, []);
        assertEquals((await model.snapshots.capture()).pending, []);
        assertEquals(core.transaction(originalHash).status, "NOT_FOUND");
        assertEquals(
          (await core.readLedgerEntries([accountKey(source)])).entries[0]
            ?.toXDR(),
          accounts[0].toXDR(),
        );
        assertEquals(await env.accounts.get(source.publicKey()), before);
        assertEquals(
          (await model.server.getTransaction(originalHash)).status,
          "NOT_FOUND",
        );
        assertEquals(target.toXDR(), original);
        await record({
          stage: "post-upgrade-revalidation",
          protocol,
          originalEnvelopeXdr: original,
          originalHash,
          sourceBefore: accounts[0].toXDR("base64"),
          sourceAfter: nativeAfterUpgrade.toXDR("base64"),
          beforeHeaderXdr: header.toXDR("base64"),
          beforeSettings: beforeSettings.map((e) => e.toXDR("base64")),
          afterSettings: afterSettings.map((e) => e.toXDR("base64")),
          validationResultXdr: validation.transactionResult.toXDR("base64"),
          laterHeaderXdr: later.headerXdr,
          portableDropped: dropped,
          limits:
            "Actual Core non-inclusion/fee/sequence across upgrade; Core hash-ban lifetime is not inferred from NOT_FOUND.",
        });
        // Different signed input is an explicit recovery control, never a
        // replacement offered as proof that the original declaration succeeded.
        const recovery = ordinary(
          core.networkPassphrase,
          source,
          accounts[0].data.value.seqNum + 1n,
          0,
          100,
        );
        const validCore = await core.submit(recovery),
          validEnv = await model.server.sendTransaction(recovery);
        assertEquals(validCore.status, "PENDING");
        assertEquals(validEnv.status, "PENDING");
        const recovered = await core.close(
          BigInt(core.latest().closeTime) + 1n,
        );
        const applied = await model.close({
          timestamp: BigInt(recovered.closeTime),
        });
        assertEquals(core.transaction(hex(recovery.hash())).status, "SUCCESS");
        assertEquals(applied.included, [hex(recovery.hash())]);
        const after =
          (await core.readLedgerEntries([accountKey(source)])).entries[0];
        assert(after?.data.type === "account");
        const portableAfter = await env.accounts.get(source.publicKey());
        assert(portableAfter?.data.type === "account");
        assertEquals(portableAfter.data.value.seqNum, after.data.value.seqNum);
        assertEquals(
          portableAfter.data.value.balance,
          after.data.value.balance,
        );
        await record({
          stage: "recovery",
          protocol,
          headerXdr: recovered.headerXdr,
          selectedSet: selectedSet(recovered),
          envelopeXdr: recovery.toXDR(),
          core: core.transaction(hex(recovery.hash())),
          sourceAfter: after.toXDR("base64"),
          portableAfter: portableAfter.toXDR("base64"),
        });
      } finally {
        await env?.dispose();
        await core.dispose();
      }
    });
  });
}
