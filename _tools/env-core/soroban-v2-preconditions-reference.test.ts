/** Original signed Soroban V2 Core references; public/raw-host guards remain explicit reds. */
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import {
  createEngineProfile,
  type EngineManifest,
  Env,
} from "@colibri/test-tooling/env";
import { b64 } from "colibri-env-internal/engine/codec.ts";
import { WasmHost } from "colibri-env-internal/engine/wire.ts";
import { decodeSnapshot } from "colibri-env-internal/world/snapshot.ts";
import * as ENV_ERROR from "colibri-env-internal/error.ts";
import { hash, Keypair, Operation, SorobanDataBuilder, xdr } from "stellar-sdk";

interface Config {
  synthetic: true;
  protocol: 28 | 29;
  options: CoreEnvOptions;
  profileManifest: string;
  profileWasm: string;
  outputPath: string;
}
const config = JSON.parse(await Deno.readTextFile(Deno.args[0])) as Config;
assertEquals(config.synthetic, true);
assert(config.protocol === 28 || config.protocol === 29);
assertEquals(config.options.protocolVersion, config.protocol);
assertEquals(
  config.options.manifest.provenance?.revision,
  "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7",
);
assertEquals(
  config.options.manifest.sha256,
  "1555378719cc9688a781fd40a749b027a6d3a0316a7bbd2cbe9aa74a80c91ab0",
);
const manifest = JSON.parse(
  await Deno.readTextFile(config.profileManifest),
) as EngineManifest;
assertEquals(manifest.protocol, config.protocol);
const compressed = await Deno.readFile(config.profileWasm);
const profile = createEngineProfile(
  manifest,
  () => Promise.resolve(b64(compressed)),
);
const network = "Colibri isolated original Soroban V2 reference only";
const allowance = 1_000_000n;
const ed = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(241));
const other = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(242));
const payloadSigner = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(243));
const guest = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
type Extra =
  | "source"
  | "ed"
  | "other"
  | "hashx"
  | "hashx-empty"
  | "payload"
  | "payload64"
  | "empty-payload"
  | "preauth";
interface Case {
  name: string;
  kind?: "restore" | "extend" | "invoke";
  plain?: boolean;
  minSeq?: "zero" | "current" | "above" | "max";
  proposed?: "jump" | "same" | "max";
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
  age?: "below" | "at" | "above" | "max";
  gap?: "below" | "at" | "above" | "max";
  time?: "zero" | "min-at" | "min-above" | "expired";
  extras?: Extra[];
  duplicate?: boolean;
  mode?: "missing" | "wrong" | "hint" | "unused" | "unsigned";
  error?: string;
}
const cases: Case[] = [
  { name: "ordinary-restore-control", plain: true },
  { name: "ordinary-extension-control", plain: true, kind: "extend" },
  { name: "v2-all-zero" },
  { name: "v2-time-zero", time: "zero" },
  { name: "strict-sequence-jump", proposed: "jump", error: "txBadSeq" },
  { name: "minimum-zero-jump", minSeq: "zero", proposed: "jump" },
  { name: "minimum-current-jump", minSeq: "current", proposed: "jump" },
  {
    name: "minimum-above-current",
    minSeq: "above",
    proposed: "jump",
    error: "txBadSeq",
  },
  {
    name: "minimum-i64-max",
    minSeq: "max",
    proposed: "jump",
    error: "txBadSeq",
  },
  {
    name: "proposed-same",
    minSeq: "zero",
    proposed: "same",
    error: "txBadSeq",
  },
  { name: "proposed-i64-max", minSeq: "zero", proposed: "max" },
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
      ? { error: "txTooEarly" }
      : ["max-before", "max-at"].includes(ledger)
      ? { error: "txTooLate" }
      : {}),
  });
}
for (const field of ["age", "gap"] as const) {
  for (const value of ["below", "at", "above", "max"] as const) {
    cases.push({
      name: `${field}-${value}-actual-v3`,
      [field]: value,
      ...(["above", "max"].includes(value)
        ? { error: "txBadMinSeqAgeOrGap" }
        : {}),
    });
  }
}
for (
  const extra of [
    "source",
    "ed",
    "hashx",
    "hashx-empty",
    "payload",
    "payload64",
  ] as const
) cases.push({ name: `extra-${extra}`, extras: [extra] });
cases.push({ name: "two-extra-ed", extras: ["ed", "other"] }, {
  name: "extra-source-reuse-and-hashx",
  extras: ["source", "hashx"],
});
for (const extra of ["ed", "hashx", "payload"] as const) {
  cases.push({
    name: `duplicate-extra-${extra}`,
    extras: [extra],
    duplicate: true,
    error: "txMalformed",
  });
}
cases.push({
  name: "empty-payload-key",
  extras: ["empty-payload"],
  error: "txMalformed",
}, {
  name: "preauth-extra-wrong-domain",
  extras: ["preauth"],
  error: "txBadAuth",
});
for (const extra of ["ed", "hashx", "payload"] as const) {
  for (const mode of ["missing", "wrong", "hint"] as const) {
    cases.push({
      name: `extra-${extra}-${mode}`,
      extras: [extra],
      mode,
      error: "txBadAuth",
    });
  }
}
cases.push(
  { name: "unused-extra-proof", mode: "unused", error: "txBadAuthExtra" },
  { name: "unsigned", mode: "unsigned", error: "txBadAuth" },
  { name: "time-min-at", time: "min-at" },
  { name: "time-min-above", time: "min-above", error: "txTooEarly" },
  { name: "time-expired", time: "expired", error: "txTooLate" },
  {
    name: "lower-ledger-before-expired-time",
    time: "expired",
    ledger: "min-above",
    error: "txTooEarly",
  },
  {
    name: "malformed-extra-before-ledger",
    extras: ["ed"],
    duplicate: true,
    ledger: "min-above",
    error: "txMalformed",
  },
  {
    name: "bad-sequence-before-age",
    proposed: "same",
    age: "above",
    error: "txBadSeq",
  },
);
for (const kind of ["extend", "invoke"] as const) {
  cases.push({ name: `${kind}-all-zero-v2`, kind }, {
    name: `${kind}-extra-ed`,
    kind,
    extras: ["ed"],
  }, {
    name: `${kind}-missing-extra-ed`,
    kind,
    extras: ["ed"],
    mode: "missing",
    error: "txBadAuth",
  });
}
assertEquals(new Set(cases.map((c) => c.name)).size, cases.length);
const MAX = 9_223_372_036_854_775_807n, UMAX = 18_446_744_073_709_551_615n;
const preimage = (kind: Extra) =>
  kind === "hashx-empty" ? new Uint8Array() : new Uint8Array([8, 9, 10]);
