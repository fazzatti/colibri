/** Actual Core governance changes must not charge Soroban resources to Classic creation. */
import { assert, assertEquals, assertNotEquals } from "@std/assert";
import {
  Account,
  Address,
  Keypair,
  Operation,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { createEngineProfile, Env } from "@colibri/test-tooling/env";
import type { CoreEnvOptions } from "@colibri/test-tooling/env/core";
import { b64, unb64 } from "colibri-env-internal/engine/codec.ts";
import {
  coreChangeGroups,
  coreMetadata,
} from "colibri-internal/tests/env/core-comparison.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  accountKey,
  configuration,
  createFixture,
  payer,
  source,
} from "colibri-internal/env-engine/scripts/core-freeze-fixture.ts";
import baselineSettings from "colibri-internal/env-engine/fixtures/complete-local-settings.json" with {
  type: "json",
};

const configPath = Deno.args[0];
assert(
  configPath,
  "explicit isolated native runtime and pinned profile required",
);
const config = JSON.parse(await Deno.readTextFile(configPath)) as {
  synthetic: boolean;
  options: CoreEnvOptions;
  profileManifest: string;
  profileWasm: string;
  outputPath: string;
};
assertEquals(config.synthetic, true);
const binary = config.options.binary;
assert(binary, "explicit pinned Core executable required");
const profile = createEngineProfile(
  JSON.parse(await Deno.readTextFile(config.profileManifest)),
  async () => b64(await Deno.readFile(config.profileWasm)),
);
assertEquals(config.options.protocolVersion, profile.protocol);
assert(profile.protocol === 28 || profile.protocol === 29);
const variants = ["control", "compute", "cost-tables", "combined"] as const;
type Variant = typeof variants[number];
const encode = (entries: readonly (xdr.LedgerEntry | null)[]) =>
  entries.map((entry) => entry?.toXDR("base64") ?? null);

function initialConfiguration(entries: readonly xdr.ConfigSettingEntry[]) {
  const entry = entries.find((e) =>
    e.type === "configSettingContractLedgerCostV0"
  );
  assert(entry?.type === "configSettingContractLedgerCostV0");
  const entrySize = entries.find((e) =>
    e.type === "configSettingContractDataEntrySizeBytes"
  );
  assert(entrySize?.type === "configSettingContractDataEntrySizeBytes");
  const value = entry.value.toXdrObject();
  return [
    xdr.ConfigSettingEntry.configSettingContractLedgerCostV0(
      xdr.ConfigSettingContractLedgerCostV0.fromXdrObject({
        ...value,
        ledgerMaxWriteBytes: Math.max(value.ledgerMaxWriteBytes, 8192),
        txMaxWriteBytes: Math.max(value.txMaxWriteBytes, 8192),
      }),
    ),
    xdr.ConfigSettingEntry.configSettingContractDataEntrySizeBytes(
      Math.max(entrySize.value, 8192),
    ),
  ];
}

function storedUpgradeEntryBytes(set: xdr.ConfigUpgradeSet) {
  return new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 0,
    data: xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: xdr.ExtensionPoint.v0(),
        contract: Address.contract(new Uint8Array(32)).toScAddress(),
        key: xdr.ScVal.scvBytes(new Uint8Array(32)),
        durability: xdr.ContractDataDurability.temporary,
        val: xdr.ScVal.scvBytes(set.toXDR()),
      }),
    ),
    ext: xdr.LedgerEntryExt.v0(),
  }).toXDR().length;
}

