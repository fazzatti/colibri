import {
  assert,
  assertEquals,
  assertNotEquals,
  assertNotStrictEquals,
  assertThrows,
} from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Address, SorobanDataBuilder, xdr } from "stellar-sdk";
import * as ERROR from "@/env/error.ts";
import type { Packet } from "@/env/engine/packet.ts";
import { sha } from "@/env/engine/codec.ts";
import {
  decodeMaintenance,
  decodeStorageApply,
  decodeStorageEffects,
  decodeStorageInspection,
  decodeStorageSimulation,
  storageDigest,
} from "@/env/storage/receipt.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const context = {
  engineId: "native-decoder-fixture",
  protocol: 29,
  sequence: 100,
};
const fingerprint = "bc".repeat(32);
const address = Address.contract(new Uint8Array(32).fill(73)).toScAddress();
const storage = (durability: xdr.ContractDataDurability, name = "n") => {
  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: address,
      key: xdr.ScVal.scvSymbol(name),
      durability,
    }),
  );
  const entry = new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 90,
    data: xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: xdr.ExtensionPoint.v0(),
        contract: address,
        key: xdr.ScVal.scvSymbol(name),
        durability,
        val: xdr.ScVal.scvU32(7),
      }),
    ),
    ext: xdr.LedgerEntryExt.v0(),
  });
  return { key, entry };
};
const persistent = storage(xdr.ContractDataDurability.persistent);
const temporary = storage(xdr.ContractDataDurability.temporary, "temp");
const ttlEntry = (key: xdr.LedgerKey, ttl: number, modified = 90) =>
  new xdr.LedgerEntry({
    lastModifiedLedgerSeq: modified,
    data: xdr.LedgerEntryData.ttl(
      new xdr.TtlEntry({
        keyHash: sha(key.toXDR()),
        liveUntilLedgerSeq: ttl,
      }),
    ),
    ext: xdr.LedgerEntryExt.v0(),
  });
const base = (): Packet => ({
  meta: {
    success: true,
    sequence: 100,
    configurationFingerprint: fingerprint,
    operation: "restoreFootprint",
    effects: [],
    skipped: [],
    rentFee: "5",
    settlement: { kind: "none" },
    remainingEligible: 0,
  },
  blobs: [
    persistent.key.toXDR(),
    persistent.entry.toXDR(),
    temporary.key.toXDR(),
    temporary.entry.toXDR(),
    ttlEntry(persistent.key, 120).toXDR(),
    ttlEntry(persistent.key, 99).toXDR(),
    ttlEntry(persistent.key, 105).toXDR(),
    ttlEntry(temporary.key, 120).toXDR(),
    ttlEntry(temporary.key, 99).toXDR(),
  ],
});
const live = {
  state: "live",
  key: 0,
  entry: 1,
  liveUntilLedger: 120,
  ttlEntry: 4,
};

