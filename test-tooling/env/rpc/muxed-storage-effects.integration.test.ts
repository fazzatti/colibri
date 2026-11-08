/** Signed muxed storage effects against the pinned private hosts, not Core archive parity. */
import { assert, assertEquals } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Address,
  MuxedAccount,
  nativeToScVal,
  Operation,
  rpc,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { Env } from "@/env/env.ts";
import { b64 } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import type { EngineProfile } from "@/env/engine/types.ts";
import { RpcModel } from "@/env/rpc/index.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const privateRoot = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
assert(privateRoot, "This regression requires explicit private engine paths");
const guest = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
const profiles = await Promise.all(
  ([[28, "28-0-2"], [29, "29-0-1"]] as const).map(
    async ([protocol, version]) => {
      const stem = `${privateRoot}/artifacts-p${protocol}/host-${version}`;
      const manifest = JSON.parse(
        await Deno.readTextFile(`${stem}.json`),
      ) as EngineManifest;
      assertEquals(manifest.protocol, protocol);
      const wasm = await Deno.readFile(`${stem}.wasm.gz`);
      return createEngineProfile(manifest, () => Promise.resolve(b64(wasm)));
    },
  ),
);
const muxed = (address: string, id: string) =>
  new MuxedAccount(new Account(address, "0"), id).accountId();
