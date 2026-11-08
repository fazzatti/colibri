/** Actual Core fee-bump application, payer/refund and rollback witnesses. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import {
  createEngineProfile,
  type EngineManifest,
  Env,
} from "@colibri/test-tooling/env";
import { b64, hex } from "colibri-env-internal/engine/codec.ts";
import * as ENV_ERROR from "colibri-env-internal/error.ts";
import { hash, Keypair, Operation, SorobanDataBuilder, xdr } from "stellar-sdk";

interface Config {
  synthetic: true;
  protocol: 28 | 29;
  options: CoreEnvOptions;
  profileManifest: string;
  profileWasm: string;
  outputPath: string;
  mode: "execution-red";
  caseNames?: string[];
}
const config = JSON.parse(await Deno.readTextFile(Deno.args[0])) as Config;
assertEquals(config.synthetic, true);
assertEquals(config.options.protocolVersion, config.protocol);
assertEquals(config.mode, "execution-red");
assertEquals(
  config.options.manifest.provenance?.revision,
  "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7",
);
assertEquals(
  config.options.manifest.sha256,
  "1555378719cc9688a781fd40a749b027a6d3a0316a7bbd2cbe9aa74a80c91ab0",
);
const manifest = JSON.parse(
  await Deno.readTextFile(config.profileManifest),
) as EngineManifest;
assertEquals(manifest.protocol, config.protocol);
const compressed = await Deno.readFile(config.profileWasm);
const profile = createEngineProfile(
  manifest,
  () => Promise.resolve(b64(compressed)),
);
const network =
  "Colibri isolated original Soroban fee-bump application reference";
const allowance = 1_000_000n;
const guest = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
const codeKey = xdr.LedgerKey.contractCode(
  new xdr.LedgerKeyContractCode({ hash: hash(guest) }),
);
const ttlKey = xdr.LedgerKey.ttl(
  new xdr.LedgerKeyTtl({ keyHash: hash(codeKey.toXDR()) }),
);
interface Case {
  name: string;
  kind: "restore" | "extend" | "upload";
  samePayer?: boolean;
  muxedPayer?: boolean;
  missingOuter?: boolean;
  missingInner?: boolean;
  writeLimit?: boolean;
}
const cases: Case[] = [
  { name: "distinct-payer-restore-refund", kind: "restore" },
  { name: "same-payer-restore-refund", kind: "restore", samePayer: true },
  { name: "distinct-payer-extension-refund", kind: "extend" },
  // The real write-limit failure must precede first upload of these bytes.
  // Reusing an already present code entry would erase the intended write work.
  {
    name: "distinct-payer-upload-write-limit-rollback",
    kind: "upload",
    writeLimit: true,
  },
  { name: "distinct-payer-upload-rent", kind: "upload" },
  {
    name: "missing-outer-proof-no-charge",
    kind: "restore",
    missingOuter: true,
  },
  {
    name: "missing-inner-proof-no-charge",
    kind: "restore",
    missingInner: true,
  },
  { name: "muxed-outer-payer-refund", kind: "restore", muxedPayer: true },
];
assertEquals(cases.length, 8);
if (config.caseNames) {
  assert(
    config.caseNames.length > 0 &&
      new Set(config.caseNames).size === config.caseNames.length,
  );
  for (const name of config.caseNames) {
    assert(cases.some((c) => c.name === name));
  }
}
const expectedCases = config.caseNames?.length ?? cases.length;

function wrapper(c: Case, source: Keypair, payer: Keypair, sequence: bigint) {
  const data = c.kind === "upload"
    ? new SorobanDataBuilder().setReadWrite([codeKey]).setResources(
      25_000_000,
      8192,
      c.writeLimit ? 0 : 8192,
    ).setResourceFee(allowance).build()
    : new SorobanDataBuilder().setResources(0, 0, 0).setResourceFee(allowance)
      .build();
  const operation = c.kind === "upload"
    ? Operation.invokeHostFunction({
      func: xdr.HostFunction.hostFunctionTypeUploadContractWasm(guest),
      auth: [],
    })
    : c.kind === "extend"
    ? Operation.extendFootprintTtl({ extendTo: 100 })
    : Operation.restoreFootprint({});
  const transaction = new xdr.Transaction({
    sourceAccount: xdr.MuxedAccount.keyTypeEd25519(source.rawPublicKey()),
    fee: 100,
    seqNum: sequence + 1n,
    cond: xdr.Preconditions.precondNone(),
    memo: xdr.Memo.memoNone(),
    operations: [operation],
    ext: xdr.TransactionExt.sorobanData(data),
  });
  const innerHash = hash(
    new xdr.TransactionSignaturePayload({
      networkId: hash(network),
      taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction
        .envelopeTypeTx(transaction),
    }).toXDR(),
  );
  const inner = new xdr.TransactionV1Envelope({
    tx: transaction,
    signatures: c.missingInner ? [] : [
      new xdr.DecoratedSignature({
        hint: source.signatureHint(),
        signature: source.sign(innerHash),
      }),
    ],
  });
  const outer = new xdr.FeeBumpTransaction({
    feeSource: c.muxedPayer
      ? xdr.MuxedAccount.keyTypeMuxedEd25519(
        new xdr.MuxedAccountMed25519({
          id: 47n,
          ed25519: payer.rawPublicKey(),
        }),
      )
      : xdr.MuxedAccount.keyTypeEd25519(payer.rawPublicKey()),
    fee: allowance + 200n,
    innerTx: xdr.FeeBumpTransactionInnerTx.envelopeTypeTx(inner),
    ext: xdr.FeeBumpTransactionExt.v0(),
  });
  const outerHash = hash(
    new xdr.TransactionSignaturePayload({
      networkId: hash(network),
      taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction
        .envelopeTypeTxFeeBump(outer),
    }).toXDR(),
  );
  return xdr.TransactionEnvelope.envelopeTypeTxFeeBump(
    new xdr.FeeBumpTransactionEnvelope({
      tx: outer,
      signatures: c.missingOuter ? [] : [
        new xdr.DecoratedSignature({
          hint: payer.signatureHint(),
          signature: payer.sign(outerHash),
        }),
      ],
    }),
  );
}
if (Deno.args[1] === "preflight") {
  const a = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(81));
  const b = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(82));
  for (const c of cases) {
    const envelope = wrapper(c, a, c.samePayer ? a : b, 42n);
    assertEquals(
      envelope.toXDR(),
      xdr.TransactionEnvelope.fromXDR(envelope.toXDR()).toXDR(),
    );
    assert(envelope.type === "envelopeTypeTxFeeBump");
    assertEquals(envelope.value.tx.fee, allowance + 200n);
    assertEquals(envelope.value.signatures.length, c.missingOuter ? 0 : 1);
    assertEquals(
      envelope.value.tx.innerTx.value.signatures.length,
      c.missingInner ? 0 : 1,
    );
    assertEquals(envelope.value.tx.innerTx.value.tx.ext.type, "sorobanData");
  }
  console.log(
    JSON.stringify({
      status: "PASS_ALL_EIGHT_ORIGINAL_SIGNED_INPUTS_CONSTRUCTED",
      cases: cases.length,
      nativeProcessStarted: false,
    }),
  );
  Deno.exit(0);
}
const accountKey = (key: Keypair) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: key.xdrAccountId() }),
  );
async function account(core: CoreEnv, key: Keypair) {
  const entry = (await core.readLedgerEntries([accountKey(key)])).entries[0];
  assert(entry?.data.type === "account");
  return entry as xdr.LedgerEntry & {
    data: Extract<xdr.LedgerEntryData, { type: "account" }>;
  };
}
async function configuration(core: CoreEnv, env: Env) {
  const names = [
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
    xdr.ConfigSettingId.configSettingContractExecutionLanes,
    xdr.ConfigSettingId.configSettingContractParallelComputeV0,
  ];
  const captured = await core.readLedgerEntries(
    names.map((configSettingId) =>
      xdr.LedgerKey.configSetting(
        new xdr.LedgerKeyConfigSetting({ configSettingId }),
      )
    ),
  );
  const entries = captured.entries.map((entry) => {
    assert(entry?.data.type === "configSetting");
    return entry;
  });
  const settings = entries.map((entry) => {
    assert(entry.data.type === "configSetting");
    return entry.data.value;
  });
  const lanes = settings.find((entry) =>
    entry.type === "configSettingContractExecutionLanes"
  );
  const compute = settings.find((entry) =>
    entry.type === "configSettingContractComputeV0"
  );
  const ledger = settings.find((entry) =>
    entry.type === "configSettingContractLedgerCostV0"
  );
  const maximumCode = settings.find((entry) =>
    entry.type === "configSettingContractMaxSizeBytes"
  );
  assert(
    lanes?.type === "configSettingContractExecutionLanes" &&
      lanes.value.ledgerMaxTxCount >= 2,
    "The fixture ledger must fit the actual two-unit wrapper before submission",
  );
  assert(
    compute?.type === "configSettingContractComputeV0" &&
      compute.value.txMaxInstructions >= 25_000_000n,
  );
  assert(
    ledger?.type === "configSettingContractLedgerCostV0" &&
      ledger.value.txMaxDiskReadBytes >= 8192 &&
      ledger.value.txMaxWriteBytes >= 8192,
  );
  assert(
    maximumCode?.type === "configSettingContractMaxSizeBytes" &&
      maximumCode.value >= guest.length,
  );
  assert(
    guest.length + 1024 <= 8192,
    "The declared successful upload has room for complete code-entry overhead",
  );
  await env.testing.network.loadConfiguration({
    configSettingEntries: entries.map((entry) => {
      assert(entry.data.type === "configSetting");
      return entry.data.value;
    }),
    ledgerEntries: entries,
    provenance: {
      label: "Original Core Soroban fee-bump application",
      ledger: captured.ledger.sequence,
    },
  });
  return entries;
}
const rows: Record<string, unknown>[] = [];
const { describe, it, afterAll } = recordColibriTests(import.meta.url);
describe(`Actual Core Soroban fee-bump application reference P${config.protocol}`, () => {
  afterAll(async () => {
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          status: rows.length === expectedCases
            ? "CORE_EXECUTION_WITNESSES_WITH_RETAINED_PUBLIC_APPLY_REDS"
            : "INCOMPLETE",
          protocol: config.protocol,
          expectedCases,
          networkPassphrase: network,
          networkIdHex: hex(hash(network)),
          coreRevision: config.options.manifest.provenance?.revision,
          coreBinarySha256: config.options.manifest.sha256,
          testingHighLimits: true,
          publicApplicationComparisonsAccepted: 0,
          publicApplyReds: rows.length,
          cases: rows,
          defaultAdopted: false,
          published: false,
        },
        null,
        2,
      ) + "\n",
    );
  });
  it("records real payer settlement, inner sequence and failed-upload state before implementing portable application", async () => {
    const env = await Env.create({
      profile,
      networkPassphrase: network,
      enforceTimeout: false,
    });
    let core: CoreEnv | undefined;
    try {
      core = await CoreEnv.create({
        ...config.options,
        networkPassphrase: network,
        testingHighLimits: true,
        emitClassicEvents: true,
      });
      await core.upgrade({ baseReserve: 5_000_000 });
      await core.close(BigInt(core.latest().closeTime) + 1n);
      for (const [index, c] of cases.entries()) {
        if (config.caseNames && !config.caseNames.includes(c.name)) continue;
        const source = Keypair.fromRawEd25519Seed(
          new Uint8Array(32).fill(100 + index),
        );
        const payer = c.samePayer
          ? source
          : Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(120 + index));
        await core.createAccount(source, "1000");
        if (!c.samePayer) await core.createAccount(payer, "1000");
        await env.reset();
        const header = xdr.LedgerHeader.fromXDR(
          core.latest().headerXdr,
          "base64",
        );
        await env.testing.ledger.set({
          sequence: header.ledgerSeq,
          timestamp: header.scpValue.closeTime,
        });
        await env.testing.network.configure({
          base_fee: BigInt(header.baseFee),
          base_reserve: BigInt(header.baseReserve),
        });
        const entries = await configuration(core, env);
        const beforeSource = await account(core, source),
          beforePayer = await account(core, payer);
        await env.accounts.import(beforeSource);
        if (!c.samePayer) await env.accounts.import(beforePayer);
        const storageKeys = c.kind === "upload" ? [codeKey, ttlKey] : [];
        const storageBefore = storageKeys.length
          ? (await core.readLedgerEntries(storageKeys)).entries
          : [];
        if (c.kind === "upload") {
          assert(
            storageBefore.every((entry) => entry === null),
            "The original first-upload inputs must not reuse present code/TTL",
          );
        }
        const original = wrapper(
          c,
          source,
          payer,
          beforeSource.data.value.seqNum,
        );
        const originalBytes = original.toXDR();
        const rejects = !!(c.missingInner || c.missingOuter);
        const validationBefore = await env.snapshots.capture();
        const validation = await env.transactions.validate(
          original,
          "admission",
        );
        assertEquals(validation.accepted, !rejects, c.name);
        assertEquals(
          (await env.snapshots.capture()).bytes,
          validationBefore.bytes,
        );
        await Deno.writeTextFile(
          config.outputPath + ".trace.jsonl",
          JSON.stringify({
            stage: "original-prestate",
            name: c.name,
            testingHighLimits: true,
            admissionHeaderXdr: header.toXDR("base64"),
            originalEnvelopeXdr: original.toXDR("base64"),
            sourceBefore: beforeSource.toXDR("base64"),
            payerBefore: beforePayer.toXDR("base64"),
            configurationLedgerEntries: entries.map((entry) =>
              entry.toXDR("base64")
            ),
          }) + "\n",
          { append: true },
        );
        const submitted = await core.submit(original.toXDR("base64"));
        await Deno.writeTextFile(
          config.outputPath + ".trace.jsonl",
          JSON.stringify({
            stage: "submitted",
            name: c.name,
            response: submitted,
          }) + "\n",
          { append: true },
        );
        let result: xdr.TransactionResult,
          resultMetaXdr: string | null = null,
          closedHeaderXdr: string | null = null;
        let feeProcessingXdrs: string[] = [];
        if (rejects) {
          assertEquals(submitted.status, "ERROR", c.name);
          assert(submitted.error);
          result = xdr.TransactionResult.fromXDR(submitted.error, "base64");
          assert(!validation.accepted);
          assertEquals(validation.admissionFeeQuote, result.feeCharged);
          assertEquals(
            (await account(core, source)).toXDR(),
            beforeSource.toXDR(),
          );
          assertEquals(
            (await account(core, payer)).toXDR(),
            beforePayer.toXDR(),
          );
        } else {
          assertEquals(submitted.status, "PENDING", c.name);
          const closed = await core.close(BigInt(core.latest().closeTime) + 1n);
          closedHeaderXdr = closed.headerXdr;
          await Deno.writeTextFile(
            config.outputPath + ".trace.jsonl",
            JSON.stringify({
              stage: "closed",
              name: c.name,
              ledger: closed,
              observedTransaction: core.transaction(submitted.hash),
            }) + "\n",
            { append: true },
          );
          const processing =
            xdr.LedgerCloseMeta.fromXDR(closed.metadataXdr, "base64").value
              .txProcessing;
          assertEquals(processing.length, 1);
          feeProcessingXdrs = processing[0].feeProcessing.map((value) =>
            value.toXDR("base64")
          );
          const actual = core.transaction(submitted.hash);
          assert(actual.status !== "NOT_FOUND");
          assertEquals(
            actual.status,
            c.writeLimit ? "FAILED" : "SUCCESS",
            c.name,
          );
          assertEquals(actual.envelopeXdr, original.toXDR("base64"));
          result = xdr.TransactionResult.fromXDR(actual.resultXdr, "base64");
          resultMetaXdr = actual.resultMetaXdr;
          assertEquals(
            result.result.type,
            c.writeLimit ? "txFeeBumpInnerFailed" : "txFeeBumpInnerSuccess",
          );
          assert(
            result.result.type === "txFeeBumpInnerSuccess" ||
              result.result.type === "txFeeBumpInnerFailed",
          );
          assertEquals(result.result.value.result.feeCharged, 0n);
          assert(
            result.feeCharged >= 200n && result.feeCharged < allowance + 200n,
            "Real unused resource allowance must be refunded to the actual payer",
          );
          const afterSource = await account(core, source),
            afterPayer = await account(core, payer);
          assertEquals(
            afterSource.data.value.seqNum,
            beforeSource.data.value.seqNum + 1n,
          );
          assertEquals(
            afterSource.data.value.balance,
            beforeSource.data.value.balance -
              (c.samePayer ? result.feeCharged : 0n),
          );
          assertEquals(
            afterPayer.data.value.balance,
            beforePayer.data.value.balance - result.feeCharged,
          );
          if (!c.samePayer) {
            assertEquals(
              afterPayer.data.value.seqNum,
              beforePayer.data.value.seqNum,
            );
          }
          if (c.kind === "upload") {
            const storage = (await core.readLedgerEntries(storageKeys)).entries;
            assertEquals(
              storage.every((entry) => entry !== null),
              !c.writeLimit,
              c.name,
            );
            if (c.writeLimit) {
              assert(
                storage.every((entry) => entry === null),
                "No uploaded code/TTL survives the actual declared-write failure",
              );
            }
          }
          const closedHeader = xdr.LedgerHeader.fromXDR(
            closed.headerXdr,
            "base64",
          );
          await env.testing.ledger.set({
            sequence: closedHeader.ledgerSeq,
            timestamp: closedHeader.scpValue.closeTime,
          });
        }
        const redBefore = await env.snapshots.capture();
        const red = await assertRejects(
          () => env.transactions.apply(original),
          ENV_ERROR.Unsupported,
          "v1 transaction envelope",
        );
        assertEquals((await env.snapshots.capture()).bytes, redBefore.bytes);
        assertEquals(original.toXDR(), originalBytes);
        const storageAfter = storageKeys.length
          ? (await core.readLedgerEntries(storageKeys)).entries
          : [];
        const row = {
          name: c.name,
          definition: c,
          envelopeXdr: original.toXDR("base64"),
          envelopeSha256: hex(hash(originalBytes)),
          phase: rejects ? "rejected" : "applied",
          resultXdr: result.toXDR("base64"),
          resultMetaXdr,
          feeProcessingXdrs,
          closedHeaderXdr,
          admissionHeaderXdr: header.toXDR("base64"),
          configurationLedgerEntries: entries.map((entry) =>
            entry.toXDR("base64")
          ),
          sourceAddress: source.publicKey(),
          payerAddress: payer.publicKey(),
          sourceBefore: beforeSource.toXDR("base64"),
          payerBefore: beforePayer.toXDR("base64"),
          sourceAfter: (await account(core, source)).toXDR("base64"),
          payerAfter: (await account(core, payer)).toXDR("base64"),
          storageKeys: storageKeys.map((key) => key.toXDR("base64")),
          storageBefore: storageBefore.map((entry) =>
            entry?.toXDR("base64") ?? null
          ),
          storageAfter: storageAfter.map((entry) =>
            entry?.toXDR("base64") ?? null
          ),
          publicApplyRed: red.message,
          publicValidationMatchesCore: true,
        };
        rows.push(row);
        await Deno.writeTextFile(
          config.outputPath + ".jsonl",
          JSON.stringify(row) + "\n",
          { append: true },
        );
      }
    } finally {
      await core?.dispose();
      await env.dispose();
    }
    assertEquals(rows.length, expectedCases);
  });
});
