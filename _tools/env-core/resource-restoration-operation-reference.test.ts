/** Actual Core/Env restoration writes and live/expired TTL-extension resource rules. */
import { assert, assertEquals } from "@std/assert";
import { createEngineProfile, Env } from "@colibri/test-tooling/env";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import { hash, Keypair, Operation, xdr } from "stellar-sdk";
import { b64, hex } from "colibri-env-internal/engine/codec.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  accountKey,
  configuration,
  createFixture,
  signature,
  source,
} from "colibri-internal/env-engine/scripts/core-freeze-fixture.ts";
type Mode = "expired-resident" | "hot-archive";
interface Input {
  options: CoreEnvOptions;
  artifactRoot: string;
  outputPath: string;
  wasmPath: string;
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
const guest = await Deno.readFile(input.wasmPath);
assert(WebAssembly.validate(guest));
assertEquals(guest.length, 4681);
const code = xdr.LedgerKey.contractCode(
  new xdr.LedgerKeyContractCode({ hash: hash(guest) }),
);
const modes: Mode[] = input.modes ?? ["expired-resident", "hot-archive"];
const cases = [
  {
    name: "write-below",
    kind: "restore" as const,
    delta: -1,
    expected: "FAILED" as const,
  },
  {
    name: "write-at",
    kind: "restore" as const,
    delta: 0,
    expected: "SUCCESS" as const,
  },
  {
    name: "write-above",
    kind: "restore" as const,
    delta: 1,
    expected: "SUCCESS" as const,
  },
  {
    name: "extend-expired-zero-read",
    kind: "extend-expired" as const,
    delta: 0,
    expected: "SUCCESS" as const,
  },
  {
    name: "restore-extend-live-zero-read",
    kind: "extend-live" as const,
    delta: 0,
    expected: "SUCCESS" as const,
  },
];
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
) {
  const tx = new xdr.Transaction({
    sourceAccount: xdr.MuxedAccount.keyTypeEd25519(source.rawPublicKey()),
    fee: 1_000_000_100,
    seqNum: sequence,
    cond: xdr.Preconditions.precondNone(),
    memo: xdr.Memo.memoNone(),
    operations: [operation],
    ext: xdr.TransactionExt.sorobanData(
      new xdr.SorobanTransactionData({
        ext: xdr.SorobanTransactionDataExt.v0(),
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
      signatures: [signature(source, digest)],
    }),
  );
}
async function signed(
  env: Env,
  operation: xdr.Operation,
  instructions: number,
  readBytes: number,
  writeBytes = 132096,
  extending = false,
) {
  const account = await env.accounts.get(source.publicKey());
  assert(account?.data.type === "account");
  return envelope(
    account.data.value.seqNum + 1n,
    operation,
    extending ? [code] : [],
    extending ? [] : [code],
    instructions,
    readBytes,
    writeBytes,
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
      for (const row of cases) {
        const extending = row.kind !== "restore";
        const tx = await signed(
          env,
          extending
            ? Operation.extendFootprintTtl({ extendTo: 100 })
            : Operation.restoreFootprint({}),
          0,
          extending ? 0 : 4784,
          extending ? 0 : 4784 + row.delta,
          extending,
        );
        const before = await env.snapshots.capture();
        assertEquals(
          xdr.TransactionEnvelope.fromXDR(tx.toXDR()).toXDR(),
          tx.toXDR(),
        );
        assert((await env.transactions.validate(tx, "admission")).accepted);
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
    status: "PASS_10_RESTORE_EXTENSION_INPUTS_OFFLINE_NO_CORE",
    profiles: [28, 29],
    casesPerProfile: 5,
  });
} else {
  const { describe, it, beforeAll } = recordColibriTests(import.meta.url);
  for (const plan of plans) {
    for (const mode of modes) {
      let saved: Awaited<ReturnType<CoreEnv["captureState"]>>;
      let baseline: Awaited<ReturnType<Env["snapshots"]["capture"]>>;
      let readBytes: number;
      const statePath =
        `${input.stateRoot}/baseline-p${plan.protocol}-${mode}.json`;
      describe(`Canonical explicit code restoration P${plan.protocol} ${mode}`, () => {
        beforeAll(async () => {
          if (input.reuseBaselines) {
            const meta = JSON.parse(await Deno.readTextFile(statePath));
            assertEquals(meta.protocol, plan.protocol);
            assertEquals(meta.mode, mode);
            saved = JSON.parse(
              new TextDecoder().decode(await unpackedFile(meta.core)),
            );
            baseline = { bytes: await unpackedFile(meta.env) };
            readBytes = meta.readBytes;
            await record({
              stage: "reused-baseline",
              protocol: plan.protocol,
              mode,
              statePath,
              sourceContext: meta.context,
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
          );
          const core = fixture.core,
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
            const account =
              (await core.readLedgerEntries([accountKey(source)])).entries[0];
            assert(account);
            await env.accounts.import(account);
            const tx = await signed(
              env,
              Operation.uploadContractWasm({ wasm: guest }),
              400_000_000,
              0,
            );
            const setup = await apply(core, env, source, tx, "setup-upload", [
              code,
            ], "SUCCESS");
            const initial = (await core.inspectStorage([code])).entries[0];
            assert(
              initial.state === "live" &&
                typeof initial.liveUntilLedger === "number",
            );
            readBytes = initial.entry.toXDR().length;
            assertEquals(readBytes, 4784);
            const ttl = initial.liveUntilLedger;
            assert(
              ttl - core.latest().sequence <= 16,
              "short TTL fixture required",
            );
            let observed = false;
            for (let count = 0; count < 128; count++) {
              const h = await core.close(BigInt(core.latest().closeTime) + 1n);
              await env.testing.ledger.set({
                sequence: h.sequence,
                timestamp: BigInt(h.closeTime),
              });
              const state = (await core.inspectStorage([code])).entries[0];
              await record({
                stage: "availability",
                protocol: plan.protocol,
                mode,
                ledger: h.sequence,
                state: state.state,
                initialLiveUntilLedger: ttl,
              });
              if (mode === "expired-resident" && state.state === "expired") {
                observed = true;
                break;
              }
              if (mode === "hot-archive" && state.state === "archived") {
                await env.testing.storage.sweepExpired({
                  keys: [code],
                  maxEntries: 1,
                });
                observed = true;
                break;
              }
            }
            assert(
              observed,
              "required real Core availability state not established within128closes",
            );
            await sync(core, env);
            const before = await storage(core, env, [code]);
            const context = {
              protocol: plan.protocol,
              mode,
              headerXdr: core.latest().headerXdr,
              configuration: (await configuration(core)).map((e) =>
                e.toXDR("base64")
              ),
              setup,
              storageBefore: before,
              initialTtlEntry: initial.ttlEntry?.toXDR("base64"),
              initialLiveUntilLedger: ttl,
              readBytes,
              fixtureControls:
                "persistentTTL10/temporaryTTL16; hot scan starts1, resident retains pinned scan level; per-transaction ceilings unchanged",
              modelArchival:
                "explicit selected sweep only after actual Core archival observed; no network cadence equivalence",
            };
            await record({ stage: "context", ...context });
            saved = await core.captureState();
            baseline = await env.snapshots.capture();
            const root =
              `${input.stateRoot}/baseline-p${plan.protocol}-${mode}`;
            const coreFile = await packedFile(
              root + "-core.json.gz",
              new TextEncoder().encode(JSON.stringify(saved)),
              2 * 1024 ** 2,
            );
            const envFile = await packedFile(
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
                readBytes,
                context,
              }) + "\n",
            );
          } finally {
            await env.dispose();
            await core.dispose();
          }
        });
        for (
          const row of cases.filter((c) =>
            !input.caseNames || input.caseNames.includes(c.name)
          )
        ) {
          it(row.name, async () => {
            const core = await CoreEnv.fromState(saved, {
              ...input.options,
              rpc: undefined,
            });
            const env = await Env.create({
              profile: plan.profile,
              networkPassphrase: network,
            });
            try {
              await env.snapshots.restore(baseline);
              await sync(core, env);
              const extending = row.kind !== "restore";
              if (row.kind === "extend-live") {
                const prep = await signed(
                  env,
                  Operation.restoreFootprint({}),
                  0,
                  readBytes,
                );
                await apply(
                  core,
                  env,
                  source,
                  prep,
                  mode + ":prepare-live-for-extension",
                  [code],
                  "SUCCESS",
                );
                const state = (await core.inspectStorage([code])).entries[0];
                assert(state.state === "live");
                assert(state.liveUntilLedger! < core.latest().sequence + 100);
              }
              const tx = await signed(
                env,
                extending
                  ? Operation.extendFootprintTtl({ extendTo: 100 })
                  : Operation.restoreFootprint({}),
                0,
                extending ? 0 : readBytes,
                extending ? 0 : readBytes + row.delta,
                extending,
              );
              await record({
                stage: "operation-input",
                protocol: plan.protocol,
                mode,
                name: row.name,
                readBytes: extending ? 0 : readBytes,
                writeBytes: extending ? 0 : readBytes + row.delta,
                actualEntryBytes: readBytes,
                envelopeSha256: hex(hash(tx.toXDR())),
                stateBefore: await storage(core, env, [code]),
              });
              await apply(
                core,
                env,
                source,
                tx,
                mode + ":" + row.name,
                [code],
                row.expected,
              );
              const state = (await core.inspectStorage([code])).entries[0];
              if (row.kind === "extend-live") {
                assert(state.state === "live");
                assertEquals(
                  state.liveUntilLedger,
                  core.latest().sequence + 100,
                );
              } else if (row.kind === "extend-expired") {
                assertEquals(
                  state.state,
                  mode === "hot-archive" ? "archived" : "expired",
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
}
