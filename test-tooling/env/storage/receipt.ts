import { xdr } from "stellar-sdk";
import { hex, sha } from "@/env/engine/codec.ts";
import { pack } from "@/env/engine/wire.ts";
import { assertEntryIdentity } from "@/env/storage/entry-identity.ts";
import { assertTtlEntry } from "@/env/storage/ttl-entry.ts";
import * as ERROR from "@/env/error.ts";
import type { Packet } from "@/env/engine/packet.ts";
import * as response from "@/env/engine/response.ts";
import type {
  MaintenanceReceipt,
  SkippedStorageKey,
  StorageApplyReceipt,
  StorageDurability,
  StorageEffect,
  StorageEntryView,
  StorageSimulation,
} from "@/env/storage/types.ts";

function storageRows(
  packet: Packet,
  field: string,
  blobs: Uint8Array[],
): Record<string, unknown>[] {
  return response.array(packet.meta[field], field).map((value) => {
    const row = response.object(value, "stored entry");
    const { ttlEntry, ...entry } = row;
    return {
      ...entry,
      key: blobs.push(response.blob(packet, row.key)) - 1,
      value: blobs.push(response.blob(packet, row.value)) - 1,
      ...(ttlEntry == null ? {} : {
        ttlEntry: blobs.push(response.blob(packet, ttlEntry)) - 1,
      }),
    };
  });
}

/** Hash resident/archive storage and TTL metadata independently of clock or configuration blobs. */
export function storageDigest(packet: Packet): string {
  return response.decodeResponse(() => {
    const blobs: Uint8Array[] = [];
    const entries = storageRows(packet, "entries", blobs);
    const archive = storageRows(packet, "archive", blobs);
    return hex(sha(pack({ entries, archive }, blobs)));
  });
}

function durability(key: xdr.LedgerKey): StorageDurability | undefined {
  if (key.type === "contractCode") return "persistent";
  if (key.type === "contractData") {
    return response.variant(key.value.durability.name, [
      "persistent",
      "temporary",
    ], "durability");
  }
  return undefined;
}

function entryTtl(
  kind: StorageDurability | undefined,
  entry: xdr.LedgerEntry,
  value: unknown,
): number | undefined {
  const ttl = value === undefined
    ? undefined
    : response.count(value, "liveUntilLedger");
  if ((kind === undefined) !== (ttl === undefined)) {
    throw new ERROR.BridgeFailure("Storage durability and TTL disagree");
  }
  if (ttl !== undefined && (ttl === 0 || ttl < entry.lastModifiedLedgerSeq)) {
    throw new ERROR.BridgeFailure("Storage TTL predates its entry");
  }
  return ttl;
}

function viewClock(
  state: StorageEntryView["state"],
  ttl: number | undefined,
  sequence: number,
  archivedAt: unknown,
): void {
  if (ttl !== undefined && (state === "live") !== (ttl >= sequence)) {
    throw new ERROR.BridgeFailure("Storage state and ledger sequence disagree");
  }
  if (state !== "archived" && archivedAt !== undefined) {
    throw new ERROR.BridgeFailure("Resident entry contains archive metadata");
  }
}

function entryView(
  packet: Packet,
  value: unknown,
  sequence: number,
): StorageEntryView {
  const row = response.object(value, "storage view");
  const key = xdr.LedgerKey.fromXDR(response.blob(packet, row.key));
  const state = response.variant(row.state, [
    "live",
    "expired",
    "archived",
    "missing",
  ], "entry state");
  if (state === "missing") {
    if (
      row.entry !== undefined || row.liveUntilLedger !== undefined ||
      row.archivedAtLedger !== undefined || row.ttlEntry !== undefined
    ) {
      throw new ERROR.BridgeFailure("Missing entry contains retained state");
    }
    return { state, key };
  }
  const entry = xdr.LedgerEntry.fromXDR(response.blob(packet, row.entry));
  assertEntryIdentity(key, entry);
  const kind = durability(key);
  const ttl = entryTtl(kind, entry, row.liveUntilLedger);
  const ttlEntry = row.ttlEntry === undefined
    ? undefined
    : xdr.LedgerEntry.fromXDR(response.blob(packet, row.ttlEntry));
  assertTtlEntry(key, ttlEntry, ttl);
  viewClock(state, ttl, sequence, row.archivedAtLedger);
  if (state === "live") {
    return {
      state,
      key,
      entry,
      durability: kind,
      liveUntilLedger: ttl,
      ttlEntry,
    };
  }
  if (kind === undefined || ttl === undefined) {
    throw new ERROR.BridgeFailure("Expired entry has no contract durability");
  }
  if (state === "expired") {
    return {
      state,
      key,
      entry,
      durability: kind,
      liveUntilLedger: ttl,
      ttlEntry: ttlEntry!,
    };
  }
  if (kind !== "persistent") {
    throw new ERROR.BridgeFailure("Temporary storage cannot be archived");
  }
  const archivedAtLedger = response.count(
    row.archivedAtLedger,
    "archivedAtLedger",
  );
  if (archivedAtLedger <= ttl) {
    throw new ERROR.BridgeFailure("Archive sequence does not follow expiry");
  }
  return {
    state,
    key,
    entry,
    durability: kind,
    liveUntilLedger: ttl,
    ttlEntry: ttlEntry!,
    archivedAtLedger,
  };
}

/** Decode detached native ledger views without consulting a second JS storage map. */
export function decodeStorageInspection(packet: Packet): StorageEntryView[] {
  return response.decodeResponse(() => {
    const sequence = response.count(packet.meta.sequence, "sequence");
    return response.array(packet.meta.entries, "entries").map((row) =>
      entryView(packet, row, sequence)
    );
  });
}

