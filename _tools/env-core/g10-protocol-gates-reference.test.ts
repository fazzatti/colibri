/** Actual Core phase controls for task1112; invoked only with an explicit offline fixture config. */
import { assert, assertEquals } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import { Env } from "@colibri/test-tooling/env";
import { RpcModel } from "@colibri/test-tooling/env/rpc";
import {
  createEngineProfile,
  type EngineManifest,
} from "colibri-env-internal/engine/profiles.ts";
import { b64, hex, sha } from "colibri-env-internal/engine/codec.ts";
import {
  Account,
  FeeBumpTransaction,
  Keypair,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";

interface Config {
  synthetic: true;
  protocol: 28 | 29;
  options: CoreEnvOptions;
  profileManifest: string;
  profileWasm: string;
  outputPath: string;
}
const config = JSON.parse(await Deno.readTextFile(Deno.args[0])) as Config;
assert(config.synthetic && config.options.testingHighLimits === false);
assertEquals(
  config.options.manifest.provenance?.revision,
  "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7",
);
assertEquals(
  config.options.manifest.sha256,
  "1555378719cc9688a781fd40a749b027a6d3a0316a7bbd2cbe9aa74a80c91ab0",
);
const network =
  "Colibri original ordinary Soroban admission; isolated synthetic ledger only";
const key = (seed: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(seed));
const actors = [key(121), key(122), key(123)];
const source = actors[0];
const decode = (value: string) =>
  new Uint8Array(value.match(/../g)!.map((v) => parseInt(v, 16)));
const raw = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/soroban-fee-bump-core.json",
    ),
  ),
);
assertEquals(
  hex(sha(raw)),
  "2a0b53c1cfc6e9250e2bdee1aae6afa57a5ab6acf54cc6fbfcd7648e104040f0",
);
const original = JSON.parse(new TextDecoder().decode(raw)) as {
  cases: {
    protocol: number;
    name: string;
    envelopeHex: string;
    status: string;
    resultHex: string | null;
    configuration: { entryHex: string }[];
  }[];
};
const rows = original.cases.filter((r) =>
  r.protocol === config.protocol &&
  ["fee-bump-invoke-two-soroban-ops", "fee-bump-invoke-mixed-ops"].includes(
    r.name,
  )
);
assertEquals(rows.length, 2);
const manifest = JSON.parse(
  await Deno.readTextFile(config.profileManifest),
) as EngineManifest & { gzipSha256: string };
assertEquals(manifest.protocol, config.protocol);
const compressed = await Deno.readFile(config.profileWasm);
assertEquals(hex(sha(compressed)), manifest.gzipSha256);
const profile = createEngineProfile(
  manifest,
  () => Promise.resolve(b64(compressed)),
);
const accountKey = (actor: Keypair) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({
      accountId: xdr.AccountId.publicKeyTypeEd25519(actor.rawPublicKey()),
    }),
  );
const configKeys = rows[0].configuration.map((r) => {
  const entry = xdr.LedgerEntry.fromXDR(decode(r.entryHex));
  assert(entry.data.type === "configSetting");
  return xdr.LedgerKey.configSetting(
    new xdr.LedgerKeyConfigSetting({
      configSettingId: xdr.ConfigSettingId.fromXdrObject(
        entry.data.value.toXdrObject().configSettingID,
      ),
    }),
  );
});
assertEquals(configKeys.length, 15);

