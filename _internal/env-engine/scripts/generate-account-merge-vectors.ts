/** Actual Core AccountMerge witnesses with original signed envelopes and actors. */
import { assert, assertEquals } from "@std/assert";
import { CoreEnv } from "@colibri/test-tooling/env/core";
import { Asset, hash, Keypair, Operation, xdr } from "stellar-sdk";
const output = Deno.args[0],
  binary = Deno.env.get("COLIBRI_CORE_BINARY"),
  manifestPath = Deno.env.get("COLIBRI_CORE_MANIFEST");
assert(output?.startsWith("/") && binary && manifestPath);
const manifest = JSON.parse(await Deno.readTextFile(manifestPath));
assertEquals(
  manifest.sha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
const options = { binary, manifest };
const identity = (b: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(b));
const owner = identity(82),
  destination = identity(83),
  payer = identity(81),
  sponsor = identity(84),
  cosigner = identity(85),
  issuer = identity(86),
  other = identity(87),
  newborn = identity(88),
  missing = identity(89);
const native = Asset.native(),
  issued = new Asset("FIFO", issuer.publicKey()),
  ownedIssued = new Asset("OWN", owner.publicKey());
const MAX = 9_223_372_036_854_775_807n;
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
const merge = (
  source: Keypair = owner,
  dest: Keypair = destination,
  toId?: bigint,
  sourceId?: bigint,
) =>
  new xdr.Operation({
    sourceAccount: mux(source, sourceId),
    body: xdr.OperationBody.accountMerge(mux(dest, toId)),
  });
const accountKey = (k: Keypair) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: k.xdrAccountId() }),
  );
const lineKey = (k: Keypair, asset: Asset) =>
  xdr.LedgerKey.trustline(
    new xdr.LedgerKeyTrustLine({
      accountId: k.xdrAccountId(),
      asset: asset.toTrustLineXdrObject(),
    }),
  );
const keysBase: xdr.LedgerKey[] = [
  owner,
  destination,
  payer,
  sponsor,
  cosigner,
  issuer,
  other,
  newborn,
  missing,
].map(accountKey);
keysBase.push(
  lineKey(owner, issued),
  lineKey(destination, issued),
  lineKey(other, ownedIssued),
);
type Kind =
  | "plain"
  | "immutable"
  | "subentry"
  | "immutable-subentry"
  | "sponsors-account"
  | "sponsors-signer"
  | "signers"
  | "sponsored-signers"
  | "twenty"
  | "disabled"
  | "high"
  | "preauth"
  | "preauth-sponsored"
  | "preauth-failure"
  | "sponsored-source"
  | "sponsored-zero"
  | "dest-full"
  | "dest-full-signers"
  | "dest-fee-capacity"
  | "issuer"
  | "far-sequence";
