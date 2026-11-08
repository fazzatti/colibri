/** Original signed Core SetTrustLineFlags witnesses and native indirect effects. */
import { assert, assertEquals } from "@std/assert";
import { CoreEnv } from "@colibri/test-tooling/env/core";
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
const identity = (b: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(b));
const owner = identity(82),
  issuer = identity(81),
  payer = identity(86),
  sponsor = identity(83),
  newSponsor = identity(84),
  other = identity(87),
  cosigner = identity(85),
  missing = identity(89);
const a = new Asset("FIFO", issuer.publicKey()),
  b = new Asset("OTHR", other.publicKey()),
  own = new Asset("OWNR", owner.publicKey());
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
const lineKey = (who: Keypair, asset: Asset) =>
  xdr.LedgerKey.trustline(
    new xdr.LedgerKeyTrustLine({
      accountId: who.xdrAccountId(),
      asset: asset.toTrustLineXdrObject(),
    }),
  );
type Pool = "native" | "credit" | "own";
interface Case {
  name: string;
  clear: number;
  set: number;
  old?: number;
  revocable?: boolean;
  clawback?: boolean;
  missingLine?: boolean;
  missingTrustor?: boolean;
  malformed?: string;
  offers?: "buy" | "sell" | "both";
  sponsored?: boolean;
  pool?: Pool;
  zero?: boolean;
  shared?: boolean;
  rounding?: boolean;
  twoPools?: boolean;
  sandwich?: boolean;
  reserveAvailable?: bigint;
  underfundedBacker?: boolean;
  fee?: "owner" | "issuer" | "sponsor" | "new";
  low?: "one" | "two-valid" | "two-refused";
  auth?: "unsigned" | "wrong" | "unused";
  rollback?: boolean;
  muxed?: boolean;
  code?: string;
  txCode?: string;
  rejected?: boolean;
}
const cases: Case[] = [];
for (const revocable of [false, true]) {
  for (const clawback of [false, true]) {
    for (const old of [0, 1, 2]) {
      for (const next of [0, 1, 2]) {
        const clear = old & ~next,
          set = next & ~old,
          denied = !revocable && (clear & 3) !== 0 && (set & 1) === 0;
        cases.push({
          name:
            `auth-${old}-to-${next}-revocable-${revocable}-clawback-${clawback}`,
          old,
          revocable,
          clawback,
          clear,
          set,
          ...(denied
            ? { code: "setTrustLineFlagsCantRevoke", txCode: "txFailed" }
            : {}),
        });
      }
    }
  }
}
for (const old of [0, 1, 2]) {
  for (const revocable of [false, true]) {
    cases.push({
      name: `clear-clawback-auth-${old}-revocable-${revocable}`,
      old,
      revocable,
      clawback: true,
      clear: 4,
      set: 0,
    });
  }
}
cases.push(
  {
    name: "missing-line",
    missingLine: true,
    clear: 0,
    set: 1,
    code: "setTrustLineFlagsNoTrustLine",
    txCode: "txFailed",
  },
  {
    name: "missing-trustor",
    missingTrustor: true,
    clear: 0,
    set: 1,
    code: "setTrustLineFlagsNoTrustLine",
    txCode: "txFailed",
  },
  {
    name: "cant-revoke-before-missing-line",
    missingLine: true,
    revocable: false,
    clear: 1,
    set: 0,
    code: "setTrustLineFlagsCantRevoke",
    txCode: "txFailed",
  },
  {
    name: "clear-absent-auth-still-cant-revoke",
    old: 0,
    revocable: false,
    clear: 2,
    set: 0,
    code: "setTrustLineFlagsCantRevoke",
    txCode: "txFailed",
  },
  {
    name: "resulting-both-auth-flags",
    old: 1,
    clear: 0,
    set: 2,
    code: "setTrustLineFlagsInvalidState",
    txCode: "txFailed",
  },
  {
    name: "resulting-both-auth-flags-without-revocable",
    old: 2,
    revocable: false,
    clear: 0,
    set: 1,
    code: "setTrustLineFlagsInvalidState",
    txCode: "txFailed",
  },
);
for (
  const malformed of [
    "native",
    "wrong-issuer",
    "self",
    "code4",
    "code12",
    "overlap",
    "unknown-set",
    "unknown-clear",
    "both-set",
    "clawback-set",
  ]
) {
  cases.push({
    name: `malformed-${malformed}`,
    malformed,
    clear: 0,
    set: 0,
    code: "setTrustLineFlagsMalformed",
    txCode: "txFailed",
    rejected: true,
  });
}
for (const offers of ["buy", "sell", "both"] as const) {
  for (const sponsored of [false, true]) {
    cases.push({
      name: `offers-${offers}-sponsored-${sponsored}`,
      offers,
      sponsored,
      clear: 1,
      set: 0,
    });
  }
}
cases.push({
  name: "maintain-keeps-offers",
  offers: "both",
  sponsored: true,
  clear: 1,
  set: 2,
});
for (const pool of ["native", "credit", "own"] as const) {
  for (const sponsored of [false, true]) {
    for (const zero of [false, true]) {
      cases.push({
        name: `pool-${pool}-sponsored-${sponsored}-zero-${zero}`,
        pool,
        sponsored,
        zero,
        clawback: true,
        clear: 1,
        set: 0,
      });
    }
  }
}
for (const pool of ["native", "credit", "own"] as const) {
  cases.push({
    name: `pool-${pool}-shared-rounding`,
    pool,
    shared: true,
    rounding: true,
    clear: 1,
    set: 0,
  });
}
cases.push(
  {
    name: "maintain-keeps-pool",
    pool: "native",
    sponsored: true,
    clear: 1,
    set: 2,
  },
  {
    name: "pool-two-native-key-order",
    pool: "native",
    twoPools: true,
    sponsored: true,
    clear: 1,
    set: 0,
  },
  {
    name: "pool-offers-removed-before-redemption",
    pool: "native",
    offers: "both",
    sponsored: true,
    clear: 1,
    set: 0,
  },
);
for (const sponsored of [false, true]) {
  cases.push({
    name: `pool-old-backer-underfunded-${sponsored}`,
    pool: "native",
    sponsored,
    underfundedBacker: true,
    clear: 1,
    set: 0,
  });
  for (
    const available of [
      4_999_999n,
      5_000_000n,
      9_999_999n,
      10_000_000n,
      10_000_001n,
    ]
  ) {
    cases.push({
      name: `pool-new-backer-${sponsored}-available-${available}`,
      pool: "native",
      sponsored,
      sandwich: true,
      reserveAvailable: available,
      clear: 1,
      set: 0,
      ...(available < 10_000_000n
        ? { code: "setTrustLineFlagsLowReserve", txCode: "txFailed" }
        : {}),
    });
  }
}
for (const fee of ["owner", "issuer", "sponsor", "new"] as const) {
  cases.push({
    name: `pool-redemption-fee-${fee}`,
    pool: "native",
    offers: "both",
    sponsored: true,
    sandwich: true,
    fee,
    clear: 1,
    set: 0,
  });
  cases.push({
    name: `offer-cleanup-fee-${fee}`,
    offers: "both",
    sponsored: true,
    fee,
    clear: 1,
    set: 0,
  });
}
for (const low of ["one", "two-valid", "two-refused"] as const) {
  cases.push({
    name: `issuer-low-threshold-${low}`,
    low,
    clear: 1,
    set: 0,
    ...(low === "two-refused"
      ? { code: "opBadAuth", txCode: "txFailed", rejected: true }
      : {}),
  });
}
for (const auth of ["unsigned", "wrong", "unused"] as const) {
  cases.push({
    name: `proof-${auth}`,
    auth,
    clear: 1,
    set: 0,
    txCode: auth === "unused" ? "txBadAuthExtra" : "txBadAuth",
    rejected: true,
  });
}
cases.push(
  {
    name: "later-op-rolls-back-offers",
    offers: "both",
    sponsored: true,
    rollback: true,
    clear: 1,
    set: 0,
    txCode: "txFailed",
  },
  {
    name: "later-op-rolls-back-pools-claims-and-events",
    pool: "native",
    twoPools: true,
    sponsored: true,
    rollback: true,
    clear: 1,
    set: 0,
    txCode: "txFailed",
  },
  {
    name: "muxed-source-and-payer",
    pool: "native",
    sponsored: true,
    fee: "issuer",
    muxed: true,
    clear: 1,
    set: 0,
  },
);
assertEquals(new Set(cases.map((c) => c.name)).size, cases.length);
if (Deno.args[1] === "--list") {
  console.log(JSON.stringify(cases.map((c) => c.name)));
  Deno.exit(0);
}
// Canonical wire helpers are copied unchanged from the qualified private Core
// Revoke producer. They do not interpret or replace target operation semantics.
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

