import type { xdr } from "stellar-sdk";
import { hex, sha } from "@/env/engine/codec.ts";
import * as ERROR from "@/env/error.ts";

/** Check exact retained TTL provenance without constructing or replacing metadata. */
export function assertTtlEntry(
  key: xdr.LedgerKey,
  entry: xdr.LedgerEntry | undefined,
  liveUntil: number | undefined,
): void {
  const expiring = key.type === "contractCode" || key.type === "contractData";
  if (!expiring) {
    if (entry !== undefined || liveUntil !== undefined) {
      throw new ERROR.BridgeFailure("Nonexpiring entry contains TTL metadata");
    }
    return;
  }
  if (
    !entry || entry.data.type !== "ttl" ||
    !Number.isSafeInteger(liveUntil) || liveUntil! < 1 ||
    liveUntil! > 0xffffffff ||
    entry.data.value.liveUntilLedgerSeq !== liveUntil ||
    entry.lastModifiedLedgerSeq > liveUntil! ||
    hex(entry.data.value.keyHash.toBytes()) !== hex(sha(key.toXDR()))
  ) {
    throw new ERROR.BridgeFailure(
      "TTL entry disagrees with its key or lifetime",
    );
  }
}
