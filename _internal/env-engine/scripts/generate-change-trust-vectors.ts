/** Exact original Core ChangeTrust witnesses; private bounded outputs only. */
import { assert, assertEquals } from "@std/assert";
import {
  CoreEnv,
  type CoreStateSnapshot,
} from "@colibri/test-tooling/env/core";
import {
  Asset,
  hash,
  Keypair,
  LiquidityPoolAsset,
  Operation,
  xdr,
} from "stellar-sdk";
const output = Deno.args[0],
  binary = Deno.env.get("COLIBRI_CORE_BINARY"),
  manifestPath = Deno.env.get("COLIBRI_CORE_MANIFEST");
assert(output?.startsWith("/") && binary && manifestPath);
const manifest = JSON.parse(await Deno.readTextFile(manifestPath));
assertEquals(
  manifest.sha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
const options = { binary, manifest },
  identity = (b: number) =>
    Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(b));
const owner = identity(82),
  sponsor = identity(83),
  issuer = identity(81),
  payer = identity(86),
  other = identity(87),
  missing = identity(85);
const a = new Asset("FIFO", issuer.publicKey()),
  b = new Asset("LONGERASSET1", payer.publicKey()),
  self = new Asset("SELF", owner.publicKey()),
  absent = new Asset("LOST", missing.publicKey());
const pa = new LiquidityPoolAsset(Asset.native(), a, 30),
  pab = new LiquidityPoolAsset(a, b, 30),
  pself = new LiquidityPoolAsset(Asset.native(), self, 30);
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (x) => x.toString(16).padStart(2, "0")).join("");
const amount = (v: bigint) =>
  `${v / 1_0000000n}.${String(v % 1_0000000n).padStart(7, "0")}`;
const line = (asset: Asset | LiquidityPoolAsset) =>
  asset instanceof Asset ? asset.toChangeTrustXdrObject() : asset.toXdrObject();
function operation(asset: xdr.ChangeTrustAsset, limit: bigint, source = owner) {
  return new xdr.Operation({
    sourceAccount: xdr.MuxedAccount.keyTypeEd25519(source.rawPublicKey()),
    body: xdr.OperationBody.changeTrust(
      new xdr.ChangeTrustOp({ line: asset, limit }),
    ),
  });
}
const raw4 = (code: Uint8Array) =>
  xdr.ChangeTrustAsset.assetTypeCreditAlphanum4(
    new xdr.AlphaNum4({ assetCode: code, issuer: issuer.xdrAccountId() }),
  );
const raw12 = (code: Uint8Array) =>
  xdr.ChangeTrustAsset.assetTypeCreditAlphanum12(
    new xdr.AlphaNum12({ assetCode: code, issuer: issuer.xdrAccountId() }),
  );
const rawPool = (assetA: Asset, assetB: Asset, fee: number) =>
  xdr.ChangeTrustAsset.assetTypePoolShare(
    xdr.LiquidityPoolParameters.liquidityPoolConstantProduct(
      new xdr.LiquidityPoolConstantProductParameters({
        assetA: assetA.toXdrObject(),
        assetB: assetB.toXdrObject(),
        fee,
      }),
    ),
  );
const MAX = 9_223_372_036_854_775_807n;
type Kind =
  | "plain"
  | "existing"
  | "held"
  | "buying"
  | "buying-empty"
  | "selling"
  | "missing-issuer"
  | "required"
  | "clawback"
  | "required-clawback"
  | "old-flags"
  | "sponsored"
  | "credit-below"
  | "credit-exact"
  | "credit-above"
  | "sponsor-below"
  | "sponsor-exact"
  | "sponsor-above"
  | "unauthorized"
  | "maintain"
  | "pool-owner"
  | "pool-other"
  | "pool-shared"
  | "pools-two"
  | "pool-low"
  | "two-lines"
  | "sponsored-pool";