describe("Env storage response decoding", () => {
  it("keeps ordinary ledger entries outside Soroban expiry and refuses temporary archives", () => {
    const hash = new Uint8Array(32).fill(4);
    const key = xdr.LedgerKey.ttl(new xdr.LedgerKeyTtl({ keyHash: hash }));
    const entry = new xdr.LedgerEntry({
      lastModifiedLedgerSeq: 90,
      data: xdr.LedgerEntryData.ttl(
        new xdr.TtlEntry({
          keyHash: hash,
          liveUntilLedgerSeq: 99,
        }),
      ),
      ext: xdr.LedgerEntryExt.v0(),
    });
    const packet = base();
    packet.blobs = [key.toXDR(), entry.toXDR()];
    packet.meta.entries = [{ state: "live", key: 0, entry: 1 }];
    const [value] = decodeStorageInspection(packet);
    assert(value.state === "live");
    assertEquals(value.durability, undefined);
    assertEquals(value.liveUntilLedger, undefined);
    assertEquals(value.entry.toXDR(), entry.toXDR());
    packet.meta.entries = [{ state: "expired", key: 0, entry: 1 }];
    assertThrows(
      () => decodeStorageInspection(packet),
      ERROR.BridgeFailure,
      "Expired entry has no contract durability",
    );
    const archived = base();
    archived.meta.entries = [{
      state: "archived",
      key: 2,
      entry: 3,
      liveUntilLedger: 99,
      ttlEntry: 8,
      archivedAtLedger: 100,
    }];
    assertThrows(
      () => decodeStorageInspection(archived),
      ERROR.BridgeFailure,
      "Temporary storage cannot be archived",
    );
  });

  it("hashes resident/archive values and TTLs independently of appended configuration and blob indexes", () => {
    const packet: Packet = {
      meta: {
        entries: [{ key: 0, value: 1, ttl: 150, ttlEntry: 5 }],
        archive: [{
          key: 2,
          value: 3,
          ttl: 99,
          ttlEntry: 6,
          archivedAtLedger: 100,
        }],
        config: { sequence: 100 },
        networkConfiguration: { entries: [4] },
      },
      blobs: [
        temporary.key.toXDR(),
        temporary.entry.toXDR(),
        persistent.key.toXDR(),
        persistent.entry.toXDR(),
        xdr.ConfigSettingEntry.configSettingContractMaxSizeBytes(65536).toXDR(),
        ttlEntry(temporary.key, 150).toXDR(),
        ttlEntry(persistent.key, 99).toXDR(),
      ],
    };
    const original = storageDigest(packet);
    const configured = structuredClone(packet);
    configured.meta.config = { sequence: 101 };
    configured.blobs[4] = xdr.ConfigSettingEntry
      .configSettingContractMaxSizeBytes(131072).toXDR();
    assertEquals(storageDigest(configured), original);
    const relocated = structuredClone(configured);
    relocated.blobs = [
      relocated.blobs[4],
      ...relocated.blobs.slice(0, 4),
      ...relocated.blobs.slice(5),
    ];
    relocated.meta.entries = [{ key: 1, value: 2, ttl: 150, ttlEntry: 5 }];
    relocated.meta.archive = [{
      key: 3,
      value: 4,
      ttl: 99,
      ttlEntry: 6,
      archivedAtLedger: 100,
    }];
    relocated.meta.networkConfiguration = { entries: [0] };
    assertEquals(storageDigest(relocated), original);
    const ttlMetadata = structuredClone(packet);
    ttlMetadata.blobs[6] = ttlEntry(persistent.key, 99, 91).toXDR();
    assertNotEquals(storageDigest(ttlMetadata), original);
    const changed = structuredClone(packet);
    const entry = xdr.LedgerEntry.fromXDR(changed.blobs[3]);
    assert(entry.data.type === "contractData");
    const data = entry.data.value;
    changed.blobs[3] = new xdr.LedgerEntry({
      lastModifiedLedgerSeq: entry.lastModifiedLedgerSeq,
      ext: entry.ext,
      data: xdr.LedgerEntryData.contractData(
        new xdr.ContractDataEntry({
          ext: data.ext,
          contract: data.contract,
          key: data.key,
          durability: data.durability,
          val: xdr.ScVal.scvU32(8),
        }),
      ),
    }).toXDR();
    assertNotEquals(storageDigest(changed), original);
    changed.blobs[3] = packet.blobs[3];
    changed.meta.archive = [{
      key: 2,
      value: 3,
      ttl: 98,
      ttlEntry: 6,
      archivedAtLedger: 100,
    }];
    assertNotEquals(storageDigest(changed), original);
    changed.meta.archive = [{
      key: 2,
      value: 3,
      ttl: 99,
      ttlEntry: 6,
      archivedAtLedger: 101,
    }];
    assertNotEquals(storageDigest(changed), original);
  });

  it("distinguishes detached live, expired, archived and missing native views", () => {
    const packet = base();
    packet.meta.entries = [
      live,
      { ...live, state: "expired", liveUntilLedger: 99, ttlEntry: 5 },
      {
        ...live,
        state: "archived",
        liveUntilLedger: 99,
        ttlEntry: 5,
        archivedAtLedger: 100,
      },
      { state: "missing", key: 2 },
      { ...live, key: 2, entry: 3, ttlEntry: 7 },
    ];
    const values = decodeStorageInspection(packet);
    assertEquals(values.map((row) => row.state), [
      "live",
      "expired",
      "archived",
      "missing",
      "live",
    ]);
    assertEquals(values[0].key.toXDR(), persistent.key.toXDR());
    assertNotStrictEquals(values[0].key, persistent.key);
    const archived = values[2];
    if (archived.state !== "archived") {
      throw new Error("Fixture must be archived");
    }
    assertEquals(archived.entry.toXDR(), persistent.entry.toXDR());
    assertEquals(archived.archivedAtLedger, 100);
    assertEquals(archived.durability, "persistent");
    assertEquals(
      archived.ttlEntry.toXDR(),
      ttlEntry(persistent.key, 99).toXDR(),
    );
    packet.blobs[1].fill(0);
    assertEquals(archived.entry.toXDR(), persistent.entry.toXDR());
  });

  it("rejects missing arrays, malformed native bytes, retained missing values and invalid lifecycle metadata", () => {
    for (
      const row of [
        null,
        {},
        { ...live, state: "unknown" },
        { ...live, key: 99 },
        { ...live, liveUntilLedger: undefined },
        { ...live, liveUntilLedger: -1 },
        { state: "missing", key: 0, entry: 1 },
        { state: "missing", key: 0, liveUntilLedger: 99 },
        { state: "missing", key: 0, archivedAtLedger: 100 },
        { ...live, state: "archived" },
        { ...live, state: "archived", archivedAtLedger: -1 },
        { ...live, state: "archived", key: 2, entry: 3, archivedAtLedger: 100 },
      ]
    ) {
      const packet = base();
      packet.meta.entries = [row];
      assertThrows(() => decodeStorageInspection(packet), ERROR.BridgeFailure);
    }
    assertThrows(() => decodeStorageInspection(base()), ERROR.BridgeFailure);
    const packet = base();
    packet.meta.entries = [live];
    packet.blobs[1] = new Uint8Array([0]);
    assertThrows(() => decodeStorageInspection(packet), ERROR.BridgeFailure);
  });

  it("preserves creation, update, deletion, restoration, extension and maintenance transitions", () => {
    const packet = base();
    packet.meta.effects = [
      {
        kind: "created",
        key: 0,
        after: 1,
        afterLocation: "resident",
        afterLiveUntilLedger: 120,
        afterTtlEntry: 4,
      },
      {
        kind: "updated",
        key: 0,
        before: 1,
        after: 1,
        beforeLocation: "resident",
        afterLocation: "resident",
        beforeLiveUntilLedger: 120,
        afterLiveUntilLedger: 120,
        beforeTtlEntry: 4,
        afterTtlEntry: 4,
      },
      {
        kind: "deleted",
        key: 0,
        before: 1,
        beforeLocation: "resident",
        beforeLiveUntilLedger: 120,
        beforeTtlEntry: 4,
      },
      {
        kind: "extended",
        key: 0,
        before: 1,
        after: 1,
        beforeLocation: "resident",
        afterLocation: "resident",
        beforeLiveUntilLedger: 105,
        afterLiveUntilLedger: 120,
        beforeTtlEntry: 6,
        afterTtlEntry: 4,
      },
      {
        kind: "restored",
        key: 0,
        before: 1,
        after: 1,
        beforeLocation: "archive",
        afterLocation: "resident",
        beforeLiveUntilLedger: 99,
        afterLiveUntilLedger: 120,
        beforeTtlEntry: 5,
        afterTtlEntry: 4,
      },
      {
        kind: "archived",
        key: 0,
        before: 1,
        after: 1,
        beforeLocation: "resident",
        afterLocation: "archive",
        beforeLiveUntilLedger: 99,
        afterLiveUntilLedger: 99,
        beforeTtlEntry: 5,
        afterTtlEntry: 5,
      },
      {
        kind: "discarded",
        key: 2,
        before: 3,
        beforeLocation: "resident",
        after: null,
        afterLocation: "missing",
        beforeLiveUntilLedger: 99,
        beforeTtlEntry: 8,
      },
    ];
    const effects = decodeStorageEffects(packet);
    assertEquals(effects.map((row) => row.kind), [
      "created",
      "updated",
      "deleted",
      "extended",
      "restored",
      "archived",
      "discarded",
    ]);
    assertEquals(effects[0].beforeLocation, "missing");
    assertEquals(effects[2].afterLocation, "missing");
    assertEquals(effects[3].afterLiveUntilLedger, 120);
    assertEquals(effects[4].beforeLiveUntilLedger, 99);
    assertEquals(effects[6].after, undefined);
  });

  it("rejects invalid effect locations, native data and counters through the typed receipt boundary", () => {
    for (
      const effect of [
        null,
        { kind: "invented", key: 0 },
        {
          kind: "created",
          key: 0,
          after: 1,
          afterLocation: "missing",
          afterLiveUntilLedger: 120,
          afterTtlEntry: 4,
        },
        { kind: "created", key: 0, afterLocation: "resident" },
        {
          kind: "deleted",
          key: 0,
          before: 1,
          beforeLocation: "unknown",
          beforeLiveUntilLedger: 120,
          beforeTtlEntry: 4,
        },
        {
          kind: "deleted",
          key: 0,
          before: 1,
          beforeLocation: "resident",
          beforeLiveUntilLedger: -1,
        },
        {
          kind: "created",
          key: 0,
          after: 1,
          afterLocation: "resident",
          afterLiveUntilLedger: 0x100000000,
        },
      ]
    ) {
      const packet = base();
      packet.meta.effects = [effect];
      assertThrows(
        () => decodeStorageApply(packet, context),
        ERROR.BridgeFailure,
      );
    }
    const packet = base();
    packet.meta.effects = [{
      kind: "created",
      key: 0,
      after: 1,
      afterLocation: "resident",
    }];
    packet.blobs[1] = new Uint8Array([0]);
    assertThrows(
      () => decodeStorageApply(packet, context),
      ERROR.BridgeFailure,
    );
  });

  it("requires exact TTL identity and lifetime on every retained contract side", () => {
    const valid = base();
    valid.meta.entries = [live];
    valid.blobs[4] = ttlEntry(persistent.key, 120, 95).toXDR();
    const [view] = decodeStorageInspection(valid);
    assert(view.state === "live" && view.ttlEntry);
    assertEquals(view.ttlEntry.lastModifiedLedgerSeq, 95);
    assertEquals(view.entry.lastModifiedLedgerSeq, 90);
    for (
      const row of [
        { ...live, ttlEntry: undefined },
        { ...live, ttlEntry: null },
        { ...live, ttlEntry: 99 },
        { ...live, ttlEntry: 1 },
        { ...live, ttlEntry: 5 },
        { ...live, ttlEntry: 7 },
        { state: "missing", key: 0, ttlEntry: 4 },
      ]
    ) {
      const input = base();
      input.meta.entries = [row];
      assertThrows(() => decodeStorageInspection(input), ERROR.BridgeFailure);
    }
    const invalid = base();
    invalid.meta.entries = [live];
    invalid.blobs[4] = ttlEntry(persistent.key, 120, 121).toXDR();
    assertThrows(() => decodeStorageInspection(invalid), ERROR.BridgeFailure);
    for (
      const patch of [
        { beforeTtlEntry: 4 },
        { beforeLiveUntilLedger: 120 },
        { afterTtlEntry: undefined },
        { afterTtlEntry: 7 },
        { afterLiveUntilLedger: 0 },
        { afterLiveUntilLedger: undefined },
      ]
    ) {
      const input = base();
      input.meta.effects = [{
        kind: "created",
        key: 0,
        after: 1,
        afterLocation: "resident",
        afterTtlEntry: 4,
        afterLiveUntilLedger: 120,
        ...patch,
      }];
      assertThrows(
        () => decodeStorageApply(input, context),
        ERROR.BridgeFailure,
      );
    }
    const ordinary = base();
    const config = xdr.ConfigSettingEntry.configSettingContractMaxSizeBytes(
      200,
    );
    const key = xdr.LedgerKey.configSetting(
      new xdr.LedgerKeyConfigSetting({
        configSettingId: xdr.ConfigSettingId.configSettingContractMaxSizeBytes,
      }),
    );
    ordinary.blobs[0] = key.toXDR();
    ordinary.blobs[1] = new xdr.LedgerEntry({
      lastModifiedLedgerSeq: 90,
      data: xdr.LedgerEntryData.configSetting(config),
      ext: xdr.LedgerEntryExt.v0(),
    }).toXDR();
    ordinary.meta.entries = [{ state: "live", key: 0, entry: 1, ttlEntry: 4 }];
    assertThrows(() => decodeStorageInspection(ordinary), ERROR.BridgeFailure);
    ordinary.meta.effects = [{
      kind: "created",
      key: 0,
      after: 1,
      afterLocation: "resident",
    }];
    assertEquals(
      decodeStorageApply(ordinary, context).effects[0].afterTtlEntry,
      undefined,
    );
  });

  it("keeps simulation quotes, direct rent and payerless maintenance as distinct receipts", () => {
    const packet = base();
    packet.meta.transactionData = packet.blobs.push(
      new SorobanDataBuilder().setResourceFee(12n).build().toXDR(),
    ) - 1;
    packet.meta.quote = {
      basis: "pinned-simulation",
      minimumResourceFee: "12",
      rawMinimumResourceFee: "12",
      adjustments: [],
    };
    const simulated = decodeStorageSimulation(packet, context);
    assertEquals(simulated.minimumResourceFee, 12n);
    assertEquals(simulated.transactionData.resourceFee, 12n);
    assertEquals(simulated.effects, []);
    const applied = decodeStorageApply(packet, context);
    assertEquals(applied.rentFee, 5n);
    assertEquals(applied.settlement, { kind: "none" });
    packet.meta.skipped = [
      "missing",
      "live",
      "expired",
      "alreadyExtended",
      "notExpired",
      "notSoroban",
    ].map((reason) => ({ key: 0, reason }));
    packet.meta.remainingEligible = 3;
    const swept = decodeMaintenance(packet, context);
    assertEquals(swept.maintenance, "deterministic-expiry-sweep");
    assertEquals(swept.remainingEligible, 3);
    assertEquals(swept.skipped.map((row) => row.reason), [
      "missing",
      "live",
      "expired",
      "alreadyExtended",
      "notExpired",
      "notSoroban",
    ]);
    assertEquals(swept.settlement, { kind: "none" });
  });

  it("requires explicit operation success, scalar settlement and bounded maintenance totals", () => {
    const packet = base();
    packet.meta.success = false;
    assertThrows(
      () => decodeStorageApply(packet, context),
      ERROR.HostExecutionError,
    );
    assertThrows(
      () => decodeStorageSimulation(packet, context),
      ERROR.HostExecutionError,
    );
    packet.meta.success = true;
    for (
      const patch of [
        { operation: "invokeHostFunction" },
        { settlement: undefined },
        { settlement: { kind: "charged" } },
        { rentFee: "-1" },
        { skipped: [null] },
        { skipped: [{ key: 0, reason: "other" }] },
      ]
    ) {
      assertThrows(
        () =>
          decodeStorageApply(
            { ...packet, meta: { ...packet.meta, ...patch } },
            context,
          ),
        ERROR.BridgeFailure,
      );
    }
    packet.meta.remainingEligible = -1;
    assertThrows(() => decodeMaintenance(packet, context), ERROR.BridgeFailure);
  });

  it("rejects a storage quote whose native transaction fee contradicts its reported minimum", () => {
    const packet = base();
    packet.meta.transactionData = packet.blobs.push(
      new SorobanDataBuilder().setResourceFee(12n).build().toXDR(),
    ) - 1;
    packet.meta.quote = {
      basis: "pinned-simulation",
      minimumResourceFee: "13",
      rawMinimumResourceFee: "13",
      adjustments: [],
    };
    assertThrows(
      () => decodeStorageSimulation(packet, context),
      ERROR.BridgeFailure,
    );
  });

  it("rejects a retained native value that belongs to a different ledger key", () => {
    const packet = base();
    packet.meta.entries = [{ ...live, entry: 3 }];
    assertThrows(() => decodeStorageInspection(packet), ERROR.BridgeFailure);
  });

  it("rejects contradictory state/TTL metadata while allowing a rewind that keeps an archive expired", () => {
    for (
      const row of [
        { ...live, liveUntilLedger: 99, ttlEntry: 5 },
        { ...live, liveUntilLedger: 0 },
        { ...live, liveUntilLedger: 89, state: "expired" },
        { ...live, state: "expired" },
        { ...live, state: "archived", archivedAtLedger: 130 },
        {
          ...live,
          state: "archived",
          liveUntilLedger: 99,
          ttlEntry: 5,
          archivedAtLedger: 99,
        },
        { ...live, archivedAtLedger: 130 },
        {
          ...live,
          state: "expired",
          liveUntilLedger: 99,
          ttlEntry: 5,
          archivedAtLedger: 130,
        },
      ]
    ) {
      const packet = base();
      packet.meta.entries = [row];
      assertThrows(() => decodeStorageInspection(packet), ERROR.BridgeFailure);
    }
    const packet = base();
    packet.meta.entries = [{
      ...live,
      state: "archived",
      liveUntilLedger: 99,
      archivedAtLedger: 150,
      ttlEntry: 5,
    }];
    const [entry] = decodeStorageInspection(packet);
    assertEquals(entry.state, "archived");
    assert(entry.state === "archived");
    assertEquals(entry.archivedAtLedger, 150);
    assertEquals(entry.liveUntilLedger, 99);
  });
});
