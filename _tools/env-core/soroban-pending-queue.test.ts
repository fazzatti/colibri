/** Actual pinned Core live Soroban admission; no force, application or full queue claim. */
import { assert, assertEquals } from "@std/assert";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import { hash, Keypair, xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
const config = JSON.parse(await Deno.readTextFile(Deno.args[0])) as {
  synthetic: true;
  protocol: 28 | 29;
  options: CoreEnvOptions;
  outputPath: string;
  caseNames?: string[];
};
assertEquals(config.synthetic, true);
assertEquals(config.options.protocolVersion, config.protocol);
assertEquals(
  config.options.manifest.sha256,
  "1555378719cc9688a781fd40a749b027a6d3a0316a7bbd2cbe9aa74a80c91ab0",
);
const network = "Colibri isolated live Soroban queue";
const keys = Array.from(
  { length: 5 },
  (_, i) => Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(41 + i)),
);
const accountKeys = keys.map((key) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: key.xdrAccountId() }),
  )
);
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("");
function signature(
  key: Keypair,
  taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction,
) {
  return new xdr.DecoratedSignature({
    hint: key.signatureHint(),
    signature: key.sign(
      hash(
        new xdr.TransactionSignaturePayload({
          networkId: hash(network),
          taggedTransaction,
        }).toXDR(),
      ),
    ),
  });
}
function ordinary(
  key: Keypair,
  sequence: bigint,
  bid: number,
  instructions = 100,
  signed = true,
) {
  const tx = new xdr.Transaction({
    sourceAccount: xdr.MuxedAccount.keyTypeEd25519(key.rawPublicKey()),
    fee: 1_000_000 + bid,
    seqNum: sequence + 1n,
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
  return xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({
      tx,
      signatures: signed
        ? [
          signature(
            key,
            xdr.TransactionSignaturePayloadTaggedTransaction.envelopeTypeTx(tx),
          ),
        ]
        : [],
    }),
  );
}
function wrapped(
  inner: xdr.TransactionEnvelope,
  payer: Keypair,
  bid: number,
  signed = true,
) {
  assert(inner.type === "envelopeTypeTx");
  const tx = new xdr.FeeBumpTransaction({
    feeSource: xdr.MuxedAccount.keyTypeEd25519(payer.rawPublicKey()),
    fee: 1_000_000n + BigInt(bid),
    innerTx: xdr.FeeBumpTransactionInnerTx.envelopeTypeTx(inner.value),
    ext: xdr.FeeBumpTransactionExt.v0(),
  });
  return xdr.TransactionEnvelope.envelopeTypeTxFeeBump(
    new xdr.FeeBumpTransactionEnvelope({
      tx,
      signatures: signed
        ? [
          signature(
            payer,
            xdr.TransactionSignaturePayloadTaggedTransaction
              .envelopeTypeTxFeeBump(tx),
          ),
        ]
        : [],
    }),
  );
}
const ids = [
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
assert(
  Deno.args.length === 1 ||
    (Deno.args.length === 2 && Deno.args[1] === "preflight"),
);
if (Deno.args[1] === "preflight") {
  for (const key of keys) {
    for (const bid of [100, 101, 200, 1000, 10000]) {
      const inner = ordinary(key, 43n, bid);
      assertEquals(
        xdr.TransactionEnvelope.fromXDR(inner.toXDR()).toXDR(),
        inner.toXDR(),
      );
      for (const value of [1999, 2000]) wrapped(inner, keys[2], value);
    }
  }
  ordinary(keys[0], 42n, 100, 0xFFFFFFFF);
  console.log(
    JSON.stringify({
      status: "CONSTRUCTED_LIVE_SOROBAN_QUEUE",
      coreStarted: false,
      protocol: config.protocol,
    }),
  );
  Deno.exit(0);
}
const rows: Record<string, unknown>[] = [];
const allNames = [
  "resource-precedence-and-live-eviction",
  "own-source-limiter-precedes-proof",
  "replacement-resource-discount-and-payer",
];
const names = config.caseNames ?? allNames;
assert(
  names.length > 0 && new Set(names).size === names.length &&
    names.every((n) => allNames.includes(n)),
);
const { describe, it, afterAll } = recordColibriTests(import.meta.url);
describe("Actual Core live Soroban queue", () => {
  afterAll(async () =>
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          status: rows.length === names.length
            ? "CORE_LIVE_SOROBAN_QUEUE_REFERENCE_ONLY"
            : "INCOMPLETE",
          protocol: config.protocol,
          network,
          coreBinarySha256: config.options.manifest.sha256,
          referenceOnly: true,
          cases: rows,
        },
        null,
        2,
      ) + "\n",
    )
  );
  for (const name of names) {
    it(name, async () => {
      const core = await CoreEnv.create({
        ...config.options,
        networkPassphrase: network,
        testingHighLimits: false,
      });
      try {
        assert(
          !/^\s*SOROBAN_TRANSACTION_QUEUE_SIZE_MULTIPLIER(?:_FOR_TESTING)?\s*=/m
            .test(await Deno.readTextFile(core.directory + "/core.cfg")),
        );
        await core.upgrade({ baseReserve: 5_000_000 });
        await core.close(BigInt(core.latest().closeTime) + 1n);
        for (const key of keys) await core.createAccount(key, "100");
        const initial = core.latest();
        const configEntries =
          (await core.readLedgerEntries(ids.map((configSettingId) =>
            xdr.LedgerKey.configSetting(
              new xdr.LedgerKeyConfigSetting({ configSettingId }),
            )
          ))).entries;
        const configuration = configEntries.map((entry) => {
          assert(entry?.data.type === "configSetting");
          return {
            entryHex: hex(entry.toXDR()),
            settingHex: hex(entry.data.value.toXDR()),
          };
        });
        const lanes = configEntries.find((e) =>
          e?.data.type === "configSetting" &&
          e.data.value.type === "configSettingContractExecutionLanes"
        );
        assert(
          lanes?.data.type === "configSetting" &&
            lanes.data.value.type === "configSettingContractExecutionLanes",
        );
        assertEquals(lanes.data.value.value.ledgerMaxTxCount, 1);
        const entries = async () =>
          (await core.readLedgerEntries(accountKeys)).entries.map((e) =>
            e ? hex(e.toXDR()) : null
          );
        const before = await entries(), steps: Record<string, unknown>[] = [];
        const submit = async (
          label: string,
          envelope: xdr.TransactionEnvelope,
          status: string,
        ) => {
          const prior = await entries(), ledger = core.latest();
          const submitted = await core.submit(envelope.toXDR("base64"));
          const after = await entries();
          const row = {
            label,
            envelopeHex: hex(envelope.toXDR()),
            status: submitted.status,
            publicHash: submitted.hash,
            resultHex: submitted.error
              ? hex(
                xdr.TransactionResult.fromXDR(submitted.error, "base64")
                  .toXDR(),
              )
              : null,
            accountsAfter: after,
          };
          steps.push(row);
          await Deno.writeTextFile(
            config.outputPath + ".observations.jsonl",
            JSON.stringify({ name, ...row }) + "\n",
            { append: true },
          );
          assertEquals(submitted.status, status, label);
          assertEquals(after, prior);
          assertEquals(core.latest(), ledger);
        };
        const build = (
          index: number,
          bid: number,
          instructions = 100,
          signed = true,
          delta = 0n,
        ) =>
          ordinary(
            keys[index],
            core.account(keys[index].publicKey()).seqNum + delta,
            bid,
            instructions,
            signed,
          );
        const replacementCase =
          name === "replacement-resource-discount-and-payer";
        const a = build(0, replacementCase ? 200 : 100),
          b = build(1, replacementCase ? 100 : 200);
        await submit("first", a, "PENDING");
        await submit("second", b, "PENDING");
        if (name === "resource-precedence-and-live-eviction") {
          await submit(
            "same-source-invalid-resources",
            build(0, 101, 0xFFFFFFFF),
            "ERROR",
          );
          await submit(
            "older-precedes-invalid-resources",
            build(0, 101, 0xFFFFFFFF, true, -1n),
            "ERROR",
          );
          await submit(
            "valid-resources-occupied-source",
            build(0, 101),
            "TRY_AGAIN_LATER",
          );
          await submit(
            "invalid-high-proof",
            build(2, 1000, 100, false),
            "ERROR",
          );
          await submit("original-retained-after-invalid", a, "DUPLICATE");
          await submit("higher-evicts-first", build(2, 1000), "PENDING");
          await submit("evicted-first-banned", a, "TRY_AGAIN_LATER");
          await submit("second-retained", b, "DUPLICATE");
          await submit("equal-low-refusal", build(3, 200), "ERROR");
          await submit("higher-evicts-second", build(3, 1000), "PENDING");
          await submit("equal-high-refusal", build(4, 1000), "ERROR");
        } else if (name === "own-source-limiter-precedes-proof") {
          await submit(
            "underbid-replacement",
            wrapped(a, keys[2], 1999),
            "ERROR",
          );
          await submit(
            "limiter-before-invalid-outer-proof",
            wrapped(a, keys[2], 2000, false),
            "TRY_AGAIN_LATER",
          );
          await submit(
            "own-source-refusal-with-valid-proof",
            wrapped(a, keys[2], 2000),
            "TRY_AGAIN_LATER",
          );
          await submit("original-source-retained", a, "DUPLICATE");
          await submit("other-source-retained", b, "DUPLICATE");
        } else {
          await submit(
            "underbid-replacement",
            wrapped(a, keys[2], 3999),
            "ERROR",
          );
          await submit(
            "invalid-outer-proof",
            wrapped(a, keys[2], 4000, false),
            "ERROR",
          );
          await submit("original-retained-after-invalid", a, "DUPLICATE");
          await submit(
            "replace-and-evict-other-source",
            wrapped(a, keys[2], 4000),
            "PENDING",
          );
          await submit("signed-inner-covered", a, "DUPLICATE");
          await submit("other-source-evicted", b, "TRY_AGAIN_LATER");
          await submit(
            "evict-wrapper-releases-payer",
            build(3, 10000),
            "PENDING",
          );
        }
        rows.push({
          name,
          protocol: config.protocol,
          initialHeaderHex: hex(
            xdr.LedgerHeader.fromXDR(initial.headerXdr, "base64").toXDR(),
          ),
          configuration,
          accountKeys: accountKeys.map((k) =>
            hex(k.toXDR())
          ),
          accountsBefore: before,
          nodePoolLedgerMultiplier: 2,
          steps,
        });
      } finally {
        await core.dispose();
      }
    });
  }
});