interface Case {
  name: string;
  asset: xdr.ChangeTrustAsset;
  limit: bigint;
  kind?: Kind;
  code?: string;
  rejected?: boolean;
  sponsored?: boolean;
  rollback?: boolean;
  alternatePayer?: boolean;
}
const cases: Case[] = [
  { name: "credit4-create", asset: line(a), limit: 100n },
  { name: "credit12-create", asset: line(b), limit: 100n },
  {
    name: "limit-zero-new",
    asset: line(a),
    limit: 0n,
    code: "changeTrustInvalidLimit",
  },
  {
    name: "limit-negative",
    asset: line(a),
    limit: -1n,
    code: "changeTrustMalformed",
    rejected: true,
  },
  {
    name: "native-malformed",
    asset: line(Asset.native()),
    limit: 100n,
    code: "changeTrustMalformed",
    rejected: true,
  },
  {
    name: "self-malformed",
    asset: line(self),
    limit: 100n,
    code: "changeTrustMalformed",
    rejected: true,
  },
  {
    name: "missing-issuer-new",
    asset: line(absent),
    limit: 100n,
    code: "changeTrustNoIssuer",
  },
  {
    name: "missing-issuer-zero",
    asset: line(absent),
    limit: 0n,
    code: "changeTrustInvalidLimit",
  },
  {
    name: "invalid-empty4",
    asset: raw4(new Uint8Array(4)),
    limit: 100n,
    code: "changeTrustMalformed",
    rejected: true,
  },
  {
    name: "invalid-padding4",
    asset: raw4(new Uint8Array([65, 0, 66, 0])),
    limit: 100n,
    code: "changeTrustMalformed",
    rejected: true,
  },
  {
    name: "invalid-symbol4",
    asset: raw4(new Uint8Array([65, 33, 66, 0])),
    limit: 100n,
    code: "changeTrustMalformed",
    rejected: true,
  },
  {
    name: "invalid-short12",
    asset: raw12(new Uint8Array([65, 66, 67, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
    limit: 100n,
    code: "changeTrustMalformed",
    rejected: true,
  },
  {
    name: "invalid-padding12",
    asset: raw12(new Uint8Array([65, 66, 67, 68, 69, 0, 70, 0, 0, 0, 0, 0])),
    limit: 100n,
    code: "changeTrustMalformed",
    rejected: true,
  },
  { name: "maximum-limit", asset: line(a), limit: MAX },
  { name: "existing-update", kind: "existing", asset: line(a), limit: 200n },
  { name: "existing-noop", kind: "existing", asset: line(a), limit: 100n },
  { name: "existing-delete", kind: "existing", asset: line(a), limit: 0n },
  {
    name: "held-delete-refused",
    kind: "held",
    asset: line(a),
    limit: 0n,
    code: "changeTrustInvalidLimit",
  },
  {
    name: "held-limit-below",
    kind: "held",
    asset: line(a),
    limit: 9n,
    code: "changeTrustInvalidLimit",
  },
  { name: "held-limit-exact", kind: "held", asset: line(a), limit: 10n },
  {
    name: "buying-limit-below",
    kind: "buying",
    asset: line(a),
    limit: 14n,
    code: "changeTrustInvalidLimit",
  },
  { name: "buying-limit-exact", kind: "buying", asset: line(a), limit: 15n },
  {
    name: "buying-delete-refused",
    kind: "buying-empty",
    asset: line(a),
    limit: 0n,
    code: "changeTrustInvalidLimit",
  },
  { name: "selling-limit-exact", kind: "selling", asset: line(a), limit: 10n },
  {
    name: "existing-missing-issuer-update",
    kind: "missing-issuer",
    asset: line(a),
    limit: 200n,
    code: "changeTrustNoIssuer",
  },
  {
    name: "existing-missing-issuer-delete",
    kind: "missing-issuer",
    asset: line(a),
    limit: 0n,
  },
  { name: "auth-required-new", kind: "required", asset: line(a), limit: 100n },
  { name: "clawback-new", kind: "clawback", asset: line(a), limit: 100n },
  {
    name: "auth-clawback-new",
    kind: "required-clawback",
    asset: line(a),
    limit: 100n,
  },
  {
    name: "existing-flags-retained",
    kind: "old-flags",
    asset: line(a),
    limit: 200n,
  },
  { name: "sponsored-create", asset: line(a), limit: 100n, sponsored: true },
  {
    name: "sponsored-update-retains",
    kind: "sponsored",
    asset: line(a),
    limit: 200n,
  },
  {
    name: "sponsored-delete-releases",
    kind: "sponsored",
    asset: line(a),
    limit: 0n,
  },
  {
    name: "credit-reserve-below",
    kind: "credit-below",
    asset: line(a),
    limit: 100n,
    code: "changeTrustLowReserve",
  },
  {
    name: "credit-reserve-exact",
    kind: "credit-exact",
    asset: line(a),
    limit: 100n,
  },
  {
    name: "credit-reserve-above",
    kind: "credit-above",
    asset: line(a),
    limit: 100n,
  },
  {
    name: "sponsor-reserve-below",
    kind: "sponsor-below",
    asset: line(a),
    limit: 100n,
    sponsored: true,
    code: "changeTrustLowReserve",
  },
  {
    name: "sponsor-reserve-exact",
    kind: "sponsor-exact",
    asset: line(a),
    limit: 100n,
    sponsored: true,
  },
  {
    name: "sponsor-reserve-above",
    kind: "sponsor-above",
    asset: line(a),
    limit: 100n,
    sponsored: true,
  },
  {
    name: "pool-underlying-missing",
    asset: line(pa),
    limit: 100n,
    code: "changeTrustTrustLineMissing",
  },
  {
    name: "pool-underlying-unauthorized",
    kind: "unauthorized",
    asset: line(pa),
    limit: 100n,
    code: "changeTrustNotAuthMaintainLiabilities",
  },
  {
    name: "pool-underlying-maintain",
    kind: "maintain",
    asset: line(pa),
    limit: 100n,
  },
  { name: "pool-create", kind: "existing", asset: line(pa), limit: 100n },
  { name: "pool-maximum-limit", kind: "existing", asset: line(pa), limit: MAX },
  {
    name: "pool-limit-update",
    kind: "pool-owner",
    asset: line(pa),
    limit: 200n,
  },
  { name: "pool-delete-last", kind: "pool-owner", asset: line(pa), limit: 0n },
  {
    name: "pool-create-shared",
    kind: "pool-other",
    asset: line(pa),
    limit: 100n,
  },
  {
    name: "pool-delete-shared",
    kind: "pool-shared",
    asset: line(pa),
    limit: 0n,
  },
  {
    name: "credit-pool-use-refused",
    kind: "pool-owner",
    asset: line(a),
    limit: 0n,
    code: "changeTrustCannotDelete",
  },
  {
    name: "pool-two-remove-first",
    kind: "pools-two",
    asset: line(pa),
    limit: 0n,
  },
  {
    name: "pool-two-remove-second",
    kind: "pools-two",
    asset: line(pab),
    limit: 0n,
  },
  { name: "pool-owner-is-issuer", asset: line(pself), limit: 100n },
  {
    name: "pool-missing-issuer-existing-line",
    kind: "missing-issuer",
    asset: line(pa),
    limit: 100n,
  },
  {
    name: "pool-invalid-fee",
    asset: rawPool(Asset.native(), a, 31),
    limit: 100n,
    code: "changeTrustMalformed",
    rejected: true,
  },
  {
    name: "pool-invalid-order",
    asset: rawPool(a, Asset.native(), 30),
    limit: 100n,
    code: "changeTrustMalformed",
    rejected: true,
  },
  {
    name: "pool-equal-assets",
    asset: rawPool(a, a, 30),
    limit: 100n,
    code: "changeTrustMalformed",
    rejected: true,
  },
  {
    name: "pool-late-reserve-rollback",
    kind: "pool-low",
    asset: line(pa),
    limit: 100n,
    code: "changeTrustLowReserve",
  },
  {
    name: "pool-second-underlying-missing",
    kind: "existing",
    asset: line(pab),
    limit: 100n,
    code: "changeTrustTrustLineMissing",
  },
  {
    name: "multiple-operation-rollback",
    asset: line(absent),
    limit: 100n,
    rollback: true,
    code: "changeTrustNoIssuer",
  },
  {
    name: "alternate-fee-payer",
    asset: line(a),
    limit: 100n,
    alternatePayer: true,
  },
  {
    name: "pool-credit4-credit12-create",
    kind: "two-lines",
    asset: line(pab),
    limit: 200n,
  },
  {
    name: "pool-sponsored-create",
    kind: "existing",
    asset: line(pa),
    limit: 100n,
    sponsored: true,
  },
  {
    name: "pool-sponsored-delete",
    kind: "sponsored-pool",
    asset: line(pa),
    limit: 0n,
  },
  { name: "credit12-maximum-limit", asset: line(b), limit: MAX },
];
const kindOf = (c: Case): Kind => c.kind ?? "plain";
const accountKey = (k: Keypair) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: k.xdrAccountId() }),
  );
