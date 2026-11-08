import { hash, xdr } from "stellar-sdk";
import { copyEntryKeys, readEntries } from "@/env/core/entries.ts";
import { query } from "@/env/core/query.ts";
import { assertEntryIdentity } from "@/env/storage/entry-identity.ts";
import * as ERROR from "@/env/core/error.ts";
import type { CoreStorageEntry } from "@/env/core/types.ts";

/** Match Core query/RPC visibility without claiming placeholder archive TTLs are exact records. @internal */
export function rpcStorageEntries(
  views: readonly CoreStorageEntry[],
  keys: readonly string[],
) {
  return views.flatMap((view, index) => {
    if (view.state === "missing") return [];
    if (view.state === "expired" && !persistent(view.key)) return [];
    const ttl = view.state === "archived" || view.state === "expired"
      ? 0
      : view.liveUntilLedger;
    return [{
      key: keys[index],
      xdr: view.entry.data.toXdr("base64"),
      lastModifiedLedgerSeq: view.entry.lastModifiedLedgerSeq,
      ...(ttl === undefined ? {} : { liveUntilLedgerSeq: ttl }),
    }];
  });
}

/** Copy bounded storage keys; exact standalone TTL reads use readLedgerEntries. @internal */
export function copyStorageKeys(
  keys: readonly xdr.LedgerKey[],
): xdr.LedgerKey[] {
  const copied = copyEntryKeys(keys);
  if (copied.some((key) => key.type === "ttl")) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Storage inspection rejects standalone TTL keys; use readLedgerEntries.",
    );
  }
  return copied;
}

function persistent(key: xdr.LedgerKey): boolean {
  return key.type === "contractCode" ||
    (key.type === "contractData" &&
      key.value.durability === xdr.ContractDataDurability.persistent);
}

async function archived(
  port: number,
  key: xdr.LedgerKey,
  sequence: number,
  timeout: number,
): Promise<CoreStorageEntry> {
  const response = await query(
    port,
    key,
    sequence,
    timeout,
    2 * 1024 ** 2,
    "resolved",
  );
  const body = JSON.parse(response.body);
  if (
    response.status !== 200 || body.ledgerSeq !== sequence ||
    !Array.isArray(body.entries) || body.entries.length !== 1
  ) {
    throw new ERROR.INVALID_METADATA(
      "Native archive query changed ledger or cardinality.",
    );
  }
  const item = body.entries[0];
  if (item.state === "not-found" && item.entry === undefined) {
    return { state: "missing", key };
  }
  if (item.state !== "archived") {
    throw new ERROR.INVALID_METADATA(
      "Native resident and archive queries disagree.",
    );
  }
  const entry = xdr.LedgerEntry.fromXDR(item.entry, "base64");
  assertEntryIdentity(key, entry);
  if (entry.lastModifiedLedgerSeq > sequence) {
    throw new ERROR.INVALID_METADATA(
      "Native archive entry is newer than the queried ledger.",
    );
  }
  return { state: "archived", key, entry };
}

/** Inspect actual resident/TTL and hot-archive state within one held-ledger deadline. @internal */
export async function inspectEntries(
  port: number,
  keys: readonly xdr.LedgerKey[],
  sequence: number,
  timeoutMs: number,
): Promise<CoreStorageEntry[]> {
  const deadline = performance.now() + timeoutMs;
  const remaining = () => {
    const ms = Math.ceil(deadline - performance.now());
    if (ms <= 0) {
      throw new ERROR.ADMIN_FAILURE(
        "Native storage inspection deadline exceeded.",
      );
    }
    return ms;
  };
  try {
    const resident = await readEntries(port, keys, sequence, remaining());
    const result: CoreStorageEntry[] = [];
    for (const [index, key] of keys.entries()) {
      const entry = resident[index];
      if (!entry) {
        result.push(
          persistent(key)
            ? await archived(port, key, sequence, remaining())
            : { state: "missing", key },
        );
        continue;
      }
      if (key.type !== "contractData" && key.type !== "contractCode") {
        result.push({ state: "live", key, entry });
        continue;
      }
      const ttlKey = xdr.LedgerKey.ttl(
        new xdr.LedgerKeyTtl({ keyHash: hash(key.toXDR()) }),
      );
      const [ttlEntry] = await readEntries(
        port,
        [ttlKey],
        sequence,
        remaining(),
      );
      if (ttlEntry?.data.type !== "ttl") {
        throw new ERROR.INVALID_METADATA(
          "Resident contract storage has no exact TTL record.",
        );
      }
      const liveUntilLedger = ttlEntry.data.value.liveUntilLedgerSeq;
      result.push({
        state: liveUntilLedger >= sequence ? "live" : "expired",
        key,
        entry,
        ttlEntry,
        liveUntilLedger,
      });
    }
    return result;
  } catch (cause) {
    throw new ERROR.ADMIN_FAILURE(
      "Could not inspect exact native storage state.",
      cause,
    );
  }
}