async function account(env: Env, address: string) {
  const entry = await env.accounts.get(address);
  assert(entry?.data.type === "account");
  return entry;
}
async function fixture(profile: EngineProfile, distinct: boolean) {
  const env = await Env.create({ profile, seed: "muxed-real-storage" });
  try {
    const baseline = await env.testing.network.getConfiguration();
    assertEquals(baseline.configSettingEntries.length, 19);
    const loaded = await env.testing.network.loadConfiguration({
      configSettingEntries: baseline.configSettingEntries.map((entry) => {
        if (entry.type === "configSettingStateArchival") {
          return xdr.ConfigSettingEntry.configSettingStateArchival(
            xdr.StateArchivalSettings.fromXdrObject({
              ...entry.value.toXdrObject(),
              minPersistentTtl: 10,
              minTemporaryTtl: 4,
              maxEntryTtl: 256,
              persistentRentRateDenominator: 10n,
              tempRentRateDenominator: 10n,
            }),
          );
        }
        if (entry.type === "configSettingContractLedgerCostV0") {
          return xdr.ConfigSettingEntry.configSettingContractLedgerCostV0(
            xdr.ConfigSettingContractLedgerCostV0.fromXdrObject({
              ...entry.value.toXdrObject(),
              rentFee1KbSorobanStateSizeLow: 100n,
              rentFee1KbSorobanStateSizeHigh: 100n,
            }),
          );
        }
        return entry;
      }),
      provenance: {
        label: "Explicit short-TTL/rent muxed fixture, not Mainnet",
      },
    });
    assertEquals(loaded.parameters.minPersistentEntryTtl, 10);
    assertEquals(loaded.parameters.minTempEntryTtl, 4);
    assertEquals(loaded.parameters.maxEntryTtl, 256);
    assertEquals(
      loaded.parameters.rentFeeConfiguration.fee_per_rent_1kb,
      1000n,
    );
    await env.testing.network.configure({ base_fee: 100n });
    const payer = await env.accounts.create({
      balanceStroops: 1_000_000_000n,
      sequence: 0n,
    });
    const actor = distinct
      ? await env.accounts.create({
        balanceStroops: 1_000_000_000n,
        sequence: 0n,
      })
      : payer;
    const code = await env.contracts.install(guest);
    const app = await env.contracts.deploy({ code });
    await env.contracts.invoke({
      contract: app.address,
      method: "put",
      args: [nativeToScVal(7, { type: "u32" })],
    });
    const address = Address.fromString(app.address).toScAddress();
    const persistent = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: address,
        key: xdr.ScVal.scvSymbol("n"),
        durability: xdr.ContractDataDurability.persistent,
      }),
    );
    const instance = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: address,
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent,
      }),
    );
    await env.storage.extendTtl({
      keys: [
        instance,
        xdr.LedgerKey.contractCode(
          new xdr.LedgerKeyContractCode({ hash: code }),
        ),
      ],
      extendTo: 200,
    });
    const model = new RpcModel(env, { autoClose: false });
    for (let i = 0; i < 10; i++) await model.close();
    const swept = await env.testing.storage.sweepExpired({
      keys: [persistent],
      maxEntries: 1,
    });
    assertEquals(swept.effects.length, 1);
    const archived = (await env.storage.inspect([persistent]))[0];
    assert(archived.state === "archived");
    return { env, model, payer, actor, persistent, archived };
  } catch (cause) {
    await env.dispose();
    throw cause;
  }
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function build(f: Fixture, extend: boolean) {
  const source = new MuxedAccount(
    await f.model.server.getAccount(f.payer.address),
    "101",
  );
  const opSource = muxed(f.actor.address, "102");
  const op = extend
    ? Operation.extendFootprintTtl({ source: opSource, extendTo: 50 })
    : Operation.restoreFootprint({ source: opSource });
  const data = extend
    ? new SorobanDataBuilder().setReadOnly([f.persistent]).build()
    : new SorobanDataBuilder().setReadWrite([f.persistent]).build();
  const unsigned = new TransactionBuilder(source, {
    networkPassphrase: f.env.networkPassphrase,
    fee: "100",
  }).addOperation(op).setSorobanData(data).setTimeout(0).build();
  const before = await f.model.snapshots.capture();
  const simulated = await f.model.server.simulateTransaction(unsigned);
  assert(rpc.Api.isSimulationSuccess(simulated), JSON.stringify(simulated));
  assertEquals(simulated.result, undefined);
  assertEquals(await f.model.snapshots.capture(), before);
  const wire = rpc.assembleTransaction(unsigned, simulated).build().toEnvelope()
    .toXdrObject();
  assert(wire.type === 2 && wire.v1.tx.ext.v === 1);
  // Reserve room for both original proofs and real rent; actual fees remain measured.
  wire.v1.tx.ext.sorobanData.resourceFee += 1_000_000n;
  wire.v1.tx.fee = Number(wire.v1.tx.ext.sorobanData.resourceFee + 100n);
  const tx = new Transaction(
    xdr.TransactionEnvelope.fromXdrObject(wire),
    f.env.networkPassphrase,
  );
  assertEquals(tx.source, muxed(f.payer.address, "101"));
  assertEquals(tx.operations[0].source, opSource);
  return tx;
}
function sign(f: Fixture, tx: Transaction) {
  tx.sign(f.payer.keypair, ...(f.actor === f.payer ? [] : [f.actor.keypair]));
  return tx;
}
async function apply(f: Fixture, tx: Transaction) {
  const payerBefore = await account(f.env, f.payer.address),
    actorBefore = await account(f.env, f.actor.address);
  const sent = await f.model.server.sendTransaction(tx);
  assertEquals(sent.status, "PENDING");
  const closed = await f.model.close();
  assertEquals(closed.included, [sent.hash]);
  const result = await f.model.server.getTransaction(sent.hash);
  assert(
    result.status === rpc.Api.GetTransactionStatus.SUCCESS ||
      result.status === rpc.Api.GetTransactionStatus.FAILED,
  );
  assertEquals(result.envelopeXdr.toXDR("base64"), tx.toXDR());
  assert(result.resultMetaXdr.type === "v4");
  const meta = result.resultMetaXdr.value;
  assert(meta.sorobanMeta?.ext.type === "v1");
  const fees = meta.sorobanMeta.ext.value;
  const payerAfter = await account(f.env, f.payer.address);
  assert(
    payerBefore.data.type === "account" && payerAfter.data.type === "account",
  );
  assertEquals(
    payerAfter.data.value.seqNum,
    payerBefore.data.value.seqNum + 1n,
  );
  assertEquals(
    payerBefore.data.value.balance - payerAfter.data.value.balance,
    result.resultXdr.feeCharged,
  );
  assertEquals(
    result.resultXdr.feeCharged,
    100n + fees.totalNonRefundableResourceFeeCharged +
      fees.totalRefundableResourceFeeCharged,
  );
  if (f.actor !== f.payer) {
    assertEquals(
      (await account(f.env, f.actor.address)).toXDR(),
      actorBefore.toXDR(),
    );
  }
  return { closed, result, meta, fees };
}
async function persist(f: Fixture) {
  const snapshot = await f.model.snapshots.capture();
  await f.model.snapshots.restore(
    await f.model.snapshots.import(await f.model.snapshots.export(snapshot)),
  );
  assertEquals(await f.model.snapshots.capture(), snapshot);
  const fork = await f.model.snapshots.fork();
  try {
    assertEquals(await fork.snapshots.capture(), snapshot);
  } finally {
    await fork.dispose();
  }
}
for (const profile of profiles) {
  describe(`P${profile.protocol} signed muxed stored-entry restore/extension`, () => {
    for (const distinct of [false, true]) {
      it(`${distinct ? "distinct" : "same underlying"} source preserves rent, TTL, fees, rollback and history`, async () => {
        const f = await fixture(profile, distinct);
        try {
          const prepared = await build(f, false);
          if (distinct) {
            prepared.sign(f.payer.keypair);
            const before = await f.model.snapshots.capture();
            const rejected = await f.model.server.sendTransaction(prepared);
            assertEquals(rejected.status, "ERROR");
            assert(rejected.errorResult?.result.type === "txFailed");
            assertEquals(rejected.errorResult.result.value.map((r) => r.type), [
              "opBadAuth",
            ]);
            assertEquals(rejected.errorResult.feeCharged, BigInt(prepared.fee));
            assertEquals(await f.model.snapshots.capture(), before);
          }
          const wire = prepared.toEnvelope().toXdrObject();
          assert(wire.type === 2 && wire.v1.tx.ext.v === 1);
          assert(wire.v1.tx.ext.sorobanData.resources.writeBytes > 0);
          wire.v1.tx.ext.sorobanData.resources.writeBytes = 0;
          wire.v1.signatures = [];
          const underdeclared = sign(
            f,
            new Transaction(
              xdr.TransactionEnvelope.fromXdrObject(wire),
              f.env.networkPassphrase,
            ),
          );
          const failed = await apply(f, underdeclared);
          assertEquals(
            failed.result.status,
            rpc.Api.GetTransactionStatus.FAILED,
          );
          assert(failed.result.resultXdr.result.type === "txFailed");
          const op = failed.result.resultXdr.result.value[0];
          assert(op.type === "opInner");
          assertEquals(
            op.value.value.type,
            "restoreFootprintResourceLimitExceeded",
          );
          assertEquals(failed.fees.rentFeeCharged, 0n);
          assertEquals(failed.fees.totalRefundableResourceFeeCharged, 0n);
          assertEquals(failed.meta.operations, []);
          assertEquals(failed.result.events?.contractEventsXdr, []);
          const stillArchived =
            (await f.env.storage.inspect([f.persistent]))[0];
          assert(stillArchived.state === "archived");
          assertEquals(stillArchived.entry.toXDR(), f.archived.entry.toXDR());
          const restored = await apply(f, sign(f, await build(f, false)));
          assert(
            restored.result.status === rpc.Api.GetTransactionStatus.SUCCESS,
          );
          assertEquals(restored.result.returnValue, undefined);
          assert(restored.fees.rentFeeCharged > 0n);
          const live = (await f.env.storage.inspect([f.persistent]))[0];
          assert(live.state === "live" && live.ttlEntry);
          assertEquals(live.liveUntilLedger, restored.closed.ledger + 9);
          assertEquals(live.entry.data.toXDR(), f.archived.entry.data.toXDR());
          assertEquals(
            restored.meta.operations[0].changes.map((v) => v.toXDR("base64")),
            [
              xdr.LedgerEntryChange.ledgerEntryRestored(live.ttlEntry).toXDR(
                "base64",
              ),
              xdr.LedgerEntryChange.ledgerEntryRestored(live.entry).toXDR(
                "base64",
              ),
            ],
          );
          const extended = await apply(f, sign(f, await build(f, true)));
          assertEquals(
            extended.result.status,
            rpc.Api.GetTransactionStatus.SUCCESS,
          );
          assert(extended.fees.rentFeeCharged > 0n);
          const after = (await f.env.storage.inspect([f.persistent]))[0];
          assert(after.state === "live" && after.ttlEntry);
          assertEquals(after.liveUntilLedger, extended.closed.ledger + 50);
          assertEquals(after.entry.toXDR(), live.entry.toXDR());
          assertEquals(
            extended.meta.operations[0].changes.map((v) => v.toXDR("base64")),
            [
              xdr.LedgerEntryChange.ledgerEntryState(live.ttlEntry).toXDR(
                "base64",
              ),
              xdr.LedgerEntryChange.ledgerEntryUpdated(after.ttlEntry).toXDR(
                "base64",
              ),
            ],
          );
          await persist(f);
        } finally {
          await f.env.dispose();
        }
      });
    }
  });
}