function trustKey(k: Keypair, asset: xdr.ChangeTrustAsset): xdr.LedgerKey {
  let tl: xdr.TrustLineAsset;
  switch (asset.type) {
    case "assetTypeNative":
      tl = xdr.TrustLineAsset.assetTypeNative();
      break;
    case "assetTypeCreditAlphanum4":
      tl = xdr.TrustLineAsset.assetTypeCreditAlphanum4(asset.value);
      break;
    case "assetTypeCreditAlphanum12":
      tl = xdr.TrustLineAsset.assetTypeCreditAlphanum12(asset.value);
      break;
    case "assetTypePoolShare":
      tl = xdr.TrustLineAsset.assetTypePoolShare(
        xdr.PoolId.fromXdrObject(hash(asset.value.toXDR())),
      );
  }
  return xdr.LedgerKey.trustline(
    new xdr.LedgerKeyTrustLine({ accountId: k.xdrAccountId(), asset: tl }),
  );
}
const poolKey = (asset: LiquidityPoolAsset) => {
  const wire = asset.toXdrObject();
  assert(wire.type === "assetTypePoolShare");
  return xdr.LedgerKey.liquidityPool(
    new xdr.LedgerKeyLiquidityPool({
      liquidityPoolId: xdr.PoolId.fromXdrObject(hash(wire.value.toXDR())),
    }),
  );
};
/** Canonical signed XDR reaches Core even when high-level SDK operation parsing
 * rejects the negative input. Same original actors/fields; no semantic fallback. */
