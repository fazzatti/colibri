import type { LedgerEntry, LedgerKey } from "@/env/native-types.ts";
import * as ERROR from "@/env/error.ts";

function exact(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, item: unknown) => typeof item === "bigint" ? item.toString() : item,
  );
}

/** Require every native key field to identify the paired decoded entry exactly. */
export function assertEntryIdentity(key: LedgerKey, entry: LedgerEntry): void {
  if (key.type !== entry.data.type) {
    throw new ERROR.BridgeFailure("Ledger key and entry kinds differ");
  }
  // ConfigSettingEntry is a union whose wire discriminator differs in case
  // from the key struct's configSettingId field.
  const identity = key.type === "configSetting"
    ? { configSettingID: key.value.configSettingId.value }
    : key.value.toXdrObject();
  const value = entry.data.value.toXdrObject() as unknown as Record<
    string,
    unknown
  >;
  for (const [field, expected] of Object.entries(identity)) {
    if (exact(value[field]) !== exact(expected)) {
      throw new ERROR.BridgeFailure("Ledger entry belongs to a different key");
    }
  }
}
