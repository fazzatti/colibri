/** Actual Core before/after authority transitions, replaying the same settled prestate. */
import { assert, assertEquals } from "@std/assert";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import {
  Account,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
const config = JSON.parse(await Deno.readTextFile(Deno.args[0])) as {
  synthetic: true;
  protocol: 28 | 29;
  options: CoreEnvOptions;
  outputPath: string;
};
assertEquals(config.synthetic, true);
assertEquals(config.options.protocolVersion, config.protocol);
assertEquals(
  config.options.manifest.sha256,
  "1555378719cc9688a781fd40a749b027a6d3a0316a7bbd2cbe9aa74a80c91ab0",
);
const network = "Colibri live authority; isolated synthetic ledger only";
const identity = (n: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n));
const alternate = identity(211), fallback = identity(212);
const definitions = [
  "revoke-alternate",
  "lower-signer-weight",
  "raise-low-threshold",
  "disable-master",
] as const;
type Definition = typeof definitions[number];
const initial = (name: Definition) => ({
  weight: name === "lower-signer-weight" ? 2 : 1,
  threshold: name === "lower-signer-weight" ? 2 : 1,
  master: name === "disable-master" ? 1 : 0,
});
function setup(name: Definition) {
  const state = initial(name);
  return [
    Operation.setOptions({
      signer: { ed25519PublicKey: alternate.publicKey(), weight: state.weight },
    }),
    Operation.setOptions({
      signer: { ed25519PublicKey: fallback.publicKey(), weight: 3 },
    }),
    Operation.setOptions({
      masterWeight: state.master,
      lowThreshold: state.threshold,
      medThreshold: state.threshold,
      highThreshold: state.threshold,
    }),
  ];
}
function target(owner: Keypair, sequence: bigint, name: Definition) {
  const tx = new TransactionBuilder(
    new Account(owner.publicKey(), sequence.toString()),
    { networkPassphrase: network, fee: "100" },
  )
    .addOperation(Operation.restoreFootprint({}))
    .setSorobanData(
      new SorobanDataBuilder().setResources(0, 0, 0).setResourceFee(1_000_000n)
        .build(),
    ).setTimeout(0).build();
  tx.sign(name === "disable-master" ? owner : alternate);
  return tx;
}
function mutation(
  owner: Keypair,
  admin: Keypair,
  sequence: bigint,
  name: Definition,
) {
  const options = name === "revoke-alternate"
    ? { signer: { ed25519PublicKey: alternate.publicKey(), weight: 0 } }
    : name === "lower-signer-weight"
    ? { signer: { ed25519PublicKey: alternate.publicKey(), weight: 1 } }
    : name === "raise-low-threshold"
    ? { lowThreshold: 2 }
    : { masterWeight: 0 };
  const tx = new TransactionBuilder(
    new Account(admin.publicKey(), sequence.toString()),
    { networkPassphrase: network, fee: "100" },
  )
    .addOperation(
      Operation.setOptions({ ...options, source: owner.publicKey() }),
    ).setTimeout(0).build();
  tx.sign(admin, fallback);
  return tx;
}
const settings = [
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
if (Deno.args[1] === "preflight") {
  for (const name of definitions) {
    assertEquals(setup(name).length, 3);
    const owner = identity(170), admin = identity(171);
    for (
      const tx of [target(owner, 42n, name), mutation(owner, admin, 43n, name)]
    ) {
      assertEquals(
        xdr.TransactionEnvelope.fromXDR(tx.toEnvelope().toXDR()).toXDR(),
        tx.toEnvelope().toXDR(),
      );
    }
  }
  console.log(
    "Prepared four authority mutations, original target proofs and independently paid SetOptions; no Core process.",
  );
  Deno.exit(0);
}
const { describe, it } = recordColibriTests(import.meta.url);
describe(`Actual Core authority transitions P${config.protocol}`, () => {
  it("rechecks unchanged original proofs after real account mutations without a source-sequence shortcut", async () => {
    const cases: Record<string, unknown>[] = [];
    for (const [index, name] of definitions.entries()) {
      let core: CoreEnv | undefined;
      try {
        core = await CoreEnv.create({
          ...config.options,
          networkPassphrase: network,
          emitClassicEvents: true,
        });
        await core.upgrade({ baseReserve: 5_000_000 });
        await core.close(BigInt(core.latest().closeTime) + 1n);
        const owner = identity(170 + index * 2),
          admin = identity(171 + index * 2),
          owners = [owner, admin];
        await core.createAccount(owner, "1000");
        await core.createAccount(admin, "1000");
        const configured = await core.submit(core.build(owner, setup(name)));
        assertEquals(configured.status, "PENDING");
        await core.close(BigInt(core.latest().closeTime) + 1n);
        assertEquals(core.transaction(configured.hash).status, "SUCCESS");
        const keys = owners.map((key) =>
          xdr.LedgerKey.account(
            new xdr.LedgerKeyAccount({ accountId: key.xdrAccountId() }),
          )
        );
        const before = await core.readLedgerEntries(keys);
        const source = before.entries[0], payer = before.entries[1];
        assert(
          source?.data.type === "account" && payer?.data.type === "account",
        );
        const accounts = (entries: readonly (xdr.LedgerEntry | null)[]) =>
          entries.map((entry, i) => {
            assert(entry);
            return {
              address: owners[i].publicKey(),
              entry: entry.toXDR("base64"),
            };
          });
        const configuration = await core.readLedgerEntries(
          settings.map((configSettingId) =>
            xdr.LedgerKey.configSetting(
              new xdr.LedgerKeyConfigSetting({ configSettingId }),
            )
          ),
        );
        const configurationEntries = configuration.entries.map((entry) => {
          assert(entry?.data.type === "configSetting");
          return entry.toXDR("base64");
        });
        const original = target(owner, source.data.value.seqNum, name),
          wire = original.toEnvelope().toXDR("base64");
        const change = mutation(owner, admin, payer.data.value.seqNum, name),
          changeWire = change.toEnvelope().toXDR("base64");
        const checkpoint = await core.checkpoint();
        assertEquals(checkpoint.ledgerHash, core.latest().id);
        const admitted = await core.submit(wire);
        assertEquals(admitted.status, "PENDING");
        assertEquals(await core.readLedgerEntries(keys), before);
        const baselineHeader = await core.close(
          BigInt(core.latest().closeTime) + 1n,
        );
        const baseline = core.transaction(admitted.hash);
        assert(baseline.status === "SUCCESS");
        const baselineAfter = await core.readLedgerEntries(keys);
        await core.dispose();
        core = undefined;
        core = await CoreEnv.fromCheckpoint(checkpoint, config.options);
        assertEquals(core.latest().id, checkpoint.ledgerHash);
        assertEquals(await core.readLedgerEntries(keys), before);
        const changed = await core.submit(changeWire);
        assertEquals(changed.status, "PENDING");
        const changedHeader = await core.close(
          BigInt(core.latest().closeTime) + 1n,
        );
        const applied = core.transaction(changed.hash);
        assert(applied.status === "SUCCESS");
        const after = await core.readLedgerEntries(keys);
        const sourceAfter = after.entries[0], adminAfter = after.entries[1];
        assert(
          sourceAfter?.data.type === "account" &&
            adminAfter?.data.type === "account",
        );
        assertEquals(sourceAfter.data.value.seqNum, source.data.value.seqNum);
        assertEquals(sourceAfter.data.value.balance, source.data.value.balance);
        assertEquals(
          adminAfter.data.value.seqNum,
          payer.data.value.seqNum + 1n,
        );
        assertEquals(
          payer.data.value.balance - adminAfter.data.value.balance,
          100n,
        );
        const rejected = await core.submit(wire);
        assertEquals(rejected.status, "ERROR");
        assert(rejected.error);
        const result = xdr.TransactionResult.fromXDR(rejected.error, "base64");
        assertEquals(result.result.type, "txBadAuth");
        assertEquals(await core.readLedgerEntries(keys), after);
        cases.push({
          name,
          owner: owner.publicKey(),
          admin: admin.publicKey(),
          configurationEntries,
          beforeHeader: before.ledger.headerXdr,
          accountsBefore: accounts(before.entries),
          targetEnvelope: wire,
          checkpointHash: checkpoint.ledgerHash,
          baseline: {
            result: baseline.resultXdr,
            metadata: baseline.resultMetaXdr,
            closedHeader: baselineHeader.headerXdr,
            accountsAfter: accounts(baselineAfter.entries),
          },
          mutation: {
            envelope: changeWire,
            result: applied.resultXdr,
            metadata: applied.resultMetaXdr,
            closedHeader: changedHeader.headerXdr,
            accountsAfter: accounts(after.entries),
          },
          rejectedResult: result.toXDR("base64"),
          sourceSequenceUnchangedByMutation: true,
          replayScope:
            "Settled checkpoint before target; baseline target applied in first world, then actual SetOptions and rejected target in exact replay. Not a queue-drop/in-ledger ordering claim.",
        });
        await Deno.writeTextFile(
          config.outputPath,
          JSON.stringify(
            {
              schema: 1,
              protocol: config.protocol,
              network,
              coreRevision: config.options.manifest.provenance?.revision,
              coreSha256: config.options.manifest.sha256,
              cases,
            },
            null,
            2,
          ) + "\n",
        );
      } finally {
        await core?.dispose();
      }
    }
  });
});