async function signed(
  core: CoreEnv,
  source: Keypair,
  ops: xdr.Operation[],
  extra: Keypair[] = [],
) {
  const body = new xdr.Transaction({
    sourceAccount: xdr.MuxedAccount.keyTypeEd25519(source.rawPublicKey()),
    fee: 100 * ops.length,
    seqNum: core.account(source.publicKey()).seqNum + 1n,
    cond: xdr.Preconditions.precondTime(
      new xdr.TimeBounds({ minTime: 0n, maxTime: 0n }),
    ),
    memo: xdr.Memo.memoNone(),
    operations: ops,
    ext: xdr.TransactionExt.v0(),
  });
  const digest = hash(
    new xdr.TransactionSignaturePayload({
      networkId: xdr.Hash.fromXdrObject(hash(core.networkPassphrase)),
      taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction
        .envelopeTypeTx(body),
    }).toXDR(),
  );
  const signatures = [
    ...new Map([source, ...extra].map((k) => [k.publicKey(), k])).values(),
  ].map((k) =>
    new xdr.DecoratedSignature({
      hint: k.signatureHint(),
      signature: k.sign(digest),
    })
  );
  const tx = xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({ tx: body, signatures }),
  );
  return { tx, submitted: await core.submit(tx.toXDR("base64")) };
}
async function apply(
  core: CoreEnv,
  source: Keypair,
  ops: xdr.Operation[],
  extra: Keypair[] = [],
) {
  const { submitted } = await signed(core, source, ops, extra);
  assertEquals(submitted.status, "PENDING");
  const closed = await core.close(BigInt(core.latest().closeTime) + 1n);
  assertEquals(core.transaction(submitted.hash).status, "SUCCESS");
  return xdr.LedgerCloseMeta.fromXDR(closed.metadataXdr, "base64");
}
async function baseline(
  protocol: number,
  kind: Kind,
): Promise<{ snapshot: CoreStateSnapshot; keys: xdr.LedgerKey[] }> {
  const core = await CoreEnv.create({
    ...options,
    protocolVersion: protocol,
    testingHighLimits: false,
    emitClassicEvents: true,
    networkPassphrase:
      "Colibri ChangeTrust witnesses; isolated synthetic ledger only",
  });
  const keys: xdr.LedgerKey[] = [owner, sponsor, issuer, payer, other].map(
    accountKey,
  );
  for (const k of [owner, other]) {
    for (const asset of [a, b, self, absent, pa, pab, pself]) {
      keys.push(trustKey(k, line(asset)));
    }
  }
  keys.push(...[pa, pab, pself].map(poolKey));
  try {
    await core.upgrade({ baseReserve: 5_000_000 });
    await core.close(BigInt(core.latest().closeTime) + 1n);
    for (const k of [owner, sponsor, issuer, payer, other]) {
      const balance = k === owner && kind.startsWith("credit-")
        ? kind === "credit-below"
          ? 15_000_099n
          : kind === "credit-exact"
          ? 15_000_100n
          : 15_000_101n
        : k === owner && kind === "pool-low"
        ? 25_000_199n
        : k === sponsor && kind.startsWith("sponsor-")
        ? kind === "sponsor-below"
          ? 14_999_999n
          : kind === "sponsor-exact"
          ? 15_000_000n
          : 15_000_001n
        : 1_000_000_000n;
      await core.createAccount(k, amount(balance));
    }
    if (
      [
        "required",
        "required-clawback",
        "clawback",
        "old-flags",
        "unauthorized",
        "maintain",
      ].includes(kind)
    ) {
      await apply(core, issuer, [
        Operation.setOptions({
          setFlags: kind === "clawback" || kind === "old-flags"
            ? 10
            : kind === "required-clawback"
            ? 11
            : kind === "required"
            ? 1
            : 3,
        }),
      ]);
    }
    const needA = [
      "existing",
      "held",
      "buying",
      "buying-empty",
      "selling",
      "missing-issuer",
      "old-flags",
      "unauthorized",
      "maintain",
      "pool-owner",
      "pool-other",
      "pool-shared",
      "pools-two",
      "pool-low",
      "sponsored-pool",
      "two-lines",
    ];
    if (needA.includes(kind)) {
      await apply(core, owner, [operation(line(a), 100n)]);
    }
    if (kind === "sponsored") {
      await apply(core, owner, [
        Operation.beginSponsoringFutureReserves({
          sponsoredId: owner.publicKey(),
          source: sponsor.publicKey(),
        }),
        operation(line(a), 100n),
        Operation.endSponsoringFutureReserves({ source: owner.publicKey() }),
      ], [sponsor]);
    }
    if (kind === "maintain") {
      await apply(core, issuer, [
        Operation.setTrustLineFlags({
          trustor: owner.publicKey(),
          asset: a,
          flags: { authorized: false, authorizedToMaintainLiabilities: true },
        }),
      ]);
    }
    if (kind === "old-flags") {
      await apply(core, issuer, [Operation.setOptions({ clearFlags: 10 })]);
    }
    if (["held", "buying", "selling"].includes(kind)) {
      await apply(core, issuer, [
        Operation.payment({
          destination: owner.publicKey(),
          asset: a,
          amount: amount(10n),
        }),
      ]);
    }
    if (["buying", "buying-empty", "selling"].includes(kind)) {
      const close = await apply(core, owner, [
        Operation.manageSellOffer({
          selling: kind === "selling" ? a : Asset.native(),
          buying: kind === "selling" ? Asset.native() : a,
          amount: amount(5n),
          price: "1",
        }),
      ]);
      for (const processing of close.value.txProcessing) {
        assert(processing.txApplyProcessing.type === "v4");
        for (const op of processing.txApplyProcessing.value.operations) {
          for (const change of op.changes) {
            if (
              change.type === "ledgerEntryCreated" &&
              change.value.data.type === "offer"
            ) {
              const offer = change.value.data.value;
              keys.push(
                xdr.LedgerKey.offer(
                  new xdr.LedgerKeyOffer({
                    sellerId: offer.sellerId,
                    offerId: offer.offerId,
                  }),
                ),
              );
            }
          }
        }
      }
    }
    if (["pool-owner", "pool-shared", "pools-two"].includes(kind)) {
      await apply(core, owner, [operation(line(pa), 100n)]);
    }
    if (kind === "pools-two") {
      await apply(core, owner, [
        operation(line(b), 100n),
        operation(line(pab), 100n),
      ]);
    }
    if (kind === "two-lines") {
      await apply(core, owner, [operation(line(b), 100n)]);
    }
    if (["pool-other", "pool-shared"].includes(kind)) {
      await apply(core, other, [
        operation(line(a), 100n, other),
        operation(line(pa), 100n, other),
      ]);
    }
    if (kind === "sponsored-pool") {
      await apply(core, owner, [
        Operation.beginSponsoringFutureReserves({
          sponsoredId: owner.publicKey(),
          source: sponsor.publicKey(),
        }),
        operation(line(pa), 100n),
        Operation.endSponsoringFutureReserves({ source: owner.publicKey() }),
      ], [sponsor]);
    }
    if (kind === "missing-issuer") {
      await apply(core, issuer, [
        Operation.accountMerge({ destination: payer.publicKey() }),
      ]);
    }
    return {
      snapshot: await core.captureState(),
      keys: [...new Map(keys.map((k) => [hex(k.toXDR()), k])).values()],
    };
  } finally {
    await core.dispose();
  }
}
async function entries(core: CoreEnv, keys: xdr.LedgerKey[]) {
  const result = await core.readLedgerEntries(keys);
  assertEquals(result.entries.length, keys.length);
  return result.entries.flatMap((e, n) =>
    e ? [{ keyHex: hex(keys[n].toXDR()), entryHex: hex(e.toXDR()) }] : []
  ).sort((a, b) => a.keyHex.localeCompare(b.keyHex));
}
const rows: Record<string, unknown>[] = [];
const restorationChecks: Record<string, unknown>[] = [];
await Deno.writeTextFile(output + ".rows.jsonl", "", { createNew: true });
for (const protocol of [28, 29]) {
  for (const kind of new Set(cases.map(kindOf))) {
    const { snapshot, keys } = await baseline(protocol, kind);
    for (
      const c of cases.filter((c) => kindOf(c) === kind)
    ) {
      const core = await CoreEnv.fromState(snapshot, options);
      let rejectedSnapshot: CoreStateSnapshot | undefined;
      let rejectedEnvelope = "", rejectedError = "", rejectedHash = "";
      let rejectedEntries: Awaited<ReturnType<typeof entries>> = [];
      try {
        const beforeTransaction = await entries(core, keys),
          beforeLedger = core.latest(),
          timestamp = String(BigInt(beforeLedger.closeTime) + 1n),
          ledger = beforeLedger.sequence + 1;
        const header = xdr.LedgerHeader.fromXDR(
          beforeLedger.headerXdr,
          "base64",
        );
        assertEquals(header.ledgerVersion, protocol);
        assertEquals(header.baseReserve, 5_000_000);
        assertEquals(header.baseFee, 100);
        let ops = [
          ...(c.rollback ? [operation(line(a), 100n)] : []),
          operation(c.asset, c.limit),
        ];
        const extra: Keypair[] = [owner];
        if (c.sponsored) {
          extra.push(sponsor);
          ops = [
            Operation.beginSponsoringFutureReserves({
              sponsoredId: owner.publicKey(),
              source: sponsor.publicKey(),
            }),
            ...ops,
            Operation.endSponsoringFutureReserves({
              source: owner.publicKey(),
            }),
          ];
        }
        const { tx, submitted } = await signed(
          core,
          c.alternatePayer ? payer : owner,
          ops,
          extra,
        );
        let result: xdr.TransactionResult,
          transactionMetaHex: string | null = null,
          feeProcessingHex: string[] = [];
        if (c.rejected) {
          assertEquals(submitted.status, "ERROR", c.name);
          assert(submitted.error);
          result = xdr.TransactionResult.fromXDR(submitted.error, "base64");
          assertEquals(core.latest(), beforeLedger);
        } else {
          assertEquals(submitted.status, "PENDING", c.name);
          const closed = await core.close(BigInt(timestamp));
          const txResult = core.transaction(submitted.hash);
          assert(txResult.status !== "NOT_FOUND");
          result = xdr.TransactionResult.fromXDR(txResult.resultXdr, "base64");
          const processing =
            xdr.LedgerCloseMeta.fromXDR(closed.metadataXdr, "base64").value
              .txProcessing;
          assertEquals(processing.length, 1);
          transactionMetaHex = hex(processing[0].txApplyProcessing.toXDR());
          feeProcessingHex = processing[0].feeProcessing.map((x) =>
            hex(x.toXDR())
          );
        }
        assert(
          result.result.type === "txSuccess" ||
            result.result.type === "txFailed",
        );
        const index = c.sponsored || c.rollback ? 1 : 0,
          operationResult = result.result.value[index];
        assert(
          operationResult.type === "opInner" &&
            operationResult.value.type === "changeTrust",
        );
        const code = operationResult.value.value.type,
          after = await entries(core, keys);
        const row = {
          protocol,
          name: c.name,
          included: !c.rejected,
          ledger,
          timestamp,
          networkIdHex: hex(hash(core.networkPassphrase)),
          baseFee: header.baseFee,
          baseReserve: header.baseReserve,
          beforeTransaction,
          after,
          envelopeHex: hex(tx.toXDR()),
          transactionResultHex: hex(result.toXDR()),
          transactionMetaHex,
          feeProcessingHex,
          observedCode: code,
          expectedCode: c.code ?? "changeTrustSuccess",
        };
        await Deno.writeTextFile(
          output + ".rows.jsonl",
          JSON.stringify(row) + "\n",
          { append: true },
        );
        assertEquals(code, c.code ?? "changeTrustSuccess", c.name);
        if (c.rejected) assertEquals(after, beforeTransaction);
        if (c.name === "pool-invalid-fee") {
          rejectedSnapshot = await core.captureState();
          rejectedEnvelope = tx.toXDR("base64");
          rejectedError = submitted.error!;
          rejectedHash = submitted.hash;
          rejectedEntries = after;
        }
        rows.push(row);
        console.log(`P${protocol} ${c.name}: ${code}`);
      } finally {
        await core.dispose();
      }
      if (rejectedSnapshot) {
        for (const mode of ["physical", "replay"] as const) {
          const restored = mode === "physical"
            ? await CoreEnv.fromState(rejectedSnapshot, options)
            : await CoreEnv.fromCheckpoint(
              rejectedSnapshot.checkpoint,
              options,
            );
          try {
            assertEquals(
              restored.latest().id,
              rejectedSnapshot.checkpoint.ledgerHash,
            );
            const checkpoint = await restored.checkpoint();
            assertEquals(checkpoint.transcript.at(-1), {
              kind: "submit",
              envelopeXdr: rejectedEnvelope,
              status: "ERROR",
            });
            const again = await restored.submit(rejectedEnvelope);
            assertEquals(again.status, "ERROR");
            assertEquals(again.hash, rejectedHash);
            assertEquals(again.error, rejectedError);
            assertEquals(await entries(restored, keys), rejectedEntries);
            restorationChecks.push({
              protocol,
              mode,
              case: c.name,
              status: again.status,
              hash: again.hash,
              ledgerHash: restored.latest().id,
            });
          } finally {
            await restored.dispose();
          }
        }
      }
    }
  }
}
assertEquals(rows.length, cases.length * 2);
await Deno.writeTextFile(
  output,
  JSON.stringify(
    {
      schema: 1,
      coreRevision: "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7",
      coreSha256: manifest.sha256,
      testingHighLimits: false,
      classicEventsEnabled: true,
      casesPerProtocol: cases.length,
      caseNames: cases.map((c) => c.name),
      restorationChecks,
      scope:
        "Original signed actual Core ChangeTrust reference with native rich/pool/sponsor state. No portable/public parity claim.",
      cases: rows,
    },
    null,
    2,
  ) + "\n",
  { createNew: true },
);
console.log(`Wrote ${rows.length} actual Core ChangeTrust witnesses`);
