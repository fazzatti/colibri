/** Pinned Mainnet resource inputs installed by actual local Core governance. */
import { assert, assertEquals } from "@std/assert";
import {
  Address,
  hash,
  Keypair,
  Operation,
  rpc,
  Transaction,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { RpcModel } from "@colibri/test-tooling/env/rpc";
import { resourceAdmissionGapCases } from "colibri-tools/env-core/resource-admission-gap-cases.ts";
import { createEngineProfile, Env } from "@colibri/test-tooling/env";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import { b64, hex } from "colibri-env-internal/engine/codec.ts";
import { command } from "colibri-env-internal/core/runtime.ts";
import {
  accountKey,
  configuration,
  createFixture,
  signature,
  source,
} from "colibri-internal/env-engine/scripts/core-freeze-fixture.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import baseline from "colibri-internal/env-engine/fixtures/complete-local-settings.json" with {
  type: "json",
};

interface Input {
  options: CoreEnvOptions;
  artifactRoot: string;
  outputPath: string;
  caseNames?: string[];
  integerCapacityControl?: boolean;
  originalInputHashes?: Record<string, string>;
}
const path = Deno.args[0];
assert(path, "Explicit local Core/private-engine configuration is required");
const input = JSON.parse(await Deno.readTextFile(path)) as Input;
assert(input.options.binary && input.options.parentDirectory);
assertEquals(
  input.options.manifest.sha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
const guest = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
const resourceIds = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 15]);
const id = (entry: xdr.ConfigSettingEntry) =>
  entry.toXdrObject().configSettingID;
const dimensions = [
  "instructions",
  "read-bytes",
  "write-bytes",
  "footprint-count",
  "disk-read-count",
  "write-count",
  "wasm-size",
  "key-size",
  "envelope-size",
] as const;
type Dimension = typeof dimensions[number];
interface Boundary {
  name: string;
  dimension: Dimension;
  delta?: -1 | 0 | 1;
  value?: number;
}
const boundaries: Boundary[] = dimensions.flatMap((dimension) =>
  ([-1, 0, 1] as const).map((delta) => ({
    name: `${dimension}-${delta}`,
    dimension,
    delta,
  }))
);
for (
  const dimension of ["instructions", "read-bytes", "write-bytes"] as const
) {
  for (const value of [0, 1, 0xffff_ffff]) {
    boundaries.push({ name: `${dimension}-uint32-${value}`, dimension, value });
  }
}
assertEquals(boundaries.length, 36);
const applications = [
  "upload-success",
  "upload-cpu-zero",
  "upload-cpu-one",
  "upload-readonly-footprint",
  "upload-missing-footprint",
  "upload-write-zero",
] as const;

function codeKey(n: number) {
  const bytes = new Uint8Array(32);
  new DataView(bytes.buffer).setUint32(0, n);
  return xdr.LedgerKey.contractCode(
    new xdr.LedgerKeyContractCode({ hash: bytes }),
  );
}
function dataKey(length: number) {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.contract(new Uint8Array(32).fill(92)).toScAddress(),
      key: xdr.ScVal.scvBytes(new Uint8Array(length)),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}
