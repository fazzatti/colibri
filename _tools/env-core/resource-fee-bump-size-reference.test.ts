/** Actual Core/Env full fee-bump byte limits with40required domain signatures. */
import { assert, assertEquals } from "@std/assert";
import { createEngineProfile, Env } from "@colibri/test-tooling/env";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import { hash, Keypair, Operation, xdr } from "stellar-sdk";
import { b64, hex } from "colibri-env-internal/engine/codec.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  accountKey,
  admin,
  configuration,
  createFixture,
  signature,
  source,
} from "colibri-internal/env-engine/scripts/core-freeze-fixture.ts";
interface Input {
  options: CoreEnvOptions;
  artifactRoot: string;
  outputPath: string;
  wasmPath: string;
  preflightAccounts: string[];
  preflightHeaderXdr: string;
  caseNames?: string[];
}
const input = JSON.parse(await Deno.readTextFile(Deno.args[0])) as Input;
assertEquals(
  input.options.manifest.sha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
const network = "Colibri CAP77 actual Core; isolated synthetic ledger only";
const resourceIds = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 15]);
const id = (setting: xdr.ConfigSettingEntry) =>
  setting.toXdrObject().configSettingID;
async function record(value: unknown) {
  await Deno.writeTextFile(input.outputPath, JSON.stringify(value) + "\n", {
    append: true,
  });
}
function ttl(key: xdr.LedgerKey) {
  return xdr.LedgerKey.ttl(
    new xdr.LedgerKeyTtl({ keyHash: hash(key.toXDR()) }),
  );
}
interface Prepared {
  fn: xdr.HostFunction;
  auth: xdr.SorobanAuthorizationEntry[];
  ro: xdr.LedgerKey[];
  rw: xdr.LedgerKey[];
}
function uleb(value: number) {
  const output: number[] = [];
  do {
    const byte = value & 127;
    value = Math.floor(value / 128);
    output.push(byte | (value ? 128 : 0));
  } while (value);
  return new Uint8Array(output);
}
function padded(original: Uint8Array, target: number) {
  const name = new TextEncoder().encode("resource_boundary_padding");
  const prefix = new Uint8Array([...uleb(name.length), ...name]);
  for (let width = 1; width <= 5; width++) {
    const payload = target - original.length - 1 - width;
    if (payload < prefix.length || uleb(payload).length !== width) continue;
    const output = new Uint8Array(target);
    output.set(original);
    output.set([0], original.length);
    output.set(uleb(payload), original.length + 1);
    output.set(prefix, original.length + 1 + width);
    assertEquals(output.length, target);
    assert(WebAssembly.validate(output));
    return output;
  }
  throw new Error("Cannot construct exact valid custom-section boundary");
}
const originalWasm = await Deno.readFile(input.wasmPath);
assert(WebAssembly.validate(originalWasm));
// All20signers are real, required by the same payer in each signature domain.
const sourceSigners = Array.from(
  { length: 20 },
  (_, n) =>
    Keypair.fromRawEd25519Seed(hash("Colibri task1114 required signer " + n)),
);
const empty = prepared(new Uint8Array());
const emptyEnvelope = envelope(
  network,
  42n,
  source,
  empty.fn,
  empty.ro,
  empty.rw,
  [],
  { diskReadBytes: 0 },
);
assert(emptyEnvelope.type === "envelopeTypeTxFeeBump");
assert(emptyEnvelope.value.tx.innerTx.type === "envelopeTypeTx");
const wrapperOverhead = emptyEnvelope.toXDR().length;
const innerOverhead = xdr.TransactionEnvelope.envelopeTypeTx(
  emptyEnvelope.value.tx.innerTx.value,
).toXDR().length;
const outerOverhead = wrapperOverhead - innerOverhead;
assertEquals(wrapperOverhead % 4, 0);
assertEquals(innerOverhead % 4, 0);
// Core checks resource bytes on convertInnerTxToV1, while both proof domains
// and the entire wrapper are preserved for submission and every comparison.
const cases = [
  {
    name: "canary-full-fee-bump",
    wasm: originalWasm,
    expected: "SUCCESS" as const,
    envelopeBytes: wrapperOverhead + Math.ceil(originalWasm.length / 4) * 4,
    innerBytes: innerOverhead + Math.ceil(originalWasm.length / 4) * 4,
  },
  ...[132092, 132096, 132100].map((target, index) => ({
    name:
      ["full-wrapper-below", "full-wrapper-at", "full-wrapper-above"][index],
    wasm: padded(originalWasm, target - wrapperOverhead),
    expected: "SUCCESS" as const,
    envelopeBytes: target,
    innerBytes: target - outerOverhead,
  })),
  ...[132092, 132096, 132100].map((target, index) => ({
    name:
      ["counted-inner-below", "counted-inner-at", "counted-inner-above"][index],
    wasm: padded(originalWasm, target - innerOverhead),
    expected: index === 2 ? "REJECTED" as const : "SUCCESS" as const,
    envelopeBytes: target + outerOverhead,
    innerBytes: target,
  })),
];
for (const row of cases) {
  assert(
    row.wasm.length + 100 <= 131072,
    "isolate wrapper size from the separate encoded code-entry maximum",
  );
}
async function configureActualCoreSource(core: CoreEnv) {
  const before =
    (await core.readLedgerEntries([accountKey(source)])).entries[0];
  assert(before?.data.type === "account");
  const setup = core.build(source, [
    ...sourceSigners.map((signer) =>
      Operation.setOptions({
        signer: { ed25519PublicKey: signer.publicKey(), weight: 1 },
      })
    ),
    Operation.setOptions({
      masterWeight: 0,
      lowThreshold: 20,
      medThreshold: 20,
      highThreshold: 20,
    }),
  ]);
  const ack = await core.submit(setup.toXDR());
  assertEquals(ack.status, "PENDING");
  await core.close(BigInt(core.latest().closeTime) + 1n);
  const result = core.transaction(ack.hash);
  assert(result.status !== "NOT_FOUND");
  assertEquals(result.status, "SUCCESS");
  const entry = (await core.readLedgerEntries([accountKey(source)])).entries[0];
  assert(entry?.data.type === "account");
  assertEquals(entry.data.value.signers.length, 20);
  assertEquals(
    entry.data.value.thresholds.toBytes(),
    new Uint8Array([0, 20, 20, 20]),
  );
  assertEquals(
    new Set(entry.data.value.signers.map((s) => {
      assert(s.key.type === "signerKeyTypeEd25519");
      return hex(s.key.value.toBytes());
    })),
    new Set(sourceSigners.map((s) => hex(s.rawPublicKey()))),
  );
  await record({
    stage: "account-fixture",
    protocol: core.latest().protocolVersion,
    envelopeXdr: setup.toXDR(),
    sourceBefore: before.toXDR("base64"),
    sourceAfter: entry.toXDR("base64"),
    resultXdr: result.resultXdr,
    scope:
      "Actual Core account-fixture construction, not an Env SetOptions claim",
  });
}
function checkedWrapper(tx: xdr.TransactionEnvelope, expectedBytes: number) {
  assert(tx.type === "envelopeTypeTxFeeBump");
  assertEquals(tx.toXDR().length, expectedBytes);
  assert(tx.value.tx.innerTx.type === "envelopeTypeTx");
  const inner = tx.value.tx.innerTx.value;
  assertEquals(inner.signatures.length, 20);
  assertEquals(tx.value.signatures.length, 20);
  const innerHash = hash(
    new xdr.TransactionSignaturePayload({
      networkId: hash(network),
      taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction
        .envelopeTypeTx(inner.tx),
    }).toXDR(),
  );
  const outerHash = hash(
    new xdr.TransactionSignaturePayload({
      networkId: hash(network),
      taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction
        .envelopeTypeTxFeeBump(tx.value.tx),
    }).toXDR(),
  );
  for (const [index, signer] of sourceSigners.entries()) {
    for (
      const [proof, message] of [[inner.signatures[index], innerHash], [
        tx.value.signatures[index],
        outerHash,
      ]] as const
    ) {
      const raw = proof.toXdrObject();
      assertEquals(raw.hint, signer.signatureHint());
      assert(signer.verify(message, raw.signature));
    }
  }
  return xdr.TransactionEnvelope.envelopeTypeTx(inner).toXDR().length;
}
function prepared(wasm: Uint8Array): Prepared {
  const operation = Operation.uploadContractWasm({ wasm });
  assert(operation.body.type === "invokeHostFunction");
  return {
    fn: operation.body.value.hostFunction,
    auth: [],
    ro: [],
    rw: [
      xdr.LedgerKey.contractCode(
        new xdr.LedgerKeyContractCode({ hash: hash(wasm) }),
      ),
    ],
  };
}
async function signed(env: Env, row: Prepared) {
  const account = await env.accounts.get(source.publicKey());
  assert(account?.data.type === "account");
  return envelope(
    network,
    account.data.value.seqNum + 1n,
    source,
    row.fn,
    row.ro,
    row.rw,
    [],
    { diskReadBytes: 0 },
  );
}
async function storage(core: CoreEnv, env: Env, keys: xdr.LedgerKey[]) {
  const actual = await readCoreEntries(core, [...keys, ...keys.map(ttl)]);
  for (let offset = 0; offset < keys.length; offset += 100) {
    const views = await env.storage.inspect(keys.slice(offset, offset + 100));
    for (let j = 0; j < views.length; j++) {
      const index = offset + j, view = views[j];
      assertEquals(view.state, actual[index] ? "live" : "missing");
      if (view.state === "live") {
        assertEquals(
          view.entry.toXDR("base64"),
          actual[index]?.toXDR("base64"),
        );
        assertEquals(
          view.ttlEntry?.toXDR("base64") ?? null,
          actual[index + keys.length]?.toXDR("base64") ?? null,
        );
      }
    }
  }
  return actual.map((entry) => entry?.toXDR("base64") ?? null);
}
async function apply(
  core: CoreEnv,
  env: Env,
  who: Keypair,
  tx: xdr.TransactionEnvelope,
  name: string,
  keys: xdr.LedgerKey[],
  expected: "SUCCESS" | "FAILED" | undefined,
) {
  const config = await sync(core, env),
    original = tx.toXDR(),
    before = (await core.readLedgerEntries([accountKey(who)])).entries[0];
  assert(before);
  const admitted = await core.submit(tx.toXDR("base64"));
  assertEquals(
    admitted.status,
    "PENDING",
    name + ": real included transaction required",
  );
  await record({
    stage: "submission",
    name,
    protocol: core.latest().protocolVersion,
    status: admitted.status,
    hash: admitted.hash,
  });
  const closed = await core.close(BigInt(core.latest().closeTime) + 1n),
    actual = core.transaction(admitted.hash);
  if (actual.status === "NOT_FOUND") {
    await record({
      stage: "inclusion-failure",
      name,
      protocol: core.latest().protocolVersion,
      closedMetadataXdr: closed.metadataXdr,
      processedTransactions:
        xdr.LedgerCloseMeta.fromXDR(closed.metadataXdr, "base64").value
          .txProcessing.length,
      sourceBefore: before.toXDR("base64"),
    });
  }
  assert(
    actual.status !== "NOT_FOUND",
    "canonical inclusion required; PENDING alone is not parity",
  );
  assertEquals(
    actual.envelopeXdr,
    tx.toXDR("base64"),
    "full original fee-bump wrapper included",
  );
  const header = xdr.LedgerHeader.fromXDR(closed.headerXdr, "base64");
  await env.testing.ledger.set({
    sequence: header.ledgerSeq,
    timestamp: header.scpValue.closeTime,
  });
  const result = await env.transactions.apply(tx);
  assert(result.phase === "applied");
  const after = (await core.readLedgerEntries([accountKey(who)])).entries[0],
    entries = await storage(core, env, keys);
  await record({
    stage: "application",
    name,
    protocol: header.ledgerVersion,
    envelopeXdr: tx.toXDR("base64"),
    envelopeSha256: hex(hash(original)),
    configurationBefore: config.map((e) => e.toXDR("base64")),
    sourceBefore: before.toXDR("base64"),
    sourceAfter: after?.toXDR("base64"),
    closedHeaderXdr: closed.headerXdr,
    coreStatus: actual.status,
    coreResultXdr: actual.resultXdr,
    coreMetaXdr: actual.resultMetaXdr,
    storageKeys: keys.map((k) => k.toXDR("base64")),
    storageAfter: entries,
  });
  if (expected) assertEquals(actual.status, expected, name);
  assertEquals(result.success, actual.status === "SUCCESS");
  assertEquals(result.transactionResult.toXDR("base64"), actual.resultXdr);
  assertEquals(
    (await env.accounts.get(who.publicKey()))?.toXDR("base64"),
    after?.toXDR("base64"),
  );
  const meta = xdr.TransactionMeta.fromXDR(actual.resultMetaXdr, "base64");
  assert(meta.type === "v4");
  assertEquals(
    result.events.map((e) => e.toXDR("base64")),
    meta.value.operations.flatMap((op) =>
      op.events.map((e) => e.toXDR("base64"))
    ),
  );
  assertEquals(
    result.returnValue?.toXDR("base64") ?? null,
    meta.value.sorobanMeta?.returnValue?.toXDR("base64") ?? null,
  );
  if (!result.success) {
    assertEquals(result.effects, []);
    assertEquals(result.events, []);
  }
  assertEquals(tx.toXDR(), original);
  assertEquals(env.inspect().config.contract_auth, "enforce");
  assertEquals(env.inspect().config.envelope_auth, "enforce");
}
function envelope(
  network: string,
  sequence: bigint,
  who: Keypair,
  fn: xdr.HostFunction,
  ro: xdr.LedgerKey[],
  rw: xdr.LedgerKey[],
  auth: xdr.SorobanAuthorizationEntry[] = [],
  declarations: { diskReadBytes?: number; writeBytes?: number } = {},
) {
  const tx = new xdr.Transaction({
    sourceAccount: xdr.MuxedAccount.keyTypeEd25519(who.rawPublicKey()),
    fee: 1_000_000_100,
    seqNum: sequence,
    cond: xdr.Preconditions.precondNone(),
    memo: xdr.Memo.memoNone(),
    operations: [
      new xdr.Operation({
        sourceAccount: null,
        body: xdr.OperationBody.invokeHostFunction(
          new xdr.InvokeHostFunctionOp({ hostFunction: fn, auth }),
        ),
      }),
    ],
    ext: xdr.TransactionExt.sorobanData(
      new xdr.SorobanTransactionData({
        ext: xdr.SorobanTransactionDataExt.v0(),
        resourceFee: 1_000_000_000n,
        resources: new xdr.SorobanResources({
          instructions: 400_000_000,
          diskReadBytes: declarations.diskReadBytes ?? 200_000,
          writeBytes: declarations.writeBytes ?? 132_096,
          footprint: new xdr.LedgerFootprint({ readOnly: ro, readWrite: rw }),
        }),
      }),
    ),
  });
  const innerHash = hash(new xdr.TransactionSignaturePayload({
    networkId: hash(network),
    taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction
      .envelopeTypeTx(tx),
  }).toXDR());
  const inner = new xdr.TransactionV1Envelope({
    tx,
    signatures: sourceSigners.map((signer) => signature(signer, innerHash)),
  });
  const outer = new xdr.FeeBumpTransaction({
    feeSource: xdr.MuxedAccount.keyTypeEd25519(who.rawPublicKey()),
    fee: 2_000_000_200n,
    innerTx: xdr.FeeBumpTransactionInnerTx.envelopeTypeTx(inner),
    ext: xdr.FeeBumpTransactionExt.v0(),
  });
  const outerHash = hash(new xdr.TransactionSignaturePayload({
    networkId: hash(network),
    taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction
      .envelopeTypeTxFeeBump(outer),
  }).toXDR());
  return xdr.TransactionEnvelope.envelopeTypeTxFeeBump(
    new xdr.FeeBumpTransactionEnvelope({
      tx: outer,
      signatures: sourceSigners.map((signer) => signature(signer, outerHash)),
    }),
  );
}

