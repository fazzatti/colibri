/** Original Core RevokeSponsorship witnesses; isolated synthetic ledgers only. */
import { assert, assertEquals } from "@std/assert";
import { CoreEnv } from "@colibri/test-tooling/env/core";
import {
  Asset,
  Claimant,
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
const identity = (b: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(b));
const owner = identity(82),
  oldSponsor = identity(83),
  newSponsor = identity(84),
  payer = identity(81),
  issuer = identity(86),
  other = identity(87),
  missing = identity(89),
  cosigner = identity(85);
const a = new Asset("FIFO", issuer.publicKey()),
  b = new Asset("LONGERASSET1", issuer.publicKey()),
  pool = new LiquidityPoolAsset(Asset.native(), a, 30);
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (x) => x.toString(16).padStart(2, "0")).join("");
const amount = (v: bigint) =>
  `${v / 1_0000000n}.${String(v % 1_0000000n).padStart(7, "0")}`;
const mux = (k: Keypair, id?: bigint) =>
  id === undefined
    ? xdr.MuxedAccount.keyTypeEd25519(k.rawPublicKey())
    : xdr.MuxedAccount.keyTypeMuxedEd25519(
      new xdr.MuxedAccountMed25519({ id, ed25519: k.rawPublicKey() }),
    );
const accountKey = (k: Keypair) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: k.xdrAccountId() }),
  );
const poolWire = pool.toXdrObject();
assert(poolWire.type === "assetTypePoolShare");
const poolId = xdr.PoolId.fromXdrObject(hash(poolWire.value.toXDR()));
const lineKey = (asset: Asset | LiquidityPoolAsset) =>
  xdr.LedgerKey.trustline(
    new xdr.LedgerKeyTrustLine({
      accountId: owner.xdrAccountId(),
      asset: asset instanceof Asset
        ? asset.toTrustLineXdrObject()
        : xdr.TrustLineAsset.assetTypePoolShare(poolId),
    }),
  );
const dataKey = (name: string | Uint8Array) =>
  xdr.LedgerKey.data(
    new xdr.LedgerKeyData({ accountId: owner.xdrAccountId(), dataName: name }),
  );
const offerKey = (id: bigint) =>
  xdr.LedgerKey.offer(
    new xdr.LedgerKeyOffer({ sellerId: owner.xdrAccountId(), offerId: id }),
  );
const claimKey = (id: xdr.ClaimableBalanceId) =>
  xdr.LedgerKey.claimableBalance(
    new xdr.LedgerKeyClaimableBalance({ balanceId: id }),
  );
