/** Actual SDK envelopes, Rust application and model RPC; no external ledger. */
import { assert, assertEquals, assertNotEquals } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { host28Engine } from "@colibri/test-ledger-engines";
import {
  Address,
  Asset,
  Contract,
  nativeToScVal,
  Operation,
  rpc,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { currentEngine, type EngineProfile, Env } from "@/env/index.ts";
import {
  createEngineProfile,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import { b64 } from "@/env/engine/codec.ts";
import { RpcModel } from "@/env/rpc/index.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const artifactRoot = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const profiles = artifactRoot
  ? await Promise.all(
    ([[28, "28.0.2"], [29, "29.0.1"]] as const).map(
      async ([protocol, version]) => {
        const stem = `${artifactRoot}/artifacts-p${protocol}/host-${
          version.replaceAll(".", "-")
        }`;
        const manifest = JSON.parse(
          await Deno.readTextFile(`${stem}.json`),
        ) as EngineManifest;
        assertEquals(manifest.protocol, protocol);
        const compressed = await Deno.readFile(`${stem}.wasm.gz`);
        return createEngineProfile(manifest, () =>
          Promise.resolve(b64(compressed)));
      },
    ),
  )
  : [currentEngine, host28Engine];
const guest = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
const u32 = (value: number) => nativeToScVal(value, { type: "u32" });
const key = (address: string, name: string, temporary = false) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(address).toScAddress(),
      key: xdr.ScVal.scvSymbol(name),
      durability: temporary
        ? xdr.ContractDataDurability.temporary
        : xdr.ContractDataDurability.persistent,
    }),
  );

async function fixture(profile: EngineProfile, baseFee = 100n) {
  const env = await Env.create({ profile, seed: "rpc-archive-fees" });
  try {
    // The bundled world owns a complete native configuration. Keep the same
    // explicit short-lived fixture inputs through its supported reload surface.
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
      provenance: { label: "Explicit short-TTL/rent RPC fixture, not Mainnet" },
    });
    assertEquals(loaded.parameters.minPersistentEntryTtl, 10);
    assertEquals(loaded.parameters.minTempEntryTtl, 4);
    assertEquals(loaded.parameters.maxEntryTtl, 256);
    // Native pricing normalizes the requested coefficient; no synthetic rate
    // or default-price change is used to satisfy the settlement assertions.
    assertEquals(
      loaded.parameters.rentFeeConfiguration.fee_per_rent_1kb,
      1000n,
    );
    await env.testing.network.configure({ base_fee: baseFee });
    const owner = await env.accounts.create({
      name: "payer",
      balanceStroops: 1_000_000_000n,
    });
    const code = await env.contracts.install(guest);
    const address =
      (await env.contracts.deploy({ code, source: owner.address })).address;
    const contract = new Contract(address);
    await env.contracts.invoke({
      contract: address,
      method: "put",
      args: [u32(7)],
    });
    await env.contracts.invoke({
      contract: address,
      method: "temp_put",
      args: [u32(9)],
    });
    const instance = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: Address.fromString(address).toScAddress(),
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
    const model = new RpcModel(env);
    return {
      env,
      owner,
      contract,
      model,
      baseFee,
      persistent: key(address, "n"),
      temporary: key(address, "temp", true),
    };
  } catch (error) {
    await env.dispose();
    throw error;
  }
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function unsigned(
  f: Fixture,
  operation: xdr.Operation,
  footprint?: xdr.SorobanTransactionData,
) {
  const builder = new TransactionBuilder(
    await f.model.server.getAccount(f.owner.address),
    {
      networkPassphrase: f.env.networkPassphrase,
      fee: String(f.baseFee),
    },
  ).addOperation(operation).setTimeout(0);
  if (footprint) builder.setSorobanData(footprint);
  return builder.build();
}
async function prepare(f: Fixture, transaction: Transaction) {
  const simulated = await f.model.server.simulateTransaction(transaction);
  assert(rpc.Api.isSimulationSuccess(simulated), JSON.stringify(simulated));
  const tx = rpc.assembleTransaction(transaction, simulated).build();
  tx.sign(f.owner.keypair);
  return { tx, simulated };
}
async function closeTransaction(f: Fixture, tx: Transaction) {
  const before = (await f.env.accounts.get(f.owner.address))!;
  assert(before.data.type === "account");
  const sent = await f.model.server.sendTransaction(tx);
  assertEquals(sent.status, "PENDING");
  assertEquals(
    (await f.env.accounts.get(f.owner.address))!.toXDR(),
    before.toXDR(),
  );
  const close = await f.model.close();
  assertEquals(close.included, [sent.hash]);
  const result = await f.model.server.getTransaction(sent.hash);
  assert(result.status !== rpc.Api.GetTransactionStatus.NOT_FOUND);
  const after = (await f.env.accounts.get(f.owner.address))!;
  assert(after.data.type === "account");
  assertEquals(after.data.value.seqNum, before.data.value.seqNum + 1n);
  assertEquals(
    before.data.value.balance - after.data.value.balance,
    result.resultXdr.feeCharged,
  );
  assertEquals(result.resultMetaXdr.type, "v4");
  assert(result.resultMetaXdr.type === "v4");
  const meta = result.resultMetaXdr.value;
  assert(meta.sorobanMeta?.ext.type === "v1");
  const fees = meta.sorobanMeta.ext.value;
  assertEquals(
    result.resultXdr.feeCharged,
    f.baseFee + fees.totalNonRefundableResourceFeeCharged +
      fees.totalRefundableResourceFeeCharged,
  );
  return { result, meta, fees, close, before, after };
}
async function archive(f: Fixture) {
  for (let i = 0; i < 10; i++) await f.model.close();
  const maintenance = await f.env.testing.storage.sweepExpired({
    keys: [f.persistent, f.temporary],
  });
  assertEquals(maintenance.effects.length, 2);
  assertEquals(
    (await f.env.storage.inspect([f.persistent, f.temporary])).map((entry) =>
      entry.state
    ),
    ["archived", "missing"],
  );
  const archived = await f.model.server.getLedgerEntries(
    f.persistent,
    f.temporary,
  );
  assertEquals(archived.entries.length, 1);
  assertEquals(archived.entries[0].key.toXDR(), f.persistent.toXDR());
  assertEquals(archived.entries[0].liveUntilLedgerSeq, 0);
}

