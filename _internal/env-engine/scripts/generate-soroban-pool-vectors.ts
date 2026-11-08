/** Actual pinned Core fresh-empty-pool bounds; no application/complete queue claim. */
import { assert, assertEquals } from "@std/assert";
import { CoreEnv } from "@colibri/test-tooling/env/core";
import { hash, Keypair, xdr } from "stellar-sdk";

const output = Deno.args[0],
  binary = Deno.env.get("COLIBRI_CORE_BINARY"),
  manifestPath = Deno.env.get("COLIBRI_CORE_MANIFEST");
assert(output?.startsWith("/") && binary && manifestPath);
const manifest = JSON.parse(await Deno.readTextFile(manifestPath));
assertEquals(
  manifest.sha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
const source = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(131)),
  payer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(132));
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("");
const multiplierSource =
  "Core a9d72b0 Config.cpp default; generated config has no override";
type Kind = "invoke" | "extend" | "restore";
type Mode = "ordinary" | "fee-bump";
interface Case {
  name: string;
  kind: Kind;
  mode: Mode;
  dimension: number;
  offset: -1 | 0 | 1;
}
const dimensions = [
  "count",
  "instructions",
  "bytes",
  "read-bytes",
  "write-bytes",
  "disk-reads",
  "writes",
];
const cases: Case[] = [];
for (const kind of ["invoke", "extend", "restore"] as const) {
  for (const offset of [-1, 0, 1] as const) {
    const mode = offset === -1 ? "ordinary" : "fee-bump";
    cases.push({
      name: mode + "-" + kind + "-count-" + offset,
      kind,
      mode,
      dimension: 0,
      offset,
    });
  }
  for (let dimension = 1; dimension < 7; dimension++) {
    for (const mode of ["ordinary", "fee-bump"] as const) {
      for (const offset of [-1, 0, 1] as const) {
        cases.push({
          name: mode + "-" + kind + "-" + dimensions[dimension] + "-" + offset,
          kind,
          mode,
          dimension,
          offset,
        });
      }
    }
  }
}
const catalog = JSON.parse(
  await Deno.readTextFile(
    new URL("../fixtures/soroban-pool-cases.json", import.meta.url),
  ),
);
assertEquals(cases.length, 117);
assertEquals(cases.map((c) => c.name), catalog);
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
async function configuration(core: CoreEnv) {
  const result = await core.readLedgerEntries(
    ids.map((configSettingId) =>
      xdr.LedgerKey.configSetting(
        new xdr.LedgerKeyConfigSetting({ configSettingId }),
      )
    ),
  );
  return result.entries.map((entry) => {
    assert(entry?.data.type === "configSetting");
    return entry;
  });
}
function poolLimits(settings: xdr.ConfigSettingEntry[]) {
  const limits = new Array<number>(7), seen = new Set<string>();
  let instructions: bigint | undefined, clusters: number | undefined;
  for (const setting of settings) {
    seen.add(setting.type);
    switch (setting.type) {
      case "configSettingContractExecutionLanes":
        limits[0] = setting.value.ledgerMaxTxCount;
        break;
      case "configSettingContractComputeV0":
        instructions = setting.value.ledgerMaxInstructions;
        break;
      case "configSettingContractParallelComputeV0":
        clusters = setting.value.ledgerMaxDependentTxClusters;
        break;
      case "configSettingContractBandwidthV0":
        limits[2] = setting.value.ledgerMaxTxsSizeBytes;
        break;
      case "configSettingContractLedgerCostV0":
        limits[3] = setting.value.ledgerMaxDiskReadBytes;
        limits[4] = setting.value.ledgerMaxWriteBytes;
        limits[5] = setting.value.ledgerMaxDiskReadEntries;
        limits[6] = setting.value.ledgerMaxWriteLedgerEntries;
        break;
    }
  }
  assertEquals(seen.size, 15);
  assert(instructions !== undefined && clusters !== undefined);
  // Fixture integers must remain exactly representable; no silent float oracle.
  const compute = instructions * BigInt(Math.max(clusters, 1));
  assert(compute >= 0n && compute <= BigInt(Number.MAX_SAFE_INTEGER) / 2n);
  limits[1] = Number(compute);
  assert(
    Array.from(limits).every((n) =>
      Number.isSafeInteger(n) && n > 0 && n < Number.MAX_SAFE_INTEGER / 2
    ),
  );
  return limits.map((n) => n * 2);
}
const codeKey = (n: number) => {
  const bytes = new Uint8Array(32);
  new DataView(bytes.buffer).setUint32(0, n);
  return xdr.LedgerKey.contractCode(
    new xdr.LedgerKeyContractCode({ hash: bytes }),
  );
};
const accountKey = (who: Keypair) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: who.xdrAccountId() }),
  );
