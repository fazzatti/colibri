/** Original Core V2/admission/fee/application witnesses; no public network. */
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
const identity = (b: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(b));
const owner = identity(82),
  payer = identity(81),
  sponsor = identity(83),
  extra = identity(84),
  payloadSigner = identity(85),
  destination = identity(88),
  missing = identity(89);
const hex = (b: Uint8Array) =>
  Array.from(b, (n) => n.toString(16).padStart(2, "0")).join("");
const MAX = 9_223_372_036_854_775_807n, UMAX = 18_446_744_073_709_551_615n;
const mux = (k: Keypair) => xdr.MuxedAccount.keyTypeEd25519(k.rawPublicKey());
const accountKey = (k: Keypair) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: k.xdrAccountId() }),
  );
type Boundary = "below" | "at" | "above" | "max";
type Extra =
  | "ed"
  | "source"
  | "hashx"
  | "hashx-empty"
  | "payload"
  | "payload64"
  | "payload-other"
  | "preauth";
interface Case {
  name: string;
  condition?: "none" | "time";
  stamp?: boolean;
  min?: "zero" | "at" | "above" | "negative" | "max";
  proposed?: "same" | "lower" | "jump" | "max" | "starting";
  sourceMax?: boolean;
  sourceMaxMinusOne?: boolean;
  ledger?:
    | "min-below"
    | "min-at"
    | "min-above"
    | "max-before"
    | "max-at"
    | "max-after"
    | "zero"
    | "reversed"
    | "u32max";
  age?: Boundary;
  gap?: Boundary;
  timeMin?: Boundary;
  extras?: Extra[];
  duplicate?: boolean;
  emptyPayload?: boolean;
  mode?: "missing" | "wrong" | "hint" | "unused" | "unsigned";
  preauth?: "plain" | "sponsored";
  emptyOps?: boolean;
  fee?: number;
  rejected?: boolean;
  code?: string;
  omittedAtNomination?: boolean;
}
const cases: Case[] = [
  { name: "none", condition: "none" },
  { name: "time-zero", condition: "time" },
  { name: "v2-all-zero" },
  { name: "v2-time-zero", timeMin: "below" },
  {
    name: "strict-sequence-jump",
    proposed: "jump",
    rejected: true,
    code: "txBadSeq",
  },
  { name: "minimum-zero-jump", min: "zero", proposed: "jump" },
  { name: "minimum-current-jump", min: "at", proposed: "jump" },
  { name: "minimum-negative-native-range", min: "negative", proposed: "jump" },
  {
    name: "minimum-above-current",
    min: "above",
    proposed: "jump",
    rejected: true,
    code: "txBadSeq",
  },
  {
    name: "minimum-i64-max",
    min: "max",
    proposed: "jump",
    rejected: true,
    code: "txBadSeq",
  },
  {
    name: "proposed-same",
    min: "zero",
    proposed: "same",
    rejected: true,
    code: "txBadSeq",
  },
  {
    name: "proposed-lower",
    min: "zero",
    proposed: "lower",
    rejected: true,
    code: "txBadSeq",
  },
  { name: "proposed-i64-max-with-minimum", min: "zero", proposed: "max" },
  {
    name: "source-i64-max-minus-one",
    sourceMaxMinusOne: true,
    proposed: "max",
  },
  {
    name: "source-i64-max",
    sourceMax: true,
    min: "zero",
    proposed: "max",
    rejected: true,
    code: "txBadSeq",
  },
  {
    name: "application-starting-sequence",
    min: "zero",
    proposed: "starting",
    omittedAtNomination: true,
  },
  {
    name: "application-starting-preauth-cleanup",
    min: "zero",
    proposed: "starting",
    preauth: "plain",
    omittedAtNomination: true,
  },
  {
    name: "application-starting-sponsored-preauth-cleanup",
    min: "zero",
    proposed: "starting",
    preauth: "sponsored",
    omittedAtNomination: true,
  },
  {
    name: "missing-operation",
    emptyOps: true,
    rejected: true,
    code: "txMissingOperation",
  },
];
for (
  const ledger of [
    "min-below",
    "min-at",
    "min-above",
    "max-before",
    "max-at",
    "max-after",
    "zero",
    "reversed",
    "u32max",
  ] as const
) {
  cases.push({
    name: `ledger-${ledger}`,
    ledger,
    ...(["min-above", "reversed", "u32max"].includes(ledger)
      ? { rejected: true, code: "txTooEarly" }
      : ledger === "max-before" || ledger === "max-at"
      ? { rejected: true, code: "txTooLate" }
      : {}),
  });
}
for (const stamp of [false, true]) {
  for (const which of ["age", "gap"] as const) {
    for (const boundary of ["below", "at", "above", "max"] as const) {
      cases.push({
        name: `${which}-${boundary}-v3-${stamp}`,
        stamp,
        [which]: boundary,
        ...(boundary === "above" || boundary === "max"
          ? { rejected: true, code: "txBadMinSeqAgeOrGap" }
          : {}),
      });
    }
  }
}
for (const boundary of ["at", "above", "max"] as const) {
  cases.push({
    name: `local-policy-matched-core-min-time-${boundary}`,
    timeMin: boundary,
    ...(boundary !== "at" ? { rejected: true, code: "txTooEarly" } : {}),
  });
}
for (
  const kind of [
    "ed",
    "source",
    "hashx",
    "hashx-empty",
    "payload",
    "payload64",
  ] as const
) cases.push({ name: `extra-${kind}`, extras: [kind] });
for (
  const extras of [["ed", "hashx"], ["source", "ed"], [
    "payload",
    "payload-other",
  ]] as Extra[][]
) cases.push({ name: `two-extras-${extras.join("-")}`, extras });
for (const kind of ["ed", "hashx", "payload", "preauth"] as const) {
  cases.push({
    name: `duplicate-${kind}`,
    extras: [kind],
    duplicate: true,
    rejected: true,
    code: "txMalformed",
  });
}
cases.push({
  name: "empty-payload-shape",
  extras: ["payload"],
  emptyPayload: true,
  rejected: true,
  code: "txMalformed",
}, {
  name: "extra-preauth-does-not-match",
  extras: ["preauth"],
  rejected: true,
  code: "txBadAuth",
}, {
  name: "shape-before-missing-operation-and-fee",
  extras: ["ed"],
  duplicate: true,
  emptyOps: true,
  fee: 0,
  rejected: true,
  code: "txMalformed",
});
for (const kind of ["ed", "hashx", "payload"] as const) {
  for (const mode of ["missing", "wrong", "hint"] as const) {
    cases.push({
      name: `extra-${kind}-${mode}`,
      extras: [kind],
      mode,
      rejected: true,
      code: "txBadAuth",
    });
  }
}
cases.push({
  name: "unused-proof",
  mode: "unused",
  rejected: true,
  code: "txBadAuthExtra",
}, { name: "unsigned", mode: "unsigned", rejected: true, code: "txBadAuth" });
assertEquals(new Set(cases.map((c) => c.name)).size, cases.length);
if (Deno.args[1] === "--list") {
  console.log(JSON.stringify(cases.map((c) => c.name)));
  Deno.exit(0);
}
function digest(core: CoreEnv, tx: xdr.Transaction) {
  return hash(
    new xdr.TransactionSignaturePayload({
      networkId: xdr.Hash.fromXdrObject(hash(core.networkPassphrase)),
      taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction
        .envelopeTypeTx(tx),
    }).toXDR(),
  );
}
const decorated = (k: Keypair, bytes: Uint8Array, hint = k.signatureHint()) =>
  new xdr.DecoratedSignature({ hint, signature: k.sign(bytes) });
