/** Actual Core restores from verified expiry states under full pinned target settings. */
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
  payer,
  signature,
  source,
  upgradeWriterSha256,
} from "colibri-internal/env-engine/scripts/core-freeze-fixture.ts";
type Mode = "expired-resident" | "hot-archive";
type Kind = "code" | "data";
interface Packed {
  path: string;
  sha256: string;
  rawSha256: string;
}
interface BaseMeta {
  protocol: number;
  mode: Mode;
  core: Packed;
  env: Packed;
  readBytes?: number;
  sizes?: { total: number; instance: number; data: number };
  context: {
    setup: { storageKeys: string[] } | { storageKeys: string[] }[];
    storageKeys?: string[];
    restoredKeys?: string[];
  };
}
interface Input {
  options: CoreEnvOptions;
  artifactRoot: string;
  outputPath: string;
  stateRoots: Record<Kind, string>;
  stateRoot: string;
  caseNames?: string[];
  reuseBaselines?: boolean;
}
const input = JSON.parse(await Deno.readTextFile(Deno.args[0])) as Input;
assertEquals(
  input.options.manifest.sha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
const network = "Colibri CAP77 actual Core; isolated synthetic ledger only",
  resourceIds = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 15]);
const id = (e: xdr.ConfigSettingEntry) => e.toXdrObject().configSettingID;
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