function legacy(sequence: bigint, time: boolean) {
  const built = new TransactionBuilder(
    new Account(source.publicKey(), sequence.toString()),
    {
      fee: "100",
      networkPassphrase: network,
    },
  ).addOperation(
    Operation.setOptions({ homeDomain: time ? "v0-zero-time" : "v0-no-time" }),
  ).setTimeout(0).build().toEnvelope();
  assert(built.type === "envelopeTypeTx");
  const wire = built.toXdrObject();
  assert(wire.type === 2);
  if (!time) wire.v1.tx.cond = { type: 0 };
  const v1 = new Transaction(
    xdr.TransactionEnvelope.fromXdrObject(wire),
    network,
  );
  v1.sign(source);
  const signed = v1.toEnvelope();
  assert(signed.type === "envelopeTypeTx");
  const tx = signed.value.tx;
  const v0 = xdr.TransactionEnvelope.envelopeTypeTxV0(
    new xdr.TransactionV0Envelope({
      tx: new xdr.TransactionV0({
        sourceAccountEd25519: source.rawPublicKey(),
        fee: tx.fee,
        seqNum: tx.seqNum,
        timeBounds: tx.cond.type === "precondTime" ? tx.cond.value : null,
        memo: tx.memo,
        operations: tx.operations,
        ext: xdr.TransactionV0Ext.v0(),
      }),
      signatures: signed.value.signatures,
    }),
  );
  const transport = new Transaction(v0, network);
  assertEquals(transport.hash(), v1.hash());
  assertEquals(
    v0.value.signatures.map((s) => s.toXDR()),
    signed.value.signatures.map((s) => s.toXDR()),
  );
  assert(source.verify(transport.hash(), transport.signatures[0].signature));
  return { v0, v1, transport };
}

const observations: Record<string, unknown>[] = [];
async function record(value: Record<string, unknown>) {
  observations.push(value);
  await Deno.writeTextFile(
    config.outputPath,
    JSON.stringify(
      {
        protocol: config.protocol,
        coreSha256: config.options.manifest.sha256,
        originalCoreSha256:
          "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
        revision: config.options.manifest.provenance?.revision,
        network,
        testingHighLimits: false,
        profileSha256: manifest.sha256,
        observations,
      },
      null,
      2,
    ) + "\n",
  );
}
async function accounts(core: CoreEnv) {
  const entries =
    (await core.readLedgerEntries(actors.map(accountKey))).entries;
  for (const entry of entries) assert(entry?.data.type === "account");
  return entries as xdr.LedgerEntry[];
}
async function settings(core: CoreEnv) {
  const entries = (await core.readLedgerEntries(configKeys)).entries;
  for (const entry of entries) assert(entry?.data.type === "configSetting");
  return entries as xdr.LedgerEntry[];
}
function maximum(entries: xdr.LedgerEntry[]) {
  for (const entry of entries) {
    assert(entry.data.type === "configSetting");
    if (entry.data.value.type === "configSettingContractExecutionLanes") {
      return entry.data.value.value.ledgerMaxTxCount;
    }
  }
  throw new Error("Missing actual Core execution lanes");
}
async function portable(core: CoreEnv) {
  const env = await Env.create({
    profile,
    networkPassphrase: network,
    enforceTimeout: false,
  });
  const header = xdr.LedgerHeader.fromXDR(core.latest().headerXdr, "base64");
  await env.testing.ledger.set({
    sequence: header.ledgerSeq,
    timestamp: header.scpValue.closeTime,
  });
  await env.testing.network.configure({
    base_fee: BigInt(header.baseFee),
    base_reserve: BigInt(header.baseReserve),
  });
  const configuration = await settings(core);
  await env.testing.network.loadConfiguration({
    configSettingEntries: configuration.map((entry) => {
      assert(entry.data.type === "configSetting");
      return entry.data.value;
    }),
    ledgerEntries: configuration,
    provenance: {
      label: "Actual Core G10 phase control",
      ledger: header.ledgerSeq,
    },
  });
  for (const entry of await accounts(core)) {
    await env.accounts.import(entry, { onExists: "replace" });
  }
  return env;
}

async function freshReference(maximumTxCount: 1 | 2) {
  const fresh = await CoreEnv.create({
    ...config.options,
    protocolVersion: config.protocol,
    networkPassphrase: network,
    testingHighLimits: false,
    emitClassicEvents: true,
  });
  try {
    assert(
      !/^\s*SOROBAN_TRANSACTION_QUEUE_SIZE_MULTIPLIER(?:_FOR_TESTING)?\s*=/m
        .test(await Deno.readTextFile(fresh.directory + "/core.cfg")),
    );
    await fresh.upgrade({
      baseReserve: 5_000_000,
      maxSorobanTxSetSize: maximumTxCount,
    });
    await fresh.close(BigInt(fresh.latest().closeTime) + 1n);
    for (const actor of actors) await fresh.createAccount(actor, "1000");
    assertEquals(maximum(await settings(fresh)), maximumTxCount);
    return fresh;
  } catch (cause) {
    await fresh.dispose();
    throw cause;
  }
}
const selection = Deno.env.get("COLIBRI_G10_SELECT") ?? "all";
assert(["all", "shape"].includes(selection));