async function sync(core: CoreEnv, env: Env) {
  const header = xdr.LedgerHeader.fromXDR(core.latest().headerXdr, "base64");
  await env.testing.ledger.set({
    sequence: header.ledgerSeq,
    timestamp: header.scpValue.closeTime,
  });
  await env.testing.network.configure({
    base_fee: BigInt(header.baseFee),
    base_reserve: BigInt(header.baseReserve),
  });
  const entries = await configuration(core);
  await env.testing.network.loadConfiguration({
    configSettingEntries: entries.map((entry) => {
      assert(entry.data.type === "configSetting");
      return entry.data.value;
    }),
    ledgerEntries: entries,
    provenance: {
      label: "Actual Core Mainnet resources and dynamic state window",
      ledger: header.ledgerSeq,
    },
  });
  return entries;
}
async function readCoreEntries(core: CoreEnv, keys: readonly xdr.LedgerKey[]) {
  const header = core.latest().headerXdr;
  const entries: (xdr.LedgerEntry | null)[] = [];
  for (let offset = 0; offset < keys.length; offset += 100) {
    entries.push(
      ...(await core.readLedgerEntries(keys.slice(offset, offset + 100)))
        .entries,
    );
    assertEquals(
      core.latest().headerXdr,
      header,
      "bounded reads preserve the closed-ledger snapshot",
    );
  }
  return entries;
}
function bootstrap(entries: readonly xdr.ConfigSettingEntry[]) {
  const cost = entries.find((e) =>
    e.type === "configSettingContractLedgerCostV0"
  );
  assert(cost?.type === "configSettingContractLedgerCostV0");
  return [
    xdr.ConfigSettingEntry.configSettingContractLedgerCostV0(
      xdr.ConfigSettingContractLedgerCostV0.fromXdrObject({
        ...cost.value.toXdrObject(),
        ledgerMaxWriteBytes: Math.max(8192, cost.value.ledgerMaxWriteBytes),
        txMaxWriteBytes: Math.max(8192, cost.value.txMaxWriteBytes),
      }),
    ),
    xdr.ConfigSettingEntry.configSettingContractDataEntrySizeBytes(8192),
  ];
}