function signed(
  core: CoreEnv,
  source: Keypair,
  ops: xdr.Operation[],
  signers: Keypair[],
) {
  const tx = new xdr.Transaction({
    sourceAccount: mux(source),
    fee: 100 * ops.length,
    seqNum: core.account(source.publicKey()).seqNum + 1n,
    cond: xdr.Preconditions.precondNone(),
    memo: xdr.Memo.memoNone(),
    operations: ops,
    ext: xdr.TransactionExt.v0(),
  });
  return xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({
      tx,
      signatures: [...new Map(signers.map((k) => [k.publicKey(), k])).values()]
        .map((k) => decorated(k, digest(core, tx))),
    }),
  );
}
async function apply(
  core: CoreEnv,
  source: Keypair,
  ops: xdr.Operation[],
  signers: Keypair[],
) {
  const tx = signed(core, source, ops, signers),
    submit = await core.submit(tx.toXDR("base64"));
  assertEquals(submit.status, "PENDING");
  const closed = await core.close(BigInt(core.latest().closeTime) + 1n),
    actual = core.transaction(submit.hash);
  assert(actual.status !== "NOT_FOUND");
  if (actual.status !== "SUCCESS") {
    await Deno.writeTextFile(
      output + ".setup-failure.json",
      JSON.stringify(
        { envelopeHex: hex(tx.toXDR()), actual, closed },
        null,
        2,
      ) + "\n",
      { createNew: true },
    );
  }
  assertEquals(actual.status, "SUCCESS");
}
async function sourceMetadata(core: CoreEnv) {
  const value = (await core.readLedgerEntries([accountKey(owner)])).entries[0];
  assert(value?.data.type === "account");
  const native = value.data.value;
  if (
    native.ext.type === "v1" && native.ext.value.ext.type === "v2" &&
    native.ext.value.ext.value.ext.type === "v3"
  ) {
    return {
      time: native.ext.value.ext.value.ext.value.seqTime,
      ledger: native.ext.value.ext.value.ext.value.seqLedger,
    };
  }
  return { time: 0n, ledger: 0 };
}
function payload(kind: Extra, c: Case) {
  return c.emptyPayload
    ? new Uint8Array()
    : kind === "payload64"
    ? new Uint8Array(64).fill(7)
    : kind === "payload-other"
    ? new Uint8Array([5, 6, 8])
    : new Uint8Array([5, 6, 7]);
}
function preimage(kind: Extra) {
  return kind === "hashx-empty" ? new Uint8Array() : new Uint8Array([8, 9, 10]);
}
function extraKey(kind: Extra, c: Case): xdr.SignerKey {
  if (kind === "source" || kind === "ed") {
    return xdr.SignerKey.signerKeyTypeEd25519(
      (kind === "source" ? owner : extra).rawPublicKey(),
    );
  }
  if (kind.startsWith("hashx")) {
    return xdr.SignerKey.signerKeyTypeHashX(hash(preimage(kind)));
  }
  if (kind === "preauth") {
    return xdr.SignerKey.signerKeyTypePreAuthTx(new Uint8Array(32).fill(19));
  }
  return xdr.SignerKey.signerKeyTypeEd25519SignedPayload(
    new xdr.SignerKeyEd25519SignedPayload({
      ed25519: payloadSigner.rawPublicKey(),
      payload: payload(kind, c),
    }),
  );
}
async function target(core: CoreEnv, c: Case, extraLedger = 0) {
  const latest = core.latest(),
    current = core.account(owner.publicKey()).seqNum,
    next = latest.sequence + 1 + extraLedger,
    metadata = await sourceMetadata(core),
    time = BigInt(latest.closeTime);
  const seq = c.proposed === "max"
    ? MAX
    : c.proposed === "starting"
    ? BigInt(next) << 32n
    : c.proposed === "same"
    ? current
    : c.proposed === "lower"
    ? current - 1n
    : current + (c.proposed === "jump" ? 10n : 1n);
  let extraSigners = (c.extras ?? []).map((kind) => extraKey(kind, c));
  if (c.duplicate) extraSigners = [extraSigners[0], extraSigners[0]];
  let ledgerBounds: xdr.LedgerBounds | null = null;
  if (c.ledger) {
    const min = c.ledger === "min-below"
      ? next - 1
      : c.ledger === "min-at"
      ? next
      : c.ledger === "min-above"
      ? next + 1
      : c.ledger === "reversed"
      ? next + 1
      : c.ledger === "u32max"
      ? 4_294_967_295
      : 0;
    const max = c.ledger === "max-before"
      ? next - 1
      : c.ledger === "max-at" || c.ledger === "reversed"
      ? next
      : c.ledger === "max-after"
      ? next + 1
      : 0;
    ledgerBounds = new xdr.LedgerBounds({ minLedger: min, maxLedger: max });
  }
  const age = time - metadata.time, gap = BigInt(next - metadata.ledger);
  const boundary = (kind: Boundary | undefined, value: bigint, max: bigint) =>
    kind === undefined
      ? 0n
      : kind === "max"
      ? max
      : kind === "above"
      ? value + 1n
      : kind === "below"
      ? value > 0n ? value - 1n : 0n
      : value;
  const conditions = new xdr.PreconditionsV2({
    timeBounds: c.timeMin
      ? new xdr.TimeBounds({
        minTime: c.timeMin === "below" ? 0n : boundary(c.timeMin, time, UMAX),
        maxTime: 0n,
      })
      : null,
    ledgerBounds,
    minSeqNum: c.min === "zero"
      ? 0n
      : c.min === "at"
      ? current
      : c.min === "above"
      ? current + 1n
      : c.min === "negative"
      ? -1n
      : c.min === "max"
      ? MAX
      : null,
    minSeqAge: boundary(c.age, age, UMAX),
    minSeqLedgerGap: Number(boundary(c.gap, gap, 4_294_967_295n)),
    extraSigners,
  });
  const tx = new xdr.Transaction({
    sourceAccount: mux(owner),
    fee: c.fee ?? 100,
    seqNum: seq,
    cond: c.condition === "none"
      ? xdr.Preconditions.precondNone()
      : c.condition === "time"
      ? xdr.Preconditions.precondTime(
        new xdr.TimeBounds({ minTime: 0n, maxTime: 0n }),
      )
      : xdr.Preconditions.precondV2(conditions),
    memo: xdr.Memo.memoNone(),
    operations: c.emptyOps ? [] : [
      Operation.createAccount({
        destination: destination.publicKey(),
        startingBalance: "1",
      }),
    ],
    ext: xdr.TransactionExt.v0(),
  });
  const hashTx = digest(core, tx);
  let signatures = c.preauth || c.mode === "unsigned"
    ? []
    : [decorated(owner, hashTx)];
  if (c.mode !== "missing" && c.mode !== "unsigned") {
    for (const kind of new Set(c.extras ?? [])) {
      if (kind === "source" || kind === "preauth") {
        continue;
      }
      let hint: Uint8Array, signature: Uint8Array;
      if (kind === "ed") {
        hint = extra.signatureHint();
        const message = hashTx.slice();
        if (c.mode === "wrong") message[0] ^= 1;
        signature = extra.sign(message);
      } else if (kind.startsWith("hashx")) {
        signature = preimage(kind);
        hint = hash(signature).slice(-4);
        if (c.mode === "wrong") signature = new Uint8Array([99]);
      } else {
        const value = payload(kind, c), tail = new Uint8Array(4);
        tail.set(value.slice(Math.max(0, value.length - 4)));
        hint = payloadSigner.signatureHint().map((v, i) => v ^ tail[i]);
        const message = value.slice();
        if (c.mode === "wrong" && message.length) message[0] ^= 1;
        signature = payloadSigner.sign(message);
      }
      if (c.mode === "hint") {
        hint = hint.slice();
        hint[0] ^= 1;
      }
      signatures.push(new xdr.DecoratedSignature({ hint, signature }));
    }
  }
  if (c.mode === "unused") signatures.push(decorated(extra, hashTx));
  return {
    tx,
    envelope: xdr.TransactionEnvelope.envelopeTypeTx(
      new xdr.TransactionV1Envelope({ tx, signatures }),
    ),
  };
}
async function setup(core: CoreEnv, c: Case) {
  await core.upgrade({ baseReserve: 5_000_000 });
  await core.close(BigInt(core.latest().closeTime) + 1n);
  for (const who of [owner, payer, sponsor]) {
    await core.createAccount(who, "100");
  }
  if (c.stamp) {
    await apply(core, owner, [
      Operation.setOptions({ homeDomain: "sequence-epoch" }),
    ], [owner]);
    await core.close(BigInt(core.latest().closeTime) + 1n);
    await core.close(BigInt(core.latest().closeTime) + 1n);
  }
  if (c.sourceMax || c.sourceMaxMinusOne) {
    await apply(core, owner, [
      Operation.bumpSequence({ bumpTo: String(c.sourceMax ? MAX : MAX - 1n) }),
    ], [owner]);
  }
  if (c.preauth) {
    const before = core.latest(), planned = await target(core, c, 1);
    const key = digest(core, planned.tx);
    const ops = [
      Operation.setOptions({
        source: owner.publicKey(),
        signer: { preAuthTx: key, weight: 1 },
      }),
    ];
    if (c.preauth === "sponsored") {
      ops.unshift(
        Operation.beginSponsoringFutureReserves({
          source: sponsor.publicKey(),
          sponsoredId: owner.publicKey(),
        }),
      );
      ops.push(
        Operation.endSponsoringFutureReserves({ source: owner.publicKey() }),
      );
    }
    await apply(
      core,
      payer,
      ops,
      c.preauth === "sponsored" ? [payer, sponsor, owner] : [payer, owner],
    );
    assertEquals(core.latest().sequence, before.sequence + 1);
    const actual = await target(core, c);
    assertEquals(
      hex(actual.tx.toXDR()),
      hex(planned.tx.toXDR()),
      "same original preauthorized body after the single planned setup ledger",
    );
  }
}
async function entries(core: CoreEnv) {
  const keys = [
      owner,
      payer,
      sponsor,
      extra,
      payloadSigner,
      destination,
      missing,
    ].map(accountKey),
    result = await core.readLedgerEntries(keys);
  assertEquals(result.entries.length, keys.length);
  return result.entries.flatMap((entry, n) =>
    entry
      ? [{ keyHex: hex(keys[n].toXDR()), entryHex: hex(entry.toXDR()) }]
      : []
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
        "Colibri original preconditions/phase witnesses; isolated synthetic ledger only",
    });
    try {
      await setup(core, c);
      const beforeTransaction = await entries(core),
        latest = core.latest(),
        header = xdr.LedgerHeader.fromXDR(latest.headerXdr, "base64"),
        tx = await target(core, c);
      assertEquals(header.ledgerVersion, protocol);
      assertEquals(header.baseFee, 100);
      assertEquals(header.baseReserve, 5_000_000);
      assertEquals(header.ledgerSeq, latest.sequence);
      assertEquals(header.scpValue.closeTime, BigInt(latest.closeTime));
      const submit = await core.submit(tx.envelope.toXDR("base64"));
      let result: xdr.TransactionResult | null = null,
        transactionMetaHex: string | null = null,
        feeProcessingHex: string[] = [],
        closedLedger: Record<string, unknown> | null = null,
        application: Record<string, unknown> | null = null;
      if (c.rejected) {
        assertEquals(submit.status, "ERROR", c.name);
        assert(submit.error);
        result = xdr.TransactionResult.fromXDR(submit.error, "base64");
        assertEquals(core.latest(), latest);
      } else {
        assertEquals(submit.status, "PENDING", c.name);
        const closed = await core.close(BigInt(latest.closeTime) + 1n),
          actual = core.transaction(submit.hash);
        const processing =
          xdr.LedgerCloseMeta.fromXDR(closed.metadataXdr, "base64").value
            .txProcessing;
        closedLedger = {
          ledger: core.latest().sequence,
          timestamp: core.latest().closeTime,
          headerXdr: core.latest().headerXdr,
          headerHex: hex(
            xdr.LedgerHeader.fromXDR(core.latest().headerXdr, "base64").toXDR(),
          ),
        };
        assertEquals(closedLedger.ledger, latest.sequence + 1);
        if (c.omittedAtNomination) {
          assertEquals(
            actual.status,
            "NOT_FOUND",
            `Core queue-to-set exclusion: ${c.name}`,
          );
          assertEquals(
            processing.length,
            0,
            `no hidden included transaction: ${c.name}`,
          );
        } else {
          assert(actual.status !== "NOT_FOUND", c.name);
          result = xdr.TransactionResult.fromXDR(actual.resultXdr, "base64");
          assertEquals(
            processing.length,
            1,
            `original selected transaction included: ${c.name}`,
          );
          transactionMetaHex = hex(processing[0].txApplyProcessing.toXDR());
          feeProcessingHex = processing[0].feeProcessing.map((value) =>
            hex(value.toXDR())
          );
          application = closedLedger;
        }
      }
      const after = await entries(core),
        row = {
          protocol,
          name: c.name,
          admitted: !c.rejected,
          included: !c.rejected && !c.omittedAtNomination,
          enforceTimeout: c.timeMin !== undefined,
          baseFee: header.baseFee,
          baseReserve: header.baseReserve,
          networkIdHex: hex(hash(core.networkPassphrase)),
          admission: {
            headerSequence: latest.sequence,
            validationSequence: latest.sequence + 1,
            timestamp: latest.closeTime,
            headerXdr: latest.headerXdr,
            headerHex: hex(header.toXDR()),
          },
          closedLedger,
          application,
          beforeTransaction,
          after,
          envelopeHex: hex(tx.envelope.toXDR()),
          transactionResultHex: result ? hex(result.toXDR()) : null,
          transactionMetaHex,
          feeProcessingHex,
          observedTransactionCode: result?.result.type ?? null,
          expectedTransactionCode: c.rejected
            ? c.code
            : c.omittedAtNomination
            ? null
            : "txSuccess",
        };
      await Deno.writeTextFile(
        output + ".rows.jsonl",
        JSON.stringify(row) + "\n",
        { append: true },
      );
      assertEquals(
        result?.result.type ?? null,
        row.expectedTransactionCode,
        c.name,
      );
      if (!row.included) {
        assertEquals(
          after,
          beforeTransaction,
          `no fee, sequence, signer or sponsor mutation: ${c.name}`,
        );
      }
      rows.push(row);
      console.log(
        `P${protocol} ${c.name}: ${submit.status}/${
          result?.result.type ?? "omitted-at-nomination"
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
        "Original signed V2/current-header/next-validation/admission/application Core witnesses. Selected minimal time-bound comparisons use an explicit local test clock equal to the observed Core header; Env's approved timeout policy remains distinct from Core's close-time estimates. No queue/planner/full-ledger/public support claim.",
      cases: rows,
    },
    null,
    2,
  ) + "\n",
  { createNew: true },
);
console.log(`Wrote ${rows.length} original Core precondition/phase witnesses`);
