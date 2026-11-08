/** Actual Core/Env combined code/instance/data automatic restoration under full pinned resource inputs. */
import { assert, assertEquals } from "@std/assert";
import { createEngineProfile, Env } from "@colibri/test-tooling/env";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import {
  Address,
  hash,
  Keypair,
  nativeToScVal,
  Operation,
  xdr,
} from "stellar-sdk";
import { b64, hex } from "colibri-env-internal/engine/codec.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  accountKey,
  admin,
  configuration,
  createFixture,
  payer,
  signature,
  source,
  upgradeWriterSha256,
} from "colibri-internal/env-engine/scripts/core-freeze-fixture.ts";
type Mode = "expired-resident" | "hot-archive";
interface Input {
  options: CoreEnvOptions;
  artifactRoot: string;
  outputPath: string;
  guestPath: string;
  guestSha256: string;
  stateRoot: string;
  preflightAccounts: string[];
  preflightHeaderXdr: string;
  caseNames?: string[];
  modes?: Mode[];
  reuseBaselines?: boolean;
}
const input = JSON.parse(await Deno.readTextFile(Deno.args[0])) as Input;
assertEquals(
  input.options.manifest.sha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
const network = "Colibri CAP77 actual Core; isolated synthetic ledger only";
const resourceIds = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 15]);
const id = (entry: xdr.ConfigSettingEntry) =>
  entry.toXdrObject().configSettingID;
const guest = await Deno.readFile(input.guestPath);
assertEquals(hex(hash(guest)), input.guestSha256);
assert(WebAssembly.validate(guest));

const code = xdr.LedgerKey.contractCode(
  new xdr.LedgerKeyContractCode({ hash: hash(guest) }),
);
const modes: Mode[] = input.modes ?? ["expired-resident", "hot-archive"];
async function record(value: unknown) {
  await Deno.writeTextFile(input.outputPath, JSON.stringify(value) + "\n", {
    append: true,
  });
}
async function storage(core: CoreEnv, env: Env, keys: xdr.LedgerKey[]) {
  const native = await core.inspectStorage(keys),
    model = await env.storage.inspect(keys);
  const observations = [];
  for (let n = 0; n < keys.length; n++) {
    const actual = native.entries[n], view = model[n];
    assertEquals(view.state, actual.state);
    if (actual.state !== "missing" && view.state !== "missing") {
      assertEquals(view.entry.toXDR("base64"), actual.entry.toXDR("base64"));
      if (
        (actual.state === "live" || actual.state === "expired") &&
        (view.state === "live" || view.state === "expired")
      ) {
        assertEquals(
          view.ttlEntry?.toXDR("base64") ?? null,
          actual.ttlEntry?.toXDR("base64") ?? null,
        );
      }
    }
    observations.push({
      coreState: actual.state,
      modelState: view.state,
      entry: actual.state === "missing" ? null : actual.entry.toXDR("base64"),
      coreTtlEntry: actual.state === "live" || actual.state === "expired"
        ? actual.ttlEntry?.toXDR("base64") ?? null
        : null,
      modelTtlEntry: view.state === "missing"
        ? null
        : view.ttlEntry?.toXDR("base64") ?? null,
    });
  }
  return observations;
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
  await record({
    stage: "application-input",
    name,
    protocol:
      xdr.LedgerHeader.fromXDR(core.latest().headerXdr, "base64").ledgerVersion,
    envelopeXdr: tx.toXDR("base64"),
    envelopeSha256: hex(hash(original)),
    sourceBefore: before.toXDR("base64"),
    configurationBefore: config.map((e) => e.toXDR("base64")),
    storageKeys: keys.map((k) => k.toXDR("base64")),
    expected,
  });
  const admitted = await core.submit(tx.toXDR("base64"));
  assertEquals(
    admitted.status,
    "PENDING",
    name + ": real included transaction required",
  );
  const closed = await core.close(BigInt(core.latest().closeTime) + 1n),
    actual = core.transaction(admitted.hash);
  assert(actual.status !== "NOT_FOUND");
  const header = xdr.LedgerHeader.fromXDR(closed.headerXdr, "base64");
  await env.testing.ledger.set({
    sequence: header.ledgerSeq,
    timestamp: header.scpValue.closeTime,
  });
  const result = await env.transactions.apply(tx);
  assert(result.phase === "applied");
  const after = (await core.readLedgerEntries([accountKey(who)])).entries[0],
    entries = await storage(core, env, keys);
  const witness = {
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
  };
  await record(witness);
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
  return witness;
}
function envelope(
  sequence: bigint,
  operation: xdr.Operation,
  ro: xdr.LedgerKey[],
  rw: xdr.LedgerKey[],
  instructions: number,
  readBytes: number,
  writeBytes = 132096,
  who: Keypair = source,
  indices?: number[],
) {
  const tx = new xdr.Transaction({
    sourceAccount: xdr.MuxedAccount.keyTypeEd25519(who.rawPublicKey()),
    fee: 1_000_000_100,
    seqNum: sequence,
    cond: xdr.Preconditions.precondNone(),
    memo: xdr.Memo.memoNone(),
    operations: [operation],
    ext: xdr.TransactionExt.sorobanData(
      new xdr.SorobanTransactionData({
        ext: indices === undefined
          ? xdr.SorobanTransactionDataExt.v0()
          : xdr.SorobanTransactionDataExt.resourceExt(
            new xdr.SorobanResourcesExtV0({ archivedSorobanEntries: indices }),
          ),
        resourceFee: 1_000_000_000n,
        resources: new xdr.SorobanResources({
          instructions,
          diskReadBytes: readBytes,
          writeBytes,
          footprint: new xdr.LedgerFootprint({ readOnly: ro, readWrite: rw }),
        }),
      }),
    ),
  });
  const digest = hash(
    new xdr.TransactionSignaturePayload({
      networkId: hash(network),
      taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction
        .envelopeTypeTx(tx),
    }).toXDR(),
  );
  return xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({
      tx,
      signatures: [signature(who, digest)],
    }),
  );
}
async function signed(
  env: Env,
  operation: xdr.Operation,
  ro: xdr.LedgerKey[],
  rw: xdr.LedgerKey[],
  readBytes: number,
  writeBytes = 132096,
  who: Keypair = source,
  indices?: number[],
) {
  const account = await env.accounts.get(who.publicKey());
  assert(account?.data.type === "account");
  return envelope(
    account.data.value.seqNum + 1n,
    operation,
    ro,
    rw,
    operation.body.type === "invokeHostFunction" ? 400000000 : 0,
    readBytes,
    writeBytes,
    who,
    indices,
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
      label:
        "Actual Core transaction resources; short-TTL/eviction fixture controls and dynamic state window",
      ledger: header.ledgerSeq,
    },
  });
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

