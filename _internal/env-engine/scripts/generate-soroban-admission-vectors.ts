/** Original ordinary Soroban admission against actual isolated Core P28/P29. */
import { assert, assertEquals } from "@std/assert";
import { CoreEnv } from "@colibri/test-tooling/env/core";
import { hash, Keypair, Operation, xdr } from "stellar-sdk";
const output = Deno.args[0],
  binary = Deno.env.get("COLIBRI_CORE_BINARY"),
  manifestPath = Deno.env.get("COLIBRI_CORE_MANIFEST");
assert(output?.startsWith("/") && binary && manifestPath);
const manifest = JSON.parse(await Deno.readTextFile(manifestPath));
assertEquals(
  manifest.sha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
const key = (byte: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(byte));
const source = key(121),
  setupPayer = key(122),
  opSource = key(123),
  extra = key(124),
  missing = key(125);
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("");
type Kind = "invoke" | "extend" | "restore";
type Mode = "master" | "ed" | "hashx" | "payload" | "preauth";
interface Case {
  name: string;
  kind: Kind;
  variant: string;
  rejected?: string;
  mode?: Mode;
  bad?: boolean;
  boundary?: -1 | 0 | 1;
}
const wrapperOnly = Deno.args.includes("--fee-bump-only");
const caseName = (c: Case) => wrapperOnly ? `fee-bump-${c.name}` : c.name;
const cases: Case[] = [];
for (const kind of ["invoke", "extend", "restore"] as const) {
  for (
    const variant of [
      "base",
      "memo",
      "source-muxed",
      "operation-muxed",
      "operation-source",
      "bad-sequence",
      "future-ledger",
      "age",
      "extra-missing",
      "extra-valid",
      "extra-duplicate",
      "missing-proof",
      "unused-proof",
      "low-balance",
      "missing-source",
      "medium-role-partial",
    ] as const
  ) {
    const rejected = variant === "bad-sequence"
      ? "txBadSeq"
      : variant === "future-ledger"
      ? "txTooEarly"
      : variant === "age"
      ? "txBadMinSeqAgeOrGap"
      : ["extra-missing", "missing-proof"].includes(variant)
      ? "txBadAuth"
      : variant === "extra-duplicate"
      ? "txMalformed"
      : variant === "unused-proof"
      ? "txBadAuthExtra"
      : variant === "low-balance"
      ? "txInsufficientBalance"
      : variant === "missing-source"
      ? "txNoAccount"
      : variant === "medium-role-partial" && kind === "invoke"
      ? "txFailed"
      : kind === "invoke" &&
          ["memo", "source-muxed", "operation-muxed"].includes(variant)
      ? "txSorobanInvalid"
      : undefined;
    cases.push({
      name: `${kind}-${variant}`,
      kind,
      variant,
      ...(rejected ? { rejected } : {}),
    });
  }
  for (const mode of ["ed", "hashx", "payload", "preauth"] as const) {
    for (const bad of [false, true]) {
      cases.push({
        name: `${kind}-${mode}-${bad ? "wrong" : "valid"}`,
        kind,
        variant: "signer",
        mode,
        bad,
        ...(bad ? { rejected: "txBadAuth" } : {}),
      });
    }
  }
}
for (
  const variant of [
    "instructions",
    "read-bytes",
    "write-bytes",
    "footprint-count",
    "disk-read-count",
    "write-count",
    "wasm-size",
    "key-size",
    "envelope-size",
  ] as const
) {
  for (const boundary of [-1, 0, 1] as const) {
    cases.push({
      name: `invoke-${variant}-${boundary}`,
      kind: "invoke",
      variant,
      boundary,
      ...(boundary === 1
        ? {
          rejected: variant === "wasm-size" ? "txFailed" : "txSorobanInvalid",
        }
        : {}),
    });
  }
}
for (
  const variant of [
    "negative-resource-fee",
    "excessive-resource-fee",
    "resource-above-full-fee",
    "insufficient-inclusion",
    "insufficient-resource-fee",
    "duplicate-ro",
    "overlap",
    "index-oob",
    "index-duplicate",
    "index-unsorted",
    "index-temporary",
    "index-valid",
    "two-soroban-ops",
    "mixed-ops",
    "missing-data",
    "invalid-legacy-asset",
    "invalid-v2-asset",
    "unsupported-key-offer",
    "unsupported-key-data",
    "unsupported-key-claim",
    "unsupported-key-pool",
    "unsupported-key-config",
    "unsupported-key-ttl",
  ] as const
) {
  cases.push({
    name: `invoke-${variant}`,
    kind: "invoke",
    variant,
    ...(variant === "index-valid" || variant === "invalid-v2-asset" ? {} : {
      rejected: [
          "negative-resource-fee",
          "excessive-resource-fee",
          "resource-above-full-fee",
          "missing-data",
          "two-soroban-ops",
          "mixed-ops",
        ].includes(variant)
        ? "txMalformed"
        : variant === "insufficient-inclusion"
        ? "txInsufficientFee"
        : variant === "invalid-legacy-asset"
        ? "txFailed"
        : "txSorobanInvalid",
    }),
  });
}
for (
  const [kind, variant] of [
    ["extend", "rw"],
    ["extend", "classic-ro"],
    ["extend", "ttl-above"],
    ["restore", "ro"],
    ["restore", "temporary-rw"],
  ] as const
) {
  cases.push({
    name: `${kind}-${variant}`,
    kind,
    variant,
    rejected: "txFailed",
  });
}
if (wrapperOnly) {
  for (
    const variant of [
      "wrapper-minimum-below",
      "wrapper-minimum-at",
      "wrapper-zero-inclusion",
      "wrapper-resource-above-outer",
      "wrapper-negative-fee",
      "wrapper-zero-inner-fee",
      "wrapper-large-resource",
      "wrapper-rate-below",
      "wrapper-rate-at",
      "wrapper-missing-outer-proof",
      "wrapper-wrong-outer-proof",
      "wrapper-unused-outer-proof",
      "wrapper-missing-payer",
      "wrapper-payer-low-balance",
      "wrapper-muxed-payer",
      "wrapper-shared-source-payer",
      "wrapper-reused-inner-proof",
      "wrapper-source-exact-reserve-zero-inner",
      "wrapper-payer-multisig",
      "wrapper-payer-multisig-missing",
      "wrapper-valid-parent-insufficient-resource",
    ]
  ) {
    cases.push({ name: variant, kind: "invoke", variant });
  }
}
if (Deno.args.includes("--list")) {
  console.log(JSON.stringify(cases.map(caseName)));
  Deno.exit(0);
}
const ordinaryReference: {
  cases: { protocol: number; name: string; envelopeHex: string }[];
} | undefined = wrapperOnly
  ? JSON.parse(
    await Deno.readTextFile(
      new URL("../fixtures/soroban-admission-core.json", import.meta.url),
    ),
  )
  : undefined;
const settingsIds = [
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
const accountKey = (who: Keypair) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: who.xdrAccountId() }),
  );