const signerKeys = [
  xdr.SignerKey.signerKeyTypeEd25519(cosigner.rawPublicKey()),
  xdr.SignerKey.signerKeyTypePreAuthTx(new Uint8Array(32).fill(17)),
  xdr.SignerKey.signerKeyTypeHashX(new Uint8Array(32).fill(18)),
  xdr.SignerKey.signerKeyTypeEd25519SignedPayload(
    new xdr.SignerKeyEd25519SignedPayload({
      ed25519: cosigner.rawPublicKey(),
      payload: new Uint8Array([19]),
    }),
  ),
];
const kinds = [
  "account",
  "line4",
  "line12",
  "pool",
  "offer",
  "data",
  "signer-ed25519",
  "signer-preauth",
  "signer-hashx",
  "signer-payload",
] as const;
type Kind = typeof kinds[number] | "claim1" | "claim2" | "claim10";
type Flow = "noop" | "establish" | "remove" | "transfer" | "return";
interface Case {
  name: string;
  kind: Kind;
  flow: Flow;
  fee?: "owner" | "old" | "new";
  boundary?: "owner" | "new";
  delta?: bigint;
  wrong?: boolean;
  missing?: boolean;
  malformed?: string;
  lowOwner?: boolean;
  rollback?: boolean;
  dangling?: boolean;
  auth?: "unsigned" | "wrong" | "unused";
  muxed?: boolean;
  otherSigners?: boolean;
  code?: string;
  txCode?: string;
  rejected?: boolean;
}
const cases: Case[] = [];
for (const kind of kinds) {
  for (
    const flow of ["noop", "establish", "remove", "transfer", "return"] as const
  ) cases.push({ name: `${kind}-${flow}`, kind, flow });
}
for (const kind of ["claim1", "claim2", "claim10"] as const) {
  for (const flow of ["remove", "return", "transfer"] as const) {
    cases.push({
      name: flow === "return"
        ? `${kind}-transfer-to-owner-account`
        : `${kind}-${flow}`,
      kind,
      flow,
      ...(flow === "remove"
        ? { code: "revokeSponsorshipOnlyTransferable", txCode: "txFailed" }
        : {}),
    });
  }
}
for (const kind of ["account", "line4", "pool", "signer-payload"] as const) {
  for (const flow of ["remove", "establish", "transfer"] as const) {
    for (const delta of [-1n, 0n, 1n]) {
      cases.push({
        name: `${kind}-${flow}-reserve-${delta}`,
        kind,
        flow,
        boundary: flow === "remove" ? "owner" : "new",
        delta,
        ...(delta < 0n
          ? { code: "revokeSponsorshipLowReserve", txCode: "txFailed" }
          : {}),
      });
    }
  }
  for (const flow of ["noop", "establish", "transfer"] as const) {
    cases.push({
      name: `${kind}-${flow}-underfunded-owner`,
      kind,
      flow,
      lowOwner: true,
    });
  }
}
for (const delta of [-1n, 0n, 1n]) {
  cases.push({
    name: `claim10-transfer-reserve-${delta}`,
    kind: "claim10",
    flow: "transfer",
    boundary: "new",
    delta,
    ...(delta < 0n
      ? { code: "revokeSponsorshipLowReserve", txCode: "txFailed" }
      : {}),
  });
}
for (const kind of ["account", "line4", "signer-payload"] as const) {
  for (
    const [flow, fee] of [
      ["establish", "owner"],
      ["transfer", "old"],
      ["transfer", "new"],
      ["remove", "owner"],
      ["remove", "old"],
    ] as const
  ) cases.push({ name: `${kind}-${flow}-fee-${fee}`, kind, flow, fee });
}
for (const kind of kinds) {
  for (const flow of ["noop", "remove"] as const) {
    cases.push({
      name: `${kind}-${flow}-wrong-source`,
      kind,
      flow,
      wrong: true,
      code: "revokeSponsorshipNotSponsor",
      txCode: "txFailed",
    });
  }
  cases.push({
    name: `${kind}-missing-target`,
    kind,
    flow: "noop",
    missing: true,
    code: "revokeSponsorshipDoesNotExist",
    txCode: "txFailed",
  });
}
cases.push({
  name: "claimable-missing-target",
  kind: "claim1",
  flow: "remove",
  missing: true,
  code: "revokeSponsorshipDoesNotExist",
  txCode: "txFailed",
});
for (
  const malformed of [
    "native-line",
    "issuer-line",
    "bad-code4",
    "bad-code12",
    "data-empty",
    "data-control",
    "data-del",
    "offer-zero",
    "offer-negative",
    "pool",
    "contract-code",
    "contract-data",
    "ttl",
    "config",
  ]
) {
  cases.push({
    name: `malformed-${malformed}`,
    kind: "account",
    flow: "noop",
    malformed,
    code: "revokeSponsorshipMalformed",
    txCode: "txFailed",
    rejected: true,
  });
}
cases.push({
  name: "empty-payload-lookup-is-missing",
  kind: "signer-payload",
  flow: "noop",
  malformed: "empty-payload",
  code: "revokeSponsorshipDoesNotExist",
  txCode: "txFailed",
});
for (const auth of ["unsigned", "wrong", "unused"] as const) {
  cases.push({
    name: `proof-${auth}`,
    kind: "account",
    flow: "noop",
    fee: "owner",
    auth,
    txCode: auth === "unused" ? "txBadAuthExtra" : "txBadAuth",
    rejected: true,
  });
}
for (const kind of ["account", "line4", "signer-payload", "claim10"] as const) {
  cases.push({
    name: `${kind}-late-operation-rollback`,
    kind,
    flow: "transfer",
    rollback: true,
    txCode: "txFailed",
  });
}
cases.push(
  {
    name: "dangling-context-rolls-back-ownership",
    kind: "account",
    flow: "transfer",
    dangling: true,
    txCode: "txBadSponsorship",
  },
  {
    name: "muxed-source-and-payer",
    kind: "account",
    flow: "transfer",
    fee: "old",
    muxed: true,
  },
  {
    name: "multiple-unrelated-signer-sponsors",
    kind: "signer-ed25519",
    flow: "transfer",
    otherSigners: true,
  },
);
assertEquals(new Set(cases.map((c) => c.name)).size, cases.length);
if (Deno.args[1] === "--list") {
  console.log(JSON.stringify(cases.map((c) => c.name)));
  Deno.exit(0);
}
function body(
  core: CoreEnv,
  source: Keypair,
  ops: xdr.Operation[],
  muxed = false,
) {
  return new xdr.Transaction({
    sourceAccount: mux(source, muxed ? 0n : undefined),
    fee: 100 * ops.length,
    seqNum: core.account(source.publicKey()).seqNum + 1n,
    cond: xdr.Preconditions.precondTime(
      new xdr.TimeBounds({ minTime: 0n, maxTime: 0n }),
    ),
    memo: xdr.Memo.memoNone(),
    operations: ops,
    ext: xdr.TransactionExt.v0(),
  });
}
function envelope(core: CoreEnv, tx: xdr.Transaction, signers: Keypair[]) {
  const digest = hash(
    new xdr.TransactionSignaturePayload({
      networkId: xdr.Hash.fromXdrObject(hash(core.networkPassphrase)),
      taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction
        .envelopeTypeTx(tx),
    }).toXDR(),
  );
  return xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({
      tx,
      signatures: [...new Map(signers.map((k) => [k.publicKey(), k])).values()]
        .map((k) =>
          new xdr.DecoratedSignature({
            hint: k.signatureHint(),
            signature: k.sign(digest),
          })
        ),
    }),
  );
}
async function apply(core: CoreEnv, ops: xdr.Operation[], extra: Keypair[]) {
  const tx = envelope(core, body(core, payer, ops), [payer, ...extra]);
  const submitted = await core.submit(tx.toXDR("base64"));
  assertEquals(submitted.status, "PENDING");
  const closed = await core.close(BigInt(core.latest().closeTime) + 1n);
  const actual = core.transaction(submitted.hash);
  assert(actual.status !== "NOT_FOUND");
  if (actual.status !== "SUCCESS") {
    await Deno.writeTextFile(
      output + ".setup-failure.json",
      JSON.stringify(
        {
          envelopeHex: hex(tx.toXDR()),
          actual,
          ledgerHeaderXdr: core.latest().headerXdr,
          ledgerCloseMetaXdr: closed.metadataXdr,
        },
        null,
        2,
      ) + "\n",
      { createNew: true },
    );
  }
  assertEquals(actual.status, "SUCCESS");
  return xdr.LedgerCloseMeta.fromXDR(closed.metadataXdr, "base64");
}
function created(
  meta: xdr.LedgerCloseMeta,
  type: "offer" | "claimableBalance",
) {
  const entries: xdr.LedgerKey[] = [];
  for (const tx of meta.value.txProcessing) {
    assert(tx.txApplyProcessing.type === "v4");
    for (const op of tx.txApplyProcessing.value.operations) {
      for (const change of op.changes) {
        if (change.type !== "ledgerEntryCreated") {
          continue;
        }
        const data = change.value.data;
        if (type === "offer" && data.type === "offer") {
          entries.push(offerKey(data.value.offerId));
        }
        if (
          type === "claimableBalance" && data.type === "claimableBalance"
        ) entries.push(claimKey(data.value.balanceId));
      }
    }
  }
  assertEquals(entries.length, 1);
  return entries[0];
}
const signerIndex = (kind: Kind) =>
  kinds.indexOf(kind as typeof kinds[number]) - 6;
