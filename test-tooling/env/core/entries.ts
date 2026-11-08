import { xdr } from "stellar-sdk";
import { query } from "@/env/core/query.ts";
import * as ERROR from "@/env/core/error.ts";
import { assertEntryIdentity } from "@/env/storage/entry-identity.ts";

/** Copy and validate a bounded request before it joins the world's queue. @internal */
export function copyEntryKeys(keys: readonly xdr.LedgerKey[]): xdr.LedgerKey[] {
  try {
    if (!Array.isArray(keys) || keys.length > 200) {
      throw new ERROR.INVALID_CONFIGURATION(
        "Native entry reads accept at most 200 keys.",
      );
    }
    return keys.map((key) => xdr.LedgerKey.fromXDR(key.toXDR()));
  } catch (cause) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Expected at most 200 native ledger keys.",
      cause,
    );
  }
}

/** Exact resident records, including TTLs; no archive lookup or synthesized metadata. @internal */
export async function readEntries(
  port: number,
  keys: readonly xdr.LedgerKey[],
  sequence: number,
  timeoutMs: number,
): Promise<(xdr.LedgerEntry | null)[]> {
  const deadline = performance.now() + timeoutMs;
  const results: (xdr.LedgerEntry | null)[] = [];
  try {
    for (const key of keys) {
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) {
        throw new ERROR.ADMIN_FAILURE("Native entry read deadline exceeded.");
      }
      const response = await query(
        port,
        key,
        sequence,
        remaining,
        2 * 1024 ** 2,
      );
      if (response.status !== 200) {
        throw new ERROR.ADMIN_FAILURE(
          `Native entry query returned ${response.status}.`,
        );
      }
      const body = JSON.parse(response.body);
      // Core omits entries altogether when its resident lookup finds no record.
      const entries = body.entries === undefined ? [] : body.entries;
      if (
        body.ledgerSeq !== sequence || !Array.isArray(entries) ||
        entries.length > 1
      ) {
        throw new ERROR.INVALID_METADATA(
          "Native entry query changed ledger or cardinality.",
        );
      }
      if (!entries.length) {
        results.push(null);
        continue;
      }
      const entry = xdr.LedgerEntry.fromXDR(entries[0].entry, "base64");
      assertEntryIdentity(key, entry);
      if (entry.lastModifiedLedgerSeq > sequence) {
        throw new ERROR.INVALID_METADATA(
          "Native entry is newer than the queried ledger.",
        );
      }
      results.push(entry);
    }
    return results;
  } catch (cause) {
    throw new ERROR.ADMIN_FAILURE(
      "Could not read exact native resident entries.",
      cause,
    );
  }
}