const mux = (who: Keypair, enabled = false) =>
  enabled
    ? xdr.MuxedAccount.keyTypeMuxedEd25519(
      new xdr.MuxedAccountMed25519({ id: 43n, ed25519: who.rawPublicKey() }),
    )
    : xdr.MuxedAccount.keyTypeEd25519(who.rawPublicKey());
const codeKey = (n: number) => {
  const bytes = new Uint8Array(32);
  new DataView(bytes.buffer).setUint32(0, n);
  return xdr.LedgerKey.contractCode(
    new xdr.LedgerKeyContractCode({ hash: bytes }),
  );
};
const dataKey = (length: number, temporary = false) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: xdr.ScAddress.scAddressTypeContract(
        xdr.ContractId.fromXdrObject(new Uint8Array(32).fill(8)),
      ),
      key: xdr.ScVal.scvBytes(new Uint8Array(length)),
      durability: temporary
        ? xdr.ContractDataDurability.temporary
        : xdr.ContractDataDurability.persistent,
    }),
  );
function digest(core: CoreEnv, tx: xdr.Transaction) {
  return hash(new xdr.TransactionSignaturePayload({
    networkId: hash(core.networkPassphrase),
    taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction
      .envelopeTypeTx(tx),
  }).toXDR());
}
function decorate(who: Keypair, bytes: Uint8Array) {
  return new xdr.DecoratedSignature({
    hint: who.signatureHint(),
    signature: who.sign(bytes),
  });
}
async function apply(
  core: CoreEnv,
  operations: xdr.Operation[],
  signers: Keypair[],
) {
  const tx = new xdr.Transaction({
    sourceAccount: mux(setupPayer),
    fee: 100 * operations.length,
    seqNum: core.account(setupPayer.publicKey()).seqNum + 1n,
    cond: xdr.Preconditions.precondNone(),
    memo: xdr.Memo.memoNone(),
    operations,
    ext: xdr.TransactionExt.v0(),
  });
  const envelope = xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({
      tx,
      signatures: [...new Map(signers.map((s) => [s.publicKey(), s])).values()]
        .map((s) => decorate(s, digest(core, tx))),
    }),
  );
  const submitted = await core.submit(envelope.toXDR("base64"));
  assertEquals(submitted.status, "PENDING");
  await core.close(BigInt(core.latest().closeTime) + 1n);
  assertEquals(core.transaction(submitted.hash).status, "SUCCESS");
}
async function state(core: CoreEnv) {
  const keys = [source, setupPayer, opSource, extra, missing].map(accountKey);
  const result = await core.readLedgerEntries(keys);
  return result.entries.flatMap((entry, index) =>
    entry
      ? [{ keyHex: hex(keys[index].toXDR()), entryHex: hex(entry.toXDR()) }]
      : []
  ).sort((a, b) => a.keyHex.localeCompare(b.keyHex));
}
async function configuration(core: CoreEnv) {
  const entries = await core.readLedgerEntries(
    (wrapperOnly
      ? [
        ...settingsIds,
        xdr.ConfigSettingId.configSettingContractExecutionLanes,
        xdr.ConfigSettingId.configSettingContractParallelComputeV0,
      ]
      : settingsIds).map((configSettingId) =>
        xdr.LedgerKey.configSetting(
          new xdr.LedgerKeyConfigSetting({ configSettingId }),
        )
      ),
  );
  return entries.entries.map((entry) => {
    assert(entry?.data.type === "configSetting");
    return entry;
  });
}
const preimage = new TextEncoder().encode(
    "explicit native admission Hash-X proof",
  ),
  payload = new TextEncoder().encode("native payload");
