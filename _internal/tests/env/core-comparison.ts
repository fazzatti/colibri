/** Independent Core comparison projections; no transaction validity/effect rules. */
import { assert } from "@std/assert";
import { xdr } from "stellar-sdk";

export const coreBytes = (value: string) =>
  Uint8Array.from(
    value.match(/../g) ?? [],
    (pair) => Number.parseInt(pair, 16),
  );

/** Preserve all bytes and per-key order; cross-key map iteration is not protocol ordering. */
export function coreChangeGroups(changes: readonly xdr.LedgerEntryChange[]) {
  const groups = new Map<string, string[]>();
  for (const change of changes) {
    const data = change.type === "ledgerEntryRemoved"
      ? change.value
      : change.value.data;
    assert(data.type === "account");
    const key = data.value.accountId.toXDR("base64");
    const group = groups.get(key) ?? [];
    group.push(change.toXDR("base64"));
    groups.set(key, group);
  }
  return Object.fromEntries([...groups].sort(([a], [b]) => a.localeCompare(b)));
}

/** Compare every native metadata field, normalizing only independent account-key map iteration. */
export function coreMetadata(value: xdr.TransactionMeta) {
  assert(value.type === "v4");
  return {
    ...value.value.toXdrObject(),
    txChangesBefore: coreChangeGroups(value.value.txChangesBefore),
    txChangesAfter: coreChangeGroups(value.value.txChangesAfter),
    operations: value.value.operations.map((op) => ({
      ...op.toXdrObject(),
      changes: coreChangeGroups(op.changes),
    })),
  };
}