function uleb(value: number) {
  const bytes: number[] = [];
  do {
    const byte = value & 127;
    value >>>= 7;
    bytes.push(byte | (value ? 128 : 0));
  } while (value);
  return Uint8Array.from(bytes);
}
function paddedGuest(target: number) {
  // An empty-name custom section is valid Wasm and permits exact raw byte
  // boundaries independently of the enclosing XDR's four-byte padding.
  const difference = target - guest.length;
  for (let payload = difference - 5; payload <= difference; payload++) {
    if (payload < 1 || 1 + uleb(payload).length + payload !== difference) {
      continue;
    }
    const bytes = new Uint8Array(target);
    bytes.set(guest);
    bytes.set(uleb(payload), guest.length + 1);
    assert(WebAssembly.validate(bytes));
    return bytes;
  }
  throw new Error("Unrepresentable padded guest size " + target);
}
function limits(settings: readonly xdr.ConfigSettingEntry[]) {
  const values: Record<string, number> = {};
  for (const setting of settings) {
    switch (setting.type) {
      case "configSettingContractComputeV0":
        values.instructions = Number(setting.value.txMaxInstructions);
        break;
      case "configSettingContractLedgerCostV0":
        values["read-bytes"] = setting.value.txMaxDiskReadBytes;
        values["write-bytes"] = setting.value.txMaxWriteBytes;
        values["disk-read-count"] = setting.value.txMaxDiskReadEntries;
        values["write-count"] = setting.value.txMaxWriteLedgerEntries;
        break;
      case "configSettingContractLedgerCostExtV0":
        values["footprint-count"] = setting.value.txMaxFootprintEntries;
        break;
      case "configSettingContractMaxSizeBytes":
        values["wasm-size"] = setting.value;
        break;
      case "configSettingContractDataKeySizeBytes":
        values["key-size"] = setting.value;
        break;
      case "configSettingContractBandwidthV0":
        values["envelope-size"] = setting.value.txMaxSizeBytes;
        break;
    }
  }
  for (const dimension of dimensions) assert(values[dimension] > 0);
  return values;
}
function transaction(
  network: string,
  sequence: bigint,
  hostFunction: xdr.HostFunction,
  resources: xdr.SorobanResources,
) {
  const tx = new xdr.Transaction({
    sourceAccount: xdr.MuxedAccount.keyTypeEd25519(source.rawPublicKey()),
    fee: 1_000_000_100,
    seqNum: sequence,
    cond: xdr.Preconditions.precondNone(),
    memo: xdr.Memo.memoNone(),
    operations: [
      new xdr.Operation({
        sourceAccount: null,
        body: xdr.OperationBody.invokeHostFunction(
          new xdr.InvokeHostFunctionOp({ hostFunction, auth: [] }),
        ),
      }),
    ],
    ext: xdr.TransactionExt.sorobanData(
      new xdr.SorobanTransactionData({
        ext: xdr.SorobanTransactionDataExt.v0(),
        resources,
        resourceFee: 1_000_000_000n,
      }),
    ),
  });
  const payload = new xdr.TransactionSignaturePayload({
    networkId: hash(network),
    taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction
      .envelopeTypeTx(tx),
  });
  return xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({
      tx,
      signatures: [signature(source, hash(payload.toXDR()))],
    }),
  );
}
function boundaryInput(
  row: Boundary,
  settings: readonly xdr.ConfigSettingEntry[],
  network: string,
  sequence: bigint,
) {
  const max = limits(settings);
  const target = row.value ?? max[row.dimension] + row.delta!;
  let instructions = 100,
    diskReadBytes = 0,
    writeBytes = 0,
    padding = 0;
  const ro: xdr.LedgerKey[] = [], rw: xdr.LedgerKey[] = [];
  let wasm = guest;
  switch (row.dimension) {
    case "instructions":
      instructions = target;
      break;
    case "read-bytes":
      diskReadBytes = target;
      break;
    case "write-bytes":
      writeBytes = target;
      break;
    case "footprint-count":
      // Live Soroban RO entries do not count as Classic disk reads. Isolate
      // the combined maximum without exceeding either write/disk-read maximum.
      for (let n = 0; n < Math.min(target, max["write-count"]); n++) {
        rw.push(codeKey(n));
      }
      for (let n = rw.length; n < target; n++) ro.push(codeKey(n));
      break;
    case "disk-read-count":
      for (let n = 0; n < target; n++) {
        const bytes = new Uint8Array(32);
        new DataView(bytes.buffer).setUint32(0, n);
        ro.push(xdr.LedgerKey.account(
          new xdr.LedgerKeyAccount({
            accountId: xdr.PublicKey.publicKeyTypeEd25519(bytes),
          }),
        ));
      }
      break;
    case "write-count":
      for (let n = 0; n < target; n++) rw.push(codeKey(n));
      break;
    case "wasm-size":
      wasm = paddedGuest(target);
      break;
    case "key-size": {
      const reachable = Math.floor(max[row.dimension] / 4) * 4 + row.delta! * 4;
      ro.push(dataKey(reachable - dataKey(0).toXDR().length));
      assertEquals(ro[0].toXDR().length, reachable);
      break;
    }
  }
  function envelope() {
    const host = row.dimension === "envelope-size"
      ? xdr.HostFunction.hostFunctionTypeInvokeContract(
        new xdr.InvokeContractArgs({
          contractAddress: Address.contract(new Uint8Array(32).fill(93))
            .toScAddress(),
          functionName: "noop",
          args: [xdr.ScVal.scvBytes(new Uint8Array(padding))],
        }),
      )
      : xdr.HostFunction.hostFunctionTypeUploadContractWasm(wasm);
    return transaction(
      network,
      sequence,
      host,
      new xdr.SorobanResources({
        footprint: new xdr.LedgerFootprint({ readOnly: ro, readWrite: rw }),
        instructions,
        diskReadBytes,
        writeBytes,
      }),
    );
  }
  if (row.dimension === "envelope-size") {
    const reachable = Math.floor(max[row.dimension] / 4) * 4 + row.delta! * 4;
    padding = reachable - envelope().toXDR().length;
    assert(padding >= 0 && padding % 4 === 0);
    assertEquals(envelope().toXDR().length, reachable);
  }
  const expected = row.value === undefined
    ? row.delta! <= 0
    : target <= max[row.dimension];
  const built = envelope();
  return {
    envelope: built,
    expected,
    limit: max[row.dimension],
    requested: target,
    actualValue: row.dimension === "key-size"
      ? ro[0].toXDR().length
      : row.dimension === "envelope-size"
      ? built.toXDR().length
      : target,
    countingUnit: ["key-size", "envelope-size"].includes(row.dimension)
      ? "native-XDR-bytes-four-byte-alignment"
      : row.dimension === "wasm-size"
      ? "raw-Wasm-bytes"
      : row.dimension,
  };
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
async function profile(protocol: number) {
  const version = protocol === 28 ? "28-0-2" : "29-0-1";
  const stem = `${input.artifactRoot}/artifacts-p${protocol}/host-${version}`;
  return createEngineProfile(
    JSON.parse(await Deno.readTextFile(stem + ".json")),
    async () => b64(await Deno.readFile(stem + ".wasm.gz")),
  );
}
const planned = await Promise.all([28, 29].map(async (protocol) => {
  const selected = await profile(protocol);
  const env = await Env.create({ profile: selected });
  try {
    const current = await env.testing.network.getConfiguration();
    assertEquals(current.configSettingEntries.length, 19);
    assert(
      current.provenance.label.includes("mainnet-65073731-clean-window-v1"),
    );
    const settings = current.configSettingEntries;
    const resources = settings.filter((s) => resourceIds.has(id(s)));
    assertEquals(resources.length, 13);
    const upgrades = resources.filter((s) => id(s) !== 12);
    const set = new xdr.ConfigUpgradeSet({ updatedEntry: upgrades });
    assert(set.toXDR().length + 1024 <= 8192);
    const original = baseline.profiles.find((p) => p.protocol === protocol);
    assert(original);
    const prepared = bootstrap(
      original.records.map((r) =>
        xdr.ConfigSettingEntry.fromXDR(r.settingHex, "hex")
      ),
    );
    assert(
      new xdr.ConfigUpgradeSet({ updatedEntry: prepared }).toXDR().length +
          1024 <= 3200,
    );
    for (const row of boundaries) {
      const built = boundaryInput(
        row,
        settings,
        "offline input shape preflight",
        1n,
      );
      assertEquals(
        xdr.TransactionEnvelope.fromXDR(built.envelope.toXDR()).toXDR(),
        built.envelope.toXDR(),
      );
    }
    assert(protocol === 28 || protocol === 29);
    const gapCases = resourceAdmissionGapCases({
      protocol,
      original: transaction(
        "offline input shape preflight",
        1n,
        xdr.HostFunction.hostFunctionTypeUploadContractWasm(guest),
        new xdr.SorobanResources({
          footprint: new xdr.LedgerFootprint({
            readOnly: [],
            readWrite: [xdr.LedgerKey.contractCode(
              new xdr.LedgerKeyContractCode({ hash: hash(guest) }),
            )],
          }),
          instructions: limits(settings).instructions,
          diskReadBytes: 0,
          writeBytes: 32_000,
        }),
      ),
      networkPassphrase: "offline input shape preflight",
      source,
      issuer: Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(141)),
      configuration: settings,
      sequence: 1n,
    });
    return {
      protocol: protocol as 28 | 29,
      selected,
      settings,
      resources,
      upgrades,
      gapCases,
    };
  } finally {
    await env.dispose();
  }
}));