const payload = (kind: Extra) =>
  kind === "empty-payload"
    ? new Uint8Array()
    : kind === "payload64"
    ? new Uint8Array(64).fill(7)
    : new Uint8Array([5, 6, 7]);
function extraKey(kind: Extra, payer: Keypair) {
  if (kind === "source" || kind === "ed" || kind === "other") {
    return xdr.SignerKey.signerKeyTypeEd25519(
      (kind === "source" ? payer : kind === "ed" ? ed : other).rawPublicKey(),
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
      payload: payload(kind),
    }),
  );
}
interface Context {
  current: bigint;
  ledger: number;
  time: bigint;
  seqTime: bigint;
  seqLedger: number;
}
function envelope(c: Case, payer: Keypair, context: Context) {
  const { current, ledger, time } = context, next = ledger + 1;
  const bounds = c.ledger;
  const minLedger = bounds === "min-below"
    ? next - 1
    : bounds === "min-at"
    ? next
    : bounds === "min-above" || bounds === "reversed"
    ? next + 1
    : bounds === "u32max"
    ? 4_294_967_295
    : 0;
  const maxLedger = bounds === "max-before"
    ? next - 1
    : bounds === "max-at" || bounds === "reversed"
    ? next
    : bounds === "max-after"
    ? next + 1
    : 0;
  const boundary = (
    value: Case["age"] | Case["gap"],
    actual: bigint,
    maximum: bigint,
  ) =>
    value === "max"
      ? maximum
      : value === "above"
      ? actual + 1n
      : value === "at"
      ? actual
      : value === "below" && actual > 0n
      ? actual - 1n
      : 0n;
  let extraSigners = (c.extras ?? []).map((e) => extraKey(e, payer));
  if (c.duplicate) extraSigners = [extraSigners[0], extraSigners[0]];
  const conditions = xdr.Preconditions.precondV2(
    new xdr.PreconditionsV2({
      timeBounds: c.time
        ? new xdr.TimeBounds({
          minTime: c.time === "min-at"
            ? time
            : c.time === "min-above"
            ? time + 1n
            : 0n,
          maxTime: c.time === "expired" ? time - 1n : 0n,
        })
        : null,
      ledgerBounds: bounds
        ? new xdr.LedgerBounds({ minLedger, maxLedger })
        : null,
      minSeqNum: c.minSeq === "zero"
        ? 0n
        : c.minSeq === "current"
        ? current
        : c.minSeq === "above"
        ? current + 1n
        : c.minSeq === "max"
        ? MAX
        : null,
      minSeqAge: boundary(c.age, time - context.seqTime, UMAX),
      minSeqLedgerGap: Number(
        boundary(c.gap, BigInt(next - context.seqLedger), 4_294_967_295n),
      ),
      extraSigners,
    }),
  );
  const codeKey = xdr.LedgerKey.contractCode(
    new xdr.LedgerKeyContractCode({ hash: hash(guest) }),
  );
  const data = c.kind === "invoke"
    ? new SorobanDataBuilder().setReadWrite([codeKey]).setResources(
      25_000_000,
      131072,
      131072,
    ).setResourceFee(allowance).build()
    : new SorobanDataBuilder().setResources(0, 0, 0).setResourceFee(allowance)
      .build();
  const op = c.kind === "invoke"
    ? Operation.invokeHostFunction({
      func: xdr.HostFunction.hostFunctionTypeUploadContractWasm(guest),
      auth: [],
    })
    : c.kind === "extend"
    ? Operation.extendFootprintTtl({ extendTo: 100 })
    : Operation.restoreFootprint({});
  const tx = new xdr.Transaction({
    sourceAccount: xdr.MuxedAccount.keyTypeEd25519(payer.rawPublicKey()),
    fee: Number(allowance + 100n),
    seqNum: c.proposed === "max"
      ? MAX
      : c.proposed === "same"
      ? current
      : current + (c.proposed === "jump" ? 10n : 1n),
    cond: c.plain ? xdr.Preconditions.precondNone() : conditions,
    memo: xdr.Memo.memoNone(),
    operations: [op],
    ext: xdr.TransactionExt.sorobanData(data),
  });
  const digest = hash(
    new xdr.TransactionSignaturePayload({
      networkId: xdr.Hash.fromXdrObject(hash(network)),
      taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction
        .envelopeTypeTx(tx),
    }).toXDR(),
  );
  const signatures = c.mode === "unsigned" ? [] : [
    new xdr.DecoratedSignature({
      hint: payer.signatureHint(),
      signature: payer.sign(digest),
    }),
  ];
  if (c.mode !== "missing" && c.mode !== "unsigned") {
    for (const kind of new Set(c.extras ?? [])) {
      if (kind === "source" || kind === "preauth") {
        continue;
      }
      let hint: Uint8Array, signature: Uint8Array;
      if (kind === "ed" || kind === "other") {
        const key = kind === "ed" ? ed : other;
        hint = key.signatureHint();
        const message = digest.slice();
        if (c.mode === "wrong") message[0] ^= 1;
        signature = key.sign(message);
      } else if (kind.startsWith("hashx")) {
        signature = preimage(kind);
        hint = hash(signature).slice(-4);
        if (c.mode === "wrong") signature = new Uint8Array([99]);
      } else {
        const value = payload(kind), tail = new Uint8Array(4);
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
  if (c.mode === "unused") {
    signatures.push(
      new xdr.DecoratedSignature({
        hint: ed.signatureHint(),
        signature: ed.sign(digest),
      }),
    );
  }
  const signed = xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({ tx, signatures }),
  );
  assertEquals(
    signed.toXDR(),
    xdr.TransactionEnvelope.fromXDR(signed.toXDR()).toXDR(),
  );
  return signed;
}
if (Deno.args[1] === "preflight") {
  const key = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(100));
  for (const c of cases) {
    envelope(c, key, {
      current: 42n,
      ledger: 100,
      time: 1000n,
      seqTime: 900n,
      seqLedger: 90,
    });
  }
  console.log(
    JSON.stringify({
      status: "PASS_ALL_SIGNED_INPUTS_CONSTRUCTED",
      cases: cases.length,
      v2Cases: cases.filter((c) => !c.plain).length,
      nativeProcessStarted: false,
    }),
  );
  Deno.exit(0);
}
async function loadConfiguration(core: CoreEnv, env: Env) {
  const names = [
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
  const captured = await core.readLedgerEntries(
    names.map((configSettingId) =>
      xdr.LedgerKey.configSetting(
        new xdr.LedgerKeyConfigSetting({ configSettingId }),
      )
    ),
  );
  const entries = captured.entries.map((entry) => {
    assert(entry?.data.type === "configSetting");
    return entry;
  });
  const settings = entries.map((entry) => {
    assert(entry.data.type === "configSetting");
    return entry.data.value;
  });
  const compute = settings.find((entry) =>
    entry.type === "configSettingContractComputeV0"
  );
  const capacity = settings.find((entry) =>
    entry.type === "configSettingContractLedgerCostV0"
  );
  assert(compute?.type === "configSettingContractComputeV0");
  assert(capacity?.type === "configSettingContractLedgerCostV0");
  assert(25_000_000n <= compute.value.txMaxInstructions);
  assert(
    8192 <= capacity.value.txMaxDiskReadBytes &&
      8192 <= capacity.value.txMaxWriteBytes,
  );
  assert(
    guest.length + 1024 <= 8192,
    "Full pinned guest code entry must fit declared writes",
  );
  await env.testing.network.loadConfiguration({
    configSettingEntries: entries.map((entry) => {
      assert(entry.data.type === "configSetting");
      return entry.data.value;
    }),
    ledgerEntries: entries,
    provenance: {
      label: "Pinned Core original Soroban V2 reference",
      ledger: captured.ledger.sequence,
    },
  });
  return entries.map((entry) => entry.toXDR("base64"));
}

const rows: Record<string, unknown>[] = [];
const { describe, it, afterAll } = recordColibriTests(import.meta.url);
const accountKey = (key: Keypair) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: key.xdrAccountId() }),
  );