const { describe, it, beforeAll, afterAll } = recordColibriTests(
  import.meta.url,
);
describe(`G10 original input construction P${config.protocol}`, () => {
  it("preflights every unchanged wrapper and both legacy time-bound forms before starting Core", () => {
    for (const row of rows) {
      assertEquals(row.status, "TRY_AGAIN_LATER");
      assertEquals(row.resultHex, null);
      const envelope = xdr.TransactionEnvelope.fromXDR(decode(row.envelopeHex));
      assert(envelope.type === "envelopeTypeTxFeeBump");
      assertEquals(hex(envelope.toXDR()), row.envelopeHex);
      const tx = new FeeBumpTransaction(envelope, network);
      assertEquals(tx.innerTransaction.operations.length, 2);
      assert(actors[1].verify(tx.hash(), tx.signatures[0].signature));
    }
    for (const time of [false, true]) legacy(5n, time);
  });
});
if (Deno.env.get("COLIBRI_G10_PREFLIGHT_ONLY") !== "1") {
  describe(`Actual Core G10 ingress and later shape phases P${config.protocol}`, () => {
    let core: CoreEnv;
    beforeAll(async () => {
      core = await freshReference(1);
    });
    afterAll(async () => {
      await core?.dispose();
    });
    it("retains default capacity retries then obtains separate malformed results for the same complete signed wrappers", async () => {
      assertEquals(maximum(await settings(core)), 1);
      for (const row of rows) {
        const before = (await accounts(core)).map((e) => e.toXDR("base64")),
          header = core.latest().headerXdr;
        const result = await core.submit(b64(decode(row.envelopeHex)));
        assertEquals(
          result.status,
          "TRY_AGAIN_LATER",
          JSON.stringify({ name: row.name, result, header, before }),
        );
        assertEquals(result.error, undefined);
        assertEquals(
          (await accounts(core)).map((e) => e.toXDR("base64")),
          before,
        );
        assertEquals(core.latest().headerXdr, header);
        await record({
          phase: "original-capacity-configuration-control",
          name: row.name,
          envelopeHex: row.envelopeHex,
          maximumTxCount: 1,
          result,
          beforeAccounts: before,
          headerXdr: header,
          semanticResultClaimed: false,
        });
      }
      // Core bans a capacity-refused full signed hash for ten ledgers. An
      // upgrade does not clear that history. The semantic control therefore
      // uses a separate owned reference world, initialized before any submission.
      await core.dispose();
      core = await freshReference(2);
      for (const row of rows) {
        const before = (await accounts(core)).map((e) => e.toXDR("base64")),
          header = core.latest().headerXdr;
        const result = await core.submit(b64(decode(row.envelopeHex)));
        await record({
          phase: "larger-capacity-raw-attempt",
          name: row.name,
          envelopeHex: row.envelopeHex,
          maximumTxCount: 2,
          result,
          headerXdr: header,
          beforeAccounts: before,
          configurationXdr: (await settings(core)).map((e) =>
            e.toXDR("base64")
          ),
          publicCompared: false,
        });
        assertEquals(
          result.status,
          "ERROR",
          JSON.stringify({ name: row.name, result, header, before }),
        );
        assert(result.error);
        const expected = xdr.TransactionResult.fromXDR(result.error, "base64");
        assert(expected.result.type === "txFeeBumpInnerFailed");
        assertEquals(expected.result.value.result.result.type, "txMalformed");
        assertEquals(
          (await accounts(core)).map((e) => e.toXDR("base64")),
          before,
        );
        assertEquals(core.latest().headerXdr, header);
        const env = await portable(core);
        try {
          const snapshot = await env.snapshots.capture(),
            envelope = xdr.TransactionEnvelope.fromXDR(decode(row.envelopeHex));
          const actual = await env.transactions.validate(envelope, "admission");
          assert(!actual.accepted);
          assertEquals(actual.admissionFeeQuote, expected.feeCharged);
          const uncharged = new xdr.TransactionResult({
            feeCharged: 0n,
            result: expected.result,
            ext: expected.ext,
          });
          assertEquals(actual.transactionResult.toXDR(), uncharged.toXDR());
          const applied = await env.transactions.apply(envelope);
          assertEquals(applied.phase, "rejected");
          assertEquals(applied.transactionResult.toXDR(), uncharged.toXDR());
          assertEquals((await env.snapshots.capture()).bytes, snapshot.bytes);
          assertEquals(hex(envelope.toXDR()), row.envelopeHex);
          await record({
            phase: "separate-larger-capacity-semantic-control",
            name: row.name,
            envelopeHex: row.envelopeHex,
            maximumTxCount: 2,
            result,
            beforeAccounts: before,
            headerXdr: header,
            configurationXdr: (await settings(core)).map((e) =>
              e.toXDR("base64")
            ),
            directAndApplyCompared: true,
            originalWitnessRewritten: false,
          });
        } finally {
          await env.dispose();
        }
      }
    });
    if (selection !== "shape") {
      for (const time of [false, true]) {
        it(`preserves ${time ? "explicit zero" : "absent"} V0 time bounds through actual Core and public RPC conversion, close and snapshots`, async () => {
          const env = await portable(core);
          try {
            const input = legacy(core.account(source.publicKey()).seqNum, time),
              originalBytes = input.v0.toXDR("base64");
            const model = new RpcModel(env, { autoClose: false });
            const before = (await accounts(core)).map((e) => e.toXDR("base64"));
            const reference = await core.submit(originalBytes);
            await record({
              phase: "v0-raw-ingress",
              timeBounds: time ? "explicit-zero" : "absent",
              originalEnvelopeXdr: originalBytes,
              canonicalEnvelopeXdr: input.v1.toXDR(),
              reference,
              publicCompared: false,
            });
            assertEquals(reference.status, "PENDING");
            assertEquals(
              (await core.submit(input.v1.toXDR())).status,
              "DUPLICATE",
            );
            const actual = await model.server.sendTransaction(input.transport);
            assertEquals(actual.status, "PENDING");
            assertEquals(actual.hash, reference.hash);
            assertEquals(
              (await model.server.sendTransaction(input.v1)).status,
              "DUPLICATE",
            );
            const pending = await model.snapshots.capture();
            assertEquals(pending.pending.length, 1);
            assertEquals(pending.pending[0].envelope, originalBytes);
            await model.snapshots.restore(
              await model.snapshots.import(
                await model.snapshots.export(pending),
              ),
            );
            assertEquals(await model.snapshots.capture(), pending);
            assertEquals(
              (await accounts(core)).map((e) => e.toXDR("base64")),
              before,
            );
            await core.close(BigInt(core.latest().closeTime) + 1n);
            const closed = await model.close({
              timestamp: BigInt(core.latest().closeTime),
            });
            assertEquals(closed.included, [reference.hash]);
            const canonical = core.transaction(reference.hash);
            assert(canonical.status === "SUCCESS");
            const included = await model.server.getTransaction(actual.hash);
            assert(included.status === "SUCCESS");
            assertEquals(
              included.resultXdr.toXDR("base64"),
              canonical.resultXdr,
            );
            for (const entry of await accounts(core)) {
              assert(entry.data.type === "account");
              const publicKey = StrKey.encodeEd25519PublicKey(
                entry.data.value.accountId.value.toBytes(),
              );
              assertEquals(
                (await env.accounts.get(publicKey))!.toXDR(),
                entry.toXDR(),
              );
            }
            const complete = await model.snapshots.capture();
            await model.snapshots.restore(
              await model.snapshots.import(
                await model.snapshots.export(complete),
              ),
            );
            assertEquals(await model.snapshots.capture(), complete);
            assertEquals(input.v0.toXDR("base64"), originalBytes);
            await record({
              phase: "v0-ingress-close-snapshot",
              timeBounds: time ? "explicit-zero" : "absent",
              originalEnvelopeXdr: originalBytes,
              canonicalEnvelopeXdr: input.v1.toXDR(),
              hash: reference.hash,
              resultXdr: canonical.resultXdr,
              originalSignaturesPreserved: true,
              fullAccountsCompared: true,
              pendingAndIncludedSnapshotsCompared: true,
              rawV0NativeSetAcceptanceClaimed: false,
            });
          } finally {
            await env.dispose();
          }
        });
      }
    }
  });
}