function shape(kind: Kind, meta: BaseMeta) {
  if (kind === "code") {
    assert(!Array.isArray(meta.context.setup) && meta.readBytes);
    return {
      rw: meta.context.setup.storageKeys.map((k) =>
        xdr.LedgerKey.fromXDR(k, "base64")
      ),
      all: meta.context.setup.storageKeys,
      bytes: meta.readBytes,
    };
  }
  assert(meta.context.restoredKeys && meta.context.storageKeys && meta.sizes);
  return {
    rw: meta.context.restoredKeys.map((k) =>
      xdr.LedgerKey.fromXDR(k, "base64")
    ),
    all: meta.context.storageKeys,
    bytes: meta.sizes.total,
  };
}
function probes(kind: Kind, meta: BaseMeta, extendTo: number) {
  const q = shape(kind, meta);
  const rows: {
    name: string;
    operation: xdr.Operation;
    ro: xdr.LedgerKey[];
    rw: xdr.LedgerKey[];
    readBytes: number;
    writeBytes: number;
    indices?: number[];
    prepare?: boolean;
    expected: "SUCCESS" | "FAILED";
  }[] = [
    {
      name: "restore-at",
      operation: Operation.restoreFootprint({}),
      ro: [],
      rw: q.rw,
      readBytes: q.bytes,
      writeBytes: q.bytes,
      expected: "SUCCESS",
    },
    {
      name: "restore-read-below",
      operation: Operation.restoreFootprint({}),
      ro: [],
      rw: q.rw,
      readBytes: q.bytes - 1,
      writeBytes: q.bytes,
      expected: "FAILED",
    },
    {
      name: "restore-write-below",
      operation: Operation.restoreFootprint({}),
      ro: [],
      rw: q.rw,
      readBytes: q.bytes,
      writeBytes: q.bytes - 1,
      expected: "FAILED",
    },
    {
      name: "extend-after-restore",
      operation: Operation.extendFootprintTtl({ extendTo }),
      ro: q.rw,
      rw: [],
      readBytes: 0,
      writeBytes: 0,
      prepare: true,
      expected: "SUCCESS",
    },
  ];
  if (kind === "data") {
    const instance = q.rw.find((k) =>
      k.type === "contractData" &&
      k.value.key.type === "scvLedgerKeyContractInstance"
    );
    assert(instance?.type === "contractData");
    const fn = Operation.invokeHostFunction({
      func: xdr.HostFunction.hostFunctionTypeInvokeContract(
        new xdr.InvokeContractArgs({
          contractAddress: instance.value.contract,
          functionName: "read_many",
          args: [
            xdr.ScVal.scvVec([
              xdr.ScVal.scvSymbol("a"),
              xdr.ScVal.scvSymbol("b"),
            ]),
            nativeToScVal(0, { type: "u32" }),
          ],
        }),
      ),
      auth: [],
    });
    for (const delta of [0, -1]) {
      rows.push({
        name: delta === 0 ? "automatic-at" : "automatic-read-below",
        operation: fn,
        ro: [xdr.LedgerKey.fromXDR(q.all[0], "base64")],
        rw: q.rw,
        readBytes: q.bytes + delta,
        writeBytes: 132096,
        indices: q.rw.map((_, n) => n),
        expected: delta < 0 ? "FAILED" : "SUCCESS",
      });
    }
  }
  return rows;
}
const upgraded = new WeakSet<CoreEnv>();
async function fullTarget(
  core: CoreEnv,
  env: Env,
  target: readonly xdr.ConfigSettingEntry[],
  kind: Kind,
  meta: BaseMeta,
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
  const q = shape(kind, meta),
    keys = q.all.map((k) => xdr.LedgerKey.fromXDR(k, "base64")),
    beforeStorage = await storage(core, env, keys);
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
    kind,
    protocol: meta.protocol,
    mode: meta.mode,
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
  let count = 0;
  for (const plan of plans) {
    for (const kind of ["code", "data"] as const) {
      for (const mode of ["expired-resident", "hot-archive"] as const) {
        const meta = JSON.parse(
            await Deno.readTextFile(
              `${
                input.stateRoots[kind]
              }/baseline-p${plan.protocol}-${mode}.json`,
            ),
          ) as BaseMeta,
          env = await Env.create({
            profile: plan.profile,
            networkPassphrase: network,
          });
        try {
          await env.snapshots.restore({ bytes: await unpackedFile(meta.env) });
          const archival = plan.target.find((s) =>
            s.type === "configSettingStateArchival"
          );
          assert(archival?.type === "configSettingStateArchival");
          const extendTo = archival.value.toXdrObject().minPersistentTtl + 100;
          for (const row of probes(kind, meta, extendTo)) {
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
              snapshot = await env.snapshots.capture();
            assert((await env.transactions.validate(tx, "admission")).accepted);
            assertEquals((await env.snapshots.capture()).bytes, snapshot.bytes);
            await record({
              stage: "offline-input",
              kind,
              protocol: plan.protocol,
              mode,
              name: row.name,
              envelopeSha256: hex(hash(tx.toXDR())),
            });
            count++;
          }
        } finally {
          await env.dispose();
        }
      }
    }
  }
  assertEquals(count, 40);
  await record({
    status: "PASS_40_FULL_TARGET_RESTORATION_INPUTS_OFFLINE",
    count,
  });
} else {
  const { describe, it, beforeAll } = recordColibriTests(import.meta.url);
  for (const plan of plans) {
    for (const kind of ["code", "data"] as const) {
      for (const mode of ["expired-resident", "hot-archive"] as const) {
        const original = JSON.parse(
            await Deno.readTextFile(
              `${
                input.stateRoots[kind]
              }/baseline-p${plan.protocol}-${mode}.json`,
            ),
          ) as BaseMeta,
          archival = plan.target.find((s) =>
            s.type === "configSettingStateArchival"
          );
        assert(archival?.type === "configSettingStateArchival");
        const fullTtl = archival.value.toXdrObject().minPersistentTtl;
        assert(fullTtl > 10);
        const extendTo = fullTtl + 100;
        assert(extendTo < archival.value.toXdrObject().maxEntryTtl);
        let saved: Awaited<ReturnType<CoreEnv["captureState"]>>,
          baseline: Awaited<ReturnType<Env["snapshots"]["capture"]>>;
        const statePath =
          `${input.stateRoot}/baseline-p${plan.protocol}-${kind}-${mode}.json`;
        describe(`Full target restoration P${plan.protocol} ${kind} ${mode}`, () => {
          beforeAll(async () => {
            if (input.reuseBaselines) {
              const meta = JSON.parse(await Deno.readTextFile(statePath));
              saved = JSON.parse(
                new TextDecoder().decode(await unpackedFile(meta.core)),
              );
              baseline = { bytes: await unpackedFile(meta.env) };
              await record({
                stage: "reused-baseline",
                kind,
                protocol: plan.protocol,
                mode,
                sourceContext: meta.context,
              });
              return;
            }
            const core = await CoreEnv.fromState(
                JSON.parse(
                  new TextDecoder().decode(await unpackedFile(original.core)),
                ),
                { ...input.options, rpc: undefined },
              ),
              env = await Env.create({
                profile: plan.profile,
                networkPassphrase: network,
              });
            try {
              await env.snapshots.restore({
                bytes: await unpackedFile(original.env),
              });
              await fullTarget(core, env, plan.target, kind, original);
              const q = shape(kind, original);
              const context = {
                kind,
                protocol: plan.protocol,
                mode,
                originalContext: original.context,
                headerXdr: core.latest().headerXdr,
                configuration: (await configuration(core)).map((e) =>
                  e.toXDR("base64")
                ),
                storageKeys: q.all,
                storageBefore: await storage(
                  core,
                  env,
                  q.all.map((k) => xdr.LedgerKey.fromXDR(k, "base64")),
                ),
                fullPersistentTtl: fullTtl,
                extendTo,
                targetSettings: plan.target.map((e) => e.toXDR("base64")),
                fixturePolicy:
                  "expiry created earlier with explicit short TTL, application under exact full pinned target settings; no archival cadence equivalence",
              };
              await record({ stage: "context", ...context });
              saved = await core.captureState();
              baseline = await env.snapshots.capture();
              const root =
                  `${input.stateRoot}/baseline-p${plan.protocol}-${kind}-${mode}`,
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
                JSON.stringify({ core: coreFile, env: envFile, context }) +
                  "\n",
              );
            } finally {
              await env.dispose();
              await core.dispose();
            }
          });
          for (
            const row of probes(kind, original, extendTo).filter((r) =>
              !input.caseNames || input.caseNames.includes(r.name)
            )
          ) {
            it(row.name, async () => {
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
                const q = shape(kind, original),
                  keys = q.all.map((k) => xdr.LedgerKey.fromXDR(k, "base64"));
                if (row.prepare) {
                  const prep = await signed(
                    env,
                    Operation.restoreFootprint({}),
                    [],
                    q.rw,
                    q.bytes,
                    q.bytes,
                  );
                  await apply(
                    core,
                    env,
                    source,
                    prep,
                    kind + ":" + mode + ":prepare-live",
                    keys,
                    "SUCCESS",
                  );
                }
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
                  stage: "target-input",
                  kind,
                  protocol: plan.protocol,
                  mode,
                  name: row.name,
                  envelopeXdr: tx.toXDR("base64"),
                  envelopeSha256: hex(hash(tx.toXDR())),
                  fullPersistentTtl: fullTtl,
                });
                await apply(
                  core,
                  env,
                  source,
                  tx,
                  kind + ":" + mode + ":" + row.name,
                  keys,
                  row.expected,
                );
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
}
