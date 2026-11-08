/** Original Core fee-bump ordinary-inner admission and retained application evidence. */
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
const identity = (byte: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(byte));
const source = identity(101),
  payer = identity(102),
  setupPayer = identity(103),
  extra = identity(104),
  second = identity(105),
  operationOwner = identity(106),
  missing = identity(108);
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("");
type Mode =
  | "master"
  | "ed"
  | "hashx"
  | "payload"
  | "preauth"
  | "weighted"
  | "multi";
type Proof =
  | "partial"
  | "missing"
  | "wrong"
  | "hint"
  | "network"
  | "domain"
  | "duplicate"
  | "unused";
interface Case {
  name: string;
  outerMode?: Mode;
  innerMode?: Mode;
  outerProof?: Proof;
  innerProof?: Proof;
  outerFee?: bigint;
  innerFee?: number;
  samePayer?: boolean;
  muxed?: boolean;
  lowSource?: boolean;
  lowPayer?: boolean;
  outerMissing?: boolean;
  innerMissing?: boolean;
  outerLowDifferent?: boolean;
  innerHigh?: boolean;
  noOps?: boolean;
  twoOps?: boolean;
  condition?: "zero" | "sequence" | "ledger";
  operationSource?: boolean;
  nonmatchingPreauth?: boolean;
  sponsored?: boolean;
  payload64?: boolean;
  emptyPreimage?: boolean;
  weakWeight?: boolean;
  applicationFailure?: boolean;
  expected?: { outer?: string; inner?: string };
}
const cases: Case[] = [
  { name: "valid-different-payer" },
  { name: "valid-same-payer", samePayer: true },
  { name: "zero-inner-fee", innerFee: 0 },
  {
    name: "maximum-inner-fee",
    innerFee: 4_294_967_295,
    outerFee: 8_589_934_590n,
  },
  { name: "inner-source-exact-reserve", lowSource: true },
  { name: "inner-zero-fee-exact-reserve", lowSource: true, innerFee: 0 },
  {
    name: "outer-source-exact-reserve",
    lowPayer: true,
    expected: { outer: "txInsufficientBalance" },
  },
  { name: "muxed-inner-and-outer", muxed: true },
  { name: "outer-low-not-medium-threshold", outerLowDifferent: true },
  {
    name: "inner-high-operation-threshold",
    innerHigh: true,
    expected: { inner: "txFailed" },
  },
  { name: "inner-complete-v2-zero", condition: "zero" },
  {
    name: "inner-v2-bad-sequence",
    condition: "sequence",
    expected: { inner: "txBadSeq" },
  },
  {
    name: "inner-v2-future-ledger",
    condition: "ledger",
    expected: { inner: "txTooEarly" },
  },
  {
    name: "inner-no-operations",
    noOps: true,
    expected: { inner: "txMissingOperation" },
  },
  {
    name: "two-inner-operations-below-ordinary-fee",
    twoOps: true,
    outerFee: 300n,
  },
  { name: "explicit-operation-source", operationSource: true },
  {
    name: "outer-minimum-below",
    outerFee: 199n,
    expected: { outer: "txInsufficientFee" },
  },
  {
    name: "outer-zero-fee",
    outerFee: 0n,
    expected: { outer: "txInsufficientFee" },
  },
  {
    name: "outer-negative-fee",
    outerFee: -1n,
    expected: { outer: "txMalformed" },
  },
  {
    name: "outer-rate-below",
    innerFee: 1000,
    outerFee: 1999n,
    expected: { outer: "txInsufficientFee" },
  },
  { name: "outer-rate-equal", innerFee: 1000, outerFee: 2000n },
  { name: "outer-rate-above", innerFee: 1000, outerFee: 2001n },
  {
    name: "maximum-inner-rate-one-below",
    innerFee: 4_294_967_295,
    outerFee: 8_589_934_589n,
    expected: { outer: "txInsufficientFee" },
  },
  {
    name: "outer-i64-max-full-bid-affordability",
    outerFee: 9_223_372_036_854_775_807n,
    expected: { outer: "txInsufficientBalance" },
  },
  {
    name: "outer-missing-account",
    outerMissing: true,
    expected: { outer: "txNoAccount" },
  },
  {
    name: "inner-missing-account",
    innerMissing: true,
    expected: { inner: "txNoAccount" },
  },
  {
    name: "outer-fee-before-account",
    outerFee: 199n,
    outerMissing: true,
    expected: { outer: "txInsufficientFee" },
  },
  {
    name: "outer-auth-before-inner-auth",
    outerProof: "wrong",
    innerProof: "wrong",
    expected: { outer: "txBadAuth" },
  },
  {
    name: "outer-unused-before-inner-auth",
    outerProof: "unused",
    innerProof: "wrong",
    expected: { outer: "txBadAuthExtra" },
  },
  {
    name: "outer-balance-before-unused",
    lowPayer: true,
    outerProof: "unused",
    expected: { outer: "txInsufficientBalance" },
  },
  {
    name: "outer-account-before-inner-shape",
    outerMissing: true,
    noOps: true,
    expected: { outer: "txNoAccount" },
  },
];
for (const role of ["outer", "inner"] as const) {
  for (
    const proof of [
      "missing",
      "wrong",
      "hint",
      "network",
      "domain",
      "duplicate",
      "unused",
    ] as const
  ) {
    cases.push({
      name: `${role}-master-${proof}`,
      [`${role}Proof`]: proof,
      expected: {
        [role]: proof === "duplicate" || proof === "unused"
          ? "txBadAuthExtra"
          : "txBadAuth",
      },
    });
  }
  for (const mode of ["ed", "hashx", "payload", "weighted", "multi"] as const) {
    for (const bad of [false, true]) {
      cases.push({
        name: `${role}-${mode}-${bad ? "missing" : "valid"}`,
        [`${role}Mode`]: mode,
        ...(bad
          ? { [`${role}Proof`]: "missing", expected: { [role]: "txBadAuth" } }
          : {}),
      });
    }
  }
  for (const nonmatching of [false, true]) {
    cases.push({
      name: `${role}-preauth-${nonmatching ? "nonmatching" : "valid"}`,
      [`${role}Mode`]: "preauth",
      nonmatchingPreauth: nonmatching,
      ...(nonmatching ? { expected: { [role]: "txBadAuth" } } : {}),
    });
  }
}
cases.push(
  { name: "both-preauth-domains", outerMode: "preauth", innerMode: "preauth" },
  {
    name: "same-account-both-preauth-domains",
    samePayer: true,
    outerMode: "preauth",
    innerMode: "preauth",
  },
  { name: "both-shared-ed25519-key", outerMode: "ed", innerMode: "ed" },
  {
    name: "shared-key-inner-cannot-supply-outer",
    outerMode: "ed",
    innerMode: "ed",
    outerProof: "missing",
    expected: { outer: "txBadAuth" },
  },
  { name: "sponsored-outer-preauth", outerMode: "preauth", sponsored: true },
  { name: "sponsored-inner-preauth", innerMode: "preauth", sponsored: true },
  { name: "outer-payload64", outerMode: "payload", payload64: true },
  { name: "inner-payload64", innerMode: "payload", payload64: true },
  {
    name: "outer-empty-hashx-preimage",
    outerMode: "hashx",
    emptyPreimage: true,
  },
  {
    name: "inner-empty-hashx-preimage",
    innerMode: "hashx",
    emptyPreimage: true,
  },
);
for (const role of ["outer", "inner"] as const) {
  cases.push({
    name: `${role}-multi-one-of-two`,
    [`${role}Mode`]: "multi",
    [`${role}Proof`]: "partial",
    expected: { [role]: "txBadAuth" },
  }, {
    name: `${role}-weighted-below-threshold`,
    [`${role}Mode`]: "weighted",
    weakWeight: true,
    expected: { [role]: "txBadAuth" },
  });
}
const applicationOnly = Deno.args[1] === "--application-only";
if (applicationOnly) {
  cases.splice(
    0,
    cases.length,
    { name: "failure-distinct-payer", applicationFailure: true },
    { name: "failure-same-payer", applicationFailure: true, samePayer: true },
    {
      name: "failure-outer-preauth",
      applicationFailure: true,
      outerMode: "preauth",
    },
    {
      name: "failure-sponsored-outer-preauth",
      applicationFailure: true,
      outerMode: "preauth",
      sponsored: true,
    },
    {
      name: "failure-inner-preauth",
      applicationFailure: true,
      innerMode: "preauth",
    },
    {
      name: "failure-sponsored-inner-preauth",
      applicationFailure: true,
      innerMode: "preauth",
      sponsored: true,
    },
    {
      name: "failure-same-account-both-preauth",
      applicationFailure: true,
      samePayer: true,
      outerMode: "preauth",
      innerMode: "preauth",
    },
    {
      name: "failure-multisig-roles",
      applicationFailure: true,
      outerMode: "multi",
      innerMode: "multi",
    },
    {
      name: "failure-same-account-both-sponsored-preauth",
      applicationFailure: true,
      samePayer: true,
      outerMode: "preauth",
      innerMode: "preauth",
      sponsored: true,
    },
  );
}
assertEquals(new Set(cases.map((c) => c.name)).size, cases.length);
if (Deno.args.includes("--list")) {
  console.log(JSON.stringify(cases.map((c) => c.name)));
  Deno.exit(0);
}
function mux(key: Keypair, c?: Case) {
  return c?.muxed
    ? xdr.MuxedAccount.keyTypeMuxedEd25519(
      new xdr.MuxedAccountMed25519({
        id: key === source ? 7n : 11n,
        ed25519: key.rawPublicKey(),
      }),
    )
    : xdr.MuxedAccount.keyTypeEd25519(key.rawPublicKey());
}
function digest(
  core: CoreEnv,
  envelope: xdr.TransactionEnvelope,
  wrongNetwork = false,
) {
  const tagged = envelope.type === "envelopeTypeTx"
    ? xdr.TransactionSignaturePayloadTaggedTransaction.envelopeTypeTx(
      envelope.value.tx,
    )
    : envelope.type === "envelopeTypeTxFeeBump"
    ? xdr.TransactionSignaturePayloadTaggedTransaction.envelopeTypeTxFeeBump(
      envelope.value.tx,
    )
    : (() => {
      throw new Error("v1/fee-bump only");
    })();
  return hash(
    new xdr.TransactionSignaturePayload({
      networkId: xdr.Hash.fromXdrObject(
        hash(core.networkPassphrase + (wrongNetwork ? "wrong-network" : "")),
      ),
      taggedTransaction: tagged,
    }).toXDR(),
  );
}
const preimage = (c: Case) =>
  c.emptyPreimage ? new Uint8Array() : new Uint8Array([7, 8, 9]);
