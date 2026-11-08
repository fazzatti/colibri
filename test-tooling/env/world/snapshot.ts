import { Keypair, xdr } from "stellar-sdk";
import {
  b64,
  hex,
  integer,
  sha,
  textOption,
  unb64,
} from "@/env/engine/codec.ts";
import * as ERROR from "@/env/error.ts";
import type { EngineProfile } from "@/env/engine/types.ts";
import type { HistoryEntry, HostConfig, Snapshot } from "@/env/world/types.ts";
import { pack, type Packet, unpack } from "@/env/engine/wire.ts";
import {
  type AccountHistory,
  validateAccountHistory,
} from "@/env/world/account-history.ts";

/** Validated logical snapshot payload used only after all outer fields are checked. */
export interface SnapshotPayload {
  schema: 4;
  backend: "portable";
  profile: { id: string; sha256: string; bridgeVersion: number };
  networkPassphrase: string;
  worldSeed: string;
  accountCounter: number;
  deployCounter: number;
  maxHistoryEntries: number;
  history: HistoryEntry[];
  accountHistory: AccountHistory | null;
  engine: string;
}
/** Validated restore material, prepared before committing host state. */
export interface RestoreMaterial {
  payload: SnapshotPayload;
  state: Packet;
  defaultSource: string;
}
const encoder = new TextEncoder();
const MAX_SNAPSHOT_BYTES = 24 * 1024 * 1024;
const MAX_HISTORY_BYTES = 2 * 1024 * 1024;

/** Keep the newest suffix within both entry and serialized ASCII history limits. */
export function retainHistory(
  entries: HistoryEntry[],
  maximum: number,
): HistoryEntry[] {
  let start = entries.length;
  let bytes = 1;
  while (start > 0 && entries.length - start < maximum) {
    const next = JSON.stringify(entries[start - 1]).length + 1;
    if (bytes + next > MAX_HISTORY_BYTES) break;
    bytes += next;
    start--;
  }
  return entries.slice(start);
}

/** Derive the test-only default source identity without retaining a secret key. */
export function defaultSource(seed: string): string {
  return Keypair.fromRawEd25519Seed(sha(encoder.encode(seed + ":source")))
    .publicKey();
}

/** Serialize a detached payload with a checksum over its exact JSON encoding. */
export function encodeSnapshot(payload: SnapshotPayload): Snapshot {
  const digest = hex(sha(encoder.encode(JSON.stringify(payload))));
  const bytes = encoder.encode(JSON.stringify({ digest, payload }));
  if (bytes.length > MAX_SNAPSHOT_BYTES) {
    throw new ERROR.SnapshotError("Snapshot exceeds 24 MiB");
  }
  return { bytes };
}

/** Encode the Rust world's binary packet for durable JSON snapshot persistence only. */
export function encodeState(state: Packet): string {
  return b64(pack(state.meta, state.blobs));
}

function history(value: unknown, maximum: number): HistoryEntry[] {
  if (!Array.isArray(value) || value.length > maximum) {
    throw new ERROR.SnapshotError("Invalid bounded snapshot history");
  }
  const rows = value.map((entry: unknown) => {
    const row = entry as HistoryEntry;
    if (!row || !Array.isArray(row.eventXdr)) {
      throw new ERROR.SnapshotError("Invalid snapshot event history");
    }
    const sequence = integer(row.sequence, "history.sequence", 0xffffffff);
    const eventXdr = row.eventXdr.map((value: unknown) => {
      if (typeof value !== "string") {
        throw new ERROR.SnapshotError("Invalid event encoding");
      }
      xdr.ContractEvent.fromXDR(unb64(value));
      return value;
    });
    return { sequence, eventXdr };
  });
  if (JSON.stringify(rows).length > MAX_HISTORY_BYTES) {
    throw new ERROR.SnapshotError("Snapshot history exceeds 2 MiB");
  }
  return rows;
}

function payloadShape(
  value: unknown,
  network: string,
  profile: EngineProfile,
): SnapshotPayload {
  const p = value as SnapshotPayload;
  if (
    !p || p.schema !== 4 || p.backend !== "portable" ||
    p.networkPassphrase !== network ||
    p.profile?.id !== profile.id || p.profile?.sha256 !== profile.sha256 ||
    p.profile?.bridgeVersion !== profile.bridgeVersion
  ) {
    throw new ERROR.SnapshotError(
      "Snapshot network, schema or exact engine differs",
    );
  }
  textOption(p.worldSeed, "snapshot.worldSeed");
  integer(p.accountCounter, "snapshot.accountCounter");
  integer(p.deployCounter, "snapshot.deployCounter");
  integer(p.maxHistoryEntries, "snapshot.maxHistoryEntries", 1000000);
  return { ...p, history: history(p.history, p.maxHistoryEntries) };
}

function stateNetwork(
  state: Packet,
  network: string,
  seed: string,
  profile: EngineProfile,
): void {
  const config = state.meta.config as HostConfig;
  if (
    state.meta.schema !== 3 || !config ||
    config.protocol !== profile.protocol ||
    JSON.stringify(config.network) !==
      JSON.stringify(Array.from(sha(encoder.encode(network)))) ||
    JSON.stringify(config.seed) !==
      JSON.stringify(Array.from(sha(encoder.encode(seed))))
  ) {
    throw new ERROR.SnapshotError(
      "Snapshot host identity disagrees with its outer identity",
    );
  }
}

/** Parse all JS-owned data and identity checks before any host import can mutate a world. */
export function decodeSnapshot(
  bytes: Uint8Array,
  network: string,
  profile: EngineProfile,
): RestoreMaterial {
  try {
    if (bytes.length > MAX_SNAPSHOT_BYTES) {
      throw new ERROR.SnapshotError("Snapshot exceeds 24 MiB");
    }
    const envelope = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    if (
      hex(sha(encoder.encode(JSON.stringify(envelope.payload)))) !==
        envelope.digest
    ) {
      throw new ERROR.SnapshotError("Snapshot checksum differs");
    }
    const payload = payloadShape(envelope.payload, network, profile);
    const state = unpack(unb64(payload.engine));
    stateNetwork(state, network, payload.worldSeed, profile);
    payload.accountHistory = validateAccountHistory(
      payload.accountHistory,
      state,
    );
    return { payload, state, defaultSource: defaultSource(payload.worldSeed) };
  } catch (cause) {
    throw new ERROR.SnapshotError(
      "Snapshot was rejected without changing the world",
      cause,
    );
  }
}
