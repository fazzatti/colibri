/** Real contract-WASM lifecycle acceptance; no Core process or external ledger. */
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
} from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { host28Engine } from "@colibri/test-ledger-engines";
import {
  Account,
  Address,
  Contract,
  nativeToScVal,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import {
  currentEngine,
  type EngineProfile,
  Env,
  type StorageEntryView,
} from "@/env/index.ts";
import * as ERROR from "@/env/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const guest = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
const deleteGuest = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/storage-delete/contract.wasm",
    ),
  ),
);
const u32 = (value: number) => nativeToScVal(value, { type: "u32" });
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
const encodedKey = (key: xdr.LedgerKey) => hex(key.toXDR());
const dataKey = (
  contract: string,
  name: string,
  durability = xdr.ContractDataDurability.persistent,
) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contract).toScAddress(),
      key: xdr.ScVal.scvSymbol(name),
      durability,
    }),
  );
const ttl = (view: StorageEntryView): number => {
  assert(
    view.state !== "missing" && view.liveUntilLedger !== undefined,
    "Fixture entry must retain its TTL",
  );
  return view.liveUntilLedger;
};

async function fixture(profile: EngineProfile, deleting = false) {
  const env = await Env.create({ profile, seed: "archive-behavior" });
  try {
    assertEquals(
      typeof env.storage.inspect,
      "function",
      "Archive inspection API is required",
    );
    assertEquals(
      typeof env.storage.restore,
      "function",
      "Restore application API is required",
    );
    assertEquals(
      typeof env.testing.storage.sweepExpired,
      "function",
      "Explicit maintenance API is required",
    );
    const initial = await env.snapshots.capture();
    await env.testing.network.configure({
      min_ttl: 8,
      min_temp_ttl: 4,
      max_ttl: 256,
      rent_price: 100,
      persistent_rent_denominator: 10,
      temporary_rent_denominator: 10,
    });
    const owner = await env.accounts.create({
      name: "archive-owner",
      balanceStroops: 1000000000n,
    });
    const code = await env.contracts.install(deleting ? deleteGuest : guest);
    const contract =
      (await env.contracts.deploy({ code, source: owner.address })).address;
    await env.contracts.invoke({ contract, method: "put", args: [u32(7)] });
    if (!deleting) {
      await env.contracts.invoke({
        contract,
        method: "temp_put",
        args: [u32(9)],
      });
    }
    return {
      env,
      initial,
      owner,
      contract,
      code,
      persistent: dataKey(contract, "n"),
      temporary: dataKey(
        contract,
        "temp",
        xdr.ContractDataDurability.temporary,
      ),
      codeKey: xdr.LedgerKey.contractCode(
        new xdr.LedgerKeyContractCode({ hash: code }),
      ),
      instance: xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: Address.fromString(contract).toScAddress(),
          key: xdr.ScVal.scvLedgerKeyContractInstance(),
          durability: xdr.ContractDataDurability.persistent,
        }),
      ),
    };
  } catch (error) {
    await env.dispose();
    throw error;
  }
}

async function rejectAtomically(env: Env, action: () => Promise<unknown>) {
  const before = await env.snapshots.capture();
  const error = await assertRejects(action);
  assert(
    error instanceof ERROR.EnvError,
    "Failure must retain the stable Env error family",
  );
  assertEquals((await env.snapshots.capture()).bytes, before.bytes);
}