function setSigner(index: number) {
  return new xdr.Operation({
    sourceAccount: mux(owner),
    body: xdr.OperationBody.setOptions(
      new xdr.SetOptionsOp({
        inflationDest: null,
        clearFlags: null,
        setFlags: null,
        masterWeight: null,
        lowThreshold: null,
        medThreshold: null,
        highThreshold: null,
        homeDomain: null,
        signer: new xdr.Signer({ key: signerKeys[index], weight: 1 }),
      }),
    ),
  });
}
function malformedKey(name: string): xdr.LedgerKey {
  switch (name) {
    case "native-line":
      return lineKey(Asset.native());
    case "issuer-line":
      return xdr.LedgerKey.trustline(
        new xdr.LedgerKeyTrustLine({
          accountId: issuer.xdrAccountId(),
          asset: a.toTrustLineXdrObject(),
        }),
      );
    case "bad-code4":
      return xdr.LedgerKey.trustline(
        new xdr.LedgerKeyTrustLine({
          accountId: owner.xdrAccountId(),
          asset: xdr.TrustLineAsset.assetTypeCreditAlphanum4(
            new xdr.AlphaNum4({
              assetCode: new Uint8Array([70, 0, 70, 79]),
              issuer: issuer.xdrAccountId(),
            }),
          ),
        }),
      );
    case "bad-code12":
      return xdr.LedgerKey.trustline(
        new xdr.LedgerKeyTrustLine({
          accountId: owner.xdrAccountId(),
          asset: xdr.TrustLineAsset.assetTypeCreditAlphanum12(
            new xdr.AlphaNum12({
              assetCode: new Uint8Array(12),
              issuer: issuer.xdrAccountId(),
            }),
          ),
        }),
      );
    case "data-empty":
      return dataKey("");
    case "data-control":
      return dataKey(new Uint8Array([31]));
    case "data-del":
      return dataKey(new Uint8Array([127]));
    case "offer-zero":
      return offerKey(0n);
    case "offer-negative":
      return offerKey(-1n);
    case "pool":
      return xdr.LedgerKey.liquidityPool(
        new xdr.LedgerKeyLiquidityPool({ liquidityPoolId: poolId }),
      );
    case "contract-code":
      return xdr.LedgerKey.contractCode(
        new xdr.LedgerKeyContractCode({ hash: new Uint8Array(32) }),
      );
    case "contract-data":
      return xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: xdr.ScAddress.scAddressTypeAccount(owner.xdrAccountId()),
          key: xdr.ScVal.scvU32(0),
          durability: xdr.ContractDataDurability.persistent,
        }),
      );
    case "ttl":
      return xdr.LedgerKey.ttl(
        new xdr.LedgerKeyTtl({ keyHash: new Uint8Array(32) }),
      );
    case "config":
      return xdr.LedgerKey.configSetting(
        new xdr.LedgerKeyConfigSetting({
          configSettingId: xdr.ConfigSettingId
            .configSettingContractMaxSizeBytes,
        }),
      );
    default:
      throw Error(`Unknown original malformed target ${name}`);
  }
}
async function minimum(core: CoreEnv, who: Keypair, reserve: bigint) {
  const response = await core.readLedgerEntries([accountKey(who)]),
    entry = response.entries[0];
  assert(entry?.data.type === "account");
  const account = entry.data.value;
  let sponsoring = 0, sponsored = 0;
  if (account.ext.type === "v1" && account.ext.value.ext.type === "v2") {
    sponsoring = account.ext.value.ext.value.numSponsoring;
    sponsored = account.ext.value.ext.value.numSponsored;
  }
  return (2n + BigInt(account.numSubEntries) + BigInt(sponsoring) -
    BigInt(sponsored)) * reserve;
}
async function setBalance(core: CoreEnv, who: Keypair, target: bigint) {
  const current = core.account(who.publicKey()).balance;
  assert(current >= target && target >= 0n);
  if (current > target) {
    await apply(core, [
      Operation.payment({
        source: who.publicKey(),
        destination: payer.publicKey(),
        asset: Asset.native(),
        amount: amount(current - target),
      }),
    ], [who]);
  }
  assertEquals(core.account(who.publicKey()).balance, target);
}
async function setup(core: CoreEnv, c: Case) {
  const keys: xdr.LedgerKey[] = [
    owner,
    oldSponsor,
    newSponsor,
    payer,
    issuer,
    other,
    cosigner,
    missing,
  ].map(accountKey);
  const sponsored = ["remove", "transfer", "return"].includes(c.flow),
    claim = c.kind.startsWith("claim"),
    units = c.kind === "account" || c.kind === "pool"
      ? 2n
      : claim
      ? BigInt(c.kind.slice(5))
      : 1n;
  const reserve = c.lowOwner ? 500_000n : 5_000_000n;
  await core.upgrade({ baseReserve: Number(reserve) });
  await core.close(BigInt(core.latest().closeTime) + 1n);
  for (const k of [oldSponsor, newSponsor, payer, issuer, other]) {
    await core.createAccount(k, "100");
  }
  if (c.kind === "account" && sponsored) {
    await apply(core, [
      Operation.beginSponsoringFutureReserves({
        sponsoredId: owner.publicKey(),
        source: oldSponsor.publicKey(),
      }),
      Operation.createAccount({
        destination: owner.publicKey(),
        startingBalance: "10",
      }),
      Operation.endSponsoringFutureReserves({ source: owner.publicKey() }),
    ], [oldSponsor, owner]);
  } else await core.createAccount(owner, "100");
  let key: xdr.LedgerKey = accountKey(owner);
  let op: xdr.RevokeSponsorshipOp;
  if (c.kind === "pool" || c.kind === "offer") {
    await apply(core, [
      Operation.changeTrust({ source: owner.publicKey(), asset: a }),
    ], [owner]);
    keys.push(lineKey(a));
  }
  if (c.kind === "offer") {
    await apply(core, [
      Operation.payment({
        source: issuer.publicKey(),
        destination: owner.publicKey(),
        asset: a,
        amount: "1",
      }),
    ], [issuer]);
  }
  let creation: xdr.Operation | undefined;
  if (c.kind === "line4" || c.kind === "line12" || c.kind === "pool") {
    const asset = c.kind === "line4" ? a : c.kind === "line12" ? b : pool;
    creation = Operation.changeTrust({ source: owner.publicKey(), asset });
    key = lineKey(asset);
    keys.push(key);
    if (c.kind === "pool") {
      keys.push(
        xdr.LedgerKey.liquidityPool(
          new xdr.LedgerKeyLiquidityPool({ liquidityPoolId: poolId }),
        ),
      );
    }
  }
  if (c.kind === "offer") {
    creation = Operation.manageSellOffer({
      source: owner.publicKey(),
      selling: a,
      buying: Asset.native(),
      amount: "0.1",
      price: "1",
    });
  }
  if (c.kind === "data") {
    creation = Operation.manageData({
      source: owner.publicKey(),
      name: "fixture",
      value: new Uint8Array([7]),
    });
    key = dataKey("fixture");
    keys.push(key);
  }
  if (c.kind.startsWith("signer-")) creation = setSigner(signerIndex(c.kind));
  if (claim) {
    creation = Operation.createClaimableBalance({
      source: oldSponsor.publicKey(),
      asset: Asset.native(),
      amount: "0.0000001",
      claimants: Array.from({ length: Number(units) }, (_, i) =>
        new Claimant(
          identity(100 + i).publicKey(),
          Claimant.predicateUnconditional(),
        )),
    });
  }
  if (creation) {
    const ops = sponsored && !claim
      ? [
        Operation.beginSponsoringFutureReserves({
          source: oldSponsor.publicKey(),
          sponsoredId: owner.publicKey(),
        }),
        creation,
        Operation.endSponsoringFutureReserves({ source: owner.publicKey() }),
      ]
      : [creation];
    const meta = await apply(
      core,
      ops,
      claim ? [oldSponsor] : sponsored ? [oldSponsor, owner] : [owner],
    );
    if (claim || c.kind === "offer") {
      key = created(meta, claim ? "claimableBalance" : "offer");
      keys.push(key);
    }
  }
  if (c.otherSigners) {
    for (
      const [index, sponsor] of [[1, newSponsor], [2, oldSponsor], [
        3,
        other,
      ]] as const
    ) {
      await apply(core, [
        Operation.beginSponsoringFutureReserves({
          source: sponsor.publicKey(),
          sponsoredId: owner.publicKey(),
        }),
        setSigner(index),
        Operation.endSponsoringFutureReserves({ source: owner.publicKey() }),
      ], [owner, sponsor]);
    }
  }
  if (c.kind.startsWith("signer-")) {
    const signerKey = c.malformed === "empty-payload"
      ? xdr.SignerKey.signerKeyTypeEd25519SignedPayload(
        new xdr.SignerKeyEd25519SignedPayload({
          ed25519: cosigner.rawPublicKey(),
          payload: new Uint8Array(),
        }),
      )
      : c.missing
      ? xdr.SignerKey.signerKeyTypeEd25519(missing.rawPublicKey())
      : signerKeys[signerIndex(c.kind)];
    op = xdr.RevokeSponsorshipOp.revokeSponsorshipSigner(
      new xdr.RevokeSponsorshipOpSigner({
        accountId: owner.xdrAccountId(),
        signerKey,
      }),
    );
  } else {
    if (c.malformed) key = malformedKey(c.malformed);
    if (c.missing) {
      if (c.kind === "account") key = accountKey(missing);
      else if (c.kind === "offer") {
        assert(key.type === "offer");
        key = offerKey(key.value.offerId + 1n);
      } else if (c.kind === "data") key = dataKey("missing");
      else if (claim) {
        key = claimKey(
          xdr.ClaimableBalanceId.claimableBalanceIdTypeV0(new Uint8Array(32)),
        );
      } else {
        assert(key.type === "trustline");
        key = xdr.LedgerKey.trustline(
          new xdr.LedgerKeyTrustLine({
            accountId: missing.xdrAccountId(),
            asset: key.value.asset,
          }),
        );
      }
    }
    op = xdr.RevokeSponsorshipOp.revokeSponsorshipLedgerEntry(key);
  }
  if (c.lowOwner) {
    await setBalance(core, owner, await minimum(core, owner, reserve));
    await core.upgrade({ baseReserve: 5_000_000 });
    await core.close(BigInt(core.latest().closeTime) + 1n);
  }
  if (c.boundary) {
    const who = c.boundary === "owner" ? owner : newSponsor;
    const feeSource = c.fee === "owner"
      ? owner
      : c.fee === "old"
      ? oldSponsor
      : c.fee === "new"
      ? newSponsor
      : payer;
    const fee =
      c.flow === "establish" || c.flow === "transfer" || c.flow === "return"
        ? 300n
        : 100n;
    await setBalance(
      core,
      who,
      await minimum(core, who, 5_000_000n) + units * 5_000_000n +
        (c.delta ?? 0n) + (who === feeSource ? fee : 0n),
    );
  }
  return {
    keys: [...new Map(keys.map((k) => [hex(k.toXDR()), k])).values()],
    op,
  };
}
function target(core: CoreEnv, c: Case, op: xdr.RevokeSponsorshipOp) {
  const source = c.wrong
    ? other
    : ["noop", "establish"].includes(c.flow)
    ? owner
    : oldSponsor;
  const next = c.flow === "return" ? owner : newSponsor;
  const feeSource = c.fee === "owner"
    ? owner
    : c.fee === "old"
    ? oldSponsor
    : c.fee === "new"
    ? newSponsor
    : payer;
  let ops = [
      new xdr.Operation({
        sourceAccount: mux(
          source,
          c.muxed ? 18_446_744_073_709_551_615n : undefined,
        ),
        body: xdr.OperationBody.revokeSponsorship(op),
      }),
    ],
    signers = [feeSource, source],
    index = 0;
  if (["establish", "transfer", "return"].includes(c.flow)) {
    ops.unshift(
      Operation.beginSponsoringFutureReserves({
        source: next.publicKey(),
        sponsoredId: source.publicKey(),
      }),
    );
    index = 1;
    signers.push(next);
    if (!c.dangling) {
      ops.push(
        Operation.endSponsoringFutureReserves({ source: source.publicKey() }),
      );
    }
  }
  if (c.rollback) {
    ops.push(
      Operation.createAccount({
        source: payer.publicKey(),
        destination: other.publicKey(),
        startingBalance: "1",
      }),
    );
    signers.push(payer);
  }
  if (c.auth === "unsigned") signers = [];
  if (c.auth === "wrong") signers = [cosigner];
  if (c.auth === "unused") signers.push(cosigner);
  return {
    envelope: envelope(core, body(core, feeSource, ops, c.muxed), signers),
    index,
  };
}
async function entries(core: CoreEnv, keys: xdr.LedgerKey[]) {
  const result = await core.readLedgerEntries(keys);
  assertEquals(result.entries.length, keys.length);
  return result.entries.flatMap((e, n) =>
    e ? [{ keyHex: hex(keys[n].toXDR()), entryHex: hex(e.toXDR()) }] : []
  ).sort((a, b) => a.keyHex.localeCompare(b.keyHex));
}
await Deno.writeTextFile(output + ".rows.jsonl", "", { createNew: true });
const rows: Record<string, unknown>[] = [];
for (const protocol of [28, 29]) {
  for (const c of cases) {
    const core = await CoreEnv.create({
      binary,
      manifest,
      protocolVersion: protocol,
      emitClassicEvents: true,
      testingHighLimits: false,
      networkPassphrase:
        "Colibri RevokeSponsorship witnesses; isolated synthetic ledger only",
    });
    try {
      const { keys, op } = await setup(core, c),
        beforeTransaction = await entries(core, keys),
        latest = core.latest();
      const header = xdr.LedgerHeader.fromXDR(latest.headerXdr, "base64");
      assertEquals(header.ledgerVersion, protocol);
      assertEquals(header.baseReserve, 5_000_000);
      assertEquals(header.baseFee, 100);
      const tx = target(core, c, op),
        submitted = await core.submit(tx.envelope.toXDR("base64"));
      let result: xdr.TransactionResult,
        transactionMetaHex: string | null = null,
        feeProcessingHex: string[] = [];
      const timestamp = String(BigInt(latest.closeTime) + 1n);
      if (c.rejected) {
        assertEquals(submitted.status, "ERROR", c.name);
        assert(submitted.error);
        result = xdr.TransactionResult.fromXDR(submitted.error, "base64");
        assertEquals(core.latest(), latest);
      } else {
        assertEquals(submitted.status, "PENDING", c.name);
        const closed = await core.close(BigInt(timestamp)),
          actual = core.transaction(submitted.hash);
        assert(actual.status !== "NOT_FOUND");
        result = xdr.TransactionResult.fromXDR(actual.resultXdr, "base64");
        const processing =
          xdr.LedgerCloseMeta.fromXDR(closed.metadataXdr, "base64").value
            .txProcessing;
        assertEquals(processing.length, 1);
        transactionMetaHex = hex(processing[0].txApplyProcessing.toXDR());
        feeProcessingHex = processing[0].feeProcessing.map((x) =>
          hex(x.toXDR())
        );
      }
      let observedCode: string | undefined;
      if (
        result.result.type === "txSuccess" || result.result.type === "txFailed"
      ) {
        const op = result.result.value[tx.index];
        if (op.type === "opInner") {
          assert(op.value.type === "revokeSponsorship");
          observedCode = op.value.value.type;
        } else observedCode = op.type;
      }
      const after = await entries(core, keys),
        row = {
          protocol,
          name: c.name,
          included: !c.rejected,
          ledger: latest.sequence + 1,
          timestamp,
          networkIdHex: hex(hash(core.networkPassphrase)),
          baseFee: header.baseFee,
          baseReserve: header.baseReserve,
          beforeTransaction,
          after,
          envelopeHex: hex(tx.envelope.toXDR()),
          transactionResultHex: hex(result.toXDR()),
          transactionMetaHex,
          feeProcessingHex,
          observedCode: observedCode ?? null,
          expectedCode: c.code ??
            (c.rejected || c.dangling ? null : "revokeSponsorshipSuccess"),
          observedTransactionCode: result.result.type,
          expectedTransactionCode: c.txCode ?? "txSuccess",
        };
      await Deno.writeTextFile(
        output + ".rows.jsonl",
        JSON.stringify(row) + "\n",
        { append: true },
      );
      assertEquals(result.result.type, c.txCode ?? "txSuccess", c.name);
      if (row.expectedCode) {
        assertEquals(observedCode, row.expectedCode, c.name);
      }
      if (c.rejected) {
        assertEquals(after, beforeTransaction);
      }
      rows.push(row);
      console.log(
        `P${protocol} ${c.name}: ${result.result.type}/${
          observedCode ?? "no operation result"
        }`,
      );
    } finally {
      await core.dispose();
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
      scope:
        "Original signed Core RevokeSponsorship reference; native reserve ownership over all eligible existing target types. Excluded creation operations used only for reference state; no public Classic/WASM parity claim.",
      cases: rows,
    },
    null,
    2,
  ) + "\n",
  { createNew: true },
);
console.log(`Wrote ${rows.length} actual Core RevokeSponsorship witnesses`);