interface Case {
  name: string;
  kind?: Kind;
  missingDest?: boolean;
  self?: boolean;
  destId?: bigint;
  sourceId?: bigint;
  txId?: bigint;
  memo?: "text" | "id" | "hash" | "return";
  fee?: "payer" | "destination" | "missing";
  mode?: "unsigned" | "wrong" | "unused" | "alternate";
  extraCosigner?: boolean;
  code?: string;
  txCode?: string;
  rejected?: boolean;
  flow?:
    | "future"
    | "rollback"
    | "recreate"
    | "fresh"
    | "twice"
    | "missing-source";
  index?: number;
}
const cases: Case[] = [
  { name: "plain" },
  {
    name: "destination-missing",
    missingDest: true,
    code: "accountMergeNoAccount",
    txCode: "txFailed",
  },
  {
    name: "self-refused",
    self: true,
    rejected: true,
    code: "accountMergeMalformed",
    txCode: "txFailed",
  },
  {
    name: "self-mux-refused",
    self: true,
    destId: 1n,
    rejected: true,
    code: "accountMergeMalformed",
    txCode: "txFailed",
  },
  {
    name: "immutable",
    kind: "immutable",
    code: "accountMergeImmutableSet",
    txCode: "txFailed",
  },
  {
    name: "missing-before-immutable",
    kind: "immutable",
    missingDest: true,
    code: "accountMergeNoAccount",
    txCode: "txFailed",
  },
  {
    name: "subentry",
    kind: "subentry",
    code: "accountMergeHasSubEntries",
    txCode: "txFailed",
  },
  {
    name: "immutable-before-subentry",
    kind: "immutable-subentry",
    code: "accountMergeImmutableSet",
    txCode: "txFailed",
  },
  {
    name: "sponsoring-account",
    kind: "sponsors-account",
    code: "accountMergeIsSponsor",
    txCode: "txFailed",
  },
  {
    name: "sponsoring-signer",
    kind: "sponsors-signer",
    code: "accountMergeIsSponsor",
    txCode: "txFailed",
  },
  {
    name: "future-sponsorship-counter",
    flow: "future",
    index: 1,
    code: "accountMergeIsSponsor",
    txCode: "txFailed",
  },
  { name: "all-four-signers-cleanup", kind: "signers" },
  { name: "signer-sponsor-is-destination", kind: "sponsored-signers" },
  { name: "twenty-signers-cleanup", kind: "twenty" },
  {
    name: "disabled-master-alternate-signer",
    kind: "disabled",
    mode: "alternate",
  },
  { name: "high-threshold-valid", kind: "high", extraCosigner: true },
  {
    name: "high-threshold-refused",
    kind: "high",
    rejected: true,
    code: "opBadAuth",
    txCode: "txFailed",
  },
  { name: "preauth-unsigned", kind: "preauth", mode: "unsigned" },
  {
    name: "preauth-sponsored-cleanup",
    kind: "preauth-sponsored",
    mode: "unsigned",
  },
  {
    name: "preauth-included-failure",
    kind: "preauth-failure",
    mode: "unsigned",
    missingDest: true,
    code: "accountMergeNoAccount",
    txCode: "txFailed",
  },
  { name: "sponsored-source-positive", kind: "sponsored-source", fee: "payer" },
  {
    name: "sponsored-zero-destination-is-sponsor",
    kind: "sponsored-zero",
    fee: "payer",
  },
  {
    name: "destination-buying-liabilities-full",
    kind: "dest-full",
    code: "accountMergeDestFull",
    txCode: "txFailed",
  },
  {
    name: "destination-full-rolls-back-signer-cleanup",
    kind: "dest-full-signers",
    code: "accountMergeDestFull",
    txCode: "txFailed",
  },
  {
    name: "destination-pays-fee-exact-capacity",
    kind: "dest-fee-capacity",
    fee: "destination",
  },
  {
    name: "later-operation-rolls-back-merge",
    flow: "rollback",
    code: "accountMergeSuccess",
    txCode: "txFailed",
  },
  { name: "merge-and-recreate-source", flow: "recreate" },
  {
    name: "fresh-source-sequence-too-far",
    flow: "fresh",
    index: 1,
    code: "accountMergeSeqnumTooFar",
    txCode: "txFailed",
  },
  {
    name: "second-merge-no-source",
    flow: "twice",
    index: 1,
    code: "opNoAccount",
    txCode: "txFailed",
  },
  {
    name: "explicit-missing-operation-source",
    flow: "missing-source",
    code: "opNoAccount",
    txCode: "txFailed",
  },
  {
    name: "unsigned-refused",
    mode: "unsigned",
    rejected: true,
    txCode: "txBadAuth",
  },
  {
    name: "wrong-proof-refused",
    mode: "wrong",
    rejected: true,
    txCode: "txBadAuth",
  },
  {
    name: "unused-proof-refused",
    mode: "unused",
    rejected: true,
    txCode: "txBadAuthExtra",
  },
  { name: "muxed-destination-zero", destId: 0n },
  { name: "muxed-destination-maximum", destId: 18_446_744_073_709_551_615n },
  { name: "muxed-destination-precedes-memo", destId: 0n, memo: "text" },
  { name: "memo-text", memo: "text" },
  { name: "memo-id", memo: "id" },
  { name: "memo-hash", memo: "hash" },
  { name: "memo-return", memo: "return" },
  { name: "muxed-operation-source", sourceId: 19n },
  { name: "muxed-transaction-source", txId: 23n },
  {
    name: "muxed-all-roles",
    sourceId: 0n,
    txId: 18_446_744_073_709_551_615n,
    destId: 18_446_744_073_709_551_615n,
    memo: "id",
  },
  { name: "alternate-fee-payer", fee: "payer" },
  { name: "issuer-with-holder-can-merge", kind: "issuer" },
  {
    name: "source-sequence-too-far",
    kind: "far-sequence",
    code: "accountMergeSeqnumTooFar",
    txCode: "txFailed",
  },
  {
    name: "missing-fee-source",
    fee: "missing",
    rejected: true,
    txCode: "txNoAccount",
  },
];
function memo(c: Pick<Case, "memo">): xdr.Memo {
  return c.memo === "text"
    ? xdr.Memo.memoText("Merge memo")
    : c.memo === "id"
    ? xdr.Memo.memoId(18_446_744_073_709_551_615n)
    : c.memo === "hash"
    ? xdr.Memo.memoHash(new Uint8Array(32).fill(31))
    : c.memo === "return"
    ? xdr.Memo.memoReturn(new Uint8Array(32).fill(32))
    : xdr.Memo.memoNone();
}
function body(
  core: CoreEnv,
  source: Keypair,
  ops: xdr.Operation[],
  c: Pick<Case, "memo" | "txId"> = {},
  sequence?: bigint,
) {
  return new xdr.Transaction({
    sourceAccount: mux(source, c.txId),
    fee: 100 * ops.length,
    seqNum: sequence ??
      (source === missing ? 1n : core.account(source.publicKey()).seqNum + 1n),
    cond: xdr.Preconditions.precondTime(
      new xdr.TimeBounds({ minTime: 0n, maxTime: 0n }),
    ),
    memo: memo(c),
    operations: ops,
    ext: xdr.TransactionExt.v0(),
  });
}
function bodyHash(core: CoreEnv, tx: xdr.Transaction) {
  return hash(
    new xdr.TransactionSignaturePayload({
      networkId: xdr.Hash.fromXdrObject(hash(core.networkPassphrase)),
      taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction
        .envelopeTypeTx(tx),
    }).toXDR(),
  );
}
function envelope(core: CoreEnv, tx: xdr.Transaction, signers: Keypair[]) {
  const digest = bodyHash(core, tx);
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
async function apply(
  core: CoreEnv,
  source: Keypair,
  ops: xdr.Operation[],
  extra: Keypair[] = [],
) {
  const tx = envelope(core, body(core, source, ops), [source, ...extra]);
  const submit = await core.submit(tx.toXDR("base64"));
  assertEquals(submit.status, "PENDING");
  const close = await core.close(BigInt(core.latest().closeTime) + 1n);
  assertEquals(core.transaction(submit.hash).status, "SUCCESS");
  return xdr.LedgerCloseMeta.fromXDR(close.metadataXdr, "base64");
}
function target(core: CoreEnv, c: Case, sequence?: bigint) {
  const feeSource = c.fee === "payer"
    ? payer
    : c.fee === "destination"
    ? destination
    : c.fee === "missing"
    ? missing
    : owner;
  const dest = c.self ? owner : c.missingDest ? missing : destination;
  const opSource = c.flow === "fresh"
    ? newborn
    : c.flow === "missing-source"
    ? missing
    : owner;
  let ops = [merge(opSource, dest, c.destId, c.sourceId)],
    signers = [feeSource, opSource];
  if (c.flow === "future") {
    ops = [
      Operation.beginSponsoringFutureReserves({
        sponsoredId: other.publicKey(),
        source: owner.publicKey(),
      }),
      ...ops,
      Operation.endSponsoringFutureReserves({ source: other.publicKey() }),
    ];
    signers.push(other);
  }
  if (c.flow === "rollback") {
    ops.push(
      Operation.changeTrust({
        asset: issued,
        limit: "0",
        source: payer.publicKey(),
      }),
    );
    signers.push(payer);
  }
  if (c.flow === "recreate") {
    ops.push(
      Operation.createAccount({
        destination: owner.publicKey(),
        startingBalance: "10",
        source: destination.publicKey(),
      }),
    );
    signers.push(destination);
  }
  if (c.flow === "fresh") {
    ops.unshift(
      Operation.createAccount({
        destination: newborn.publicKey(),
        startingBalance: "10",
        source: owner.publicKey(),
      }),
    );
  }
  if (c.flow === "twice") ops.push(merge(owner, dest));
  if (c.extraCosigner || c.mode === "unused") signers.push(cosigner);
  if (c.mode === "unsigned") signers = [];
  if (c.mode === "wrong" || c.mode === "alternate") signers = [cosigner];
  return envelope(core, body(core, feeSource, ops, c, sequence), signers);
}
async function setup(core: CoreEnv, c: Case): Promise<xdr.LedgerKey[]> {
  const kind = c.kind ?? "plain", keys = [...keysBase];
  await core.upgrade({ baseReserve: 5_000_000 });
  await core.close(BigInt(core.latest().closeTime) + 1n);
  const sponsoredSource = [
    "sponsored-source",
    "sponsored-zero",
    "dest-fee-capacity",
  ].includes(kind);
  for (const key of [owner, destination, payer, sponsor, issuer, other]) {
    if (key !== owner || !sponsoredSource) await core.createAccount(key, "100");
  }
  if (sponsoredSource) {
    const by = kind === "sponsored-zero" ? destination : sponsor;
    const starting = kind === "sponsored-zero"
      ? "0"
      : kind === "dest-fee-capacity"
      ? amount(100n)
      : "10";
    await apply(core, payer, [
      Operation.beginSponsoringFutureReserves({
        sponsoredId: owner.publicKey(),
        source: by.publicKey(),
      }),
      Operation.createAccount({
        destination: owner.publicKey(),
        startingBalance: starting,
      }),
      Operation.endSponsoringFutureReserves({ source: owner.publicKey() }),
    ], [by, owner]);
  }
  if (["subentry", "immutable-subentry"].includes(kind)) {
    await apply(core, owner, [Operation.changeTrust({ asset: issued })]);
  }
  if (["immutable", "immutable-subentry"].includes(kind)) {
    await apply(core, owner, [Operation.setOptions({ setFlags: 4 })]);
  }
  if (kind === "sponsors-account") {
    await apply(core, owner, [
      Operation.beginSponsoringFutureReserves({
        sponsoredId: newborn.publicKey(),
      }),
      Operation.createAccount({
        destination: newborn.publicKey(),
        startingBalance: "0",
      }),
      Operation.endSponsoringFutureReserves({ source: newborn.publicKey() }),
    ], [newborn]);
  }
  if (kind === "sponsors-signer") {
    await apply(core, owner, [
      Operation.beginSponsoringFutureReserves({
        sponsoredId: other.publicKey(),
      }),
      Operation.setOptions({
        source: other.publicKey(),
        signer: { ed25519PublicKey: cosigner.publicKey(), weight: 1 },
      }),
      Operation.endSponsoringFutureReserves({ source: other.publicKey() }),
    ], [other]);
  }
  if (
    [
      "signers",
      "sponsored-signers",
      "dest-full-signers",
      "twenty",
      "disabled",
      "high",
    ].includes(kind)
  ) {
    let ops: xdr.Operation[];
    if (kind === "twenty") {
      ops = Array.from({ length: 20 }, (_, n) =>
        Operation.setOptions({
          signer: {
            ed25519PublicKey: identity(100 + n).publicKey(),
            weight: 1,
          },
        }));
    } else if (kind === "disabled" || kind === "high") {
      ops = [
        Operation.setOptions({
          signer: { ed25519PublicKey: cosigner.publicKey(), weight: 1 },
          ...(kind === "disabled" ? { masterWeight: 0 } : { highThreshold: 2 }),
        }),
      ];
    } else {ops = [
        Operation.setOptions({
          signer: { ed25519PublicKey: cosigner.publicKey(), weight: 1 },
        }),
        Operation.setOptions({
          signer: { preAuthTx: new Uint8Array(32).fill(17), weight: 1 },
        }),
        Operation.setOptions({
          signer: { sha256Hash: new Uint8Array(32).fill(18), weight: 1 },
        }),
        new xdr.Operation({
          sourceAccount: null,
          body: xdr.OperationBody.setOptions(
            new xdr.SetOptionsOp({
              inflationDest: null,
              setFlags: null,
              clearFlags: null,
              masterWeight: null,
              lowThreshold: null,
              medThreshold: null,
              highThreshold: null,
              homeDomain: null,
              signer: new xdr.Signer({
                key: xdr.SignerKey.signerKeyTypeEd25519SignedPayload(
                  new xdr.SignerKeyEd25519SignedPayload({
                    ed25519: cosigner.rawPublicKey(),
                    payload: new Uint8Array([19]),
                  }),
                ),
                weight: 1,
              }),
            }),
          ),
        }),
      ];}
    const sponsored = kind === "sponsored-signers" ||
      kind === "dest-full-signers";
    if (sponsored) {
      ops = [
        Operation.beginSponsoringFutureReserves({
          sponsoredId: owner.publicKey(),
          source: destination.publicKey(),
        }),
        ...ops,
        Operation.endSponsoringFutureReserves({ source: owner.publicKey() }),
      ];
    }
    await apply(core, owner, ops, sponsored ? [destination] : []);
  }
  if (kind.startsWith("preauth")) {
    const planned = target(
      core,
      c,
      core.account(owner.publicKey()).seqNum + 2n,
    );
    assert(planned.type === "envelopeTypeTx");
    const digest = bodyHash(core, planned.value.tx);
    let ops = [
      Operation.setOptions({
        masterWeight: 0,
        signer: { preAuthTx: digest, weight: 1 },
      }),
    ];
    if (kind !== "preauth") {
      ops = [
        Operation.beginSponsoringFutureReserves({
          sponsoredId: owner.publicKey(),
          source: destination.publicKey(),
        }),
        ...ops,
        Operation.endSponsoringFutureReserves({ source: owner.publicKey() }),
      ];
    }
    await apply(core, owner, ops, kind !== "preauth" ? [destination] : []);
  }
  if (["dest-full", "dest-full-signers", "dest-fee-capacity"].includes(kind)) {
    await apply(core, destination, [Operation.changeTrust({ asset: issued })]);
    await apply(core, issuer, [
      Operation.payment({
        destination: destination.publicKey(),
        asset: issued,
        amount: amount(MAX),
      }),
    ]);
    const capacity = MAX - core.account(destination.publicKey()).balance + 100n;
    const close = await apply(core, destination, [
      Operation.manageSellOffer({
        selling: issued,
        buying: native,
        amount: amount(capacity),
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
  if (kind === "issuer") {
    await apply(core, other, [Operation.changeTrust({ asset: ownedIssued })]);
  }
  if (kind === "far-sequence") {
    await apply(core, owner, [
      Operation.bumpSequence({ bumpTo: String(MAX - 1n) }),
    ]);
  }
  return keys;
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
      ...options,
      protocolVersion: protocol,
      emitClassicEvents: true,
      testingHighLimits: false,
      networkPassphrase:
        "Colibri AccountMerge witnesses; isolated synthetic ledger only",
    });
    try {
      const keys = await setup(core, c),
        beforeTransaction = await entries(core, keys),
        latest = core.latest();
      const header = xdr.LedgerHeader.fromXDR(latest.headerXdr, "base64");
      assertEquals(header.ledgerVersion, protocol);
      assertEquals(header.baseReserve, 5_000_000);
      assertEquals(header.baseFee, 100);
      const tx = target(core, c),
        submitted = await core.submit(tx.toXDR("base64"));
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
        const closed = await core.close(BigInt(timestamp));
        const actual = core.transaction(submitted.hash);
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
        const op = result.result.value[c.index ?? 0];
        if (op.type === "opInner") {
          assert(op.value.type === "accountMerge");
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
          envelopeHex: hex(tx.toXDR()),
          transactionResultHex: hex(result.toXDR()),
          transactionMetaHex,
          feeProcessingHex,
          observedCode: observedCode ?? null,
          expectedCode: c.code ?? (c.rejected ? null : "accountMergeSuccess"),
          observedTransactionCode: result.result.type,
          expectedTransactionCode: c.txCode ?? "txSuccess",
        };
      await Deno.writeTextFile(
        output + ".rows.jsonl",
        JSON.stringify(row) + "\n",
        { append: true },
      );
      assertEquals(result.result.type, c.txCode ?? "txSuccess", c.name);
      if (c.code || !c.rejected) {
        assertEquals(observedCode, c.code ?? "accountMergeSuccess", c.name);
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
        "Original signed Core AccountMerge reference; one transaction per closed ledger, no full transaction-set max-sequence proof.",
      cases: rows,
    },
    null,
    2,
  ) + "\n",
  { createNew: true },
);
console.log(`Wrote ${rows.length} actual Core AccountMerge witnesses`);