function changes(entries: readonly xdr.ConfigSettingEntry[], variant: Variant) {
  const result: xdr.ConfigSettingEntry[] = [];
  if (variant === "compute" || variant === "combined") {
    const entry = entries.find((e) =>
      e.type === "configSettingContractComputeV0"
    );
    assert(entry?.type === "configSettingContractComputeV0");
    const value = entry.value.toXdrObject();
    result.push(xdr.ConfigSettingEntry.configSettingContractComputeV0(
      xdr.ConfigSettingContractComputeV0.fromXdrObject({
        ...value,
        ledgerMaxInstructions: value.ledgerMaxInstructions + 1n,
        txMaxInstructions: value.txMaxInstructions + 1n,
        txMemoryLimit: value.txMemoryLimit + 1,
        feeRatePerInstructionsIncrement: value.feeRatePerInstructionsIncrement +
          9n,
      }),
    ));
  }
  if (variant === "cost-tables" || variant === "combined") {
    const cpu = entries.find((e) =>
      e.type === "configSettingContractCostParamsCpuInstructions"
    );
    const memory = entries.find((e) =>
      e.type === "configSettingContractCostParamsMemoryBytes"
    );
    assert(cpu?.type === "configSettingContractCostParamsCpuInstructions");
    assert(memory?.type === "configSettingContractCostParamsMemoryBytes");
    const changed = (values: xdr.ContractCostParamEntry[], delta: bigint) =>
      values.map((entry, index) =>
        xdr.ContractCostParamEntry.fromXdrObject({
          ...entry.toXdrObject(),
          constTerm: entry.constTerm + (index === 0 ? delta : 0n),
        })
      );
    result.push(
      xdr.ConfigSettingEntry.configSettingContractCostParamsCpuInstructions(
        changed(cpu.value, 1n),
      ),
      xdr.ConfigSettingEntry.configSettingContractCostParamsMemoryBytes(
        changed(memory.value, 2n),
      ),
    );
  }
  return result;
}

function transaction(
  sequence: bigint,
  destination: Keypair,
  network: string,
  wrapped: boolean,
) {
  const inner = new TransactionBuilder(
    new Account(source.publicKey(), String(sequence)),
    { fee: "100", networkPassphrase: network },
  ).addOperation(Operation.createAccount({
    destination: destination.publicKey(),
    startingBalance: "1",
  })).setTimeout(0).build();
  inner.sign(source);
  if (!wrapped) return inner;
  const outer = TransactionBuilder.buildFeeBumpTransaction(
    payer,
    "100",
    inner,
    network,
  );
  outer.sign(payer);
  return outer;
}

// Construct both protocols' configuration and envelope inputs before any Core
// world starts. The later native governance result establishes validity; this
// native-free check proves serialization, bounds and signatures only.
const plannedInputs: Record<string, unknown>[] = [];
for (const baseline of baselineSettings.profiles) {
  const entries = baseline.records.map((row) =>
    xdr.ConfigSettingEntry.fromXDR(row.settingHex, "hex")
  );
  const prepared = initialConfiguration(entries);
  const originalCapacity = entries.find((entry) =>
    entry.type === "configSettingContractLedgerCostV0"
  );
  assert(originalCapacity?.type === "configSettingContractLedgerCostV0");
  const originalEntrySize = entries.find((entry) =>
    entry.type === "configSettingContractDataEntrySizeBytes"
  );
  const bandwidth = entries.find((entry) =>
    entry.type === "configSettingContractBandwidthV0"
  );
  assert(originalEntrySize?.type === "configSettingContractDataEntrySizeBytes");
  assert(bandwidth?.type === "configSettingContractBandwidthV0");
  const bootstrapSet = new xdr.ConfigUpgradeSet({ updatedEntry: prepared });
  const bootstrapBytes = bootstrapSet.toXDR().length;
  assert(storedUpgradeEntryBytes(bootstrapSet) <= originalEntrySize.value);
  assert(
    Math.max(3200, bootstrapBytes + 1024) <=
      originalCapacity.value.txMaxWriteBytes,
  );
  assert(
    Math.max(3200, bootstrapBytes + 1024) <=
      originalCapacity.value.ledgerMaxWriteBytes,
  );
  const capacity = prepared[0];
  assert(capacity.type === "configSettingContractLedgerCostV0");
  const preparedEntrySize = prepared[1];
  assert(preparedEntrySize.type === "configSettingContractDataEntrySizeBytes");
  for (const [index, variant] of variants.entries()) {
    const updated = changes(entries, variant);
    const set = new xdr.ConfigUpgradeSet({ updatedEntry: updated });
    assertEquals(
      xdr.ConfigUpgradeSet.fromXDR(set.toXDR()).toXDR(),
      set.toXDR(),
    );
    const setupWriteBytes = Math.max(3200, set.toXDR().length + 1024);
    assert(
      setupWriteBytes <= 8192,
      "bounded governance fixture write declaration",
    );
    assert(setupWriteBytes <= capacity.value.txMaxWriteBytes);
    assert(setupWriteBytes <= capacity.value.ledgerMaxWriteBytes);
    assert(storedUpgradeEntryBytes(set) <= preparedEntrySize.value);
    assert(storedUpgradeEntryBytes(set) <= setupWriteBytes);
    assert(set.toXDR().length + 1024 <= bandwidth.value.txMaxSizeBytes);
    for (const wrapped of [false, true]) {
      const destination = Keypair.fromRawEd25519Seed(
        new Uint8Array(32).fill(240 + index * 2 + Number(wrapped)),
      );
      const tx = transaction(
        100n << 32n,
        destination,
        "offline input check",
        wrapped,
      );
      const inner = "innerTransaction" in tx ? tx.innerTransaction : tx;
      const envelope = xdr.TransactionEnvelope.fromXDR(inner.toXDR(), "base64");
      assert(envelope.type === "envelopeTypeTx");
      assertEquals(envelope.value.tx.ext.type, "v0");
      assertEquals(inner.operations.length, 1);
      assertEquals(inner.operations[0].type, "createAccount");
      assert(source.verify(inner.hash(), inner.signatures[0].signature));
      assert(
        (wrapped ? payer : source).verify(
          tx.hash(),
          tx.signatures[0].signature,
        ),
      );
      assertEquals(
        TransactionBuilder.fromXDR(tx.toXDR(), "offline input check").toXDR(),
        tx.toXDR(),
      );
      plannedInputs.push({
        protocol: baseline.protocol,
        variant,
        wrapped,
        setupWriteBytes,
        storageEntryBytes: storedUpgradeEntryBytes(set),
        entrySizeLimit: preparedEntrySize.value,
      });
    }
  }
}
assertEquals(plannedInputs.length, 16);