const plans = await Promise.all([28, 29].map(async (protocol) => {
  const stem = `${input.artifactRoot}/artifacts-p${protocol}/host-${
    protocol === 28 ? "28-0-2" : "29-0-1"
  }`;
  const profile = createEngineProfile(
    JSON.parse(await Deno.readTextFile(stem + ".json")),
    () => Deno.readFile(stem + ".wasm.gz").then(b64),
  );
  const env = await Env.create({ profile });
  try {
    const view = await env.testing.network.getConfiguration();
    const target = view.configSettingEntries.filter((s) =>
      resourceIds.has(id(s))
    );
    assertEquals(target.length, 13);
    return { protocol, profile, target };
  } finally {
    await env.dispose();
  }
}));

for (const plan of plans) {
  const wasm = plan.target.find((e) =>
    e.type === "configSettingContractMaxSizeBytes"
  );
  const bandwidth = plan.target.find((e) =>
    e.type === "configSettingContractBandwidthV0"
  );
  assert(wasm?.type === "configSettingContractMaxSizeBytes");
  assert(bandwidth?.type === "configSettingContractBandwidthV0");
  assertEquals(wasm.value, 131072);
  assertEquals(bandwidth.value.txMaxSizeBytes, 132096);
  const lanes = plan.target.find((e) =>
    e.type === "configSettingContractExecutionLanes"
  );
  const compute = plan.target.find((e) =>
    e.type === "configSettingContractComputeV0"
  );
  const ledger = plan.target.find((e) =>
    e.type === "configSettingContractLedgerCostV0"
  );
  assert(lanes?.type === "configSettingContractExecutionLanes");
  assert(compute?.type === "configSettingContractComputeV0");
  assert(ledger?.type === "configSettingContractLedgerCostV0");
  assertEquals(
    lanes.value.ledgerMaxTxCount,
    2000,
    "use the pinned Mainnet lane setting, not clean-Core one-unit fixture capacity",
  );
  assert(compute.value.ledgerMaxInstructions >= 400_000_000n);
  assert(ledger.value.ledgerMaxWriteBytes >= 132096);
  assert(bandwidth.value.ledgerMaxTxsSizeBytes >= 133596);
}
if (Deno.args[1] === "--preflight-only") {
  for (const plan of plans) {
    const env = await Env.create({
      profile: plan.profile,
      networkPassphrase: network,
    });
    try {
      const header = xdr.LedgerHeader.fromXDR(
        input.preflightHeaderXdr,
        "base64",
      );
      await env.testing.ledger.set({
        sequence: header.ledgerSeq,
        timestamp: header.scpValue.closeTime,
      });
      await env.testing.network.configure({
        base_fee: 100n,
        base_reserve: 5000000n,
      });
      for (const account of input.preflightAccounts) {
        const entry = xdr.LedgerEntry.fromXDR(account, "base64");
        const isSource = entry.data.type === "account" &&
          hex(entry.data.value.accountId.value.toBytes()) ===
            hex(source.rawPublicKey());
        await env.accounts.import(entry);
        if (isSource) {
          // Rust owns canonical signer order, subentry and sponsorship vectors.
          await env.accounts.configureSigning(source.publicKey(), {
            masterWeight: 0,
            thresholds: { low: 20, medium: 20, high: 20 },
            signers: sourceSigners.map((signer) => ({
              key: xdr.SignerKey.signerKeyTypeEd25519(signer.rawPublicKey()),
              weight: 1,
            })),
          });
          const configured = await env.accounts.get(source.publicKey());
          assert(configured?.data.type === "account");
          assertEquals(configured.data.value.signers.length, 20);
          assertEquals(configured.data.value.numSubEntries, 20);
          assertEquals(
            configured.data.value.thresholds.toBytes(),
            new Uint8Array([0, 20, 20, 20]),
          );
        }
      }
      for (const probe of cases) {
        const row = prepared(probe.wasm),
          tx = await signed(env, row),
          bytes = tx.toXDR();
        assertEquals(xdr.TransactionEnvelope.fromXDR(bytes).toXDR(), bytes);
        const innerEnvelopeBytes = checkedWrapper(tx, probe.envelopeBytes);
        assertEquals(innerEnvelopeBytes, probe.innerBytes);
        const before = await env.snapshots.capture();
        const validation = await env.transactions.validate(tx, "admission");
        assertEquals(
          validation.accepted,
          probe.expected !== "REJECTED",
          probe.name,
        );
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
        await record({
          stage: "offline-input",
          name: probe.name,
          protocol: plan.protocol,
          wasmBytes: probe.wasm.length,
          envelopeBytes: bytes.length,
          innerEnvelopeBytes,
          innerSignatures: 20,
          outerSignatures: 20,
          envelopeSha256: hex(hash(bytes)),
          wasmSha256: hex(hash(probe.wasm)),
          accepted: validation.accepted,
        });
      }
    } finally {
      await env.dispose();
    }
  }
  await record({
    status: "PASS_14_FEE_BUMP_SIZE_INPUTS_OFFLINE_NO_CORE",
    profiles: [28, 29],
    casesPerProfile: 7,
    originalWasmSha256: hex(hash(originalWasm)),
    padding:
      "valid named custom section after original optimized module; no source/semantic substitution",
  });
} else {
  const { describe, it, beforeAll } = recordColibriTests(import.meta.url);
  for (const plan of plans) {
    let saved: Awaited<ReturnType<CoreEnv["captureState"]>>;
    let snapshot: Awaited<ReturnType<Env["snapshots"]["capture"]>>;
    describe(`Canonical complete fee-bump size P${plan.protocol}`, () => {
      beforeAll(async () => {
        const fixture = await createFixture(
          input.options.binary!,
          input.options.manifest,
          plan.protocol,
          {
            parentDirectory: input.options.parentDirectory,
            emitClassicEvents: true,
            initialConfiguration: bootstrap,
          },
        );
        const core = fixture.core,
          env = await Env.create({
            profile: plan.profile,
            networkPassphrase: network,
          });
        try {
          assert((await fixture.upgrade(plan.target)).accepted);
          await configureActualCoreSource(core);
          const config = await sync(core, env);
          for (const who of [source, admin]) {
            const entry =
              (await core.readLedgerEntries([accountKey(who)])).entries[0];
            assert(entry);
            await env.accounts.import(entry);
          }
          await record({
            stage: "context",
            protocol: plan.protocol,
            headerXdr: core.latest().headerXdr,
            configuration: config.map((e) => e.toXDR("base64")),
            originalWasmSha256: hex(hash(originalWasm)),
            originalWasmHex: hex(originalWasm),
          });
          snapshot = await env.snapshots.capture();
          saved = await core.captureState();
        } finally {
          await env.dispose();
          await core.dispose();
        }
      });
      for (
        const probe of cases.filter((row) =>
          !input.caseNames || input.caseNames.includes(row.name)
        )
      ) {
        it(probe.name, async () => {
          const core = await CoreEnv.fromState(saved, {
              ...input.options,
              rpc: undefined,
            }),
            env = await Env.create({
              profile: plan.profile,
              networkPassphrase: network,
            });
          try {
            await env.snapshots.restore(snapshot);
            const row = prepared(probe.wasm), tx = await signed(env, row);
            const innerEnvelopeBytes = checkedWrapper(tx, probe.envelopeBytes);
            assertEquals(innerEnvelopeBytes, probe.innerBytes);
            await record({
              stage: "upload-input",
              name: probe.name,
              protocol: plan.protocol,
              wasmBytes: probe.wasm.length,
              wasmSha256: hex(hash(probe.wasm)),
              envelopeBytes: tx.toXDR().length,
              innerEnvelopeBytes,
              innerSignatures: 20,
              outerSignatures: 20,
              envelopeSha256: hex(hash(tx.toXDR())),
            });
            if (probe.expected === "REJECTED") {
              const before = await env.snapshots.capture(),
                header = core.latest(),
                account = (await core.readLedgerEntries([accountKey(source)]))
                  .entries[0];
              assert(account);
              const validation = await env.transactions.validate(
                  tx,
                  "admission",
                ),
                ack = await core.submit(tx.toXDR("base64"));
              assertEquals(ack.status, "ERROR");
              assert(ack.error && !validation.accepted);
              const native = xdr.TransactionResult.fromXDR(ack.error, "base64");
              assertEquals(
                validation.transactionResult.result.toXDR(),
                native.result.toXDR(),
              );
              assertEquals(validation.admissionFeeQuote, native.feeCharged);
              assertEquals(validation.transactionResult.feeCharged, 0n);
              assertEquals((await env.snapshots.capture()).bytes, before.bytes);
              assertEquals(core.latest(), header);
              assertEquals(
                (await core.readLedgerEntries([accountKey(source)])).entries[0]
                  ?.toXDR(),
                account.toXDR(),
              );
              await record({
                stage: "admission",
                name: probe.name,
                protocol: plan.protocol,
                headerXdr: header.headerXdr,
                envelopeXdr: tx.toXDR("base64"),
                sourceBefore: account.toXDR("base64"),
                errorXdr: ack.error,
              });
            } else {
              await apply(
                core,
                env,
                source,
                tx,
                probe.name,
                row.rw,
                probe.expected,
              );
            }
          } finally {
            await env.dispose();
            await core.dispose();
          }
        });
      }
    });
  }
}