function keyOf(entry: xdr.LedgerEntry): xdr.LedgerKey {
  const data = entry.data;
  switch (data.type) {
    case "account":
      return xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({ accountId: data.value.accountId }),
      );
    case "trustline":
      return xdr.LedgerKey.trustline(
        new xdr.LedgerKeyTrustLine({
          accountId: data.value.accountId,
          asset: data.value.asset,
        }),
      );
    case "offer":
      return xdr.LedgerKey.offer(
        new xdr.LedgerKeyOffer({
          sellerId: data.value.sellerId,
          offerId: data.value.offerId,
        }),
      );
    case "liquidityPool":
      return xdr.LedgerKey.liquidityPool(
        new xdr.LedgerKeyLiquidityPool({
          liquidityPoolId: data.value.liquidityPoolId,
        }),
      );
    case "claimableBalance":
      return xdr.LedgerKey.claimableBalance(
        new xdr.LedgerKeyClaimableBalance({ balanceId: data.value.balanceId }),
      );
    default:
      throw Error(`Unexpected reference entry ${data.type}`);
  }
}
function collect(meta: xdr.LedgerCloseMeta, keys: xdr.LedgerKey[]) {
  for (const processing of meta.value.txProcessing) {
    assert(processing.txApplyProcessing.type === "v4");
    const value = processing.txApplyProcessing.value;
    for (
      const change of [
        ...processing.feeProcessing,
        ...value.txChangesBefore,
        ...value.txChangesAfter,
        ...value.operations.flatMap((op) => op.changes),
      ]
    ) {
      keys.push(
        change.type === "ledgerEntryRemoved"
          ? change.value
          : keyOf(change.value),
      );
    }
  }
}
async function prepare(
  core: CoreEnv,
  keys: xdr.LedgerKey[],
  ops: xdr.Operation[],
  extra: Keypair[],
) {
  collect(await apply(core, ops, extra), keys);
}
async function setBalance(
  core: CoreEnv,
  keys: xdr.LedgerKey[],
  who: Keypair,
  target: bigint,
) {
  const current = core.account(who.publicKey()).balance;
  assert(current >= target);
  if (current > target) {
    await prepare(core, keys, [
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
async function minimum(core: CoreEnv, who: Keypair, reserve: bigint) {
  const { entries } = await core.readLedgerEntries([accountKey(who)]);
  const entry = entries[0];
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
async function setup(core: CoreEnv, c: Case) {
  const keys: xdr.LedgerKey[] = [
      owner,
      issuer,
      payer,
      sponsor,
      newSponsor,
      other,
      cosigner,
      missing,
    ].map(accountKey),
    reserve = c.underfundedBacker ? 500_000n : 5_000_000n;
  await core.upgrade({ baseReserve: Number(reserve) });
  await core.close(BigInt(core.latest().closeTime) + 1n);
  for (const who of [owner, issuer, payer, sponsor, newSponsor, other]) {
    await core.createAccount(who, "100");
  }
  await prepare(core, keys, [
    Operation.setOptions({
      source: issuer.publicKey(),
      setFlags: c.clawback ? 10 : 2,
    }),
  ], [issuer]);
  const ensured = new Set<string>();
  async function holding(who: Keypair, asset: Asset) {
    if (asset.isNative() || asset.getIssuer() === who.publicKey()) return;
    const id = who.publicKey() + asset.toString();
    if (ensured.has(id)) return;
    ensured.add(id);
    await prepare(core, keys, [
      Operation.changeTrust({ source: who.publicKey(), asset }),
    ], [who]);
    const by = [issuer, other, owner].find((x) =>
      x.publicKey() === asset.getIssuer()
    );
    assert(by);
    await prepare(core, keys, [
      Operation.payment({
        source: by.publicKey(),
        destination: who.publicKey(),
        asset,
        amount: "10",
      }),
    ], [by]);
  }
  if (!c.missingLine && !c.missingTrustor) await holding(owner, a);
  if (c.offers) {
    const ops: xdr.Operation[] = [];
    if (c.offers !== "sell") {
      ops.push(
        Operation.manageSellOffer({
          source: owner.publicKey(),
          selling: Asset.native(),
          buying: a,
          amount: "0.0000010",
          price: { n: 3, d: 2 },
        }),
      );
    }
    if (c.offers !== "buy") {
      ops.push(
        Operation.manageSellOffer({
          source: owner.publicKey(),
          selling: a,
          buying: Asset.native(),
          amount: "0.0000009",
          price: "1",
        }),
      );
    }
    if (c.sponsored) {
      ops.unshift(
        Operation.beginSponsoringFutureReserves({
          source: sponsor.publicKey(),
          sponsoredId: owner.publicKey(),
        }),
      );
    }
    if (c.sponsored) {
      ops.push(
        Operation.endSponsoringFutureReserves({ source: owner.publicKey() }),
      );
    }
    await prepare(core, keys, ops, c.sponsored ? [owner, sponsor] : [owner]);
  }
  async function addPool(kind: Pool) {
    const assetA = kind === "native" ? Asset.native() : a,
      assetB = kind === "own" ? own : kind === "credit" ? b : a,
      pool = new LiquidityPoolAsset(assetA, assetB, 30),
      wire = pool.toXdrObject();
    assert(wire.type === "assetTypePoolShare");
    const id = hex(hash(wire.value.toXDR()));
    for (const who of c.shared ? [owner, other] : [owner]) {
      await holding(who, assetA);
      await holding(who, assetB);
      const sponsored = c.sponsored && who === owner;
      const create = Operation.changeTrust({
        source: who.publicKey(),
        asset: pool,
      });
      await prepare(
        core,
        keys,
        sponsored
          ? [
            Operation.beginSponsoringFutureReserves({
              source: sponsor.publicKey(),
              sponsoredId: who.publicKey(),
            }),
            create,
            Operation.endSponsoringFutureReserves({ source: who.publicKey() }),
          ]
          : [create],
        sponsored ? [sponsor, who] : [who],
      );
      if (!c.zero) {
        await prepare(core, keys, [Operation.liquidityPoolDeposit({
          source: who.publicKey(),
          liquidityPoolId: id,
          maxAmountA: who === owner && c.rounding ? "0.0000005" : "0.0000010",
          maxAmountB: who === owner && c.rounding ? "0.0000007" : "0.0000020",
          minPrice: { n: 1, d: 10 },
          maxPrice: { n: 10, d: 1 },
        })], [who]);
      }
    }
  }
  if (c.pool) await addPool(c.pool);
  if (c.twoPools) await addPool("credit");
  if (
    c.old !== undefined && c.old !== 1 && !c.missingLine && !c.missingTrustor
  ) {
    await prepare(core, keys, [
      Operation.setTrustLineFlags({
        source: issuer.publicKey(),
        trustor: owner.publicKey(),
        asset: a,
        flags: {
          authorized: c.old === 1,
          authorizedToMaintainLiabilities: c.old === 2,
        },
      }),
    ], [issuer]);
  }
  if (c.revocable === false) {
    await prepare(core, keys, [
      Operation.setOptions({
        source: issuer.publicKey(),
        clearFlags: c.clawback ? 10 : 2,
      }),
    ], [issuer]);
  }
  if (c.underfundedBacker) {
    const backer = c.sponsored ? sponsor : owner;
    await setBalance(core, keys, backer, await minimum(core, backer, reserve));
    await core.upgrade({ baseReserve: 5_000_000 });
    await core.close(BigInt(core.latest().closeTime) + 1n);
  }
  if (c.reserveAvailable !== undefined) {
    const fee = c.fee === "new" ? 300n : 0n;
    await setBalance(
      core,
      keys,
      newSponsor,
      10_000_000n + c.reserveAvailable + fee,
    );
  }
  if (c.low) {
    await prepare(core, keys, [Operation.setOptions({
      source: issuer.publicKey(),
      lowThreshold: c.low === "one" ? 1 : 2,
      medThreshold: 3,
      highThreshold: 3,
      ...(c.low === "one"
        ? {}
        : { signer: { ed25519PublicKey: cosigner.publicKey(), weight: 1 } }),
    })], [issuer]);
  }
  return {
    keys: [...new Map(keys.map((key) => [hex(key.toXDR()), key])).values()],
  };
}
function target(core: CoreEnv, c: Case) {
  const source = c.malformed === "wrong-issuer" ? other : issuer,
    trustor = c.malformed === "self"
      ? issuer
      : c.missingTrustor
      ? missing
      : owner;
  let asset = a.toXdrObject(), clearFlags = c.clear, setFlags = c.set;
  if (c.malformed === "native") asset = Asset.native().toXdrObject();
  if (c.malformed === "code4") {
    asset = xdr.Asset.assetTypeCreditAlphanum4(
      new xdr.AlphaNum4({
        issuer: issuer.xdrAccountId(),
        assetCode: new Uint8Array([70, 0, 70, 79]),
      }),
    );
  }
  if (c.malformed === "code12") {
    asset = xdr.Asset.assetTypeCreditAlphanum12(
      new xdr.AlphaNum12({
        issuer: issuer.xdrAccountId(),
        assetCode: new Uint8Array(12),
      }),
    );
  }
  if (c.malformed === "overlap") {
    clearFlags = 1;
    setFlags = 1;
  }
  if (c.malformed === "unknown-set") setFlags = 8;
  if (c.malformed === "unknown-clear") clearFlags = 8;
  if (c.malformed === "both-set") setFlags = 3;
  if (c.malformed === "clawback-set") setFlags = 4;
  const feeSource = c.fee === "owner"
    ? owner
    : c.fee === "issuer"
    ? issuer
    : c.fee === "sponsor"
    ? sponsor
    : c.fee === "new"
    ? newSponsor
    : payer;
  let ops = [
      new xdr.Operation({
        sourceAccount: mux(
          source,
          c.muxed ? 18_446_744_073_709_551_615n : undefined,
        ),
        body: xdr.OperationBody.setTrustLineFlags(
          new xdr.SetTrustLineFlagsOp({
            trustor: trustor.xdrAccountId(),
            asset,
            clearFlags,
            setFlags,
          }),
        ),
      }),
    ],
    index = 0,
    signers = [feeSource, source];
  if (c.sandwich) {
    const backer = c.sponsored ? sponsor : owner;
    ops = [
      Operation.beginSponsoringFutureReserves({
        source: newSponsor.publicKey(),
        sponsoredId: backer.publicKey(),
      }),
      ...ops,
      Operation.endSponsoringFutureReserves({ source: backer.publicKey() }),
    ];
    index = 1;
    signers.push(newSponsor, backer);
  }
  if (c.rollback) {
    ops.push(
      Operation.createAccount({
        source: payer.publicKey(),
        destination: owner.publicKey(),
        startingBalance: "1",
      }),
    );
    signers.push(payer);
  }
  if (c.low === "two-valid") signers.push(cosigner);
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
        "Colibri SetTrustLineFlags witnesses; isolated synthetic ledger only",
    });
    try {
      const { keys } = await setup(core, c),
        beforeTransaction = await entries(core, keys),
        latest = core.latest();
      const header = xdr.LedgerHeader.fromXDR(latest.headerXdr, "base64");
      assertEquals(header.ledgerVersion, protocol);
      assertEquals(header.baseReserve, 5_000_000);
      assertEquals(header.baseFee, 100);
      const tx = target(core, c),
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
        const native = processing[0].txApplyProcessing;
        assert(native.type === "v4");
        const captured = new Set(
          beforeTransaction.map((entry) => entry.keyHex),
        );
        for (
          const change of [
            ...processing[0].feeProcessing,
            ...native.value.txChangesBefore,
            ...native.value.txChangesAfter,
            ...native.value.operations.flatMap((op) => op.changes),
          ]
        ) {
          if (change.type === "ledgerEntryState") {
            assert(
              captured.has(hex(keyOf(change.value).toXDR())),
              `Missing actual pre-fee state for ${c.name}`,
            );
          }
        }
        transactionMetaHex = hex(processing[0].txApplyProcessing.toXDR());
        collect(
          xdr.LedgerCloseMeta.fromXDR(closed.metadataXdr, "base64"),
          keys,
        );
        const unique = [
          ...new Map(keys.map((key) => [hex(key.toXDR()), key])).values(),
        ];
        keys.splice(0, keys.length, ...unique);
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
          assert(op.value.type === "setTrustLineFlags");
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
            (c.rejected ? null : "setTrustLineFlagsSuccess"),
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
        "Original signed Core SetTrustLineFlags reference: issuer/auth rules, offer liabilities, pool redemption/claims/reserve ownership and ordered events. Excluded native setup operations establish actual reference state; no public Classic/WASM or whole-task parity claim.",
      cases: rows,
    },
    null,
    2,
  ) + "\n",
  { createNew: true },
);
console.log(`Wrote ${rows.length} actual Core SetTrustLineFlags witnesses`);
