import type { rpc } from "stellar-sdk";
import { b64 } from "@/env/engine/codec.ts";
import type { StorageEntryView } from "@/env/storage/types.ts";

/** Native observed wire extension omitted by the SDK17.2.1 response declaration. */
type LedgerEntryProjection =
  & NonNullable<rpc.Api.RawGetLedgerEntriesResponse["entries"]>[number]
  & {
    readonly extXdr: string;
  };

/** Project one Rust-validated location using the pinned RPC/Core query contract. @internal */
export function rpcLedgerEntry(
  view: StorageEntryView,
): LedgerEntryProjection[] {
  if (
    view.state === "missing" ||
    (view.state === "expired" && view.durability === "temporary")
  ) return [];
  // RPC retains persistent bytes after expiry, with the upstream archive TTL sentinel.
  const ttl = view.state === "live" ? view.liveUntilLedger : 0;
  return [{
    key: b64(view.key.toXDR()),
    xdr: b64(view.entry.data.toXDR()),
    extXdr: b64(view.entry.ext.toXDR()),
    lastModifiedLedgerSeq: view.entry.lastModifiedLedgerSeq,
    ...(ttl === undefined ? {} : { liveUntilLedgerSeq: ttl }),
  }];
}