function selectedSettings(
  settings: readonly xdr.ConfigSettingEntry[],
  mode: Mode,
) {
  return settings.map((setting) =>
    setting.type !== "configSettingStateArchival"
      ? setting
      : xdr.ConfigSettingEntry.configSettingStateArchival(
        xdr.StateArchivalSettings.fromXdrObject({
          ...setting.value.toXdrObject(),
          minPersistentTtl: 10,
          minTemporaryTtl: 16,
          startingEvictionScanLevel: mode === "hot-archive"
            ? 1
            : setting.value.startingEvictionScanLevel,
        }),
      )
  );
}
async function packedFile(path: string, bytes: Uint8Array, maximum: number) {
  const packed = new Uint8Array(
    await new Response(
      new Blob([new Uint8Array(bytes)]).stream()
        .pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer(),
  );
  assert(
    packed.length <= maximum,
    "fixture artifact budget; not a protocol result",
  );
  await Deno.writeFile(path, packed);
  return {
    path,
    sha256: hex(hash(packed)),
    rawSha256: hex(hash(bytes)),
    bytes: packed.length,
  };
}
async function unpackedFile(
  file: { path: string; sha256: string; rawSha256: string },
) {
  const packed = await Deno.readFile(file.path);
  assertEquals(hex(hash(packed)), file.sha256);
  const bytes = new Uint8Array(
    await new Response(
      new Blob([new Uint8Array(packed)]).stream()
        .pipeThrough(new DecompressionStream("gzip")),
    ).arrayBuffer(),
  );
  assertEquals(hex(hash(bytes)), file.rawSha256);
  return bytes;
}

const preimage = xdr.ContractIdPreimage.contractIdPreimageFromAddress(
  new xdr.ContractIdPreimageFromAddress({
    address: Address.fromString(admin.publicKey()).toScAddress(),
    salt: new Uint8Array(32).fill(81),
  }),
);
const address = Address.contract(
  hash(
    xdr.HashIdPreimage.envelopeTypeContractId(
      new xdr.HashIdPreimageContractId({
        networkId: hash(network),
        contractIdPreimage: preimage,
      }),
    ).toXDR(),
  ),
).toScAddress();
function dataKey(key: xdr.ScVal) {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: address,
      key,
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}
const instance = dataKey(xdr.ScVal.scvLedgerKeyContractInstance()),
  marker = dataKey(xdr.ScVal.scvSymbol("marker")),
  dataA = dataKey(xdr.ScVal.scvSymbol("a")),
  dataB = dataKey(xdr.ScVal.scvSymbol("b"));
const restored = [code, instance, marker, dataA, dataB].sort((a, b) =>
    hex(a.toXDR()).localeCompare(hex(b.toXDR()))
  ),
  keys = [...restored];
const u32 = (v: number) => nativeToScVal(v, { type: "u32" });
function invoke(method: string, args: xdr.ScVal[]) {
  return Operation.invokeHostFunction({
    func: xdr.HostFunction.hostFunctionTypeInvokeContract(
      new xdr.InvokeContractArgs({
        contractAddress: address,
        functionName: method,
        args,
      }),
    ),
    auth: [],
  });
}
function probes(
  totalBytes: number,
  _instanceBytes: number,
  _dataBytes: number,
) {
  const op = invoke("read_many", [
      xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("a"), xdr.ScVal.scvSymbol("b")]),
      u32(0),
    ]),
    indices = restored.map((_, n) => n);
  const rows: {
    name: string;
    operation: xdr.Operation;
    ro: xdr.LedgerKey[];
    rw: xdr.LedgerKey[];
    readBytes: number;
    writeBytes: number;
    indices?: number[];
    expected: "SUCCESS" | "FAILED" | "REJECTED";
  }[] = [];
  for (const delta of [-1, 0, 1]) {
    rows.push({
      name: `automatic-code-read-${["below", "at", "above"][delta + 1]}`,
      operation: op,
      ro: [],
      rw: restored,
      readBytes: totalBytes + delta,
      writeBytes: 132096,
      indices,
      expected: delta < 0 ? "FAILED" : "SUCCESS",
    });
  }
  rows.push({
    name: "automatic-code-unmarked",
    operation: op,
    ro: [],
    rw: restored,
    readBytes: totalBytes,
    writeBytes: 132096,
    indices: indices.filter((n) =>
      restored[n].toXDR("base64") !== code.toXDR("base64")
    ),
    expected: "FAILED",
  });
  const withoutCode = restored.filter((k) =>
    k.toXDR("base64") !== code.toXDR("base64")
  );
  rows.push({
    name: "automatic-code-readonly",
    operation: op,
    ro: [code],
    rw: withoutCode,
    readBytes: totalBytes,
    writeBytes: 132096,
    indices: withoutCode.map((_, n) => n),
    expected: "FAILED",
  });
  assertEquals(rows.length, 5);
  return rows;
}
async function reject(
  core: CoreEnv,
  env: Env,
  tx: xdr.TransactionEnvelope,
  name: string,
) {
  const config = await sync(core, env),
    before = await env.snapshots.capture(),
    header = core.latest(),
    account = (await core.readLedgerEntries([accountKey(source)])).entries[0];
  assert(account);
  const original = tx.toXDR(),
    beforeStorage = await storage(core, env, keys),
    validation = await env.transactions.validate(tx, "admission"),
    ack = await core.submit(tx.toXDR("base64"));
  assertEquals(ack.status, "ERROR");
  assert(ack.error && !validation.accepted);
  const result = xdr.TransactionResult.fromXDR(ack.error, "base64");
  assertEquals(
    validation.transactionResult.result.toXDR(),
    result.result.toXDR(),
  );
  assertEquals(validation.admissionFeeQuote, result.feeCharged);
  assertEquals(validation.transactionResult.feeCharged, 0n);
  assertEquals((await env.snapshots.capture()).bytes, before.bytes);
  assertEquals(core.latest(), header);
  assertEquals(
    (await core.readLedgerEntries([accountKey(source)])).entries[0]?.toXDR(),
    account.toXDR(),
  );
  assertEquals(await storage(core, env, keys), beforeStorage);
  assertEquals(tx.toXDR(), original);
  await record({
    stage: "admission",
    protocol:
      xdr.LedgerHeader.fromXDR(header.headerXdr, "base64").ledgerVersion,
    name,
    envelopeXdr: tx.toXDR("base64"),
    envelopeSha256: hex(hash(original)),
    headerXdr: header.headerXdr,
    sourceBefore: account.toXDR("base64"),
    configuration: config.map((e) => e.toXDR("base64")),
    storageBefore: beforeStorage,
    storageKeys: keys.map((k) => k.toXDR("base64")),
    errorXdr: ack.error,
  });
}
const upgraded = new WeakSet<CoreEnv>();
async function fullTarget(
  core: CoreEnv,
  env: Env,
  target: readonly xdr.ConfigSettingEntry[],
  protocol: number,
  mode: Mode,
) {
  assert(
    !upgraded.has(core),
    "each settled snapshot receives only one bounded configuration transition",
  );
  upgraded.add(core);
  const beforeSource =
      (await core.readLedgerEntries([accountKey(source)])).entries[0],
    beforeAdmin =
      (await core.readLedgerEntries([accountKey(admin)])).entries[0];
  assert(beforeSource && beforeAdmin);
  assertEquals(
    (await env.accounts.get(source.publicKey()))?.toXDR("base64"),
    beforeSource.toXDR("base64"),
  );
  const modelAdmin = await env.accounts.get(admin.publicKey());
  if (modelAdmin) {
    assertEquals(modelAdmin.toXDR("base64"), beforeAdmin.toXDR("base64"));
  }
  const beforeStorage = await storage(core, env, keys);
  const preimage = xdr.ContractIdPreimage.contractIdPreimageFromAddress(
    new xdr.ContractIdPreimageFromAddress({
      address: Address.fromString(admin.publicKey()).toScAddress(),
      salt: new Uint8Array(32).fill(91),
    }),
  );
  const writerId = hash(
    xdr.HashIdPreimage.envelopeTypeContractId(
      new xdr.HashIdPreimageContractId({
        networkId: hash(network),
        contractIdPreimage: preimage,
      }),
    ).toXDR(),
  );
  const writer = Address.contract(writerId);
  const set = new xdr.ConfigUpgradeSet({ updatedEntry: [...target] }),
    bytes = set.toXDR(),
    contentHash = hash(bytes),
    writerCode = xdr.LedgerKey.contractCode(
      new xdr.LedgerKeyContractCode({
        hash: Uint8Array.from(
          upgradeWriterSha256.match(/../g)!.map((v) => parseInt(v, 16)),
        ),
      }),
    );
  const instance = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: writer.toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent,
      }),
    ),
    stored = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: writer.toScAddress(),
        key: xdr.ScVal.scvBytes(contentHash),
        durability: xdr.ContractDataDurability.temporary,
      }),
    );
  const aux = (await core.readLedgerEntries([accountKey(payer)])).entries[0];
  assert(aux?.data.type === "account");
  assertEquals(
    await env.accounts.get(payer.publicKey()),
    undefined,
    "auxiliary governance actor is outside represented transaction targets",
  );
  const tx = envelope(
    aux.data.value.seqNum + 1n,
    Operation.invokeContractFunction({
      contract: writer.toString(),
      function: "write",
      args: [xdr.ScVal.scvBytes(bytes)],
    }),
    [writerCode],
    [instance, stored],
    2500000,
    3200,
    Math.max(3200, bytes.length + 1024),
    payer,
  );
  const submitted = await core.submit(tx.toXDR("base64"));
  assertEquals(submitted.status, "PENDING");
  await core.close(BigInt(core.latest().closeTime) + 1n);
  const written = core.transaction(submitted.hash);
  assert(written.status === "SUCCESS");
  const reference = xdr.ConfigUpgradeSetKey.fromXdrObject({
    contractId: writerId,
    contentHash,
  });
  await core.upgrade({ configUpgradeSetKey: reference.toXDR("base64") });
  await core.close(BigInt(core.latest().closeTime) + 1n);
  assertEquals(
    (await core.readLedgerEntries([accountKey(source)])).entries[0]?.toXDR(),
    beforeSource.toXDR(),
  );
  assertEquals(
    (await core.readLedgerEntries([accountKey(admin)])).entries[0]?.toXDR(),
    beforeAdmin.toXDR(),
  );
  const config = await sync(core, env);
  for (const setting of target) {
    const actual = config.find((e) =>
      e.data.type === "configSetting" && id(e.data.value) === id(setting)
    );
    assert(actual?.data.type === "configSetting");
    assertEquals(
      actual.data.value.toXDR(),
      setting.toXDR(),
      "full pinned resource input exact including TTL/rent setting",
    );
  }
  assertEquals(
    await storage(core, env, keys),
    beforeStorage,
    "governance must not change target source/admin/storage",
  );
  await record({
    stage: "fixture-governance",
    kind: "code-data",
    protocol,
    mode,
    auxiliaryEnvelopeXdr: tx.toXDR("base64"),
    auxiliaryCoreResultXdr: written.resultXdr,
    reference: reference.toXDR("base64"),
    settingsBytes: bytes.length,
    targetSettings: target.map((e) => e.toXDR("base64")),
    sourceUnchanged: true,
    representedAdminUnchanged: true,
    targetStorageUnchanged: true,
    comparisonClaim: false,
  });
}
if (Deno.args[1] === "--preflight-only") {
  for (const plan of plans) {
    const env = await Env.create({
      profile: plan.profile,
      networkPassphrase: network,
    });
    try {
      const h = xdr.LedgerHeader.fromXDR(input.preflightHeaderXdr, "base64");
      await env.testing.ledger.set({
        sequence: h.ledgerSeq,
        timestamp: h.scpValue.closeTime,
      });
      await env.testing.network.configure({
        base_fee: 100n,
        base_reserve: 5000000n,
      });
      for (const entry of input.preflightAccounts) {
        await env.accounts.import(xdr.LedgerEntry.fromXDR(entry, "base64"));
      }
      for (const row of probes(1024, 256, 256)) {
        const tx = await signed(
            env,
            row.operation,
            row.ro,
            row.rw,
            row.readBytes,
            row.writeBytes,
            source,
            row.indices,
          ),
          before = await env.snapshots.capture();
        assertEquals(
          xdr.TransactionEnvelope.fromXDR(tx.toXDR()).toXDR(),
          tx.toXDR(),
        );
        const v = await env.transactions.validate(tx, "admission");
        assertEquals(v.accepted, row.expected !== "REJECTED", row.name);
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
        await record({
          stage: "offline-input",
          protocol: plan.protocol,
          name: row.name,
          envelopeSha256: hex(hash(tx.toXDR())),
        });
      }
    } finally {
      await env.dispose();
    }
  }
  await record({
    status: "PASS_10_AUTOMATIC_CODE_INPUTS_OFFLINE_NO_CORE",
    profiles: [28, 29],
    casesPerProfile: 5,
  });
} else {
  const { describe, it, beforeAll } = recordColibriTests(import.meta.url);
  for (const plan of plans) {
    for (const mode of modes) {
      let saved: Awaited<ReturnType<CoreEnv["captureState"]>>,
        baseline: Awaited<ReturnType<Env["snapshots"]["capture"]>>,
        sizes: { total: number; instance: number; data: number };
      const statePath =
        `${input.stateRoot}/baseline-p${plan.protocol}-${mode}.json`;
      describe(`Canonical combined code automatic restoration P${plan.protocol} ${mode}`, () => {
        beforeAll(async () => {
          if (input.reuseBaselines) {
            const meta = JSON.parse(await Deno.readTextFile(statePath));
            assertEquals(meta.protocol, plan.protocol);
            assertEquals(meta.mode, mode);
            saved = JSON.parse(
              new TextDecoder().decode(await unpackedFile(meta.core)),
            );
            baseline = { bytes: await unpackedFile(meta.env) };
            sizes = meta.sizes;
            await record({
              stage: "reused-baseline",
              protocol: plan.protocol,
              mode,
              sourceContext: meta.context,
              statePath,
            });
            return;
          }
          const fixture = await createFixture(
              input.options.binary!,
              input.options.manifest,
              plan.protocol,
              {
                parentDirectory: input.options.parentDirectory,
                emitClassicEvents: true,
                initialConfiguration: bootstrap,
              },
            ),
            core = fixture.core,
            env = await Env.create({
              profile: plan.profile,
              networkPassphrase: network,
            });
          try {
            assert(
              (await fixture.upgrade(selectedSettings(plan.target, mode)))
                .accepted,
            );
            await sync(core, env);
            const initialAccounts = [];
            for (const who of [source, admin]) {
              const e =
                (await core.readLedgerEntries([accountKey(who)])).entries[0];
              assert(e);
              initialAccounts.push(e.toXDR("base64"));
              await env.accounts.import(e);
            }
            const setup: Awaited<ReturnType<typeof apply>>[] = [];
            const execute = async (
              op: xdr.Operation,
              ro: xdr.LedgerKey[],
              rw: xdr.LedgerKey[],
              who: Keypair,
              name: string,
              inspection: xdr.LedgerKey[],
            ) => {
              const tx = await signed(env, op, ro, rw, 200000, 132096, who);
              const row = await apply(
                core,
                env,
                who,
                tx,
                name,
                inspection,
                "SUCCESS",
              );
              setup.push(row);
            };
            await execute(
              Operation.uploadContractWasm({ wasm: guest }),
              [],
              [code],
              admin,
              "setup-upload",
              [code],
            );
            const create = new xdr.CreateContractArgsV2({
              contractIdPreimage: preimage,
              executable: xdr.ContractExecutable.contractExecutableWasm(
                hash(guest),
              ),
              constructorArgs: [],
            });
            const auth = new xdr.SorobanAuthorizationEntry({
              credentials: xdr.SorobanCredentials
                .sorobanCredentialsSourceAccount(),
              rootInvocation: new xdr.SorobanAuthorizedInvocation({
                function: xdr.SorobanAuthorizedFunction
                  .sorobanAuthorizedFunctionTypeCreateContractV2HostFn(create),
                subInvocations: [],
              }),
            });
            await execute(
              Operation.invokeHostFunction({
                func: xdr.HostFunction.hostFunctionTypeCreateContractV2(create),
                auth: [auth],
              }),
              [code],
              [instance],
              admin,
              "setup-create-instance",
              [code, instance],
            );
            await execute(
              invoke("write_many", [
                xdr.ScVal.scvVec([
                  xdr.ScVal.scvSymbol("a"),
                  xdr.ScVal.scvSymbol("b"),
                ]),
                xdr.ScVal.scvBytes(new Uint8Array(16).fill(7)),
                u32(0),
              ]),
              [code, instance],
              [marker, dataA, dataB],
              source,
              "setup-write-data",
              keys,
            );
            await execute(
              invoke("write", [xdr.ScVal.scvSymbol("inside"), u32(7), u32(2)]),
              [code],
              [instance, marker],
              source,
              "setup-write-instance",
              keys,
            );

            const original = await core.inspectStorage(restored);
            assert(original.entries.every((e) => e.state === "live"));
            sizes = {
              total: original.entries.reduce(
                (n, e) => n + (e.state === "live" ? e.entry.toXDR().length : 0),
                0,
              ),
              instance: 0,
              data: 0,
            };
            for (let n = 0; n < restored.length; n++) {
              const e = original.entries[n];
              assert(e.state === "live");
              if (
                restored[n].toXDR("base64") === instance.toXDR("base64")
              ) sizes.instance = e.entry.toXDR().length;
              if (restored[n].toXDR("base64") === dataA.toXDR("base64")) {
                sizes.data = e.entry.toXDR().length;
              }
            }
            assert(sizes.instance > 0 && sizes.data > 0);
            let ready = false;
            for (let n = 0; n < 128; n++) {
              const closed = await core.close(
                BigInt(core.latest().closeTime) + 1n,
              );
              await env.testing.ledger.set({
                sequence: closed.sequence,
                timestamp: BigInt(closed.closeTime),
              });
              const views = (await core.inspectStorage(restored)).entries;
              await record({
                stage: "availability",
                protocol: plan.protocol,
                mode,
                ledger: closed.sequence,
                states: views.map((e) => e.state),
                originalTtlEntries: original.entries.map((e) =>
                  e.state === "live" ? e.ttlEntry?.toXDR("base64") : null
                ),
              });
              if (
                views.every((e) =>
                  e.state === (mode === "hot-archive" ? "archived" : "expired")
                )
              ) {
                if (mode === "hot-archive") {
                  await env.testing.storage.sweepExpired({
                    keys: restored,
                    maxEntries: restored.length,
                  });
                }
                ready = true;
                break;
              }
            }
            assert(
              ready,
              "required physical Core states not established within128closes",
            );
            await sync(core, env);
            const originalHeaderXdr = core.latest().headerXdr,
              originalConfiguration = (await configuration(core)).map((e) =>
                e.toXDR("base64")
              ),
              originalStorageBefore = await storage(core, env, keys);
            await fullTarget(core, env, plan.target, plan.protocol, mode);
            await sync(core, env);
            const targetArchival = plan.target.find((e) =>
              e.type === "configSettingStateArchival"
            );
            assert(targetArchival?.type === "configSettingStateArchival");
            const context = {
              fullPersistentTtl:
                targetArchival.value.toXdrObject().minPersistentTtl,
              originalHeaderXdr,
              originalConfiguration,
              originalStorageBefore,
              protocol: plan.protocol,
              mode,
              headerXdr: core.latest().headerXdr,
              configuration: (await configuration(core)).map((e) =>
                e.toXDR("base64")
              ),
              initialAccounts,
              setup,
              sizes,
              storageKeys: keys.map((k) => k.toXDR("base64")),
              storageBefore: await storage(core, env, keys),
              originalTtlEntries: original.entries.map((e) =>
                e.state === "live" ? e.ttlEntry?.toXDR("base64") : null
              ),
              restoredKeys: restored.map((k) => k.toXDR("base64")),
              guestSha256: input.guestSha256,
              fixtureControls:
                "code+instance+data created with explicit shortTTL/scan controls; targets run after genuine governance to all13fullpinnedinputs; no cadence equivalence",
            };
            await record({ stage: "context", ...context });
            saved = await core.captureState();
            baseline = await env.snapshots.capture();
            const root =
                `${input.stateRoot}/baseline-p${plan.protocol}-${mode}`,
              coreFile = await packedFile(
                root + "-core.json.gz",
                new TextEncoder().encode(JSON.stringify(saved)),
                2 * 1024 ** 2,
              ),
              envFile = await packedFile(
                root + "-env.snapshot.gz",
                baseline.bytes,
                1024 ** 2,
              );
            await Deno.writeTextFile(
              statePath,
              JSON.stringify({
                protocol: plan.protocol,
                mode,
                core: coreFile,
                env: envFile,
                sizes,
                context,
              }) + "\n",
            );
          } finally {
            await env.dispose();
            await core.dispose();
          }
        });
        const templates = probes(1024, 256, 256);
        for (
          const template of templates.filter((r) =>
            !input.caseNames || input.caseNames.includes(r.name)
          )
        ) {
          it(template.name, async () => {
            const core = await CoreEnv.fromState(saved, {
                ...input.options,
                rpc: undefined,
              }),
              env = await Env.create({
                profile: plan.profile,
                networkPassphrase: network,
              });
            try {
              await env.snapshots.restore(baseline);
              await sync(core, env);
              const row = probes(sizes.total, sizes.instance, sizes.data).find(
                (r) => r.name === template.name,
              );
              assert(row);
              const tx = await signed(
                env,
                row.operation,
                row.ro,
                row.rw,
                row.readBytes,
                row.writeBytes,
                source,
                row.indices,
              );
              await record({
                stage: "restoration-input",
                protocol: plan.protocol,
                mode,
                name: row.name,
                totalRestoredBytes: sizes.total,
                readBytes: row.readBytes,
                writeBytes: row.writeBytes,
                indices: row.indices,
                envelopeSha256: hex(hash(tx.toXDR())),
                stateBefore: await storage(core, env, keys),
              });
              if (row.expected === "REJECTED") {
                await reject(core, env, tx, mode + ":" + row.name);
              } else {
                const result = await apply(
                  core,
                  env,
                  source,
                  tx,
                  mode + ":" + row.name,
                  keys,
                  row.expected,
                );
                if (
                  row.name === "automatic-code-read-at" ||
                  row.name === "automatic-code-read-above"
                ) {
                  const meta = xdr.TransactionMeta.fromXDR(
                    result.coreMetaXdr,
                    "base64",
                  );
                  assert(meta.type === "v4");
                  assert(meta.value.sorobanMeta?.returnValue);
                  assertEquals(
                    meta.value.sorobanMeta.returnValue.toXDR(),
                    u32(2).toXDR(),
                  );
                }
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
}
