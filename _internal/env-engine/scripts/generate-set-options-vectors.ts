/** Actual signed Core SetOptions witnesses. Private output only; no synthetic oracle state. */
import { assert, assertEquals } from "@std/assert";
import {
  CoreEnv,
  type CoreStateSnapshot,
} from "@colibri/test-tooling/env/core";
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
const options = { binary, manifest };
const identity = (b: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(b));
const owner = identity(82),
  sponsor = identity(83),
  payer = identity(81),
  cosigner = identity(84),
  absent = identity(85);
const hex = (b: Uint8Array) =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const keys = [owner, sponsor, payer].map((k) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: k.xdrAccountId() }),
  )
);
type Patch = Partial<ConstructorParameters<typeof xdr.SetOptionsOp>[0]>;
function operation(patch: Patch): xdr.Operation {
  return new xdr.Operation({
    sourceAccount: xdr.MuxedAccount.keyTypeEd25519(owner.rawPublicKey()),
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
        signer: null,
        ...patch,
      }),
    ),
  });
}
const signer = (key: xdr.SignerKey, weight = 1) =>
  new xdr.Signer({ key, weight });
const ed = xdr.SignerKey.signerKeyTypeEd25519(cosigner.rawPublicKey());
const pre = xdr.SignerKey.signerKeyTypePreAuthTx(new Uint8Array(32).fill(91));
const hx = xdr.SignerKey.signerKeyTypeHashX(new Uint8Array(32).fill(92));
const payload = (length: number) =>
  xdr.SignerKey.signerKeyTypeEd25519SignedPayload(
    new xdr.SignerKeyEd25519SignedPayload({
      ed25519: cosigner.rawPublicKey(),
      payload: new Uint8Array(length).fill(93),
    }),
  );
type Kind =
  | "plain"
  | "signer"
  | "sponsored"
  | "cap"
  | "clawback"
  | "immutable"
  | "low-below"
  | "low-exact"
  | "low-above"
  | "low-sponsor"
  | "threshold";