const payload = (c: Case) =>
  c.payload64 ? new Uint8Array(64).fill(5) : new Uint8Array([5, 6, 7]);
function proofs(
  core: CoreEnv,
  envelope: xdr.TransactionEnvelope,
  key: Keypair,
  mode: Mode,
  proof: Proof | undefined,
  c: Case,
) {
  if (mode === "preauth" || proof === "missing") return [];
  const message = digest(core, envelope, proof === "network");
  if (proof === "wrong") message[0] ^= 1;
  if (proof === "domain") message.fill(19);
  const keys = mode === "master"
    ? [key]
    : mode === "multi"
    ? [extra, second]
    : [extra];
  const signatures = (proof === "partial" ? keys.slice(0, 1) : keys).map(
    (who) => {
      let hint = who.signatureHint(), signature = who.sign(message);
      if (mode === "hashx") {
        signature = preimage(c);
        hint = hash(signature).slice(-4);
        if (proof === "wrong" || proof === "domain" || proof === "network") {
          signature = new Uint8Array([19]);
        }
      }
      if (mode === "payload") {
        const bytes = payload(c), tail = new Uint8Array(4);
        tail.set(bytes.slice(Math.max(0, bytes.length - 4)));
        hint = extra.signatureHint().map((v, i) => v ^ tail[i]);
        const signed = bytes.slice();
        if (proof === "wrong" || proof === "domain" || proof === "network") {
          signed[0] ^= 1;
        }
        signature = extra.sign(signed);
      }
      if (proof === "hint") {
        hint = hint.slice();
        hint[0] ^= 1;
      }
      return new xdr.DecoratedSignature({ hint, signature });
    },
  );
  if (proof === "duplicate") signatures.push(signatures[0]);
  if (proof === "unused") {
    signatures.push(
      new xdr.DecoratedSignature({
        hint: second.signatureHint(),
        signature: second.sign(message),
      }),
    );
  }
  return signatures;
}
function inner(core: CoreEnv, c: Case) {
  const owner = c.innerMissing ? missing : source;
  const op = c.applicationFailure
    ? Operation.changeTrust({ asset: new Asset("NONE", missing.publicKey()) })
    : Operation.setOptions({
      ...(c.operationSource ? { source: operationOwner.publicKey() } : {}),
      ...(c.innerHigh ? { masterWeight: 1 } : { homeDomain: "inner-fee-bump" }),
    });
  const tx = new xdr.Transaction({
    sourceAccount: mux(owner, c),
    fee: c.innerFee ?? 100,
    seqNum: (c.innerMissing ? 0n : core.account(owner.publicKey()).seqNum) +
      (c.condition === "sequence" ? 2n : 1n),
    cond: c.condition
      ? xdr.Preconditions.precondV2(
        new xdr.PreconditionsV2({
          timeBounds: null,
          ledgerBounds: c.condition === "ledger"
            ? new xdr.LedgerBounds({
              minLedger: core.latest().sequence + 3,
              maxLedger: 0,
            })
            : null,
          minSeqNum: null,
          minSeqAge: 0n,
          minSeqLedgerGap: 0,
          extraSigners: [],
        }),
      )
      : xdr.Preconditions.precondNone(),
    memo: xdr.Memo.memoNone(),
    operations: c.noOps ? [] : c.twoOps ? [op, op] : [op],
    ext: xdr.TransactionExt.v0(),
  });
  const unsigned = xdr.TransactionEnvelope.envelopeTypeTx(
      new xdr.TransactionV1Envelope({ tx, signatures: [] }),
    ),
    signatures = proofs(
      core,
      unsigned,
      owner,
      c.innerMode ?? "master",
      c.innerProof,
      c,
    );
  if (c.operationSource) {
    signatures.push(
      ...proofs(core, unsigned, operationOwner, "master", undefined, c),
    );
  }
  return new xdr.TransactionV1Envelope({ tx, signatures });
}
function outer(core: CoreEnv, c: Case, inside: xdr.TransactionV1Envelope) {
  const owner = c.outerMissing ? missing : c.samePayer ? source : payer;
  const tx = new xdr.FeeBumpTransaction({
    feeSource: mux(owner, c),
    fee: c.outerFee ?? 200n,
    innerTx: xdr.FeeBumpTransactionInnerTx.envelopeTypeTx(inside),
    ext: xdr.FeeBumpTransactionExt.v0(),
  });
  const unsigned = xdr.TransactionEnvelope.envelopeTypeTxFeeBump(
    new xdr.FeeBumpTransactionEnvelope({ tx, signatures: [] }),
  );
  return xdr.TransactionEnvelope.envelopeTypeTxFeeBump(
    new xdr.FeeBumpTransactionEnvelope({
      tx,
      signatures: proofs(
        core,
        unsigned,
        owner,
        c.outerMode ?? "master",
        c.outerProof,
        c,
      ),
    }),
  );
}
function signerKey(
  core: CoreEnv,
  c: Case,
  mode: Mode,
  envelope: xdr.TransactionEnvelope,
): xdr.SignerKey {
  if (mode === "hashx") {
    return xdr.SignerKey.signerKeyTypeHashX(hash(preimage(c)));
  }
  if (mode === "payload") {
    return xdr.SignerKey.signerKeyTypeEd25519SignedPayload(
      new xdr.SignerKeyEd25519SignedPayload({
        ed25519: extra.rawPublicKey(),
        payload: payload(c),
      }),
    );
  }
  if (mode === "preauth") {
    return xdr.SignerKey.signerKeyTypePreAuthTx(
      c.nonmatchingPreauth
        ? new Uint8Array(32).fill(19)
        : digest(core, envelope),
    );
  }
  return xdr.SignerKey.signerKeyTypeEd25519(extra.rawPublicKey());
}
async function configure(
  core: CoreEnv,
  c: Case,
  inside: xdr.TransactionV1Envelope,
  outside: xdr.TransactionEnvelope,
) {
  const operations: xdr.Operation[] = [], signers = [setupPayer];
  for (const role of ["inner", "outer"] as const) {
    const mode = c[`${role}Mode`] ?? "master",
      owner = role === "inner" || c.samePayer ? source : payer;
    const special = role === "inner" ? c.innerHigh : c.outerLowDifferent;
    if (mode === "master" && !special) continue;
    signers.push(owner);
    if (c.sponsored && mode !== "master") {
      operations.push(
        Operation.beginSponsoringFutureReserves({
          source: setupPayer.publicKey(),
          sponsoredId: owner.publicKey(),
        }),
      );
    }
    if (mode === "master") {
      operations.push(
        Operation.setOptions({
          source: owner.publicKey(),
          lowThreshold: 1,
          medThreshold: role === "outer" ? 2 : 1,
          highThreshold: 2,
        }),
      );
    } else {
      const wire = Operation.setOptions({
        source: owner.publicKey(),
        masterWeight: 0,
        lowThreshold: mode === "weighted" || mode === "multi" ? 2 : 1,
        medThreshold: mode === "weighted" || mode === "multi" ? 2 : 1,
        highThreshold: mode === "weighted" || mode === "multi" ? 2 : 1,
        signer: {
          ed25519PublicKey: extra.publicKey(),
          weight: mode === "weighted" && !c.weakWeight ? 2 : 1,
        },
      }).toXdrObject();
      assert(wire.body.type === 5);
      wire.body.setOptionsOp.signer = new xdr.Signer({
        key: signerKey(
          core,
          c,
          mode,
          role === "inner"
            ? xdr.TransactionEnvelope.envelopeTypeTx(inside)
            : outside,
        ),
        weight: mode === "weighted" && !c.weakWeight ? 2 : 1,
      }).toXdrObject();
      operations.push(xdr.Operation.fromXdrObject(wire));
      if (mode === "multi") {
        operations.push(
          Operation.setOptions({
            source: owner.publicKey(),
            signer: { ed25519PublicKey: second.publicKey(), weight: 1 },
          }),
        );
      }
    }
    if (c.sponsored && mode !== "master") {
      operations.push(
        Operation.endSponsoringFutureReserves({ source: owner.publicKey() }),
      );
    }
  }
  if (!operations.length) return;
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
      new xdr.TransactionV1Envelope({ tx, signatures: [] }),
    ),
    signed = xdr.TransactionEnvelope.envelopeTypeTx(
      new xdr.TransactionV1Envelope({
        tx,
        signatures: [
          ...new Map(signers.map((k) => [k.publicKey(), k])).values(),
        ].flatMap((k) => proofs(core, envelope, k, "master", undefined, c)),
      }),
    );
  const submit = await core.submit(signed.toXDR("base64"));
  assertEquals(submit.status, "PENDING");
  await core.close(BigInt(core.latest().closeTime) + 1n);
  assertEquals(core.transaction(submit.hash).status, "SUCCESS");
}
async function entries(core: CoreEnv) {
  const keys = [
      source,
      payer,
      setupPayer,
      extra,
      second,
      operationOwner,
      missing,
    ].map((k) =>
      xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({ accountId: k.xdrAccountId() }),
      )
    ),
    result = await core.readLedgerEntries(keys);
  assertEquals(result.entries.length, keys.length);
  return result.entries.flatMap((entry, index) =>
    entry
      ? [{ keyHex: hex(keys[index].toXDR()), entryHex: hex(entry.toXDR()) }]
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
      testingHighLimits: false,
      emitClassicEvents: true,
      networkPassphrase:
        "Colibri original fee-bump validation; isolated synthetic ledger only",
    });
    try {
      await core.upgrade({ baseReserve: 5_000_000 });
      await core.close(BigInt(core.latest().closeTime) + 1n);
      for (const who of [source, payer, setupPayer, operationOwner]) {
        await core.createAccount(
          who,
          who === source && c.lowSource || who === payer && c.lowPayer
            ? "1"
            : "1000",
        );
      }
      const inside = inner(core, c), envelope = outer(core, c, inside);
      await configure(core, c, inside, envelope);
      const before = core.latest(),
        beforeTransaction = await entries(core),
        submitted = await core.submit(envelope.toXDR("base64"));
      const shouldReject = c.expected !== undefined;
      let result: xdr.TransactionResult,
        application: Record<string, unknown> | null = null;
      if (shouldReject) {
        assertEquals(submitted.status, "ERROR", c.name);
        assert(submitted.error);
        result = xdr.TransactionResult.fromXDR(submitted.error, "base64");
        assertEquals(core.latest(), before);
        assertEquals(await entries(core), beforeTransaction);
      } else {
        assertEquals(submitted.status, "PENDING", c.name);
        const closed = await core.close(BigInt(before.closeTime) + 1n),
          actual = core.transaction(submitted.hash);
        assert(actual.status !== "NOT_FOUND");
        result = xdr.TransactionResult.fromXDR(actual.resultXdr, "base64");
        application = {
          ledger: closed.sequence,
          timestamp: closed.closeTime,
          metadataHex: hex(
            xdr.LedgerCloseMeta.fromXDR(closed.metadataXdr, "base64").toXDR(),
          ),
          after: await entries(core),
        };
      }
      const row = {
        protocol,
        name: c.name,
        admitted: !shouldReject,
        baseFee: 100,
        baseReserve: 5_000_000,
        networkIdHex: hex(hash(core.networkPassphrase)),
        admission: {
          ledger: before.sequence,
          validationLedger: before.sequence + 1,
          timestamp: before.closeTime,
          headerHex: hex(
            xdr.LedgerHeader.fromXDR(before.headerXdr, "base64").toXDR(),
          ),
        },
        beforeTransaction,
        envelopeHex: hex(envelope.toXDR()),
        resultHex: hex(result.toXDR()),
        application,
      };
      await Deno.writeTextFile(
        output + ".rows.jsonl",
        JSON.stringify(row) + "\n",
        { append: true },
      );
      assertEquals(
        result.result.type,
        c.expected?.outer ??
          (c.expected?.inner || c.applicationFailure
            ? "txFeeBumpInnerFailed"
            : "txFeeBumpInnerSuccess"),
        c.name,
      );
      if (c.expected?.inner || c.applicationFailure) {
        assert(result.result.type === "txFeeBumpInnerFailed");
        assertEquals(
          result.result.value.result.result.type,
          c.applicationFailure ? "txFailed" : c.expected!.inner,
          c.name,
        );
        if (c.applicationFailure) {
          const innerResult = result.result.value.result.result;
          assert(innerResult.type === "txFailed");
          assertEquals(innerResult.value.length, 1);
          const operationResult = innerResult.value[0];
          assert(operationResult.type === "opInner");
          assert(operationResult.value.type === "changeTrust");
          assertEquals(
            operationResult.value.value.type,
            "changeTrustNoIssuer",
            "actual body failure, not a proof or preparation refusal",
          );
        }
      }
      rows.push(row);
      console.log(
        `P${protocol} ${c.name}: ${submitted.status}/${result.result.type}`,
      );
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
      classicEventsEnabled: true,
      casesPerProtocol: cases.length,
      caseNames: cases.map((c) => c.name),
      scope: applicationOnly
        ? "Original included fee-bump ChangeTrust issuer failures, real ordinary/sponsored/alias/shared preauth and multisig setup, exact fee/sequence/cleanup/rollback metadata and physical state. Existing pure-validation corpus and its original envelopes remain unchanged."
        : "Original ordinary-inner fee-bump pure admission: domains/used bits, role mechanisms, exact fee/rate/shape/precondition precedence, nested results and no admission mutation. Successful native application evidence is retained for future application integration, not proof of current Rust application.",
      cases: rows,
    },
    null,
    2,
  ) + "\n",
  { createNew: true },
);
console.log(`Wrote ${rows.length} original fee-bump validation witnesses`);
