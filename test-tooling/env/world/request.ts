import type { Packet } from "@/env/engine/packet.ts";
import type { ResponseContext } from "@/env/engine/response.ts";
import type { LedgerKey } from "@/env/native-types.ts";
import type { AppliedTransactionReceipt } from "@/env/transactions/types.ts";

/** Guarded world services shared by native operation adapters. @internal */
export interface OperationWorld {
  atomic<T>(action: () => T): T;
  committed<T>(action: () => T): T;
  request(meta: Record<string, unknown>, blobs?: readonly Uint8Array[]): Packet;
  context(): ResponseContext;
  keyBlobs(keys: readonly LedgerKey[]): Uint8Array[];
  state(): Packet;
  networkPassphrase(): string;
  recordTransaction(receipt: AppliedTransactionReceipt): void;
}