function optionalEntry(
  packet: Packet,
  value: unknown,
): xdr.LedgerEntry | undefined {
  return value == null
    ? undefined
    : xdr.LedgerEntry.fromXDR(response.blob(packet, value));
}

function location(
  value: unknown,
  entry: xdr.LedgerEntry | undefined,
): "resident" | "archive" | "missing" {
  const result = value === undefined && entry === undefined
    ? "missing"
    : response.variant(
      value,
      ["resident", "archive", "missing"],
      "entry location",
    );
  if ((result === "missing") !== (entry === undefined)) {
    throw new ERROR.BridgeFailure("Effect location and entry disagree");
  }
  return result;
}

/** Require a TTL record for every retained Soroban side and none for absent sides. */
function effectTtl(
  packet: Packet,
  key: xdr.LedgerKey,
  entry: xdr.LedgerEntry | undefined,
  value: unknown,
  lifetime: unknown,
): { entry?: xdr.LedgerEntry; liveUntil?: number } {
  const ttlEntry = optionalEntry(packet, value);
  const liveUntil = lifetime === undefined
    ? undefined
    : response.count(lifetime, "effect TTL");
  if (!entry) {
    if (ttlEntry !== undefined || liveUntil !== undefined) {
      throw new ERROR.BridgeFailure(
        "Missing effect side contains TTL metadata",
      );
    }
  } else {
    assertTtlEntry(key, ttlEntry, liveUntil);
  }
  return { entry: ttlEntry, liveUntil };
}

/** Decode real storage transitions separately from contract events. */
export function decodeStorageEffects(packet: Packet): StorageEffect[] {
  return response.array(packet.meta.effects, "effects").map((value) => {
    const row = response.object(value, "storage effect");
    const before = optionalEntry(packet, row.before);
    const after = optionalEntry(packet, row.after);
    const key = xdr.LedgerKey.fromXDR(response.blob(packet, row.key));
    if (before) assertEntryIdentity(key, before);
    if (after) assertEntryIdentity(key, after);
    const beforeTtl = effectTtl(
      packet,
      key,
      before,
      row.beforeTtlEntry,
      row.beforeLiveUntilLedger,
    );
    const afterTtl = effectTtl(
      packet,
      key,
      after,
      row.afterTtlEntry,
      row.afterLiveUntilLedger,
    );
    return {
      kind: response.variant(row.kind, [
        "created",
        "updated",
        "deleted",
        "extended",
        "restored",
        "archived",
        "discarded",
      ], "effect kind"),
      key,
      before,
      after,
      beforeTtlEntry: beforeTtl.entry,
      afterTtlEntry: afterTtl.entry,
      beforeLocation: location(row.beforeLocation, before),
      afterLocation: location(row.afterLocation, after),
      beforeLiveUntilLedger: beforeTtl.liveUntil,
      afterLiveUntilLedger: afterTtl.liveUntil,
    };
  });
}

function skipped(packet: Packet): SkippedStorageKey[] {
  return response.array(packet.meta.skipped ?? [], "skipped").map((value) => {
    const row = response.object(value, "skipped key");
    return {
      key: xdr.LedgerKey.fromXDR(response.blob(packet, row.key)),
      reason: response.variant(row.reason, [
        "live",
        "missing",
        "expired",
        "alreadyExtended",
        "notExpired",
        "notSoroban",
      ], "skip reason"),
    };
  });
}

/** Decode a successful payerless lifecycle simulation and the exact helper quote. */
export function decodeStorageSimulation(
  packet: Packet,
  context: response.ResponseContext,
): StorageSimulation {
  return response.decodeResponse(() => {
    response.requireSuccess(packet);
    const quote = response.quote(packet.meta.quote);
    const transactionData = xdr.SorobanTransactionData.fromXDR(
      response.blob(packet, packet.meta.transactionData),
    );
    if (transactionData.resourceFee !== quote.minimumResourceFee) {
      throw new ERROR.BridgeFailure(
        "Storage simulation transaction data and quote disagree",
      );
    }
    return {
      operation: response.variant(packet.meta.operation, [
        "restoreFootprint",
        "extendFootprintTtl",
      ], "storage operation"),
      basis: response.basis(packet, context),
      quote,
      minimumResourceFee: quote.minimumResourceFee,
      transactionData,
      effects: decodeStorageEffects(packet),
      packet,
    };
  });
}

/** Decode successful direct restore/extension without constructing a transaction payer. */
export function decodeStorageApply(
  packet: Packet,
  context: response.ResponseContext,
): StorageApplyReceipt {
  return response.decodeResponse(() => {
    response.requireSuccess(packet);
    const settlement = response.object(packet.meta.settlement, "settlement");
    return {
      operation: response.variant(packet.meta.operation, [
        "restoreFootprint",
        "extendFootprintTtl",
      ], "storage operation"),
      basis: response.basis(packet, context),
      effects: decodeStorageEffects(packet),
      skipped: skipped(packet),
      rentFee: response.amount(packet.meta.rentFee, "rentFee"),
      settlement: {
        kind: response.variant(settlement.kind, ["none"], "settlement"),
      },
      packet,
    };
  });
}

/** Decode explicitly modeled expiry maintenance, preserving the bounded remainder. */
export function decodeMaintenance(
  packet: Packet,
  context: response.ResponseContext,
): MaintenanceReceipt {
  return response.decodeResponse(() => ({
    maintenance: "deterministic-expiry-sweep",
    basis: response.basis(packet, context),
    effects: decodeStorageEffects(packet),
    skipped: skipped(packet),
    remainingEligible: response.count(
      packet.meta.remainingEligible,
      "remainingEligible",
    ),
    settlement: { kind: "none" },
    packet,
  }));
}