async function record(value: unknown) {
  await Deno.writeTextFile(input.outputPath, JSON.stringify(value) + "\n", {
    append: true,
  });
}
function oracleUpgrades(
  entries: readonly xdr.ConfigSettingEntry[],
  control: boolean,
) {
  if (!control) return entries;
  // Reach TransactionFrame's UInt32 boundary checks without confusing an empty
  // queue's aggregate admission capacity with the individual transaction limit.
  // This separate oracle control never changes a tx maximum, fee or cost table.
  return entries.map((entry) => {
    if (entry.type === "configSettingContractComputeV0") {
      return xdr.ConfigSettingEntry.configSettingContractComputeV0(
        xdr.ConfigSettingContractComputeV0.fromXdrObject({
          ...entry.value.toXdrObject(),
          ledgerMaxInstructions: 0xffff_ffffn,
        }),
      );
    }
    if (entry.type === "configSettingContractLedgerCostV0") {
      return xdr.ConfigSettingEntry.configSettingContractLedgerCostV0(
        xdr.ConfigSettingContractLedgerCostV0.fromXdrObject({
          ...entry.value.toXdrObject(),
          ledgerMaxDiskReadBytes: 0xffff_ffff,
          ledgerMaxWriteBytes: 0xffff_ffff,
        }),
      );
    }
    return entry;
  });
}
function originalInput(
  protocol: number,
  name: string,
  envelope: xdr.TransactionEnvelope,
) {
  const expected = input.originalInputHashes?.[`${protocol}:${name}`];
  if (expected) {
    assertEquals(
      hex(hash(envelope.toXDR())),
      expected,
      "original failed signed input retained",
    );
  }
}
async function submitReference(
  core: CoreEnv,
  envelope: xdr.TransactionEnvelope,
) {
  const blob = envelope.toXDR("base64");
  if (blob.length <= 32768) return await core.submit(blob);
  // Core's stock CLI sends the same local /tx command without passing a large
  // URI through Deno.fetch. It adds no force flag or alternate validation rule.
  // Numeric admission cases never close this world, so no facade pending cache
  // or transcript is used as application/history proof for this carrier.
  assert(blob.length < 200_000, "bounded target-size oracle request");
  const result = await command(
    `${core.directory}/stellar-core`,
    ["http-command", "--conf", `${core.directory}/core.cfg`, `tx?blob=${blob}`],
    core.directory,
    input.options.requestTimeoutMs ?? 5000,
  );
  const rows = result.stdout.split(/\r?\n/).filter((line) =>
    line.startsWith("{")
  )
    .map((line) => JSON.parse(line) as { status?: string; error?: string });
  const responses = rows.filter((row) => typeof row.status === "string");
  assertEquals(responses.length, 1, "one actual native Core JSON response");
  return responses[0];
}
if (Deno.args[1] === "--preflight-only") {
  console.log(JSON.stringify({
    status: "PASS_PREFLIGHT_NO_CORE_PROCESSES",
    protocols: [28, 29],
    plannedAdmissions: (boundaries.length + 14) * 2,
    plannedApplications: applications.length * 2,
    mainnetSourceLedger: 65073731,
    keyAndEnvelopeBoundariesUseFourByteXdrAlignment: true,
  }));
} else {
  const { describe, it, beforeAll } = recordColibriTests(import.meta.url);
  // Complete invocation runs both setups. Recovery may select only retained
  // failing cases; no individual transaction maximum or cost is changed.
  const executionPlans = planned.flatMap((plan) =>
    (input.integerCapacityControl === undefined
      ? [false, true]
      : [input.integerCapacityControl])
      .map((control) => ({ ...plan, control }))
  );
  for (const plan of executionPlans) {
    describe(`Actual Core P${plan.protocol} pinned Mainnet resources${plan.control ? " integer-capacity control" : ""}`, () => {
      let saved: Awaited<ReturnType<CoreEnv["captureState"]>>;
      let capturedSettings: xdr.LedgerEntry[];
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
        try {
          const desired = oracleUpgrades(plan.upgrades, plan.control);
          const upgraded = await fixture.upgrade(desired);
          await record({
            stage: "governance-attempt",
            protocol: plan.protocol,
            accepted: upgraded.accepted,
            error: upgraded.adminError,
            integerCapacityControl: plan.control,
            reference: upgraded.reference.toXDR("base64"),
          });
          assert(
            upgraded.accepted,
            "actual Core must accept the exact target resource settings",
          );
          const actual = await configuration(fixture.core);
          await record({
            stage: "governance-configuration",
            protocol: plan.protocol,
            configuration: actual.map((e) => e.toXDR("base64")),
            pristineDefault: plan.resources.map((e) => e.toXDR("base64")),
          });
          for (
            const expected of [
              ...desired,
              plan.resources.find((e) => id(e) === 12)!,
            ]
          ) {
            const entry = actual.find((e) =>
              e.data.type === "configSetting" &&
              id(e.data.value) === id(expected)
            );
            assert(entry?.data.type === "configSetting");
            // Core recomputes this state-derived pricing window when upgrading
            // an already populated world. Fresh Env deliberately has an empty
            // pristine window. Do not change that default to fit this setup.
            if (id(expected) === 12) continue;
            assertEquals(
              entry.data.value.toXDR(),
              expected.toXDR(),
              "same resource inputs and cost tables",
            );
          }
          assertEquals(
            limits(actual.map((entry) => {
              assert(entry.data.type === "configSetting");
              return entry.data.value;
            })),
            limits(plan.settings),
            "aggregate-only fixture preparation must retain every transaction ceiling",
          );
          capturedSettings = actual;
          saved = await fixture.core.captureState();
          await record({
            stage: "real-governance",
            protocol: plan.protocol,
            headerXdr: fixture.core.latest().headerXdr,
            configuration: actual.map((e) => e.toXDR("base64")),
            reference: upgraded.reference.toXDR("base64"),
          });
        } finally {
          await fixture.core.dispose();
        }
      });
      async function worlds(alignApplicationState = false) {
        const core = await CoreEnv.fromState(saved, {
          ...input.options,
          rpc: undefined,
        });
        let env: Env | undefined;
        try {
          env = await Env.create({
            profile: plan.selected,
            networkPassphrase: core.networkPassphrase,
          });
          const header = xdr.LedgerHeader.fromXDR(
            core.latest().headerXdr,
            "base64",
          );
          await env.testing.ledger.set({
            sequence: header.ledgerSeq,
            timestamp: header.scpValue.closeTime,
          });
          await env.testing.network.configure({
            base_fee: BigInt(header.baseFee),
            base_reserve: BigInt(header.baseReserve),
          });
          if (alignApplicationState) {
            // Execution/fee parity needs the exact captured dynamic window as
            // well as the twelve matching Mainnet settings/cost tables. This
            // explicit fixture is not claimed as default creation/app parity.
            await env.testing.network.loadConfiguration({
              configSettingEntries: capturedSettings.map((entry) => {
                assert(entry.data.type === "configSetting");
                return entry.data.value;
              }),
              ledgerEntries: capturedSettings,
              provenance: {
                label: "Actual Core Mainnet resources and current-state window",
                ledger: header.ledgerSeq,
              },
            });
          }
          const account =
            (await core.readLedgerEntries([accountKey(source)])).entries[0];
          assert(account?.data.type === "account");
          await env.accounts.import(account);
          assertEquals(env.inspect().config.envelope_auth, "enforce");
          assertEquals(env.inspect().config.contract_auth, "enforce");
          return { core, env, account };
        } catch (error) {
          await env?.dispose();
          await core.dispose();
          throw error;
        }
      }
      for (
        const row of boundaries.filter((row) =>
          (row.value === 0xffff_ffff) === plan.control &&
          (!input.caseNames || input.caseNames.includes(row.name))
        )
      ) {
        it(row.name, async () => {
          const { core, env, account } = await worlds();
          try {
            assert(account.data.type === "account");
            const built = boundaryInput(
              row,
              plan.settings,
              core.networkPassphrase,
              account.data.value.seqNum + 1n,
            );
            const original = built.envelope.toXDR();
            originalInput(plan.protocol, row.name, built.envelope);
            const before = await env.snapshots.capture();
            const header = core.latest();
            const validation = await env.transactions.validate(
              built.envelope,
              "admission",
            );
            const submitted = await submitReference(core, built.envelope);
            await record({
              stage: "admission",
              protocol: plan.protocol,
              name: row.name,
              envelopeXdr: built.envelope.toXDR("base64"),
              headerXdr: header.headerXdr,
              sourceBefore: account.toXDR("base64"),
              limit: built.limit,
              requested: built.requested,
              actualValue: built.actualValue,
              countingUnit: built.countingUnit,
              transport: original.length > 24576
                ? "stock-Core-http-command"
                : "CoreEnv-submit",
              integerCapacityControl: plan.control,
              configurationMode:
                "bundled-default-ceilings; Core pricing window is state-derived",
              status: submitted.status,
              errorXdr: submitted.error ?? null,
            });
            assertEquals(
              submitted.status,
              built.expected ? "PENDING" : "ERROR",
            );
            assertEquals(validation.accepted, built.expected);
            if (!built.expected) {
              assert(!validation.accepted && submitted.error);
              const actual = xdr.TransactionResult.fromXDR(
                submitted.error,
                "base64",
              );
              assertEquals(validation.admissionFeeQuote, actual.feeCharged);
              assertEquals(
                validation.transactionResult.result.toXDR(),
                actual.result.toXDR(),
              );
              assertEquals(validation.transactionResult.feeCharged, 0n);
            }
            assertEquals((await env.snapshots.capture()).bytes, before.bytes);
            assertEquals(core.latest(), header);
            assertEquals(
              (await core.readLedgerEntries([accountKey(source)])).entries[0]
                ?.toXDR(),
              account.toXDR(),
            );
            assertEquals(built.envelope.toXDR(), original);
          } finally {
            await env.dispose();
            await core.dispose();
          }
        });
      }
      for (
        const prepared of plan.gapCases.filter((row) =>
          !plan.control &&
          (!input.caseNames || input.caseNames.includes(row.name))
        )
      ) {
        it(prepared.name, async () => {
          const { core, env, account } = await worlds(true);
          try {
            assert(account.data.type === "account");
            const sequence = account.data.value.seqNum + 1n;
            const baseline = transaction(
              core.networkPassphrase,
              sequence,
              xdr.HostFunction.hostFunctionTypeUploadContractWasm(guest),
              new xdr.SorobanResources({
                footprint: new xdr.LedgerFootprint({
                  readOnly: [],
                  readWrite: [xdr.LedgerKey.contractCode(
                    new xdr.LedgerKeyContractCode({ hash: hash(guest) }),
                  )],
                }),
                instructions: limits(plan.settings).instructions,
                diskReadBytes: 0,
                writeBytes: 32_000,
              }),
            );
            const built = resourceAdmissionGapCases({
              protocol: plan.protocol,
              original: baseline,
              networkPassphrase: core.networkPassphrase,
              source,
              issuer: Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(141)),
              configuration: plan.settings,
              sequence,
            }).find((row) => row.name === prepared.name);
            assert(built);
            const original = built.envelope.toXDR();
            const before = await env.snapshots.capture();
            const header = core.latest();
            const validation = await env.transactions.validate(
              built.envelope,
              "admission",
            );
            const submitted = await submitReference(core, built.envelope);
            await record({
              stage: "additional-admission",
              protocol: plan.protocol,
              name: built.name,
              requirement: built.requirement,
              envelopeXdr: built.envelope.toXDR("base64"),
              headerXdr: header.headerXdr,
              sourceBefore: account.toXDR("base64"),
              originalEnvelopeSha256: built.originalEnvelopeSha256,
              envelopeSha256: built.envelopeSha256,
              changedFields: built.changedFields,
              expectedAdmission: built.expectedAdmission,
              status: submitted.status,
              errorXdr: submitted.error ?? null,
              portableAccepted: validation.accepted,
              portableResultXdr: validation.accepted
                ? null
                : validation.transactionResult.toXDR("base64"),
              observation: "ACTUAL_CORE_ADMISSION",
              applicationClaimed: false,
              configurationMode: "exact captured Core settings and window",
            });
            assertEquals(submitted.status, built.expectedAdmission);
            assertEquals(validation.accepted, submitted.status === "PENDING");
            if (submitted.status === "ERROR") {
              assert(!validation.accepted && submitted.error);
              const result = xdr.TransactionResult.fromXDR(
                submitted.error,
                "base64",
              );
              assertEquals(validation.admissionFeeQuote, result.feeCharged);
              assertEquals(
                validation.transactionResult.result.toXDR(),
                result.result.toXDR(),
              );
              assertEquals(validation.transactionResult.feeCharged, 0n);
            }
            assertEquals((await env.snapshots.capture()).bytes, before.bytes);
            assertEquals(core.latest(), header);
            assertEquals(
              (await core.readLedgerEntries([accountKey(source)])).entries[0]
                ?.toXDR(),
              account.toXDR(),
            );
            assertEquals(built.envelope.toXDR(), original);
          } finally {
            await env.dispose();
            await core.dispose();
          }
        });
      }
      for (
        const name of [
          "sdk-upload-success",
          "sdk-upload-cpu-zero",
          "sdk-upload-write-zero",
        ].filter((name) =>
          !plan.control && (!input.caseNames || input.caseNames.includes(name))
        )
      ) {
        it(name, async () => {
          const { core, env, account } = await worlds(true);
          const model = new RpcModel(env);
          try {
            const original = new TransactionBuilder(
              await model.server.getAccount(source.publicKey()),
              { networkPassphrase: core.networkPassphrase, fee: "100" },
            ).addOperation(Operation.invokeHostFunction({
              func: xdr.HostFunction.hostFunctionTypeUploadContractWasm(guest),
              auth: [],
            })).setTimeout(0).build();
            const beforeSimulation = await env.snapshots.capture();
            const simulation = await model.server.simulateTransaction(original);
            assert(rpc.Api.isSimulationSuccess(simulation));
            assertEquals(
              (await env.snapshots.capture()).bytes,
              beforeSimulation.bytes,
              "ordinary SDK simulation must not charge or publish upload state",
            );
            const assembled = rpc.assembleTransaction(original, simulation)
              .build();
            const assembledWire = assembled.toEnvelope().toXdrObject();
            assert(assembledWire.type === 2);
            assert(assembledWire.v1.tx.ext.v === 1);
            const quotedData = assembledWire.v1.tx.ext.sorobanData;
            // New explicit negative controls retain the ordinary quote and
            // original operation/source; only the named submitted allowance
            // changes. Never modify an earlier accepted witness to fit Env.
            if (name === "sdk-upload-cpu-zero") {
              quotedData.resources.instructions = 0;
            }
            if (name === "sdk-upload-write-zero") {
              quotedData.resources.writeBytes = 0;
            }
            const signed = new Transaction(
              xdr.TransactionEnvelope.fromXdrObject(assembledWire).toXDR(
                "base64",
              ),
              core.networkPassphrase,
            );
            signed.sign(source);
            const envelope = signed.toEnvelope();
            const wire = envelope.toXDR("base64");
            const sent = await model.server.sendTransaction(signed);
            const submitted = await core.submit(wire);
            assertEquals(sent.status, "PENDING");
            assertEquals(submitted.status, "PENDING");
            assertEquals(sent.hash, submitted.hash);
            const closed = await core.close(
              BigInt(core.latest().closeTime) + 1n,
            );
            const header = xdr.LedgerHeader.fromXDR(closed.headerXdr, "base64");
            const portableClose = await model.close({
              timestamp: header.scpValue.closeTime,
            });
            assertEquals(portableClose.ledger, header.ledgerSeq);
            assertEquals(portableClose.included, [sent.hash]);
            const native = core.transaction(submitted.hash);
            const portable = await model.server.getTransaction(sent.hash);
            assert(native.status === "SUCCESS" || native.status === "FAILED");
            assert(
              portable.status === "SUCCESS" || portable.status === "FAILED",
            );
            assertEquals(
              native.status,
              name === "sdk-upload-success" ? "SUCCESS" : "FAILED",
            );
            assertEquals(portable.status, native.status);
            assertEquals(portable.resultXdr.toXDR("base64"), native.resultXdr);
            assertEquals(native.envelopeXdr, wire);
            const code = xdr.LedgerKey.contractCode(
              new xdr.LedgerKeyContractCode({
                hash: hash(guest),
              }),
            );
            const ttl = xdr.LedgerKey.ttl(
              new xdr.LedgerKeyTtl({ keyHash: hash(code.toXDR()) }),
            );
            const after =
              (await core.readLedgerEntries([accountKey(source), code, ttl]))
                .entries;
            assertEquals(
              (await env.accounts.get(source.publicKey()))?.toXDR("base64"),
              after[0]?.toXDR("base64"),
              "complete post-refund payer balance and sequence must match Core",
            );
            const view = (await env.storage.inspect([code]))[0];
            assertEquals(
              view.state,
              native.status === "SUCCESS" ? "live" : "missing",
            );
            assertEquals(after[1] !== null, native.status === "SUCCESS");
            if (view.state === "live") {
              assertEquals(
                view.entry.toXDR("base64"),
                after[1]?.toXDR("base64"),
              );
              assertEquals(
                view.ttlEntry?.toXDR("base64"),
                after[2]?.toXDR("base64"),
              );
            }
            assertEquals(signed.toXDR(), wire);
            assertEquals(env.inspect().config.envelope_auth, "enforce");
            assertEquals(env.inspect().config.contract_auth, "enforce");
            await record({
              stage: "sdk-application",
              protocol: plan.protocol,
              name,
              originalUnsignedXdr: original.toXDR(),
              quotedUnsignedXdr: assembled.toXDR(),
              quotedTransactionDataXdr: simulation.transactionData.build()
                .toXDR("base64"),
              quotedMinResourceFee: simulation.minResourceFee,
              submittedMutation: name === "sdk-upload-success"
                ? null
                : name.slice("sdk-upload-".length),
              envelopeXdr: wire,
              envelopeSha256: hex(hash(envelope.toXDR())),
              sourceBefore: account.toXDR("base64"),
              closedHeaderXdr: closed.headerXdr,
              coreStatus: native.status,
              resultXdr: native.resultXdr,
              resultMetaXdr: native.resultMetaXdr,
              sourceAfter: after[0]?.toXDR("base64") ?? null,
              codeAfter: after[1]?.toXDR("base64") ?? null,
              ttlAfter: after[2]?.toXDR("base64") ?? null,
              rpcStatus: portable.status,
              rpcResultXdr: portable.resultXdr.toXDR("base64"),
              configurationMode:
                "explicit-exact-Core-state; Mainnet resource/cost values",
            });
          } finally {
            await model.dispose();
            await core.dispose();
          }
        });
      }
      for (
        const name of applications.filter((name) =>
          !plan.control && (!input.caseNames || input.caseNames.includes(name))
        )
      ) {
        it(name, async () => {
          const { core, env, account } = await worlds(true);
          try {
            assert(account.data.type === "account");
            const code = xdr.LedgerKey.contractCode(
              new xdr.LedgerKeyContractCode({ hash: hash(guest) }),
            );
            const ro = name === "upload-readonly-footprint" ? [code] : [];
            const rw = ["upload-readonly-footprint", "upload-missing-footprint"]
                .includes(name)
              ? []
              : [code];
            const envelope = transaction(
              core.networkPassphrase,
              account.data.value.seqNum + 1n,
              xdr.HostFunction.hostFunctionTypeUploadContractWasm(guest),
              new xdr.SorobanResources({
                instructions: name === "upload-cpu-zero"
                  ? 0
                  : name === "upload-cpu-one"
                  ? 1
                  : limits(plan.settings).instructions,
                diskReadBytes: 0,
                writeBytes: name === "upload-write-zero" ? 0 : 32_000,
                footprint: new xdr.LedgerFootprint({
                  readOnly: ro,
                  readWrite: rw,
                }),
              }),
            );
            const original = envelope.toXDR();
            const submitted = await core.submit(envelope.toXDR("base64"));
            assertEquals(submitted.status, "PENDING");
            const closed = await core.close(
              BigInt(core.latest().closeTime) + 1n,
            );
            const applied = core.transaction(submitted.hash);
            assert(applied.status !== "NOT_FOUND");
            const header = xdr.LedgerHeader.fromXDR(closed.headerXdr, "base64");
            await env.testing.ledger.set({
              sequence: header.ledgerSeq,
              timestamp: header.scpValue.closeTime,
            });
            const result = await env.transactions.apply(envelope);
            await record({
              stage: "application",
              protocol: plan.protocol,
              name,
              envelopeXdr: envelope.toXDR("base64"),
              sourceBefore: account.toXDR("base64"),
              closedHeaderXdr: closed.headerXdr,
              coreStatus: applied.status,
              resultXdr: applied.resultXdr,
              resultMetaXdr: applied.resultMetaXdr,
              // Protocol 23+ refunds are processed after transaction meta is
              // finalized. Retain the actual closed-ledger queries as well;
              // txChangesAfter alone is not a post-refund account witness.
              sourceAfter: (await core.readLedgerEntries([accountKey(source)]))
                .entries[0]?.toXDR("base64") ?? null,
              codeAfter: (await core.readLedgerEntries([code])).entries[0]
                ?.toXDR("base64") ?? null,
              ttlAfter: (await core.readLedgerEntries([
                xdr.LedgerKey.ttl(
                  new xdr.LedgerKeyTtl({
                    keyHash: hash(code.toXDR()),
                  }),
                ),
              ])).entries[0]?.toXDR("base64") ?? null,
              envPhase: result.phase,
              envResultXdr: result.transactionResult.toXDR("base64"),
              configurationMode:
                "explicit-exact-Core-state; Mainnet resource/cost values",
            });
            assertEquals(
              applied.status,
              name === "upload-success" ? "SUCCESS" : "FAILED",
            );
            assertEquals(applied.envelopeXdr, envelope.toXDR("base64"));
            assertEquals(result.phase, "applied");
            assertEquals(
              result.transactionResult.toXDR("base64"),
              applied.resultXdr,
            );
            const after =
              (await core.readLedgerEntries([accountKey(source)])).entries[0];
            assert(after?.data.type === "account");
            const actualAccount = await env.accounts.get(source.publicKey());
            assert(actualAccount);
            assertEquals(actualAccount.toXDR(), after.toXDR());
            const stored = (await core.readLedgerEntries([code])).entries[0];
            assertEquals(stored !== null, name === "upload-success");
            const inspected = (await env.storage.inspect([code]))[0];
            assertEquals(inspected.state, stored ? "live" : "missing");
            if (stored) {
              assert(inspected.state === "live");
              assertEquals(inspected.entry.toXDR(), stored.toXDR());
              const ttl = xdr.LedgerKey.ttl(
                new xdr.LedgerKeyTtl({
                  keyHash: hash(code.toXDR()),
                }),
              );
              assertEquals(
                inspected.ttlEntry?.toXDR(),
                (await core.readLedgerEntries([ttl])).entries[0]?.toXDR(),
              );
            }
            assertEquals(envelope.toXDR(), original);
            // The fixture records full Core metadata. This slice compares result
            // and full payer state; it does not claim all metadata fields parity.
          } finally {
            await env.dispose();
            await core.dispose();
          }
        });
      }
    });
  }
}