for (const profile of [currentEngine, host28Engine]) {
  describe(`Env real storage lifecycle on protocol ${profile.protocol}`, () => {
    it("simulates native envelopes purely and keeps admission, source signatures and applied fee settlement distinct", async () => {
      const { env, owner, contract } = await fixture(profile);
      try {
        const accountBefore = await env.accounts.get(owner.address);
        assert(accountBefore?.data.type === "account");
        const balance = accountBefore.data.value.balance;
        const sequence = accountBefore.data.value.seqNum;
        const builder = () =>
          new TransactionBuilder(
            new Account(owner.address, sequence.toString()),
            { networkPassphrase: env.networkPassphrase, fee: "100" },
          ).addOperation(new Contract(contract).call("get")).setTimeout(0);
        const before = await env.snapshots.capture();
        const simulation = await env.transactions.simulate(
          builder().build().toEnvelope(),
        );
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
        assertEquals(simulation.returnValue?.toXDR(), u32(7).toXDR());
        assertEquals(
          simulation.resourceFee,
          simulation.transactionData.resourceFee,
        );
        const prepared = builder().setSorobanData(simulation.transactionData)
          .build();
        const unsigned = await env.transactions.validate(prepared.toEnvelope());
        assert(unsigned.accepted === false);
        assertEquals(unsigned.transactionResult.result.type, "txBadAuth");
        assertEquals(unsigned.transactionResult.feeCharged, 0n);
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
        prepared.sign(owner.keypair);
        assertEquals(
          (await env.transactions.validate(prepared.toEnvelope())).accepted,
          true,
        );
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
        const applied = await env.transactions.apply(prepared.toEnvelope());
        assert(applied.phase === "applied" && applied.success);
        const accountAfter = await env.accounts.get(owner.address);
        assert(accountAfter?.data.type === "account");
        assertEquals(accountAfter.data.value.seqNum, sequence + 1n);
        assertEquals(
          accountAfter.data.value.balance,
          balance - applied.fees.charged,
        );
        assertEquals(
          applied.transactionResult.feeCharged,
          applied.fees.charged,
        );
        assertEquals(
          applied.fees.charged,
          applied.fees.inclusionCharged + applied.fees.nonRefundable +
            applied.fees.refundableConsumed,
        );
        assertEquals(
          applied.fees.resourceAllowance,
          applied.fees.nonRefundable + applied.fees.refundableConsumed +
            applied.fees.refunded,
        );
        assert(applied.fees.charged > 0n);
        const committed = await env.snapshots.capture();
        const replay = await env.transactions.apply(prepared.toEnvelope());
        assert(replay.phase === "rejected");
        assertEquals(replay.transactionResult.result.type, "txBadSeq");
        assertEquals(replay.transactionResult.feeCharged, 0n);
        assertEquals((await env.snapshots.capture()).bytes, committed.bytes);
      } finally {
        await env.dispose();
      }
    });

    it("inspects without mutation and honors inclusive temporary and persistent TTLs", async () => {
      const { env, contract, persistent, temporary } = await fixture(profile);
      try {
        const before = await env.snapshots.capture();
        const views = await env.storage.inspect([persistent, temporary]);
        assertEquals(views.map((view) => view.state), ["live", "live"]);
        assertEquals(await env.storage.inspect([persistent, temporary]), views);
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
        for (const view of views) {
          if (view.state !== "missing") view.entry.toXDR().fill(0);
        }
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
        await env.testing.ledger.set({ sequence: ttl(views[1]) });
        assertEquals((await env.storage.inspect([temporary]))[0].state, "live");
        assertEquals(
          (await env.contracts.invoke({ contract, method: "temp_get" })).value,
          9,
        );
        await env.testing.ledger.set({ sequence: ttl(views[1]) + 1 });
        assertEquals(
          (await env.storage.inspect([temporary]))[0].state,
          "expired",
        );
        assertEquals(
          (await env.contracts.invoke({ contract, method: "temp_get" })).value,
          0,
        );
        await env.testing.ledger.set({ sequence: ttl(views[0]) });
        assertEquals(
          (await env.storage.inspect([persistent]))[0].state,
          "live",
        );
        await env.testing.ledger.set({ sequence: ttl(views[0]) + 1 });
        assertEquals(
          (await env.storage.inspect([persistent]))[0].state,
          "expired",
        );
      } finally {
        await env.dispose();
      }
    });

    it("sweeps a deterministic bounded key order, archives persistent values and discards temporary values", async () => {
      const { env, owner, contract, persistent, temporary } = await fixture(
        profile,
      );
      try {
        const views = await env.storage.inspect([persistent, temporary]);
        await env.testing.ledger.set({
          sequence: Math.max(...views.map(ttl)) + 1,
        });
        const accountBefore = (await env.accounts.get(owner.address))!.toXDR();
        const before = await env.snapshots.capture();
        const fork = await env.snapshots.fork(before);
        try {
          const keys = [temporary, persistent];
          const expected = keys.map(encodedKey).sort();
          const first = await env.testing.storage.sweepExpired({
            keys,
            maxEntries: 1,
          });
          const repeated = await fork.testing.storage.sweepExpired({
            keys: [...keys].reverse(),
            maxEntries: 1,
          });
          assertEquals(
            first.effects.map((effect) => encodedKey(effect.key)),
            expected.slice(0, 1),
          );
          assertEquals(repeated.effects, first.effects);
          assertEquals(first.remainingEligible, 1);
          assertEquals(first.settlement, { kind: "none" });
          const second = await env.testing.storage.sweepExpired({
            keys,
            maxEntries: 1,
          });
          assertEquals(
            second.effects.map((effect) => encodedKey(effect.key)),
            expected.slice(1),
          );
          assertEquals(second.remainingEligible, 0);
          assertEquals(
            (await env.storage.inspect([persistent, temporary])).map((view) =>
              view.state
            ),
            ["archived", "missing"],
          );
          assertEquals(
            (await env.testing.storage.sweepExpired({ keys })).effects,
            [],
          );
          assertEquals(
            (await env.accounts.get(owner.address))!.toXDR(),
            accountBefore,
          );
          assertEquals(
            (await env.contracts.invoke({ contract, method: "temp_get" }))
              .value,
            0,
          );
          await rejectAtomically(
            env,
            () => env.storage.restore({ keys: [temporary] }),
          );
          await env.contracts.invoke({
            contract,
            method: "temp_put",
            args: [u32(11)],
          });
          assertEquals(
            (await env.contracts.invoke({ contract, method: "temp_get" }))
              .value,
            11,
          );
        } finally {
          await fork.dispose();
        }
      } finally {
        await env.dispose();
      }
    });

    it("quotes without mutation then restores archived data with exact TTL, positive rent and no payer", async () => {
      const { env, owner, persistent } = await fixture(profile);
      try {
        const [live] = await env.storage.inspect([persistent]);
        assert(live.state === "live");
        const value = live.entry.toXDR();
        await env.testing.ledger.set({ sequence: ttl(live) + 1 });
        const expired = await env.snapshots.capture();
        const quote = await env.storage.simulateRestore({ keys: [persistent] });
        assertEquals(
          quote.transactionData.resourceFee,
          quote.minimumResourceFee,
        );
        assert(quote.minimumResourceFee > 0n);
        assertEquals((await env.snapshots.capture()).bytes, expired.bytes);
        await env.testing.storage.sweepExpired({ keys: [persistent] });
        const archived = await env.snapshots.capture();
        await env.storage.simulateRestore({ keys: [persistent] });
        assertEquals((await env.snapshots.capture()).bytes, archived.bytes);
        const payer = (await env.accounts.get(owner.address))!.toXDR();
        const configuration = await env.testing.network.getConfiguration();
        const receipt = await env.storage.restore({ keys: [persistent] });
        const [restored] = await env.storage.inspect([persistent]);
        assert(restored.state === "live");
        assertEquals(
          restored.entry.data.toXDR(),
          xdr.LedgerEntry.fromXDR(value).data.toXDR(),
        );
        assertEquals(
          ttl(restored),
          env.ledger.info().sequence +
            configuration.parameters.minPersistentEntryTtl - 1,
        );
        assertEquals(receipt.effects.map((effect) => effect.kind), [
          "restored",
        ]);
        assertEquals(receipt.effects[0].beforeLocation, "archive");
        assertEquals(receipt.effects[0].afterLocation, "resident");
        assertEquals(receipt.settlement, { kind: "none" });
        assert(receipt.rentFee > 0n);
        assertEquals(
          receipt.basis.configFingerprint,
          configuration.fingerprint,
        );
        assertEquals((await env.accounts.get(owner.address))!.toXDR(), payer);
      } finally {
        await env.dispose();
      }
    });

    it("keeps simulation missing-key failure distinct from restore application no-ops", async () => {
      const { env, contract, persistent } = await fixture(profile);
      try {
        const missing = dataKey(contract, "missing");
        await rejectAtomically(
          env,
          () => env.storage.simulateRestore({ keys: [missing] }),
        );
        const before = await env.snapshots.capture();
        const receipt = await env.storage.restore({
          keys: [persistent, missing],
        });
        assertEquals(receipt.effects, []);
        assertEquals(receipt.rentFee, 0n);
        assertEquals(
          new Map(
            receipt.skipped.map((item) => [encodedKey(item.key), item.reason]),
          ),
          new Map([[encodedKey(persistent), "live"], [
            encodedKey(missing),
            "missing",
          ]]),
        );
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
      } finally {
        await env.dispose();
      }
    });

    it("extends live values relative to the current ledger and atomically rejects invalid offsets", async () => {
      const { env, persistent, temporary } = await fixture(profile);
      try {
        const keys = [persistent, temporary];
        const before = await env.snapshots.capture();
        const views = await env.storage.inspect(keys);
        const quote = await env.storage.simulateExtendTtl({
          keys,
          extendTo: 64,
        });
        assertEquals(
          quote.transactionData.resourceFee,
          quote.minimumResourceFee,
        );
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
        const result = await env.storage.extendTtl({ keys, extendTo: 64 });
        const after = await env.storage.inspect(keys);
        assertEquals(after.map(ttl), [
          env.ledger.info().sequence + 64,
          env.ledger.info().sequence + 64,
        ]);
        for (const [index, view] of after.entries()) {
          assert(view.state !== "missing" && views[index].state !== "missing");
          assertEquals(
            view.entry.data.toXDR(),
            views[index].entry.data.toXDR(),
          );
        }
        assert(result.rentFee > 0n);
        assertEquals(result.settlement, { kind: "none" });
        assertEquals(
          (await env.storage.extendTtl({ keys, extendTo: 64 })).effects,
          [],
        );
        const maximum =
          (await env.testing.network.getConfiguration()).parameters.maxEntryTtl;
        await env.storage.extendTtl({ keys, extendTo: maximum - 1 });
        for (const extendTo of [-1, 0.5, NaN, Infinity, maximum, 0xffffffff]) {
          await rejectAtomically(
            env,
            () => env.storage.extendTtl({ keys, extendTo }),
          );
        }
        await rejectAtomically(
          env,
          () =>
            env.storage.extendTtl({
              keys: [persistent, persistent],
              extendTo: 1,
            }),
        );
      } finally {
        await env.dispose();
      }
    });

    it("auto-restores archived code, instance and data through actual host execution and rolls failure back", async () => {
      const { env, contract, persistent, codeKey, instance } = await fixture(
        profile,
      );
      try {
        const keys = [persistent, codeKey, instance];
        const views = await env.storage.inspect(keys);
        await env.testing.ledger.set({
          sequence: Math.max(...views.map(ttl)) + 1,
        });
        await env.testing.storage.sweepExpired({ keys });
        assertEquals(
          (await env.storage.inspect(keys)).map((view) => view.state),
          ["archived", "archived", "archived"],
        );
        await rejectAtomically(
          env,
          () =>
            env.contracts.invoke({
              contract,
              method: "write_fail",
              args: [u32(99)],
            }),
        );
        const receipt = await env.contracts.invoke({ contract, method: "get" });
        assertEquals(receipt.value, 7);
        assertEquals(
          (await env.storage.inspect(keys)).map((view) => view.state),
          ["live", "live", "live"],
        );
      } finally {
        await env.dispose();
      }
    });

    it("never resurrects an archived entry deleted by a successful real invocation", async () => {
      const { env, contract, persistent } = await fixture(profile, true);
      try {
        const [view] = await env.storage.inspect([persistent]);
        await env.testing.ledger.set({ sequence: ttl(view) + 1 });
        await env.testing.storage.sweepExpired({ keys: [persistent] });
        await rejectAtomically(
          env,
          () =>
            env.contracts.invoke({
              contract,
              method: "write_remove_fail",
              args: [u32(99)],
            }),
        );
        assertEquals(
          (await env.storage.inspect([persistent]))[0].state,
          "archived",
        );
        assertEquals(
          (await env.contracts.invoke({ contract, method: "remove" })).value,
          true,
        );
        assertEquals(
          (await env.storage.inspect([persistent]))[0].state,
          "missing",
        );
        const restore = await env.storage.restore({ keys: [persistent] });
        assertEquals(restore.effects, []);
        assertEquals(restore.skipped[0].reason, "missing");
        assertEquals(
          (await env.contracts.invoke({ contract, method: "get" })).value,
          null,
        );
      } finally {
        await env.dispose();
      }
    });

    it("round-trips archive snapshots, isolates forks, resets completely and preserves the narrow clock invariant", async () => {
      const { env, initial, persistent, temporary } = await fixture(profile);
      try {
        const [view] = await env.storage.inspect([persistent]);
        await env.testing.ledger.set({ sequence: ttl(view) + 50 });
        await env.testing.storage.sweepExpired({
          keys: [persistent, temporary],
        });
        const snapshot = await env.snapshots.capture();
        const encoded = await env.snapshots.export(snapshot);
        const imported = await env.snapshots.import(encoded);
        assertEquals(imported.bytes, snapshot.bytes);
        const fork = await env.snapshots.fork(imported);
        try {
          assertEquals((await fork.snapshots.capture()).bytes, snapshot.bytes);
          await fork.storage.restore({ keys: [persistent] });
          assertEquals(
            (await env.storage.inspect([persistent]))[0].state,
            "archived",
          );
          assertEquals(
            (await fork.storage.inspect([persistent]))[0].state,
            "live",
          );
          assertNotEquals(fork.storage.digest(), env.storage.digest());
          await env.testing.ledger.set({ sequence: ttl(view) + 1 });
          const archived = (await env.storage.inspect([persistent]))[0];
          assert(archived.state === "archived");
          assertEquals(archived.archivedAtLedger, ttl(view) + 50);
          await rejectAtomically(
            env,
            () => env.testing.ledger.set({ sequence: ttl(view) }),
          );
          await env.snapshots.restore(imported);
          assertEquals((await env.snapshots.capture()).bytes, snapshot.bytes);
          await env.reset();
          assertEquals((await env.snapshots.capture()).bytes, initial.bytes);
          await env.testing.ledger.set({ sequence: 1 });
          assertEquals(env.ledger.info().sequence, 1);
        } finally {
          await fork.dispose();
        }
      } finally {
        await env.dispose();
      }
    });
  });
}
