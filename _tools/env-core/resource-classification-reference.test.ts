/** Actual Core disk-read classifications; setup simulation is not a canonical simulation oracle. */
import { assert, assertEquals } from "@std/assert";
import { createEngineProfile, Env } from "@colibri/test-tooling/env";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import {
  Account,
  Address,
  Asset,
  Contract,
  hash,
  Keypair,
  Operation,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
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
const asset = new Asset("READ", admin.publicKey());
const nativeContract = new Contract(Asset.native().contractId(network));
const issuedContract = new Contract(asset.contractId(network));
const resourceIds = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15]);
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
function classic(key: xdr.LedgerKey) {
  return key.type === "account" || key.type === "trustline";
}
function unique(keys: xdr.LedgerKey[]) {
  return [...new Map(keys.map((key) => [key.toXDR("base64"), key])).values()];
}
interface Prepared {
  fn: xdr.HostFunction;
  auth: xdr.SorobanAuthorizationEntry[];
  ro: xdr.LedgerKey[];
  rw: xdr.LedgerKey[];
}
async function prepare(
  env: Env,
  who: Keypair,
  operation: xdr.Operation,
): Promise<Prepared> {
  assert(operation.body.type === "invokeHostFunction");
  const account = await env.accounts.get(who.publicKey());
  assert(account?.data.type === "account");
  const draft = new TransactionBuilder(
    new Account(who.publicKey(), account.data.value.seqNum.toString()),
    { networkPassphrase: network, fee: "100" },
  ).addOperation(operation).setTimeout(0).build().toEnvelope();
  const before = await env.snapshots.capture();
  const simulated = await env.transactions.simulate(draft);
  assertEquals(
    (await env.snapshots.capture()).bytes,
    before.bytes,
    "fixture footprint discovery is pure",
  );
  return {
    fn: operation.body.value.hostFunction,
    auth: [...simulated.auth],
    ro: [...simulated.transactionData.resources.footprint.readOnly],
    rw: [...simulated.transactionData.resources.footprint.readWrite],
  };
}
async function signed(
  env: Env,
  who: Keypair,
  row: Prepared,
  diskReadBytes = 200000,
) {
  const account = await env.accounts.get(who.publicKey());
  assert(account?.data.type === "account");
  return envelope(
    network,
    account.data.value.seqNum + 1n,
    who,
    row.fn,
    row.ro,
    row.rw,
    row.auth,
    { diskReadBytes },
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
  expected: "SUCCESS" | "FAILED",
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
  assertEquals(actual.status, expected, name);
  assertEquals(result.success, expected === "SUCCESS");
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
interface Case {
  name: string;
  family: "native-account" | "issued-trustline";
  bound:
    | "read-zero"
    | "read-below"
    | "read-at"
    | "read-above"
    | "count-199"
    | "count-200"
    | "count-201";
}
const cases: Case[] = [];
for (const family of ["native-account", "issued-trustline"] as const) {
  for (
    const bound of [
      "read-zero",
      "read-below",
      "read-at",
      "read-above",
      "count-199",
      "count-200",
      "count-201",
    ] as const
  ) cases.push({ name: `${family}-${bound}`, family, bound });
}
function adjusted(row: Prepared, probe: Case, exactBytes: number) {
  const next: Prepared = { ...row, ro: [...row.ro], rw: [...row.rw] };
  if (probe.bound.startsWith("count-")) {
    const target = Number(probe.bound.slice(6));
    let index = 0;
    while ([...next.ro, ...next.rw].filter(classic).length < target) {
      const owner = Keypair.fromRawEd25519Seed(
        hash(`resource-classification/${probe.family}/${index++}`),
      );
      const key = probe.family === "native-account"
        ? accountKey(owner)
        : xdr.LedgerKey.trustline(
          new xdr.LedgerKeyTrustLine({
            accountId: owner.xdrAccountId(),
            asset: asset.toTrustLineXDRObject(),
          }),
        );
      assert(
        ![...next.ro, ...next.rw].some((k) =>
          k.toXDR("base64") === key.toXDR("base64")
        ),
      );
      next.ro.push(key);
    }
    assertEquals([...next.ro, ...next.rw].filter(classic).length, target);
  }
  const disk = probe.bound === "read-zero"
    ? 0
    : probe.bound === "read-below"
    ? exactBytes - 1
    : probe.bound === "read-above"
    ? exactBytes + 1
    : exactBytes;
  return {
    row: next,
    disk,
    expected: probe.bound === "count-201"
      ? "REJECTED"
      : probe.bound === "read-zero" || probe.bound === "read-below"
      ? "FAILED"
      : "SUCCESS",
  } as const;
}
async function setup(env: Env, core?: CoreEnv) {
  const jobs: [
    [string, Keypair, xdr.Operation],
    [string, Keypair, xdr.Operation],
    [string, Keypair, xdr.Operation],
  ] = [
    [
      "setup-native-sac",
      admin,
      Operation.createStellarAssetContract({ asset: Asset.native() }),
    ],
    [
      "setup-issued-sac",
      admin,
      Operation.createStellarAssetContract({ asset }),
    ],
    [
      "setup-trustline",
      source,
      issuedContract.call(
        "trust",
        Address.fromString(source.publicKey()).toScVal(),
      ),
    ],
  ];
  for (const [name, who, operation] of jobs) {
    const row = await prepare(env, who, operation),
      tx = await signed(env, who, row),
      keys = unique([...row.ro, ...row.rw]);
    if (core) await apply(core, env, who, tx, name, keys, "SUCCESS");
    else {
      const result = await env.transactions.apply(tx);
      assert(
        result.phase === "applied" && result.success,
        name + ": offline fixture construction",
      );
    }
  }
}
function base(env: Env, family: Case["family"]) {
  return prepare(
    env,
    source,
    (family === "native-account" ? nativeContract : issuedContract).call(
      "balance",
      Address.fromString(source.publicKey()).toScVal(),
    ),
  );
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
  return xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({
      tx,
      signatures: [
        signature(
          who,
          hash(
            new xdr.TransactionSignaturePayload({
              networkId: hash(network),
              taggedTransaction: xdr
                .TransactionSignaturePayloadTaggedTransaction.envelopeTypeTx(
                  tx,
                ),
            }).toXDR(),
          ),
        ),
      ],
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
    assertEquals(target.length, 12);
    return { protocol, profile, target };
  } finally {
    await env.dispose();
  }
}));
if (Deno.args[1] === "--preflight-only") {
  for (const plan of plans) {
    const env = await Env.create({
      profile: plan.profile,
      networkPassphrase: network,
    });
    try {
      const preflightHeader = xdr.LedgerHeader.fromXDR(
        input.preflightHeaderXdr,
        "base64",
      );
      await env.testing.ledger.set({
        sequence: preflightHeader.ledgerSeq,
        timestamp: preflightHeader.scpValue.closeTime,
      });
      await env.testing.network.configure({
        base_fee: 100n,
        base_reserve: 5000000n,
      });
      for (const account of input.preflightAccounts) {
        await env.accounts.import(xdr.LedgerEntry.fromXDR(account, "base64"));
      }
      await setup(env);
      for (const probe of cases) {
        const row = await base(env, probe.family);
        const keys = unique([...row.ro, ...row.rw]).filter(classic);
        const views = await env.storage.inspect(keys);
        const bytes = views.reduce(
          (sum, view) =>
            sum + (view.state === "live" ? view.entry.toXDR().length : 0),
          0,
        );
        assert(bytes > 0);
        const built = adjusted(row, probe, bytes);
        const tx = await signed(env, source, built.row, built.disk);
        assertEquals(
          xdr.TransactionEnvelope.fromXDR(tx.toXDR()).toXDR(),
          tx.toXDR(),
        );
        assert(tx.toXDR().length < 71680);
        assert(built.row.ro.length + built.row.rw.length <= 400);
      }
    } finally {
      await env.dispose();
    }
  }
  await record({
    status: "PASS_28_CLASSIFICATION_INPUTS_OFFLINE_NO_CORE",
    profiles: [28, 29],
    casesPerProfile: 14,
    setupCallsPerProfile: 3,
    simulationUsedForFixtureConstructionOnly: true,
  });
} else {
  const { describe, it, beforeAll } = recordColibriTests(import.meta.url);
  for (const plan of plans) {
    let saved: Awaited<ReturnType<CoreEnv["captureState"]>>;
    let snapshot: Awaited<ReturnType<Env["snapshots"]["capture"]>>;
    describe(`Canonical resource disk-read classifications P${plan.protocol}`, () => {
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
        const core = fixture.core;
        const env = await Env.create({
          profile: plan.profile,
          networkPassphrase: network,
        });
        try {
          assert((await fixture.upgrade(plan.target)).accepted);
          await sync(core, env);
          for (const who of [source, admin]) {
            const entry =
              (await core.readLedgerEntries([accountKey(who)])).entries[0];
            assert(entry);
            await env.accounts.import(entry);
          }
          await setup(env, core);
          const config = await sync(core, env);
          await record({
            stage: "context",
            protocol: plan.protocol,
            headerXdr: core.latest().headerXdr,
            configuration: config.map((e) => e.toXDR("base64")),
            builtinContracts: [
              nativeContract.contractId(),
              issuedContract.contractId(),
            ],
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
            const row = await base(env, probe.family),
              existing = unique([...row.ro, ...row.rw]).filter(classic),
              entries = await readCoreEntries(core, existing);
            let bytes = 0;
            for (let index = 0; index < entries.length; index++) {
              const entry = entries[index];
              assert(entry);
              const view = (await env.storage.inspect([existing[index]]))[0];
              assert(view.state === "live");
              assertEquals(view.entry.toXDR(), entry.toXDR());
              bytes += entry.toXDR().length;
            }
            assert(bytes > 0);
            const built = adjusted(row, probe, bytes),
              tx = await signed(env, source, built.row, built.disk),
              keys = unique([...built.row.ro, ...built.row.rw]);
            await record({
              stage: "classification-input",
              name: probe.name,
              protocol: plan.protocol,
              classicEntries:
                [...built.row.ro, ...built.row.rw].filter(classic).length,
              actualClassicReadBytes: bytes,
              declaredDiskReadBytes: built.disk,
              footprint: keys.length,
              envelopeSha256: hex(hash(tx.toXDR())),
              expectedPhase: built.expected,
            });
            if (built.expected === "REJECTED") {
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
            } else {await apply(
                core,
                env,
                source,
                tx,
                probe.name,
                keys,
                built.expected,
              );}
          } finally {
            await env.dispose();
            await core.dispose();
          }
        });
      }
    });
  }
}