async function accountEntry(core: CoreEnv, key: Keypair) {
  const row = (await core.readLedgerEntries([accountKey(key)])).entries[0];
  assert(row?.data.type === "account");
  return row as xdr.LedgerEntry & {
    data: Extract<xdr.LedgerEntryData, { type: "account" }>;
  };
}
function context(
  core: CoreEnv,
  entry: xdr.LedgerEntry & {
    data: Extract<xdr.LedgerEntryData, { type: "account" }>;
  },
): Context {
  const account = entry.data.value;
  const ext = account.ext;
  const metadata = ext.type === "v1" && ext.value.ext.type === "v2" &&
      ext.value.ext.value.ext.type === "v3"
    ? ext.value.ext.value.ext.value
    : undefined;
  return {
    current: account.seqNum,
    ledger: core.latest().sequence,
    time: BigInt(core.latest().closeTime),
    seqTime: metadata?.seqTime ?? 0n,
    seqLedger: metadata?.seqLedger ?? 0,
  };
}
describe(`Original Soroban V2 reference P${config.protocol}`, () => {
  afterAll(async () => {
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          status: rows.length === cases.length
            ? "PASS_CORE_V2_REFERENCE_WITH_PUBLIC_NATIVE_REDS"
            : "INCOMPLETE",
          protocol: config.protocol,
          expectedCases: cases.length,
          expectedV2Reds: cases.filter((c) => !c.plain).length,
          coreRevision: config.options.manifest.provenance?.revision,
          coreBinarySha256: config.options.manifest.sha256,
          cases: rows,
          wholeR04Accepted: false,
          defaultAdopted: false,
          published: false,
        },
        null,
        2,
      ) + "\n",
    );
  });
  it("records actual shape, proof, ledger, sequence and age/gap results without bypassing current public guards", async () => {
    const env = await Env.create({ profile, networkPassphrase: network }),
      native = await WasmHost.create(await profile.load());
    let core: CoreEnv | undefined;
    try {
      native.request({ op: "init" });
      core = await CoreEnv.create({
        ...config.options,
        networkPassphrase: network,
        testingHighLimits: true,
      });
      await core.upgrade({ baseReserve: 5_000_000 });
      await core.close(BigInt(core.latest().closeTime) + 1n);
      await loadConfiguration(core, env);
      for (const [index, c] of cases.entries()) {
        const payer = Keypair.fromRawEd25519Seed(
          new Uint8Array(32).fill(100 + index),
        );
        await core.createAccount(payer, "1000");
        if (c.age || c.gap) {
          const before = await accountEntry(core, payer),
            setup = envelope(
              { name: "sequence-metadata-setup", plain: true },
              payer,
              context(core, before),
            );
          const pending = await core.submit(setup.toXDR("base64"));
          assertEquals(pending.status, "PENDING");
          await core.close(BigInt(core.latest().closeTime) + 1n);
          assertEquals(core.transaction(pending.hash).status, "SUCCESS");
          await core.close(BigInt(core.latest().closeTime) + 1n);
        }
        const before = await accountEntry(core, payer),
          ctx = context(core, before),
          original = envelope(c, payer, ctx);
        await env.testing.ledger.set({
          sequence: ctx.ledger + 1,
          timestamp: ctx.time + 1n,
        });
        const configurationLedgerEntries = await loadConfiguration(core, env);
        const admissionHeaderXdr = core.latest().headerXdr;
        await env.accounts.import(before, { onExists: "replace" });
        const snapshot = await env.snapshots.capture();
        let publicGuard: string | undefined, nativeGuard: string | undefined;
        if (!c.plain) {
          publicGuard = (await assertRejects(
            () => env.transactions.validate(original),
            ENV_ERROR.Unsupported,
            "PreconditionsV2",
          )).message;
          const state = decodeSnapshot(snapshot.bytes, network, profile).state;
          native.request({ ...state.meta, op: "import" }, state.blobs);
          nativeGuard = assertThrows(
            () =>
              native.request({
                op: "validate_transaction",
                localTime: String(ctx.time),
              }, [original.toXDR()]),
            ENV_ERROR.Unsupported,
            "advanced preconditions",
          ).message;
          assertEquals((await env.snapshots.capture()).bytes, snapshot.bytes);
        }
        assert(original.type === "envelopeTypeTx");
        const submitted = await core.submit(original.toXDR("base64"));
        let result: xdr.TransactionResult, closedLedger: number | null = null;
        let resultMetaXdr: string | null = null,
          closedHeaderXdr: string | null = null;
        let feeProcessingXdrs: string[] = [];
        if (c.error) {
          assertEquals(submitted.status, "ERROR", c.name);
          assert(submitted.error);
          result = xdr.TransactionResult.fromXDR(submitted.error, "base64");
          assertEquals(result.result.type, c.error, c.name);
          assertEquals(
            (await accountEntry(core, payer)).toXDR(),
            before.toXDR(),
          );
        } else {
          assertEquals(submitted.status, "PENDING", c.name);
          const closed = await core.close(ctx.time + 1n);
          closedLedger = closed.sequence;
          closedHeaderXdr = closed.headerXdr;
          const processing =
            xdr.LedgerCloseMeta.fromXDR(closed.metadataXdr, "base64").value
              .txProcessing;
          assertEquals(
            processing.length,
            1,
            "Every reference success must have one real inclusion",
          );
          feeProcessingXdrs = processing[0].feeProcessing.map((entry) =>
            entry.toXDR("base64")
          );
          const actual = core.transaction(submitted.hash);
          assert(actual.status === "SUCCESS", `${c.name}: ${actual.status}`);
          assertEquals(actual.envelopeXdr, original.toXDR("base64"));
          result = xdr.TransactionResult.fromXDR(actual.resultXdr, "base64");
          resultMetaXdr = actual.resultMetaXdr;
          const after = await accountEntry(core, payer);
          assert(after.data.type === "account");
          assertEquals(after.data.value.seqNum, original.value.tx.seqNum);
          assertEquals(
            after.data.value.balance,
            before.data.value.balance - result.feeCharged,
          );
          if (c.plain) {
            const portable = await env.transactions.apply(original);
            assert(portable.phase === "applied" && portable.success);
            assertEquals(portable.transactionResult.toXDR(), result.toXDR());
            assertEquals(
              (await env.accounts.get(payer.publicKey()))?.toXDR(),
              after.toXDR(),
            );
          }
        }
        const row = {
          name: c.name,
          kind: c.kind ?? "restore",
          envelopeXdr: original.toXDR("base64"),
          caseDefinition: c,
          configurationLedgerEntries,
          admissionHeaderXdr,
          enforceTimeoutForMatchedClockComponent: !!c.time,
          resultMetaXdr,
          feeProcessingXdrs,
          closedHeaderXdr,
          admissionLedger: ctx.ledger,
          validationLedger: ctx.ledger + 1,
          admissionCloseTime: String(ctx.time),
          accountSeqTime: String(ctx.seqTime),
          accountSeqLedger: ctx.seqLedger,
          sourceBefore: before.toXDR("base64"),
          sourceAfter: (await accountEntry(core, payer)).toXDR("base64"),
          phase: c.error ? "rejected" : "applied",
          resultXdr: result.toXDR("base64"),
          closedLedger,
          publicGuard,
          nativeGuard,
          plainEnvComparison: !!c.plain,
        };
        rows.push(row);
        await Deno.writeTextFile(
          config.outputPath + ".jsonl",
          JSON.stringify(row) + "\n",
          { append: true, create: true },
        );
      }
    } finally {
      native.dispose();
      await env.dispose();
      if (core) await core.dispose();
    }
  });
});