function build(core: CoreEnv, c: Case, settings: xdr.ConfigSettingEntry[]) {
  const v = c.variant, info: Record<string, number> = {};
  for (const setting of settings) {
    switch (setting.type) {
      case "configSettingContractMaxSizeBytes":
        info.wasm = setting.value;
        break;
      case "configSettingContractComputeV0":
        info.instructions = Number(setting.value.txMaxInstructions);
        break;
      case "configSettingContractLedgerCostV0":
        info.readBytes = setting.value.txMaxDiskReadBytes;
        info.writeBytes = setting.value.txMaxWriteBytes;
        info.diskReads = setting.value.txMaxDiskReadEntries;
        info.writes = setting.value.txMaxWriteLedgerEntries;
        break;
      case "configSettingContractLedgerCostExtV0":
        info.footprint = setting.value.txMaxFootprintEntries;
        break;
      case "configSettingContractDataKeySizeBytes":
        info.key = setting.value;
        break;
      case "configSettingContractBandwidthV0":
        info.envelope = setting.value.txMaxSizeBytes;
        break;
      case "configSettingStateArchival":
        info.ttl = setting.value.maxEntryTtl;
        break;
    }
  }
  const boundary = c.boundary ?? 0,
    ro: xdr.LedgerKey[] = [],
    rw: xdr.LedgerKey[] = [];
  let instructions = 100,
    readBytes = 0,
    writeBytes = 0,
    wasmSize = 3,
    padding = 0;
  if (v === "instructions") instructions = info.instructions + boundary;
  if (v === "read-bytes") readBytes = info.readBytes + boundary;
  if (v === "write-bytes") writeBytes = info.writeBytes + boundary;
  if (v === "footprint-count") {
    for (let n = 0; n < info.footprint + boundary; n++) {
      ro.push(codeKey(n));
    }
  }
  if (v === "write-count") {
    for (let n = 0; n < info.writes + boundary; n++) rw.push(codeKey(n));
  }
  if (v === "disk-read-count") {
    for (let n = 0; n < info.diskReads + boundary; n++) {
      const bytes = new Uint8Array(32);
      new DataView(bytes.buffer).setUint32(0, n);
      ro.push(
        xdr.LedgerKey.account(
          new xdr.LedgerKeyAccount({
            accountId: xdr.PublicKey.publicKeyTypeEd25519(bytes),
          }),
        ),
      );
    }
  }
  if (v === "wasm-size") wasmSize = info.wasm + boundary;
  if (v === "key-size") {
    const base = dataKey(0).toXDR().length,
      target = Math.floor(info.key / 4) * 4 + boundary * 4;
    assert(target >= base);
    ro.push(dataKey(target - base));
    info.keyActual = ro[0].toXDR().length;
  }
  if (v === "duplicate-ro") ro.push(codeKey(1), codeKey(1));
  if (v === "overlap") {
    ro.push(codeKey(1));
    rw.push(codeKey(1));
  }
  if (v.startsWith("index-")) {
    rw.push(v === "index-temporary" ? dataKey(0, true) : codeKey(1));
  }
  if (v === "index-unsorted") rw.push(codeKey(2));
  if (v === "rw") rw.push(codeKey(1));
  if (v === "classic-ro") ro.push(accountKey(source));
  if (v === "ro") ro.push(codeKey(1));
  if (v === "temporary-rw") rw.push(dataKey(0, true));
  if (v === "unsupported-key-offer") {
    ro.push(
      xdr.LedgerKey.offer(
        new xdr.LedgerKeyOffer({
          sellerId: source.xdrAccountId(),
          offerId: 1n,
        }),
      ),
    );
  }
  if (v === "unsupported-key-data") {
    ro.push(
      xdr.LedgerKey.data(
        new xdr.LedgerKeyData({
          accountId: source.xdrAccountId(),
          dataName: "k",
        }),
      ),
    );
  }
  if (v === "unsupported-key-claim") {
    ro.push(xdr.LedgerKey.claimableBalance(
      new xdr.LedgerKeyClaimableBalance({
        balanceId: xdr.ClaimableBalanceId.claimableBalanceIdTypeV0(
          new Uint8Array(32),
        ),
      }),
    ));
  }
  if (v === "unsupported-key-pool") {
    ro.push(
      xdr.LedgerKey.liquidityPool(
        new xdr.LedgerKeyLiquidityPool({
          liquidityPoolId: xdr.PoolId.fromXdrObject(new Uint8Array(32)),
        }),
      ),
    );
  }
  if (v === "unsupported-key-config") {
    ro.push(
      xdr.LedgerKey.configSetting(
        new xdr.LedgerKeyConfigSetting({ configSettingId: settingsIds[0] }),
      ),
    );
  }
  if (v === "unsupported-key-ttl") {
    ro.push(
      xdr.LedgerKey.ttl(new xdr.LedgerKeyTtl({ keyHash: new Uint8Array(32) })),
    );
  }
  function envelope() {
    let host: xdr.HostFunction = xdr.HostFunction
      .hostFunctionTypeUploadContractWasm(new Uint8Array(wasmSize));
    if (v === "envelope-size") {
      host = xdr.HostFunction.hostFunctionTypeInvokeContract(
        new xdr.InvokeContractArgs({
          contractAddress: xdr.ScAddress.scAddressTypeContract(
            xdr.ContractId.fromXdrObject(new Uint8Array(32).fill(8)),
          ),
          functionName: "noop",
          args: [xdr.ScVal.scvBytes(new Uint8Array(padding))],
        }),
      );
    }
    if (v === "invalid-legacy-asset" || v === "invalid-v2-asset") {
      const contractIdPreimage = xdr.ContractIdPreimage
        .contractIdPreimageFromAsset(xdr.Asset.assetTypeCreditAlphanum4(
          new xdr.AlphaNum4({
            assetCode: new Uint8Array([33, 0, 0, 0]),
            issuer: source.xdrAccountId(),
          }),
        ));
      const executable = xdr.ContractExecutable
        .contractExecutableStellarAsset();
      host = v === "invalid-legacy-asset"
        ? xdr.HostFunction.hostFunctionTypeCreateContract(
          new xdr.CreateContractArgs({ contractIdPreimage, executable }),
        )
        : xdr.HostFunction.hostFunctionTypeCreateContractV2(
          new xdr.CreateContractArgsV2({
            contractIdPreimage,
            executable,
            constructorArgs: [],
          }),
        );
    }
    const body = c.kind === "invoke"
      ? xdr.OperationBody.invokeHostFunction(
        new xdr.InvokeHostFunctionOp({ hostFunction: host, auth: [] }),
      )
      : c.kind === "extend"
      ? xdr.OperationBody.extendFootprintTtl(
        new xdr.ExtendFootprintTtlOp({
          ext: xdr.ExtensionPoint.v0(),
          extendTo: v === "ttl-above" ? info.ttl : 1,
        }),
      )
      : xdr.OperationBody.restoreFootprint(
        new xdr.RestoreFootprintOp({ ext: xdr.ExtensionPoint.v0() }),
      );
    const op = new xdr.Operation({
      sourceAccount: v === "operation-source"
        ? mux(opSource)
        : v === "operation-muxed"
        ? mux(source, true)
        : null,
      body,
    });
    const who = v === "missing-source" ? missing : source;
    const extraSigners = v.startsWith("extra-")
      ? [xdr.SignerKey.signerKeyTypeEd25519(extra.rawPublicKey())]
      : [];
    if (v === "extra-duplicate") extraSigners.push(extraSigners[0]);
    const indices = v === "index-oob"
      ? [1]
      : v === "index-duplicate"
      ? [0, 0]
      : v === "index-unsorted"
      ? [1, 0]
      : v.startsWith("index-")
      ? [0]
      : null;
    const allowance = v === "wrapper-large-resource"
      ? 4_294_967_296n
      : v === "negative-resource-fee"
      ? -1n
      : v === "excessive-resource-fee"
      ? (1n << 50n) + 1n
      : [
          "insufficient-resource-fee",
          "wrapper-valid-parent-insufficient-resource",
        ].includes(v)
      ? 0n
      : 1_000_000_000n;
    const tx = new xdr.Transaction({
      sourceAccount: mux(who, v === "source-muxed"),
      fee: [
          "wrapper-zero-inner-fee",
          "wrapper-source-exact-reserve-zero-inner",
          "wrapper-large-resource",
        ].includes(v)
        ? 0
        : ["wrapper-rate-below", "wrapper-rate-at"].includes(v)
        ? 1_000_001_000
        : v === "resource-above-full-fee"
        ? 999_999_999
        : v === "insufficient-inclusion"
        ? 1_000_000_099
        : 1_000_000_100,
      seqNum: v === "missing-source"
        ? 1n
        : core.account(source.publicKey()).seqNum + 1n +
          (v === "bad-sequence" ? 1n : 0n),
      cond: xdr.Preconditions.precondV2(
        new xdr.PreconditionsV2({
          timeBounds: null,
          ledgerBounds: v === "future-ledger"
            ? new xdr.LedgerBounds({
              minLedger: core.latest().sequence + 10,
              maxLedger: 0,
            })
            : null,
          minSeqNum: null,
          minSeqAge: v === "age" ? 18_446_744_073_709_551_615n : 0n,
          minSeqLedgerGap: 0,
          extraSigners,
        }),
      ),
      memo: v === "memo" ? xdr.Memo.memoId(9n) : xdr.Memo.memoNone(),
      operations: v === "two-soroban-ops"
        ? [op, op]
        : v === "mixed-ops"
        ? [op, Operation.setOptions({})]
        : [op],
      ext: v === "missing-data"
        ? xdr.TransactionExt.v0()
        : xdr.TransactionExt.sorobanData(
          new xdr.SorobanTransactionData({
            ext: indices
              ? xdr.SorobanTransactionDataExt.resourceExt(
                new xdr.SorobanResourcesExtV0({
                  archivedSorobanEntries: indices,
                }),
              )
              : xdr.SorobanTransactionDataExt.v0(),
            resources: new xdr.SorobanResources({
              footprint: new xdr.LedgerFootprint({
                readOnly: ro,
                readWrite: rw,
              }),
              instructions,
              diskReadBytes: readBytes,
              writeBytes,
            }),
            resourceFee: allowance,
          }),
        ),
    });
    const message = digest(core, tx);
    let signatures = c.mode === "preauth" ? [] : c.mode === "hashx"
      ? [
        new xdr.DecoratedSignature({
          hint: hash(preimage).slice(-4),
          signature: c.bad ? new Uint8Array([8]) : preimage,
        }),
      ]
      : c.mode === "payload"
      ? [
        new xdr.DecoratedSignature({
          hint: extra.signatureHint().map((n, i) => n ^ payload.slice(-4)[i]),
          signature: extra.sign(c.bad ? message : payload),
        }),
      ]
      : [
        decorate(
          c.mode === "ed" ? extra : who,
          c.bad ? new Uint8Array(32) : message,
        ),
      ];
    if (v === "missing-proof") signatures = [];
    if (v === "unused-proof" || v === "extra-valid") {
      signatures.push(decorate(extra, message));
    }
    if (v === "operation-source") signatures.push(decorate(opSource, message));
    return xdr.TransactionEnvelope.envelopeTypeTx(
      new xdr.TransactionV1Envelope({ tx, signatures }),
    );
  }
  if (v === "envelope-size") {
    const base = envelope().toXDR().length,
      target = Math.floor(info.envelope / 4) * 4 + boundary * 4;
    assert(target >= base);
    padding = target - base;
    info.envelopeActual = envelope().toXDR().length;
    assertEquals(info.envelopeActual, target);
  }
  return { envelope: envelope(), limits: info };
}
async function configure(
  core: CoreEnv,
  c: Case,
  envelope: xdr.TransactionEnvelope,
) {
  if (c.variant === "medium-role-partial") {
    await apply(core, [
      Operation.setOptions({
        source: source.publicKey(),
        lowThreshold: 1,
        medThreshold: 2,
        highThreshold: 2,
        signer: { ed25519PublicKey: extra.publicKey(), weight: 1 },
      }),
    ], [setupPayer, source]);
    return;
  }
  if (!c.mode) return;
  let signer: xdr.SignerKey = xdr.SignerKey.signerKeyTypeEd25519(
    extra.rawPublicKey(),
  );
  if (c.mode === "hashx") {
    signer = xdr.SignerKey.signerKeyTypeHashX(hash(preimage));
  }
  if (c.mode === "payload") {
    signer = xdr.SignerKey.signerKeyTypeEd25519SignedPayload(
      new xdr.SignerKeyEd25519SignedPayload({
        ed25519: extra.rawPublicKey(),
        payload,
      }),
    );
  }
  if (c.mode === "preauth") {
    assert(envelope.type === "envelopeTypeTx");
    signer = xdr.SignerKey.signerKeyTypePreAuthTx(
      c.bad ? new Uint8Array(32).fill(8) : digest(core, envelope.value.tx),
    );
  }
  const op = Operation.setOptions({
    source: source.publicKey(),
    masterWeight: 0,
    lowThreshold: 2,
    medThreshold: 2,
    highThreshold: 2,
    signer: { ed25519PublicKey: extra.publicKey(), weight: 2 },
  }).toXdrObject();
  assert(op.body.type === 5);
  op.body.setOptionsOp.signer = new xdr.Signer({ key: signer, weight: 2 })
    .toXdrObject();
  await apply(core, [xdr.Operation.fromXdrObject(op)], [setupPayer, source]);
}
function expected(c: Case): {
  outer?: string;
  inner?: string;
  status?: "TRY_AGAIN_LATER";
} {
  if (!wrapperOnly) return { outer: c.rejected };
  const v = c.variant;
  if (["two-soroban-ops", "mixed-ops"].includes(v)) {
    // Fresh queue count2 is exceeded by inner ops2 + wrapper1 before
    // checkValidForOverlay can return the later nested malformed result.
    return { status: "TRY_AGAIN_LATER" };
  }
  if (v === "insufficient-resource-fee") return { outer: "txInsufficientFee" };
  if (v === "wrapper-valid-parent-insufficient-resource") {
    return { outer: "txFeeBumpInnerFailed", inner: "txSorobanInvalid" };
  }
  if (
    [
      "negative-resource-fee",
      "excessive-resource-fee",
      "missing-data",
      "wrapper-resource-above-outer",
      "wrapper-negative-fee",
    ].includes(v)
  ) return { outer: "txMalformed" };
  if (
    ["wrapper-minimum-below", "wrapper-zero-inclusion", "wrapper-rate-below"]
      .includes(v)
  ) return { outer: "txInsufficientFee" };
  if (
    [
      "wrapper-missing-outer-proof",
      "wrapper-wrong-outer-proof",
      "wrapper-reused-inner-proof",
      "wrapper-payer-multisig-missing",
    ].includes(v)
  ) return { outer: "txBadAuth" };
  if (v === "wrapper-unused-outer-proof") return { outer: "txBadAuthExtra" };
  if (v === "wrapper-missing-payer") return { outer: "txNoAccount" };
  if (v === "wrapper-payer-low-balance") {
    return { outer: "txInsufficientBalance" };
  }
  if (
    ["resource-above-full-fee", "insufficient-inclusion", "low-balance"]
      .includes(v)
  ) return {};
  if (v.startsWith("wrapper-")) {
    assert(
      [
        "wrapper-minimum-at",
        "wrapper-zero-inner-fee",
        "wrapper-large-resource",
        "wrapper-rate-at",
        "wrapper-muxed-payer",
        "wrapper-shared-source-payer",
        "wrapper-source-exact-reserve-zero-inner",
        "wrapper-payer-multisig",
      ].includes(v),
      "every new wrapper variant has an explicit expectation",
    );
    return {};
  }
  return c.rejected ? { outer: "txFeeBumpInnerFailed", inner: c.rejected } : {};
}
function wrap(core: CoreEnv, c: Case, envelope: xdr.TransactionEnvelope) {
  assert(envelope.type === "envelopeTypeTx");
  const inner = envelope.value, v = c.variant;
  const owner = v === "wrapper-missing-payer"
    ? missing
    : ["wrapper-shared-source-payer", "wrapper-reused-inner-proof"].includes(v)
    ? source
    : setupPayer;
  const resource = inner.tx.ext.type === "sorobanData"
    ? inner.tx.ext.value.resourceFee
    : 0n;
  const count = BigInt(inner.tx.operations.length + 1);
  let fee = resource + 100n * count;
  if (v === "wrapper-minimum-below") fee = resource + 199n;
  if (v === "wrapper-zero-inclusion") fee = resource;
  if (v === "wrapper-resource-above-outer") fee = resource - 1n;
  if (v === "wrapper-negative-fee") fee = -1n;
  if (v === "wrapper-rate-below") fee = resource + 1999n;
  if (v === "wrapper-rate-at") fee = resource + 2000n;
  if (v === "wrapper-valid-parent-insufficient-resource") {
    fee = 2n * BigInt(inner.tx.fee);
  }
  const tx = new xdr.FeeBumpTransaction({
    feeSource: mux(owner, v === "wrapper-muxed-payer"),
    fee,
    innerTx: xdr.FeeBumpTransactionInnerTx.envelopeTypeTx(inner),
    ext: xdr.FeeBumpTransactionExt.v0(),
  });
  const message = hash(
    new xdr.TransactionSignaturePayload({
      networkId: hash(core.networkPassphrase),
      taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction
        .envelopeTypeTxFeeBump(tx),
    }).toXDR(),
  );
  let signatures = [
    decorate(
      owner,
      v === "wrapper-wrong-outer-proof" ? digest(core, inner.tx) : message,
    ),
  ];
  if (v === "wrapper-missing-outer-proof") signatures = [];
  if (v === "wrapper-reused-inner-proof") signatures = [...inner.signatures];
  if (v === "wrapper-unused-outer-proof" || v === "wrapper-payer-multisig") {
    signatures.push(decorate(extra, message));
  }
  return xdr.TransactionEnvelope.envelopeTypeTxFeeBump(
    new xdr.FeeBumpTransactionEnvelope({ tx, signatures }),
  );
}
async function configureWrapper(core: CoreEnv, c: Case) {
  if (
    ["wrapper-payer-multisig", "wrapper-payer-multisig-missing"].includes(
      c.variant,
    )
  ) {
    await apply(core, [
      Operation.setOptions({
        source: setupPayer.publicKey(),
        masterWeight: 1,
        lowThreshold: 2,
        medThreshold: 2,
        highThreshold: 2,
        signer: { ed25519PublicKey: extra.publicKey(), weight: 1 },
      }),
    ], [setupPayer]);
  }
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
      emitClassicEvents: true,
      networkPassphrase:
        "Colibri original ordinary Soroban admission; isolated synthetic ledger only",
    });
    try {
      if (wrapperOnly) {
        const nodeConfiguration = await Deno.readTextFile(
          core.directory + "/core.cfg",
        );
        assert(
          !/^\s*SOROBAN_TRANSACTION_QUEUE_SIZE_MULTIPLIER(?:_FOR_TESTING)?\s*=/m
            .test(nodeConfiguration),
          "pinned Core default multiplier2 must not be overridden",
        );
      }
      await core.upgrade({ baseReserve: 5_000_000 });
      await core.close(BigInt(core.latest().closeTime) + 1n);
      for (const who of [source, setupPayer, opSource]) {
        await core.createAccount(
          who,
          (who === source &&
              ["low-balance", "wrapper-source-exact-reserve-zero-inner"]
                .includes(c.variant)) ||
            (who === setupPayer && c.variant === "wrapper-payer-low-balance")
            ? "1"
            : "1000",
        );
      }
      const initialConfig = await configuration(core),
        values = initialConfig.map((e) => {
          assert(e.data.type === "configSetting");
          return e.data.value;
        });
      const built = build(core, c, values);
      if (protocol === 28 && c.name === "invoke-resource-above-full-fee") {
        assertEquals(
          hex(hash(built.envelope.toXDR())),
          "537b5ed6ebe03dbee9f7818e298f2590861b28d26d36d205bc3f87832fe8ba10",
          "retain exact original failing signed wire while fixing queue phase semantics",
        );
      }
      if (wrapperOnly && !c.variant.startsWith("wrapper-")) {
        const original = ordinaryReference!.cases.find((r) =>
          r.protocol === protocol && r.name === c.name
        );
        assert(original, "every original ordinary inner input retained");
        assertEquals(
          hex(built.envelope.toXDR()),
          original.envelopeHex,
          "original signed inner proof/body is unchanged",
        );
      }
      await configure(core, c, built.envelope);
      if (wrapperOnly) await configureWrapper(core, c);
      assertEquals(
        hex(build(core, c, values).envelope.toXDR()),
        hex(built.envelope.toXDR()),
        "same original signed wire after signer setup",
      );
      const before = core.latest(),
        beforeTransaction = await state(core),
        config = await configuration(core);
      const envelope = wrapperOnly
        ? wrap(core, c, built.envelope)
        : built.envelope;
      if (
        wrapperOnly && protocol === 28 &&
        c.name === "invoke-insufficient-resource-fee"
      ) {
        assertEquals(
          hex(hash(envelope.toXDR())),
          "bfa6620eef9ef2bbcc36223b44280cf73fe7099b62f4f83ee2096c1531ba58ff",
          "retain original parent-rate failure; the valid-parent resource case is separate",
        );
      }
      const expectation = expected(c);
      if (wrapperOnly && protocol === 28 && c.variant === "two-soroban-ops") {
        assertEquals(
          hex(hash(envelope.toXDR())),
          "0b3a90c9f4a786c420bd3f649ff7f9c9b69f82ba1fbd23cd4c2b97e57cce95e9",
          "retain original capacity-failing full signed wire and bids",
        );
      }
      const submitted = await core.submit(envelope.toXDR("base64"));
      const row = {
        protocol,
        name: caseName(c),
        kind: c.kind,
        variant: c.variant,
        limits: built.limits,
        networkIdHex: hex(hash(core.networkPassphrase)),
        baseReserve: 5_000_000,
        admission: {
          ledger: before.sequence,
          validationLedger: before.sequence + 1,
          timestamp: before.closeTime,
          headerHex: hex(
            xdr.LedgerHeader.fromXDR(before.headerXdr, "base64").toXDR(),
          ),
        },
        beforeTransaction,
        configuration: config.map((e) => ({
          entryHex: hex(e.toXDR()),
          settingHex: hex(e.data.value.toXDR()),
        })),
        envelopeHex: hex(envelope.toXDR()),
        ...(wrapperOnly
          ? {
            innerEnvelopeHex: hex(built.envelope.toXDR()),
            innerResourceBytes: built.envelope.toXDR().length,
            outerWireBytes: envelope.toXDR().length,
            queuePolicy: {
              emptyPool: true,
              poolLedgerMultiplier: 2,
              multiplierSource:
                "Core a9d72b0 Config.cpp default; generated config has no override",
            },
          }
          : {}),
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
      assertEquals(
        submitted.status,
        expectation.status ?? (expectation.outer ? "ERROR" : "PENDING"),
        caseName(c),
      );
      if (expectation.outer) {
        assert(submitted.error);
        assertEquals(
          xdr.TransactionResult.fromXDR(submitted.error, "base64").result.type,
          expectation.outer,
          caseName(c),
        );
      }
      if (!expectation.outer) {
        assertEquals(
          submitted.error,
          undefined,
          "no fabricated result on pending or retry",
        );
      }
      if (expectation.inner) {
        assert(submitted.error);
        const result =
          xdr.TransactionResult.fromXDR(submitted.error, "base64").result;
        assert(result.type === "txFeeBumpInnerFailed");
        assertEquals(
          result.value.result.result.type,
          expectation.inner,
          caseName(c),
        );
        assertEquals(
          result.value.result.feeCharged,
          0n,
          "native P28/P29 inner quote remains zero",
        );
      }
      assertEquals(
        core.latest(),
        before,
        "submission never closes or mutates ledger",
      );
      assertEquals(
        await state(core),
        beforeTransaction,
        "neither accepted nor rejected admission charges or cleans signers",
      );
      rows.push(row);
      console.log(
        `P${protocol} ${caseName(c)}: ${submitted.status}${
          expectation.outer ? "/" + expectation.outer : ""
        }`,
      );
    } catch (error) {
      await Deno.writeTextFile(
        output + ".failure.json",
        JSON.stringify(
          {
            protocol,
            name: caseName(c),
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
      ...(wrapperOnly ? { inputMode: "fee-bump" } : {}),
      scope: wrapperOnly
        ? "Original full signed Soroban fee-bump admission: unchanged127 original inner cases plus21 parent-specific variants. Fresh empty pool capacity is checked before protocol validation; original multi-op wrappers retain TRY_AGAIN_LATER with no result. Original parent-rate failure retained and separate valid-parent resource-floor case added. Actual positive PENDING and exact full/nested rejected results and unchanged ledger/account state. No complete pending/bans/eviction/aging, application/refund/simulation/public claim."
        : "Original ordinary Soroban submission admission only: exact actual rejected TransactionResult, actual positive PENDING and unchanged ledger/accounts; native config capture and original signed proofs. No simulation/application/fee-bump/host/public/Mainnet-default parity claim.",
      casesPerProtocol: cases.length,
      caseNames: cases.map(caseName),
      cases: rows,
    },
    null,
    2,
  ) + "\n",
  { createNew: true },
);
console.log(`Wrote ${rows.length} original Soroban admission cases`);