for (const profile of profiles) {
  describe(`RPC archive application on protocol ${profile.protocol}`, () => {
    it("settles a native SAC transfer that changes its own RPC payer account", async () => {
      const f = await fixture(profile);
      try {
        const recipient = await f.env.accounts.create({
          name: "receiver",
          balanceStroops: 100_000_000n,
        });
        const sac = await f.env.assets.deploySAC(Asset.native());
        const { tx } = await prepare(
          f,
          await unsigned(
            f,
            new Contract(sac.address).call(
              "transfer",
              Address.fromString(f.owner.address).toScVal(),
              Address.fromString(recipient.address).toScVal(),
              nativeToScVal(123n, { type: "i128" }),
            ),
          ),
        );
        const before = (await f.env.accounts.get(f.owner.address))!;
        assert(before.data.type === "account");
        const sent = await f.model.server.sendTransaction(tx);
        assertEquals(sent.status, "PENDING");
        await f.model.close();
        const result = await f.model.server.getTransaction(sent.hash);
        assert(result.status === "SUCCESS");
        const after = (await f.env.accounts.get(f.owner.address))!;
        assert(after.data.type === "account");
        assertEquals(
          after.data.value.balance,
          before.data.value.balance - 123n - result.resultXdr.feeCharged,
        );
        assertEquals(after.data.value.seqNum, before.data.value.seqNum + 1n);
        const received = (await f.env.accounts.get(recipient.address))!;
        assert(received.data.type === "account");
        assertEquals(received.data.value.balance, 100_000_123n);
        const saved = await f.model.snapshots.capture();
        await f.model.snapshots.restore(saved);
        assertEquals(await f.model.snapshots.capture(), saved);
      } finally {
        await f.model.dispose();
      }
    });

    it("revalidates a queued transaction before inclusion without fabricating a failed ledger result or charging it", async () => {
      const f = await fixture(profile);
      try {
        const { tx } = await prepare(
          f,
          await unsigned(f, f.contract.call("put", u32(11))),
        );
        const sent = await f.model.server.sendTransaction(tx);
        assertEquals(sent.status, "PENDING");
        await f.env.accounts.create({
          name: "payer",
          balanceStroops: 0n,
          onExists: "replace",
        });
        const account = (await f.env.accounts.get(f.owner.address))!.toXDR();
        const beforeRevalidation = await f.model.snapshots.capture();
        // Direct application cannot mutate an RPC-bound world. Check its
        // rejection on an isolated host-only fork of the exact account state.
        const isolated = await f.env.snapshots.fork(beforeRevalidation.env);
        try {
          const beforeDirect = await isolated.snapshots.capture();
          const direct = await isolated.transactions.apply(tx.toEnvelope());
          assert(direct.phase === "rejected");
          assertEquals(
            direct.transactionResult.result.type,
            "txInsufficientBalance",
          );
          assertEquals(direct.transactionResult.feeCharged, 0n);
          assertEquals(await isolated.snapshots.capture(), beforeDirect);
        } finally {
          await isolated.dispose();
        }
        assertEquals(await f.model.snapshots.capture(), beforeRevalidation);
        // Core's TxSetUtils::trimInvalid rechecks current state before inclusion.
        // A rejected candidate has no ledger transaction/result metadata.
        const closed = await f.model.close();
        assertEquals(closed.included, []);
        assertEquals(closed.remaining, []);
        const result = await f.model.server.getTransaction(sent.hash);
        assertEquals(result.status, rpc.Api.GetTransactionStatus.NOT_FOUND);
        assertEquals(
          (await f.env.accounts.get(f.owner.address))!.toXDR(),
          account,
        );
        const snapshot = await f.model.snapshots.capture();
        await f.model.snapshots.restore(
          await f.model.snapshots.import(
            await f.model.snapshots.export(snapshot),
          ),
        );
        assertEquals(await f.model.snapshots.capture(), snapshot);
      } finally {
        await f.model.dispose();
      }
    });

    it("rolls back restore effects for exceeded declared bytes and insufficient refundable rent allowance", async () => {
      const f = await fixture(profile);
      try {
        await archive(f);
        for (const failure of ["bytes", "rent"] as const) {
          const { tx } = await prepare(
            f,
            await unsigned(
              f,
              Operation.restoreFootprint({}),
              new SorobanDataBuilder().setReadWrite([f.persistent]).build(),
            ),
          );
          const wire = tx.toEnvelope().toXdrObject();
          assert(wire.type === 2 && wire.v1.tx.ext.v === 1);
          if (failure === "bytes") {
            assert(wire.v1.tx.ext.sorobanData.resources.writeBytes > 0);
            wire.v1.tx.ext.sorobanData.resources.writeBytes = 0;
          } else {
            // Obtain the actual pinned Rust calculator result from an isolated
            // world. XDR integer widths stay fixed when replacing the allowance.
            const child = await f.env.snapshots.fork(
              await f.env.snapshots.capture(),
            );
            try {
              const quote = await closeTransaction(
                { ...f, env: child, model: child.rpc },
                tx,
              );
              assertEquals(
                quote.result.status,
                rpc.Api.GetTransactionStatus.SUCCESS,
              );
              assert(quote.fees.rentFeeCharged > 0n);
              const nonRefundable =
                quote.fees.totalNonRefundableResourceFeeCharged;
              wire.v1.tx.ext.sorobanData.resourceFee = nonRefundable;
              wire.v1.tx.fee = Number(f.baseFee + nonRefundable);
            } finally {
              await child.dispose();
            }
          }
          wire.v1.signatures = [];
          const underdeclared = new Transaction(
            xdr.TransactionEnvelope.fromXdrObject(wire),
            f.env.networkPassphrase,
          );
          underdeclared.sign(f.owner.keypair);
          const applied = await closeTransaction(f, underdeclared);
          assert(applied.result.status === rpc.Api.GetTransactionStatus.FAILED);
          assertEquals(applied.fees.rentFeeCharged, 0n);
          assertEquals(applied.fees.totalRefundableResourceFeeCharged, 0n);
          assertEquals(applied.meta.operations, []);
          assertEquals(applied.result.events?.contractEventsXdr, []);
          assert(applied.result.resultXdr.result.type === "txFailed");
          const operation = applied.result.resultXdr.result.value[0];
          assert(operation.type === "opInner");
          assertEquals(
            operation.value.value.type,
            failure === "bytes"
              ? "restoreFootprintResourceLimitExceeded"
              : "restoreFootprintInsufficientRefundableFee",
          );
          assertEquals(
            (await f.env.storage.inspect([f.persistent]))[0].state,
            "archived",
          );
        }
        await f.model.snapshots.export(await f.model.snapshots.capture());
      } finally {
        await f.model.dispose();
      }
    });

    it("simulates and applies signed restore/extend envelopes with actual rent, fees and no fabricated return values", async () => {
      const f = await fixture(profile);
      try {
        await archive(f);
        const before = await f.model.snapshots.capture();
        const input = await unsigned(
          f,
          Operation.restoreFootprint({}),
          new SorobanDataBuilder().setReadWrite([f.persistent]).build(),
        );
        const restored = await prepare(f, input);
        assertEquals(restored.simulated.result, undefined);
        assert(BigInt(restored.simulated.minResourceFee) > 0n);
        assertEquals(await f.model.snapshots.capture(), before);
        const applied = await closeTransaction(f, restored.tx);
        assert(applied.result.status === rpc.Api.GetTransactionStatus.SUCCESS);
        assertEquals(applied.result.returnValue, undefined);
        assert(applied.fees.rentFeeCharged > 0n);
        assert(
          applied.fees.totalRefundableResourceFeeCharged >=
            applied.fees.rentFeeCharged,
        );
        const entry = (await f.env.storage.inspect([f.persistent]))[0];
        assert(entry.state === "live" && entry.ttlEntry);
        assertEquals(entry.liveUntilLedger, applied.close.ledger + 9);
        assertEquals(applied.result.events?.contractEventsXdr, [[]]);
        assertEquals(
          applied.meta.operations[0].changes.map((change) =>
            change.toXdr("base64")
          ),
          [
            xdr.LedgerEntryChange.ledgerEntryRestored(entry.ttlEntry).toXdr(
              "base64",
            ),
            xdr.LedgerEntryChange.ledgerEntryRestored(entry.entry).toXdr(
              "base64",
            ),
          ],
        );

        const extend = await prepare(
          f,
          await unsigned(
            f,
            Operation.extendFootprintTtl({ extendTo: 50 }),
            new SorobanDataBuilder().setReadOnly([f.persistent]).build(),
          ),
        );
        assertEquals(extend.simulated.result, undefined);
        const extended = await closeTransaction(f, extend.tx);
        assert(extended.result.status === rpc.Api.GetTransactionStatus.SUCCESS);
        assertEquals(extended.result.returnValue, undefined);
        assert(extended.fees.rentFeeCharged > 0n);
        const after = (await f.env.storage.inspect([f.persistent]))[0];
        assert(after.state === "live" && after.ttlEntry);
        assertEquals(after.liveUntilLedger, extended.close.ledger + 50);
        assertEquals(after.entry.toXDR(), entry.entry.toXDR());
        assertEquals(
          extended.meta.operations[0].changes.map((change) =>
            change.toXdr("base64")
          ),
          [
            xdr.LedgerEntryChange.ledgerEntryState(entry.ttlEntry).toXdr(
              "base64",
            ),
            xdr.LedgerEntryChange.ledgerEntryUpdated(after.ttlEntry).toXdr(
              "base64",
            ),
          ],
        );
        const snapshot = await f.model.snapshots.capture();
        const encoded = await f.model.snapshots.export(snapshot);
        await f.model.snapshots.restore(
          await f.model.snapshots.import(encoded),
        );
        assertEquals(await f.model.snapshots.capture(), snapshot);
        const fork = await f.model.snapshots.fork();
        try {
          assertEquals(await fork.snapshots.capture(), snapshot);
          await fork.close();
          assertNotEquals(
            fork.env.ledger.info().sequence,
            f.env.ledger.info().sequence,
          );
        } finally {
          await fork.dispose();
        }
      } finally {
        await f.model.dispose();
      }
    });

    it("rolls back automatic restoration on included failure, retains fee/sequence effects, then restores on successful invocation", async () => {
      const f = await fixture(profile);
      try {
        await archive(f);
        const successfulWrite = await unsigned(
          f,
          f.contract.call("put", u32(99)),
        );
        const simulation = await f.model.server.simulateTransaction(
          successfulWrite,
        );
        assert(rpc.Api.isSimulationSuccess(simulation));
        const failing = TransactionBuilder.cloneFrom(successfulWrite)
          .clearOperations()
          .addOperation(f.contract.call("write_fail", u32(99))).build();
        const tx = rpc.assembleTransaction(failing, simulation).build();
        tx.sign(f.owner.keypair);
        const failed = await closeTransaction(f, tx);
        assertEquals(failed.result.status, rpc.Api.GetTransactionStatus.FAILED);
        assertEquals(failed.fees.totalRefundableResourceFeeCharged, 0n);
        assertEquals(failed.fees.rentFeeCharged, 0n);
        assertEquals(
          (await f.env.storage.inspect([f.persistent]))[0].state,
          "archived",
        );
        assertEquals(failed.meta.operations, []);
        assertEquals(failed.result.events?.contractEventsXdr, []);
        const get = await prepare(f, await unsigned(f, f.contract.call("get")));
        assertEquals(get.simulated.result!.retval, xdr.ScVal.scvU32(7));
        const data = get.simulated.transactionData.build();
        assertEquals(data.ext.type, "resourceExt");
        assert(
          data.ext.type === "resourceExt" &&
            data.ext.value.archivedSorobanEntries.length > 0,
        );
        const success = await closeTransaction(f, get.tx);
        assert(success.result.status === rpc.Api.GetTransactionStatus.SUCCESS);
        assertEquals(success.result.returnValue, xdr.ScVal.scvU32(7));
        assert(success.fees.rentFeeCharged > 0n);
        assertEquals(
          (await f.env.storage.inspect([f.persistent]))[0].state,
          "live",
        );
        await f.model.snapshots.export(await f.model.snapshots.capture());
      } finally {
        await f.model.dispose();
      }
    });

    it("enforces full-bid admission and declared resources while charging the configured fixed inclusion fee", async () => {
      const f = await fixture(profile, 173n);
      try {
        const prepared = await prepare(
          f,
          await unsigned(f, f.contract.call("put", u32(23))),
        );
        const envelope = prepared.tx.toEnvelope().toXdrObject();
        assert(envelope.type === 2);
        const allowance = prepared.tx.toEnvelope().value.tx.ext;
        assert(allowance.type === "sorobanData");
        const fullFee = allowance.value.resourceFee + f.baseFee + 2000n;
        const payer = await f.env.accounts.get(f.owner.address);
        assert(payer?.data.type === "account");
        assertEquals(payer.data.value.numSubEntries, 0);
        const minimumBalance = 2n *
          BigInt(f.env.inspect().config.base_reserve ?? "5000000");
        envelope.v1.tx.fee = Number(fullFee);
        envelope.v1.signatures = [];
        const overbid = new Transaction(
          xdr.TransactionEnvelope.fromXdrObject(envelope),
          f.env.networkPassphrase,
        );
        overbid.sign(f.owner.keypair);
        await f.env.accounts.create({
          name: "payer",
          balanceStroops: minimumBalance + fullFee - 1n,
          onExists: "replace",
        });
        const unchanged = await f.model.snapshots.capture();
        const rejected = await f.model.server.sendTransaction(overbid);
        assertEquals(rejected.status, "ERROR");
        assert(rejected.status === "ERROR");
        assertEquals(
          rejected.errorResult!.result.type,
          "txInsufficientBalance",
        );
        assertEquals(
          rejected.errorResult!.feeCharged,
          allowance.value.resourceFee + f.baseFee,
        );
        assert(rejected.errorResult!.feeCharged < fullFee);
        assertEquals(await f.model.snapshots.capture(), unchanged);
        await f.env.accounts.create({
          name: "payer",
          balanceStroops: minimumBalance + fullFee,
          onExists: "replace",
        });
        const applied = await closeTransaction(f, overbid);
        assert(applied.result.status === rpc.Api.GetTransactionStatus.SUCCESS);
        assert(applied.result.resultXdr.feeCharged < fullFee);

        const retainedSequence =
          (await f.model.server.getAccount(f.owner.address)).sequenceNumber();
        await f.env.accounts.create({
          name: "payer",
          balanceStroops: 1_000_000_000n,
          onExists: "replace",
        });
        assertEquals(
          (await f.model.server.getAccount(f.owner.address)).sequenceNumber(),
          retainedSequence,
        );
        const limited = await prepare(
          f,
          await unsigned(f, f.contract.call("put", u32(41))),
        );
        const object = limited.tx.toEnvelope().toXdrObject();
        assert(object.type === 2 && object.v1.tx.ext.v === 1);
        object.v1.tx.ext.sorobanData.resources.instructions = 1;
        object.v1.signatures = [];
        const underdeclared = new Transaction(
          xdr.TransactionEnvelope.fromXdrObject(object),
          f.env.networkPassphrase,
        );
        underdeclared.sign(f.owner.keypair);
        const failure = await closeTransaction(f, underdeclared);
        assertEquals(
          failure.result.status,
          rpc.Api.GetTransactionStatus.FAILED,
        );
        assertEquals(failure.fees.totalRefundableResourceFeeCharged, 0n);
        assertEquals(
          (await f.env.contracts.invoke({
            contract: f.contract.contractId(),
            method: "get",
          })).value,
          23,
        );
        const snapshot = await f.model.snapshots.capture();
        await f.model.snapshots.export(snapshot);
        assertEquals(
          b64(
            (await f.model.snapshots.import(
              await f.model.snapshots.export(snapshot),
            )).env.bytes,
          ),
          b64(snapshot.env.bytes),
        );
      } finally {
        await f.model.dispose();
      }
    });
  });
}