const dataKey = (length: number) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: xdr.ScAddress.scAddressTypeContract(
        xdr.ContractId.fromXdrObject(new Uint8Array(32).fill(8)),
      ),
      key: xdr.ScVal.scvBytes(new Uint8Array(length)),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
function signature(who: Keypair, message: Uint8Array) {
  return new xdr.DecoratedSignature({
    hint: who.signatureHint(),
    signature: who.sign(message),
  });
}
function payload(
  core: CoreEnv,
  taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction,
) {
  return hash(
    new xdr.TransactionSignaturePayload({
      networkId: hash(core.networkPassphrase),
      taggedTransaction,
    }).toXDR(),
  );
}
function build(core: CoreEnv, c: Case, limits: number[], padding = 0) {
  const target = limits[c.dimension] + c.offset * (c.dimension === 2 ? 4 : 1);
  let instructions = 100, diskReadBytes = 0, writeBytes = 0;
  const readOnly: xdr.LedgerKey[] = [], readWrite: xdr.LedgerKey[] = [];
  if (c.dimension === 1) instructions = target;
  if (c.dimension === 3) diskReadBytes = target;
  if (c.dimension === 4) writeBytes = target;
  if (c.dimension === 2) {
    (c.kind === "restore" ? readWrite : readOnly).push(dataKey(padding));
  }
  if (c.dimension === 5) {
    for (let n = 0; n < target; n++) {
      if (c.kind === "restore") readWrite.push(codeKey(n));
      else {readOnly.push(
          accountKey(
            Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(150 + n)),
          ),
        );}
    }
  }
  if (c.dimension === 6) {
    for (let n = 0; n < target; n++) readWrite.push(codeKey(n));
  }
  let body: xdr.OperationBody;
  if (c.kind === "invoke") {
    body = xdr.OperationBody.invokeHostFunction(
      new xdr.InvokeHostFunctionOp({
        hostFunction: xdr.HostFunction.hostFunctionTypeUploadContractWasm(
          new Uint8Array([1, 2, 3]),
        ),
        auth: [],
      }),
    );
  } else if (c.kind === "extend") {
    body = xdr.OperationBody.extendFootprintTtl(
      new xdr.ExtendFootprintTtlOp({
        ext: xdr.ExtensionPoint.v0(),
        extendTo: 1,
      }),
    );
  } else {body = xdr.OperationBody.restoreFootprint(
      new xdr.RestoreFootprintOp({ ext: xdr.ExtensionPoint.v0() }),
    );}
  const op = new xdr.Operation({ sourceAccount: null, body });
  const tx = new xdr.Transaction({
    sourceAccount: xdr.MuxedAccount.keyTypeEd25519(source.rawPublicKey()),
    fee: 1_000_000_100,
    seqNum: core.account(source.publicKey()).seqNum + 1n,
    cond: xdr.Preconditions.precondNone(),
    memo: xdr.Memo.memoNone(),
    operations: c.dimension === 0 && c.offset === 1 ? [op, op] : [op],
    ext: xdr.TransactionExt.sorobanData(
      new xdr.SorobanTransactionData({
        ext: xdr.SorobanTransactionDataExt.v0(),
        resources: new xdr.SorobanResources({
          footprint: new xdr.LedgerFootprint({ readOnly, readWrite }),
          instructions,
          diskReadBytes,
          writeBytes,
        }),
        resourceFee: 1_000_000_000n,
      }),
    ),
  });
  const inner = new xdr.TransactionV1Envelope({
    tx,
    signatures: [
      signature(
        source,
        payload(
          core,
          xdr.TransactionSignaturePayloadTaggedTransaction.envelopeTypeTx(tx),
        ),
      ),
    ],
  });
  const innerEnvelope = xdr.TransactionEnvelope.envelopeTypeTx(inner);
  let envelope: xdr.TransactionEnvelope = innerEnvelope;
  if (c.mode === "fee-bump") {
    const outer = new xdr.FeeBumpTransaction({
      feeSource: xdr.MuxedAccount.keyTypeEd25519(payer.rawPublicKey()),
      fee: 1_000_000_000n + 100n * BigInt(tx.operations.length + 1),
      innerTx: xdr.FeeBumpTransactionInnerTx.envelopeTypeTx(inner),
      ext: xdr.FeeBumpTransactionExt.v0(),
    });
    envelope = xdr.TransactionEnvelope.envelopeTypeTxFeeBump(
      new xdr.FeeBumpTransactionEnvelope({
        tx: outer,
        signatures: [
          signature(
            payer,
            payload(
              core,
              xdr.TransactionSignaturePayloadTaggedTransaction
                .envelopeTypeTxFeeBump(outer),
            ),
          ),
        ],
      }),
    );
  }
  const reads = c.kind === "restore"
    ? readWrite.length
    : readOnly.filter((key) => key.type === "account").length;
  const resources = [
    c.mode === "fee-bump" ? tx.operations.length + 1 : 1,
    instructions,
    innerEnvelope.toXDR().length,
    diskReadBytes,
    writeBytes,
    reads,
    readWrite.length,
  ];
  return { envelope, innerEnvelope, resources, target };
}
async function state(core: CoreEnv) {
  const keys = [source, payer].map(accountKey),
    entries = await core.readLedgerEntries(keys);
  return entries.entries.flatMap((entry, index) =>
    entry
      ? [{ keyHex: hex(keys[index].toXDR()), entryHex: hex(entry.toXDR()) }]
      : []
  )
    .sort((a, b) => a.keyHex.localeCompare(b.keyHex));
}
await Deno.writeTextFile(output + ".rows.jsonl", "", { createNew: true });
const rows: Record<string, unknown>[] = [];
for (const protocol of [28, 29]) {
  for (const c of cases) {
    const core = await CoreEnv.create({
      binary,
      manifest,
      protocolVersion: protocol,
      testingHighLimits: false,
      networkPassphrase:
        "Colibri empty Soroban pool; isolated synthetic ledger only",
    });
    try {
      assert(
        !/^\s*SOROBAN_TRANSACTION_QUEUE_SIZE_MULTIPLIER(?:_FOR_TESTING)?\s*=/m
          .test(await Deno.readTextFile(core.directory + "/core.cfg")),
      );
      await core.upgrade({ baseReserve: 5_000_000 });
      await core.close(BigInt(core.latest().closeTime) + 1n);
      for (const who of [source, payer]) await core.createAccount(who, "1000");
      const config = await configuration(core),
        settings = config.map((entry) => {
          assert(entry.data.type === "configSetting");
          return entry.data.value;
        }),
        limits = poolLimits(settings);
      assertEquals(
        limits[0],
        2,
        "count boundaries require normal pinned fresh-world count1 * multiplier2",
      );
      let built = build(core, c, limits);
      if (c.dimension === 2) {
        const padding = built.target - built.resources[2];
        assert(padding >= 0 && padding % 4 === 0);
        built = build(core, c, limits, padding);
      }
      assertEquals(
        built.resources[c.dimension],
        built.target,
        "actual encoded boundary, not JSON/base64 length",
      );
      const before = core.latest(), beforeTransaction = await state(core);
      const submitted = await core.submit(built.envelope.toXDR("base64"));
      const row = {
        protocol,
        name: c.name,
        kind: c.kind,
        inputMode: c.mode,
        dimension: c.dimension,
        offset: c.offset,
        resources: built.resources,
        poolLimits: limits,
        networkIdHex: hex(hash(core.networkPassphrase)),
        baseReserve: 5_000_000,
        queuePolicy: {
          emptyPool: true,
          poolLedgerMultiplier: 2,
          multiplierSource,
        },
        admission: {
          ledger: before.sequence,
          validationLedger: before.sequence + 1,
          timestamp: before.closeTime,
          headerHex: hex(
            xdr.LedgerHeader.fromXDR(before.headerXdr, "base64").toXDR(),
          ),
        },
        beforeTransaction,
        configuration: config.map((entry) => {
          assert(entry.data.type === "configSetting");
          return {
            entryHex: hex(entry.toXDR()),
            settingHex: hex(entry.data.value.toXDR()),
          };
        }),
        envelopeHex: hex(built.envelope.toXDR()),
        innerEnvelopeHex: hex(built.innerEnvelope.toXDR()),
        innerResourceBytes: built.innerEnvelope.toXDR().length,
        outerWireBytes: built.envelope.toXDR().length,
        status: submitted.status,
        resultHex: submitted.error
          ? hex(
            xdr.TransactionResult.fromXDR(submitted.error, "base64").toXDR(),
          )
          : null,
      };
      await Deno.writeTextFile(
        output + ".rows.jsonl",
        JSON.stringify(row) + "\n",
        { append: true },
      );
      assert(
        ["PENDING", "ERROR", "TRY_AGAIN_LATER"].includes(submitted.status),
      );
      const exceeds = built.resources.some((value, index) =>
        value > limits[index]
      );
      assertEquals(
        submitted.status === "TRY_AGAIN_LATER",
        exceeds,
        "all seven actual dimensions, including coupled restore reads/writes",
      );
      assertEquals(
        typeof submitted.error === "string",
        submitted.status === "ERROR",
        "no fabricated result on pending/retry",
      );
      assertEquals(core.latest(), before, "no close/ledger mutation");
      assertEquals(
        await state(core),
        beforeTransaction,
        "no account/fee/sequence/signer mutation",
      );
      rows.push(row);
      console.log("P" + protocol + " " + c.name + ": " + submitted.status);
    } catch (error) {
      await Deno.writeTextFile(
        output + ".failure.json",
        JSON.stringify(
          {
            protocol,
            name: c.name,
            error: String(error),
            latest: core.latest(),
          },
          null,
          2,
        ) + "\n",
        { createNew: true },
      );
      throw error;
    } finally {
      await core.dispose();
    }
  }
}
await Deno.writeTextFile(
  output,
  JSON.stringify(
    {
      schema: 1,
      coreRevision: "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7",
      coreSha256: manifest.sha256,
      testingHighLimits: false,
      inputMode: "fresh-empty-pool-boundaries",
      casesPerProtocol: cases.length,
      caseNames: cases.map((c) => c.name),
      cases: rows,
      scope:
        "Actual fresh-empty Soroban pool only: ordinary/full-wrapper, all three operations, all seven declared dimensions, exact errors/pending/retry and unchanged ledger/account state. XDR byte boundaries nearest multiples of4; restore reads/writes remain coupled. No application, complete pending/bans/aging/eviction, selection or public claim.",
    },
    null,
    2,
  ) + "\n",
  { createNew: true },
);
