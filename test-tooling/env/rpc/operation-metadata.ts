import { xdr } from "stellar-sdk";
import { b64 } from "@/env/engine/codec.ts";
import * as ERROR from "@/env/error.ts";
import { assertEntryIdentity } from "@/env/storage/entry-identity.ts";
import { assertTtlEntry } from "@/env/storage/ttl-entry.ts";
import type { StorageEffect } from "@/env/storage/types.ts";
import type { AppliedTransactionReceipt } from "@/env/transactions/types.ts";

/** Reject inconsistent restore effects instead of inventing missing ledger state. */
function restoredEntry(effect: StorageEffect, ledger: number): xdr.LedgerEntry {
  const { before, after } = effect;
  if (
    effect.kind !== "restored" || !before || !after ||
    effect.beforeLocation === "missing" || effect.afterLocation !== "resident"
  ) {
    throw new ERROR.BridgeFailure(
      "Restore metadata requires retained entry effects",
    );
  }
  assertEntryIdentity(effect.key, before);
  assertEntryIdentity(effect.key, after);
  const persistent = effect.key.type === "contractCode" ||
    (effect.key.type === "contractData" &&
      effect.key.value.durability.name === "persistent");
  const expectedModified = effect.beforeLocation === "archive"
    ? ledger
    : before.lastModifiedLedgerSeq;
  if (
    !persistent || b64(before.data.toXDR()) !== b64(after.data.toXDR()) ||
    b64(before.ext.toXDR()) !== b64(after.ext.toXDR()) ||
    after.lastModifiedLedgerSeq !== expectedModified
  ) {
    throw new ERROR.BridgeFailure(
      "Restore metadata disagrees with entry identity or phase",
    );
  }
  return after;
}

/** Restoration emits the exact resulting TTL record retained by the engine. */
function restoredTtl(effect: StorageEffect, ledger: number): xdr.LedgerEntry {
  const before = effect.beforeLiveUntilLedger,
    after = effect.afterLiveUntilLedger;
  if (
    !Number.isSafeInteger(before) || !Number.isSafeInteger(after) ||
    before! < 1 || before! >= ledger || after! < ledger || after! > 0xffffffff
  ) {
    throw new ERROR.BridgeFailure(
      "Restore metadata requires exact prior and resulting TTLs",
    );
  }
  assertTtlEntry(effect.key, effect.beforeTtlEntry, before);
  assertTtlEntry(effect.key, effect.afterTtlEntry, after);
  const expectedExt = effect.beforeLocation === "resident"
    ? effect.beforeTtlEntry!.ext
    : xdr.LedgerEntryExt.v0();
  if (
    effect.afterTtlEntry!.lastModifiedLedgerSeq !== ledger ||
    b64(effect.afterTtlEntry!.ext.toXDR()) !== b64(expectedExt.toXDR())
  ) {
    throw new ERROR.BridgeFailure(
      "Restored TTL disagrees with its modification ledger or storage phase",
    );
  }
  return effect.afterTtlEntry!;
}

/** Explicit extension changes only TTL metadata, preserving the prior record byte for byte. */
function extendedTtl(
  effect: StorageEffect,
  ledger: number,
): xdr.LedgerEntryChange[] {
  const { before, after, beforeTtlEntry, afterTtlEntry } = effect;
  if (
    effect.kind !== "extended" || !before || !after ||
    effect.beforeLocation !== "resident" ||
    effect.afterLocation !== "resident" ||
    b64(before.toXDR()) !== b64(after.toXDR())
  ) {
    throw new ERROR.BridgeFailure(
      "Extension metadata requires an unchanged resident entry",
    );
  }
  assertEntryIdentity(effect.key, before);
  assertTtlEntry(effect.key, beforeTtlEntry, effect.beforeLiveUntilLedger);
  assertTtlEntry(effect.key, afterTtlEntry, effect.afterLiveUntilLedger);
  if (
    !beforeTtlEntry || !afterTtlEntry ||
    effect.beforeLiveUntilLedger! < ledger ||
    effect.afterLiveUntilLedger! <= effect.beforeLiveUntilLedger! ||
    afterTtlEntry.lastModifiedLedgerSeq !== ledger ||
    b64(beforeTtlEntry.ext.toXDR()) !== b64(afterTtlEntry.ext.toXDR())
  ) {
    throw new ERROR.BridgeFailure(
      "Extension TTL metadata disagrees with its ledger transition",
    );
  }
  return [
    xdr.LedgerEntryChange.ledgerEntryState(beforeTtlEntry),
    xdr.LedgerEntryChange.ledgerEntryUpdated(afterTtlEntry),
  ];
}

/**
 * Project explicit restoration and extension from exact Rust ledger records.
 * Invocation forwards exact Rust operation XDR, including intermediate restoration phases.
 * Effect order is deterministic, but is not Core's unordered-map iteration contract.
 */
export function operationChanges(
  receipt: AppliedTransactionReceipt,
): xdr.LedgerEntryChange[] {
  if (receipt.operation === "invokeHostFunction") {
    return [...receipt.changes];
  }
  if (receipt.operation === "extendFootprintTtl") {
    return receipt.effects.flatMap((effect) =>
      extendedTtl(effect, receipt.basis.ledger)
    );
  }
  return receipt.effects.flatMap((effect) => {
    const entry = restoredEntry(effect, receipt.basis.ledger);
    const ttl = restoredTtl(effect, receipt.basis.ledger);
    return [
      xdr.LedgerEntryChange.ledgerEntryRestored(ttl),
      xdr.LedgerEntryChange.ledgerEntryRestored(entry),
    ];
  });
}
