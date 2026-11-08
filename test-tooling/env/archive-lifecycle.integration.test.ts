/** Contract-driven TTL, authorization and exported archive invariants. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Address, nativeToScVal, xdr } from "stellar-sdk";
import {
  currentEngine,
  type EngineProfile,
  Env,
  type Snapshot,
  type StorageEntryView,
} from "@/env/index.ts";
import { unb64 } from "@/env/engine/codec.ts";
import {
  encodeSnapshot,
  encodeState,
  type SnapshotPayload,
} from "@/env/world/snapshot.ts";
import { type Packet, unpack } from "@/env/engine/wire.ts";
import * as ERROR from "@/env/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const guest = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/lifecycle/contract.wasm",
    ),
  ),
);
const u32 = (value: number) => nativeToScVal(value, { type: "u32" });
const bool = (value: boolean) => xdr.ScVal.scvBool(value);
const keyFor = (contract: string, temporary: boolean) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contract).toScAddress(),
      key: xdr.ScVal.scvSymbol("value"),
      durability: temporary
        ? xdr.ContractDataDurability.temporary
        : xdr.ContractDataDurability.persistent,
    }),
  );
const ttl = (view: StorageEntryView) => {
  assert(view.state !== "missing" && view.liveUntilLedger !== undefined);
  return view.liveUntilLedger;
};
async function fixture(profile: EngineProfile) {
  const env = await Env.create({ profile, seed: "guest-lifecycle" });
  try {
    await env.testing.network.configure({
      min_ttl: 8,
      min_temp_ttl: 4,
      max_ttl: 256,
      rent_price: 100,
      persistent_rent_denominator: 10,
      temporary_rent_denominator: 10,
    });
    const owner = await env.accounts.create({
      name: "owner",
      balanceStroops: 1000000000n,
    });
    const other = await env.accounts.create({
      name: "other",
      balanceStroops: 1000000000n,
    });
    const code = await env.contracts.install(guest);
    const contract =
      (await env.contracts.deploy({ code, source: owner.address })).address;
    for (const temporary of [false, true]) {
      await env.contracts.invoke({
        contract,
        method: "put",
        args: [u32(7), bool(temporary)],
      });
    }
    const persistent = keyFor(contract, false);
    const temporary = keyFor(contract, true);
    const instance = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: Address.fromString(contract).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent,
      }),
    );
    const codeKey = xdr.LedgerKey.contractCode(
      new xdr.LedgerKeyContractCode({ hash: code }),
    );
    return {
      env,
      owner,
      other,
      contract,
      persistent,
      temporary,
      instance,
      codeKey,
    };
  } catch (error) {
    await env.dispose();
    throw error;
  }
}
async function atomicFailure(env: Env, action: () => Promise<unknown>) {
  const before = await env.snapshots.capture();
  const error = await assertRejects(action);
  assert(error instanceof ERROR.EnvError);
  assertEquals((await env.snapshots.capture()).bytes, before.bytes);
}
function payload(snapshot: Snapshot): SnapshotPayload {
  return JSON.parse(new TextDecoder().decode(snapshot.bytes)).payload;
}
function changedSnapshot(
  base: Snapshot,
  change: (packet: Packet) => void,
): Snapshot {
  const data = payload(base);
  const packet = unpack(unb64(data.engine));
  change(packet);
  data.engine = encodeState(packet);
  return encodeSnapshot(data);
}
const archiveRows = (packet: Packet): Record<string, unknown>[] => {
  assert(Array.isArray(packet.meta.archive));
  return packet.meta.archive as Record<string, unknown>[];
};

for (const profile of [currentEngine, host28Engine]) {
  describe(`Env contract-driven archival invariants on protocol ${profile.protocol}`, () => {
    it("honors guest TTL thresholds, prices temporary/persistent extension and rolls back a later guest panic", async () => {
      const { env, contract, persistent, temporary } = await fixture(profile);
      try {
        const sequence = env.ledger.info().sequence;
        for (
          const [key, isTemporary] of [[persistent, false], [
            temporary,
            true,
          ]] as const
        ) {
          const before = (await env.storage.inspect([key]))[0];
          const noOp = await env.contracts.invoke({
            contract,
            method: "extend",
            args: [bool(isTemporary), u32(0), u32(64)],
          });
          assertEquals(ttl((await env.storage.inspect([key]))[0]), ttl(before));
          assertEquals(noOp.rentFee, 0n);
          const call = {
            contract,
            method: "extend",
            args: [bool(isTemporary), u32(64), u32(64)],
          };
          const snapshot = await env.snapshots.capture();
          await env.contracts.simulate(call);
          assertEquals((await env.snapshots.capture()).bytes, snapshot.bytes);
          const extended = await env.contracts.invoke(call);
          assert(extended.rentFee > 0n);
          assertEquals(extended.settlement, { kind: "none" });
          const after = (await env.storage.inspect([key]))[0];
          assertEquals(ttl(after), sequence + 64);
          assert(before.state !== "missing" && after.state !== "missing");
          assertEquals(after.entry.toXDR(), before.entry.toXDR());
          await atomicFailure(
            env,
            () =>
              env.contracts.invoke({
                contract,
                method: "extend_fail",
                args: [bool(isTemporary), u32(128), u32(128)],
              }),
          );
          assertEquals(
            ttl((await env.storage.inspect([key]))[0]),
            sequence + 64,
          );
        }
      } finally {
        await env.dispose();
      }
    });

    it("extends real contract instance and code together without extending unrelated data", async () => {
      const { env, contract, persistent, instance, codeKey } = await fixture(
        profile,
      );
      try {
        const before = await env.storage.inspect([
          instance,
          codeKey,
          persistent,
        ]);
        const result = await env.contracts.invoke({
          contract,
          method: "instance_ttl",
          args: [u32(96), u32(96)],
        });
        const after = await env.storage.inspect([
          instance,
          codeKey,
          persistent,
        ]);
        assertEquals(after.slice(0, 2).map(ttl), [
          env.ledger.info().sequence + 96,
          env.ledger.info().sequence + 96,
        ]);
        assertEquals(after[2], before[2]);
        assert(result.rentFee > 0n);
      } finally {
        await env.dispose();
      }
    });

    it("keeps signed authorization authoritative through autorestore and never archives consumed temporary nonces", async () => {
      const { env, owner, other, contract, persistent, instance, codeKey } =
        await fixture(profile);
      try {
        const views = await env.storage.inspect([
          persistent,
          instance,
          codeKey,
        ]);
        await env.testing.ledger.set({
          sequence: Math.max(...views.map(ttl)) + 1,
        });
        await env.testing.storage.sweepExpired();
        const archived = await env.snapshots.capture();
        const call = {
          contract,
          method: "auth_put",
          args: [Address.fromString(owner.address).toScVal(), u32(11)],
        };
        const simulation = await env.contracts.simulate(call);
        assertEquals(simulation.auth.length, 1);
        assertEquals((await env.snapshots.capture()).bytes, archived.bytes);
        const validUntil = env.ledger.info().sequence + 32;
        const wrong = await env.testing.auth.sign(
          simulation.auth[0],
          other.keypair,
          validUntil,
        );
        await atomicFailure(
          env,
          () => env.contracts.invoke({ ...call, auth: [wrong] }),
        );
        const signed = await env.testing.auth.sign(
          simulation.auth[0],
          owner.keypair,
          validUntil,
        );
        assertEquals(
          (await env.contracts.invoke({ ...call, auth: [signed] })).value,
          null,
        );
        assertEquals(
          (await env.storage.inspect([persistent, instance, codeKey])).map((
            row,
          ) => row.state),
          ["live", "live", "live"],
        );
        await atomicFailure(
          env,
          () => env.contracts.invoke({ ...call, auth: [signed] }),
        );
        await env.testing.ledger.set({ sequence: validUntil + 1 });
        const maintenance = await env.testing.storage.sweepExpired();
        const nonces = maintenance.effects.filter((effect) =>
          effect.key.type === "contractData" &&
          effect.key.value.key.type === "scvLedgerKeyNonce"
        );
        assertEquals(nonces.length, 1);
        assertEquals(nonces[0].kind, "discarded");
        assertEquals(nonces[0].afterLocation, "missing");
        await atomicFailure(
          env,
          () => env.contracts.invoke({ ...call, auth: [signed] }),
        );
        assertEquals(
          (await env.storage.inspect([nonces[0].key]))[0].state,
          "missing",
        );
      } finally {
        await env.dispose();
      }
    });

    it("rejects self-contradictory archive fixtures with valid checksums before import or restore can change state", async () => {
      const { env, persistent } = await fixture(profile);
      try {
        await env.testing.ledger.set({
          sequence: ttl((await env.storage.inspect([persistent]))[0]) + 1,
        });
        await env.testing.storage.sweepExpired({ keys: [persistent] });
        const base = await env.snapshots.capture();
        const variants = [
          changedSnapshot(base, (packet) => {
            packet.meta.entries = [
              ...packet.meta.entries as unknown[],
              archiveRows(packet)[0],
            ];
          }),
          changedSnapshot(base, (packet) => {
            packet.meta.archive = [
              ...archiveRows(packet),
              archiveRows(packet)[0],
            ];
          }),
          changedSnapshot(base, (packet) => {
            archiveRows(packet)[0].archivedAtLedger =
              archiveRows(packet)[0].ttl;
          }),
          changedSnapshot(base, (packet) => {
            (packet.meta.config as Record<string, unknown>).sequence =
              archiveRows(packet)[0].ttl;
          }),
          changedSnapshot(base, (packet) => {
            packet.meta.schema = 1;
          }),
          changedSnapshot(base, (packet) => {
            packet.meta.schema = 2;
          }),
          changedSnapshot(base, (packet) => {
            delete archiveRows(packet)[0].ttlEntry;
          }),
          changedSnapshot(base, (packet) => {
            archiveRows(packet)[0].ttlEntry = null;
          }),
          changedSnapshot(base, (packet) => {
            const row = archiveRows(packet)[0];
            row.ttlEntry = row.value;
          }),
          changedSnapshot(base, (packet) => {
            const row = archiveRows(packet)[0];
            const before = xdr.LedgerEntry.fromXDR(
              packet.blobs[row.ttlEntry as number],
            );
            assert(before.data.type === "ttl");
            packet.blobs[row.ttlEntry as number] = new xdr.LedgerEntry({
              lastModifiedLedgerSeq: before.lastModifiedLedgerSeq,
              data: xdr.LedgerEntryData.ttl(
                new xdr.TtlEntry({
                  keyHash: new Uint8Array(32),
                  liveUntilLedgerSeq: before.data.value.liveUntilLedgerSeq,
                }),
              ),
              ext: before.ext,
            }).toXDR();
          }),
          changedSnapshot(base, (packet) => {
            const row = archiveRows(packet)[0];
            const key = xdr.LedgerKey.fromXDR(packet.blobs[row.key as number]);
            const entry = xdr.LedgerEntry.fromXDR(
              packet.blobs[row.value as number],
            );
            assert(
              key.type === "contractData" && entry.data.type === "contractData",
            );
            packet.blobs[row.key as number] = xdr.LedgerKey.contractData(
              new xdr.LedgerKeyContractData({
                contract: key.value.contract,
                key: key.value.key,
                durability: xdr.ContractDataDurability.temporary,
              }),
            ).toXDR();
            packet.blobs[row.value as number] = new xdr.LedgerEntry({
              lastModifiedLedgerSeq: entry.lastModifiedLedgerSeq,
              ext: entry.ext,
              data: xdr.LedgerEntryData.contractData(
                new xdr.ContractDataEntry({
                  ext: entry.data.value.ext,
                  contract: entry.data.value.contract,
                  key: entry.data.value.key,
                  val: entry.data.value.val,
                  durability: xdr.ContractDataDurability.temporary,
                }),
              ),
            }).toXDR();
          }),
        ];
        for (const snapshot of variants) {
          await atomicFailure(env, () => env.snapshots.import(snapshot.bytes));
          await atomicFailure(env, () => env.snapshots.restore(snapshot));
          await atomicFailure(env, () => env.snapshots.export(snapshot));
        }
        const data = payload(base);
        for (const schema of [0, 1, 2]) {
          const old = encodeSnapshot(
            { ...data, schema } as unknown as SnapshotPayload,
          );
          await atomicFailure(env, () => env.snapshots.import(old.bytes));
          await atomicFailure(env, () => env.snapshots.restore(old));
          await atomicFailure(env, () => env.snapshots.export(old));
        }
        assertEquals((await env.snapshots.capture()).bytes, base.bytes);
      } finally {
        await env.dispose();
      }
    });

    it("keeps archive mutation and snapshot access outside an active asynchronous host scope", async () => {
      const { env, contract, persistent } = await fixture(profile);
      try {
        const before = (await env.storage.inspect([persistent]))[0];
        await env.testing.budget.withLimits({}, async (scope) => {
          for (
            const action of [
              () => env.storage.inspect([persistent]),
              () => env.storage.simulateRestore({ keys: [persistent] }),
              () => env.storage.restore({ keys: [persistent] }),
              () => env.storage.extendTtl({ keys: [persistent], extendTo: 64 }),
              () => env.testing.storage.sweepExpired(),
              () => env.testing.network.getConfiguration(),
              () => env.snapshots.capture(),
            ]
          ) await assertRejects(action, ERROR.Busy);
          await scope.contracts.invoke({
            contract,
            method: "extend",
            args: [bool(false), u32(64), u32(64)],
          });
        });
        const after = (await env.storage.inspect([persistent]))[0];
        assert(ttl(after) > ttl(before));
        await env.testing.network.configure({ min_ttl: 8 });
      } finally {
        await env.dispose();
      }
    });
  });
}