if (Deno.args[1] === "--preflight-only") {
  console.log(
    JSON.stringify({
      status: "PASS",
      plannedInputs,
      nativeProcessesStarted: false,
    }),
  );
} else if (Deno.args[1] === "--native-setup-check") {
  const fixture = await createFixture(
    binary,
    config.options.manifest,
    profile.protocol,
    {
      parentDirectory: config.options.parentDirectory,
      emitClassicEvents: true,
      initialConfiguration,
    },
  );
  try {
    const before = (await configuration(fixture.core)).map((entry) => {
      assert(entry.data.type === "configSetting");
      return entry.data.value;
    });
    const capacity = before.find((entry) =>
      entry.type === "configSettingContractLedgerCostV0"
    );
    assert(capacity?.type === "configSettingContractLedgerCostV0");
    assertEquals(capacity.value.txMaxWriteBytes, 8192);
    assertEquals(capacity.value.ledgerMaxWriteBytes, 8192);
    const entrySize = before.find((entry) =>
      entry.type === "configSettingContractDataEntrySizeBytes"
    );
    assert(entrySize?.type === "configSettingContractDataEntrySizeBytes");
    assertEquals(entrySize.value, 8192);
    const desired = changes(before, "combined");
    const upgraded = await fixture.upgrade(desired);
    assert(upgraded.accepted);
    const after = (await configuration(fixture.core)).map((entry) => {
      assert(entry.data.type === "configSetting");
      return entry.data.value;
    });
    for (const entry of desired) {
      const actual = after.find((value) => value.type === entry.type);
      assert(actual);
      assertEquals(actual.toXDR(), entry.toXDR());
    }
    console.log(JSON.stringify({
      status: "PASS",
      protocol: profile.protocol,
      actualNativeGovernanceUpgrades: 2,
      actualClassicComparisons: 0,
      writeLimit: 8192,
      entrySizeLimit: 8192,
      reference: upgraded.reference.toXDR("base64"),
      settings: after.map((entry) => entry.toXDR("base64")),
      ledger: fixture.core.latest(),
    }));
  } finally {
    await fixture.core.dispose();
  }
} else {
  const { describe, it, afterAll } = recordColibriTests(import.meta.url);
  const results: Record<string, unknown>[] = [];
  describe(`Actual Core${profile.protocol} Classic cost independence`, () => {
    afterAll(async () => {
      await Deno.writeTextFile(
        config.outputPath,
        JSON.stringify(
          {
            status: results.length === 8 ? "PASS" : "INCOMPLETE",
            protocol: profile.protocol,
            results,
            upstreamRpcQualified: false,
            fullTaskAccepted: false,
          },
          null,
          2,
        ) + "\n",
      );
    });
    for (const [index, variant] of variants.entries()) {
      for (const wrapped of [false, true]) {
        it(`${variant} ${wrapped ? "wrapped" : "ordinary"} Classic creation matches Core without Soroban charges`, async () => {
          const fixture = await createFixture(
            binary,
            config.options.manifest,
            profile.protocol,
            {
              parentDirectory: config.options.parentDirectory,
              emitClassicEvents: true,
              initialConfiguration,
            },
          );
          const core = fixture.core;
          let env: Env | undefined;
          const observe = async (
            phase: string,
            values: Record<string, unknown>,
          ) =>
            await Deno.writeTextFile(
              config.outputPath + ".observations.jsonl",
              JSON.stringify({
                protocol: profile.protocol,
                variant,
                wrapped,
                phase,
                ...values,
              }) + "\n",
              { append: true },
            );
          try {
            const originalSettings = await configuration(core);
            const settingsValues = originalSettings.map((entry) => {
              assert(entry.data.type === "configSetting");
              return entry.data.value;
            });
            const update = changes(settingsValues, variant);
            if (variant !== "control") {
              const upgraded = await fixture.upgrade(update);
              await observe("native-governance", {
                accepted: upgraded.accepted,
                reference: upgraded.reference.toXDR("base64"),
                desired: update.map((entry) => entry.toXDR("base64")),
              });
              assert(
                upgraded.accepted,
                "actual Core must accept the valid cost upgrade",
              );
              assertEquals(upgraded.adminError, null);
            }
            const settings = await configuration(core);
            const nativeValues = settings.map((entry) => {
              assert(entry.data.type === "configSetting");
              return entry.data.value;
            });
            const capacity = nativeValues.find((entry) =>
              entry.type === "configSettingContractLedgerCostV0"
            );
            const entrySize = nativeValues.find((entry) =>
              entry.type === "configSettingContractDataEntrySizeBytes"
            );
            assert(capacity?.type === "configSettingContractLedgerCostV0");
            assert(
              entrySize?.type === "configSettingContractDataEntrySizeBytes",
            );
            assertEquals(capacity.value.txMaxWriteBytes, 8192);
            assertEquals(capacity.value.ledgerMaxWriteBytes, 8192);
            assertEquals(entrySize.value, 8192);
            for (const desired of update) {
              const actual = nativeValues.find((entry) =>
                entry.type === desired.type
              );
              const before = settingsValues.find((entry) =>
                entry.type === desired.type
              );
              assert(actual && before);
              assertEquals(actual.toXDR(), desired.toXDR());
              assertNotEquals(actual.toXDR(), before.toXDR());
            }
            const initial = core.latest();
            const destination = Keypair.fromRawEd25519Seed(
              new Uint8Array(32).fill(240 + index * 2 + Number(wrapped)),
            );
            const keys = [source, payer, destination].map(accountKey);
            const before = (await core.readLedgerEntries(keys)).entries;
            assert(before[0]?.data.type === "account");
            assertEquals(before[2], null);
            const tx = transaction(
              before[0].data.value.seqNum,
              destination,
              core.networkPassphrase,
              wrapped,
            );
            const original = tx.toXDR();
            const header = xdr.LedgerHeader.fromXDR(
              initial.headerXdr,
              "base64",
            );
            assertEquals(header.baseFee, 100);
            env = await Env.create({
              profile,
              networkPassphrase: core.networkPassphrase,
              rpc: { autoClose: false },
            });
            assertEquals(env.auth.envelope, "enforce");
            await env.testing.ledger.set({
              sequence: initial.sequence,
              timestamp: BigInt(initial.closeTime),
            });
            await env.testing.network.loadConfiguration({
              configSettingEntries: nativeValues,
              ledgerEntries: settings,
              provenance: {
                label: "Actual local Core cost governance",
                ledger: initial.sequence,
              },
            });
            await env.testing.network.configure({
              base_fee: BigInt(header.baseFee),
              base_reserve: BigInt(header.baseReserve),
            });
            for (const entry of before) {
              if (entry) await env.accounts.import(entry);
            }
            const server = env.rpc.server;
            await server.getLatestLedger();
            const nativeSent = await core.submit(original);
            const sent = await server.sendTransaction(tx);
            await observe("admission", {
              original,
              nativeSent,
              portableStatus: sent.status,
            });
            assertEquals(nativeSent.status, "PENDING");
            assertEquals(sent.status, "PENDING");
            await core.close(BigInt(initial.closeTime) + 1n);
            const closedNative = core.latest();
            const metadata = xdr.LedgerCloseMeta.fromXDR(
              closedNative.metadataXdr,
              "base64",
            );
            assert(metadata.type === "v2");
            assertEquals(metadata.value.txProcessing.length, 1);
            const native = metadata.value.txProcessing[0];
            assertEquals(
              native.result.result.result.type,
              wrapped ? "txFeeBumpInnerSuccess" : "txSuccess",
            );
            assertEquals(
              native.result.result.feeCharged,
              wrapped ? 200n : 100n,
            );
            assert(native.txApplyProcessing.type === "v4");
            assertEquals(native.txApplyProcessing.value.sorobanMeta, null);
            const after = (await core.readLedgerEntries(keys)).entries;
            await observe("native-application", {
              original,
              metadataXdr: closedNative.metadataXdr,
              before: encode(before),
              after: encode(after),
            });
            const closed = await env.rpc.close({
              timestamp: BigInt(closedNative.closeTime),
            });
            assertEquals(closed.ledger, closedNative.sequence);
            assertEquals(closed.included, [sent.hash]);
            const actual = await server.getTransaction(sent.hash);
            assert(actual.status === "SUCCESS");
            assertEquals(actual.envelopeXdr.toXDR("base64"), original);
            assertEquals(
              actual.resultXdr.toXDR(),
              native.result.result.toXDR(),
            );
            assertEquals(
              coreMetadata(actual.resultMetaXdr),
              coreMetadata(native.txApplyProcessing),
            );
            assert(actual.resultMetaXdr.type === "v4");
            assertEquals(actual.resultMetaXdr.value.sorobanMeta, null);
            const replay = (await env.rpc.snapshot()).ledgers.at(-1)
              ?.transactions[0].classicReplay;
            assert(replay);
            assertEquals(
              coreChangeGroups(
                xdr.decodeArray(
                  xdr.LedgerEntryChange,
                  unb64(replay.feeChanges),
                ),
              ),
              coreChangeGroups(native.feeProcessing),
            );
            assertEquals(
              (await env.storage.inspect(keys)).map((entry) =>
                entry.state === "missing" ? null : entry.entry.toXDR("base64")
              ),
              encode(after),
            );
            const saved = await env.snapshots.capture();
            await env.snapshots.restore(saved);
            assertEquals(await env.snapshots.capture(), saved);
            results.push({
              variant,
              wrapped,
              original,
              settings: nativeValues.map((entry) => entry.toXDR("base64")),
              changedSettings: update.map((entry) => entry.type),
              chargedFee: String(actual.resultXdr.feeCharged),
              sorobanMetadata: null,
              exactOriginalEnvelopeAndMetadata: true,
              snapshotsRestored: true,
            });
          } catch (error) {
            await observe("failure", {
              error: error instanceof Error ? error.stack : String(error),
              ledger: core.latest(),
            });
            throw error;
          } finally {
            try {
              await env?.dispose();
            } finally {
              await core.dispose();
            }
          }
        });
      }
    }
  });
}