interface Case {
  name: string;
  kind?: Kind;
  patch: Patch;
  code?: string;
  rejected?: boolean;
  sponsored?: "sponsor" | "payer";
  rollback?: boolean;
  omitCosigner?: boolean;
}
const cases: Case[] = [
  { name: "noop", patch: {} },
  { name: "empty-domain", patch: { homeDomain: "" } },
  { name: "maximum-domain", patch: { homeDomain: "a".repeat(32) } },
  {
    name: "invalid-domain-control",
    patch: { homeDomain: new Uint8Array([0]) },
    code: "setOptionsInvalidHomeDomain",
    rejected: true,
  },
  {
    name: "invalid-domain-nonascii",
    patch: { homeDomain: new Uint8Array([128]) },
    code: "setOptionsInvalidHomeDomain",
    rejected: true,
  },
  { name: "inflation-self", patch: { inflationDest: owner.xdrAccountId() } },
  {
    name: "inflation-existing",
    patch: { inflationDest: sponsor.xdrAccountId() },
  },
  {
    name: "inflation-missing",
    patch: { inflationDest: absent.xdrAccountId() },
    code: "setOptionsInvalidInflation",
  },
  ...[1, 2, 4, 10].map((setFlags) => ({
    name: `set-flags-${setFlags}`,
    patch: { setFlags },
  })),
  {
    name: "unknown-flag",
    patch: { setFlags: 16 },
    code: "setOptionsUnknownFlag",
    rejected: true,
  },
  {
    name: "overlap-flags",
    patch: { setFlags: 1, clearFlags: 1 },
    code: "setOptionsBadFlags",
    rejected: true,
  },
  {
    name: "clawback-without-revocable",
    patch: { setFlags: 8 },
    code: "setOptionsAuthRevocableRequired",
  },
  {
    name: "immutable-zero-mask",
    kind: "immutable",
    patch: { setFlags: 0, clearFlags: 0 },
  },
  {
    name: "immutable-change",
    kind: "immutable",
    patch: { clearFlags: 4 },
    code: "setOptionsCantChange",
  },
  {
    name: "immutable-other-fields",
    kind: "immutable",
    patch: { homeDomain: "immutable.example" },
  },
  {
    name: "clear-revocable-with-clawback",
    kind: "clawback",
    patch: { clearFlags: 2 },
    code: "setOptionsAuthRevocableRequired",
  },
  {
    name: "clear-clawback-and-revocable",
    kind: "clawback",
    patch: { clearFlags: 10 },
  },
  {
    name: "zero-thresholds-master",
    patch: {
      masterWeight: 0,
      lowThreshold: 0,
      medThreshold: 0,
      highThreshold: 0,
    },
  },
  {
    name: "maximum-thresholds-master",
    patch: {
      masterWeight: 255,
      lowThreshold: 255,
      medThreshold: 255,
      highThreshold: 255,
    },
  },
  ...["masterWeight", "lowThreshold", "medThreshold", "highThreshold"].map(
    (field) => ({
      name: `invalid-${field}`,
      patch: { [field]: 256 },
      code: "setOptionsThresholdOutOfRange",
      rejected: true,
    }),
  ),
  { name: "add-ed25519", patch: { signer: signer(ed) } },
  { name: "add-preauth", patch: { signer: signer(pre) } },
  { name: "add-hashx", patch: { signer: signer(hx) } },
  { name: "add-payload-one", patch: { signer: signer(payload(1)) } },
  { name: "add-payload-max", patch: { signer: signer(payload(64)) } },
  {
    name: "empty-payload",
    patch: { signer: signer(payload(0)) },
    code: "setOptionsBadSigner",
    rejected: true,
  },
  {
    name: "self-signer",
    patch: {
      signer: signer(xdr.SignerKey.signerKeyTypeEd25519(owner.rawPublicKey())),
    },
    code: "setOptionsBadSigner",
    rejected: true,
  },
  {
    name: "invalid-signer-weight",
    patch: { signer: signer(ed, 256) },
    code: "setOptionsBadSigner",
    rejected: true,
  },
  { name: "remove-absent", patch: { signer: signer(ed, 0) } },
  {
    name: "update-existing",
    kind: "signer",
    patch: { signer: signer(ed, 255) },
  },
  { name: "remove-existing", kind: "signer", patch: { signer: signer(ed, 0) } },
  {
    name: "add-sponsored",
    patch: { signer: signer(ed) },
    sponsored: "sponsor",
  },
  {
    name: "update-retains-old-sponsor",
    kind: "sponsored",
    patch: { signer: signer(ed, 255) },
    sponsored: "payer",
  },
  {
    name: "remove-releases-old-sponsor",
    kind: "sponsored",
    patch: { signer: signer(ed, 0) },
    sponsored: "payer",
  },
  {
    name: "cap-new-refused",
    kind: "cap",
    patch: { signer: signer(ed) },
    code: "setOptionsTooManySigners",
  },
  {
    name: "cap-update-allowed",
    kind: "cap",
    patch: {
      signer: signer(
        xdr.SignerKey.signerKeyTypeEd25519(identity(110).rawPublicKey()),
        255,
      ),
    },
  },
  {
    name: "cap-remove-middle",
    kind: "cap",
    patch: {
      signer: signer(
        xdr.SignerKey.signerKeyTypeEd25519(identity(110).rawPublicKey()),
        0,
      ),
    },
  },
  {
    name: "add-reserve-below",
    kind: "low-below",
    patch: { signer: signer(ed) },
    code: "setOptionsLowReserve",
  },
  {
    name: "add-reserve-exact",
    kind: "low-exact",
    patch: { signer: signer(ed) },
  },
  {
    name: "add-reserve-above",
    kind: "low-above",
    patch: { signer: signer(ed) },
  },
  {
    name: "sponsor-reserve-refused",
    kind: "low-sponsor",
    patch: { signer: signer(ed) },
    sponsored: "sponsor",
    code: "setOptionsLowReserve",
  },
  {
    name: "high-threshold-valid",
    kind: "threshold",
    patch: { homeDomain: "high.example", signer: signer(hx) },
  },
  {
    name: "high-threshold-refused",
    kind: "threshold",
    patch: { signer: signer(hx) },
    omitCosigner: true,
    rejected: true,
    code: "opBadAuth",
  },
  {
    name: "combined-fields-rollback",
    patch: { inflationDest: absent.xdrAccountId() },
    rollback: true,
    code: "setOptionsInvalidInflation",
  },
];
async function signed(
  core: CoreEnv,
  ops: xdr.Operation[],
  extra: Keypair[] = [],
) {
  const tx = core.build(owner, ops);
  for (const key of extra) tx.sign(key);
  const submitted = await core.submit(tx);
  return { tx, submitted };
}
async function baseline(
  protocol: number,
  kind: Kind,
): Promise<CoreStateSnapshot> {
  const core = await CoreEnv.create({
    ...options,
    protocolVersion: protocol,
    testingHighLimits: false,
    emitClassicEvents: true,
    networkPassphrase:
      "Colibri SetOptions witnesses; isolated synthetic ledger only",
  });
  try {
    await core.upgrade({ baseReserve: 5_000_000 });
    await core.close(BigInt(core.latest().closeTime) + 1n);
    for (const key of [owner, payer, sponsor]) {
      const value =
        key === owner && kind.startsWith("low-") && kind !== "low-sponsor"
          ? kind === "low-below"
            ? "1.5000099"
            : kind === "low-exact"
            ? "1.5000100"
            : "1.5000101"
          : key === sponsor && kind === "low-sponsor"
          ? "1"
          : "100";
      await core.createAccount(key, value);
    }
    let setup: xdr.Operation[] = [];
    let extra: Keypair[] = [];
    if (kind === "signer" || kind === "sponsored" || kind === "threshold") {
      setup = [operation({ signer: signer(ed) })];
    }
    if (kind === "threshold") setup.push(operation({ highThreshold: 2 }));
    if (kind === "cap") {
      setup = Array.from({ length: 20 }, (_, n) =>
        operation({
          signer: signer(
            xdr.SignerKey.signerKeyTypeEd25519(
              identity(100 + n).rawPublicKey(),
            ),
          ),
        }));
    }
    if (kind === "clawback") setup = [operation({ setFlags: 10 })];
    if (kind === "immutable") setup = [operation({ setFlags: 4 })];
    if (kind === "sponsored") {
      setup = [
        Operation.beginSponsoringFutureReserves({
          sponsoredId: owner.publicKey(),
          source: sponsor.publicKey(),
        }),
        ...setup,
        Operation.endSponsoringFutureReserves({ source: owner.publicKey() }),
      ];
      extra = [sponsor];
    }
    if (setup.length) {
      const { submitted } = await signed(core, setup, extra);
      assertEquals(submitted.status, "PENDING");
      await core.close(BigInt(core.latest().closeTime) + 1n);
      assertEquals(core.transaction(submitted.hash).status, "SUCCESS");
    }
    return await core.captureState();
  } finally {
    await core.dispose();
  }
}
async function entries(core: CoreEnv) {
  return (await core.readLedgerEntries(keys)).entries.flatMap((e) => {
    if (!e) return [];
    assert(e.data.type === "account");
    return [{
      keyHex: hex(
        xdr.LedgerKey.account(
          new xdr.LedgerKeyAccount({ accountId: e.data.value.accountId }),
        ).toXDR(),
      ),
      entryHex: hex(e.toXDR()),
    }];
  }).sort((a, b) => a.keyHex.localeCompare(b.keyHex));
}
const rows: Record<string, unknown>[] = [];
for (const protocol of [28, 29]) {
  for (const kind of new Set(cases.map((c) => c.kind ?? "plain"))) {
    const snapshot = await baseline(protocol, kind);
    for (const c of cases.filter((c) => (c.kind ?? "plain") === kind)) {
      const core = await CoreEnv.fromState(snapshot, options);
      try {
        const before = await entries(core), beforeLedger = core.latest();
        const ledger = beforeLedger.sequence + 1,
          timestamp = String(BigInt(beforeLedger.closeTime) + 1n);
        let ops = [
          ...(c.rollback
            ? [operation({ homeDomain: "must-rollback.example" })]
            : []),
          operation(c.patch),
        ];
        const extra: Keypair[] = [];
        if (kind === "threshold" && !c.omitCosigner) extra.push(cosigner);
        if (c.sponsored) {
          const s = c.sponsored === "payer" ? payer : sponsor;
          extra.push(s);
          ops = [
            Operation.beginSponsoringFutureReserves({
              sponsoredId: owner.publicKey(),
              source: s.publicKey(),
            }),
            ...ops,
            Operation.endSponsoringFutureReserves({
              source: owner.publicKey(),
            }),
          ];
        }
        const { tx, submitted } = await signed(core, ops, extra);
        let result: xdr.TransactionResult;
        let metadataHex: string | null = null, feeProcessingHex: string[] = [];
        if (c.rejected) {
          assertEquals(submitted.status, "ERROR", c.name);
          assert(submitted.error);
          result = xdr.TransactionResult.fromXDR(submitted.error, "base64");
          assertEquals(core.latest(), beforeLedger);
        } else {
          assertEquals(submitted.status, "PENDING", c.name);
          const closed = await core.close(BigInt(timestamp));
          const status = core.transaction(submitted.hash);
          assert(status.status !== "NOT_FOUND");
          result = xdr.TransactionResult.fromXDR(status.resultXdr, "base64");
          const processing =
            xdr.LedgerCloseMeta.fromXDR(closed.metadataXdr, "base64").value
              .txProcessing;
          assertEquals(processing.length, 1);
          metadataHex = hex(processing[0].txApplyProcessing.toXDR());
          feeProcessingHex = processing[0].feeProcessing.map((x) =>
            hex(x.toXDR())
          );
        }
        assert(
          result.result.type === "txSuccess" ||
            result.result.type === "txFailed",
        );
        const operationIndex = c.sponsored ? 1 : c.rollback ? 1 : 0;
        const opResult = result.result.value[operationIndex];
        const code = opResult.type === "opInner"
          ? (assert(opResult.value.type === "setOptions"),
            opResult.value.value.type)
          : opResult.type;
        assertEquals(code, c.code ?? "setOptionsSuccess", c.name);
        const after = await entries(core);
        if (c.rejected) assertEquals(after, before);
        rows.push({
          protocol,
          name: c.name,
          included: !c.rejected,
          ledger,
          timestamp,
          networkIdHex: hex(hash(core.networkPassphrase)),
          beforeTransaction: before,
          after,
          envelopeHex: hex(tx.toEnvelope().toXDR()),
          transactionResultHex: hex(result.toXDR()),
          transactionMetaHex: metadataHex,
          feeProcessingHex,
        });
        console.log(`P${protocol} ${c.name}: ${code}`);
      } finally {
        await core.dispose();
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
      cases: rows,
    },
    null,
    2,
  ) + "\n",
  { createNew: true },
);
console.log(`Wrote ${rows.length} original Core SetOptions witnesses`);
