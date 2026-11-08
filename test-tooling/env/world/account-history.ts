import { Address, xdr } from "stellar-sdk";
import { b64 } from "@/env/engine/codec.ts";
import type { Packet } from "@/env/engine/wire.ts";
import * as ERROR from "@/env/error.ts";

/** Internal commit origin, selected by the owning adapter rather than RPC input. */
export type AccountTransactionKind =
  | "soroban"
  | "classic"
  | "classic-batch"
  | "ledger-batch";
/** Direct adapters and RPC-owned commits retain separate origins. @internal */
export type AccountCommitKind =
  | "direct"
  | AccountTransactionKind
  | `rpc-${AccountTransactionKind}`;

/** Exact native account transition; null denotes an explicitly absent account. @internal */
export interface AccountChange {
  /** Canonical account identity. */ address: string;
  /** Native entry before the commit. */ before: string | null;
  /** Native entry after the commit. */ after: string | null;
}

/** One atomic host commit that changed at least one account. @internal */
export interface AccountCommit {
  /** Contiguous journal identity. */ id: number;
  /** Native commit ledger. */ sequence: number;
  /** Owning operation family. */ kind: AccountCommitKind;
  /** Digest of the exact applied envelope for an ordinary RPC-owned commit.
   * Absent on legacy records and native batch commits. This is logical snapshot
   * consistency evidence, not an independently authenticated certificate. */
  envelopeSha256?: string;
  /** Exact native mixed-batch packet identity; required for RPC mixed batches. */
  batchSha256?: string;
  /** Exact changes ordered by account address. */ changes: AccountChange[];
}

/** A retained account-transition suffix anchored to the current native world. @internal */
export interface AccountHistory {
  /** Journal format. */ version: 1;
  /** Last discarded commit identity. */ base: number;
  /** Latest committed identity, including discarded history. */ head: number;
  /** Contiguous retained commits. */ commits: AccountCommit[];
}

/** Internal RPC ownership operations; callers receive detached history. */
export interface AccountHistoryPort {
  /** Start recording subsequent native commits, preserving an existing journal. */ enable(): void;
  /** Read the current journal, or null before recording starts. */ read():
    | AccountHistory
    | null;
  /** Discard only commits older than the first required identity. */ trim(
    first: number,
  ): void;
  /** Bind only the latest actual commit to its verified RPC operation family. */ bind(
    id: number,
    kind: AccountTransactionKind,
    envelopeSha256?: string,
    batchSha256?: string,
  ): void;
}

function invalid(message: string): never {
  throw new ERROR.SnapshotError(message);
}

function number(value: unknown, maximum = Number.MAX_SAFE_INTEGER): number {
  if (
    !Number.isSafeInteger(value) || (value as number) < 0 ||
    (value as number) > maximum
  ) invalid("Invalid account-history integer");
  return value as number;
}

function object(value: unknown, fields: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    invalid("Invalid account-history object");
  }
  const row = value as Record<string, unknown>;
  if (
    Object.keys(row).length !== fields.length ||
    fields.some((field) => !Object.hasOwn(row, field))
  ) {
    invalid("Unexpected account-history fields");
  }
  return row;
}

function address(entry: xdr.LedgerEntry): string {
  if (entry.data.type !== "account") invalid("History entry is not an account");
  return Address.fromScAddress(
    xdr.ScAddress.scAddressTypeAccount(entry.data.value.accountId),
  ).toString();
}

/** Read account entries from the exact exported native packet. @internal */
export function nativeAccounts(state: Packet): Map<string, string> {
  if (!Array.isArray(state.meta.entries)) {
    invalid("Missing native account inventory");
  }
  const accounts = new Map<string, string>();
  for (const item of state.meta.entries) {
    const row = item as { key: number; value: number };
    const keyBytes = state.blobs[number(row.key, state.blobs.length - 1)];
    const key = xdr.LedgerKey.fromXDR(keyBytes);
    if (key.type !== "account") continue;
    const value = state.blobs[number(row.value, state.blobs.length - 1)];
    const entry = xdr.LedgerEntry.fromXDR(value);
    const name = address(entry);
    if (
      entry.data.type !== "account" ||
      b64(key.value.accountId.toXDR()) !==
        b64(entry.data.value.accountId.toXDR()) ||
      b64(entry.toXDR()) !== b64(value) || accounts.has(name)
    ) {
      invalid("Native account inventory disagrees with its entry keys");
    }
    accounts.set(name, b64(value));
  }
  return accounts;
}

/** Begin an empty suffix at the current world, without inventing prior history. */
export function emptyAccountHistory(): AccountHistory {
  return { version: 1, base: 0, head: 0, commits: [] };
}

/** Append actual native diffs; no account change leaves the journal unchanged. */
export function appendAccountHistory(
  history: AccountHistory | null,
  before: Packet,
  after: Packet,
  kind: AccountCommitKind,
): AccountHistory | null {
  if (history === null) return null;
  const previous = nativeAccounts(before), current = nativeAccounts(after);
  const changes = [...new Set([...previous.keys(), ...current.keys()])].sort()
    .flatMap((name) => {
      const old = previous.get(name) ?? null, next = current.get(name) ?? null;
      return old === next ? [] : [{ address: name, before: old, after: next }];
    });
  if (changes.length === 0) return history;
  const id = number(history.head + 1);
  const sequence = number(
    (after.meta.config as { sequence: number }).sequence,
    0xffffffff,
  );
  return {
    ...history,
    head: id,
    commits: [...history.commits, { id, sequence, kind, changes }],
  };
}

/** Trim an already unneeded prefix without resetting cumulative identities. */
export function trimAccountHistory(
  history: AccountHistory,
  first: number,
): AccountHistory {
  number(first);
  if (first < history.base + 1 || first > history.head + 1) {
    invalid("Invalid account-history retention boundary");
  }
  return {
    ...history,
    base: first - 1,
    commits: history.commits.slice(first - history.base - 1),
  };
}

/** Mark the latest actual native commit after a model-owned application succeeds. */
export function bindAccountHistory(
  history: AccountHistory,
  id: number,
  kind: AccountTransactionKind,
  envelopeSha256?: string,
  batchSha256?: string,
): AccountHistory {
  checkBatchIdentity(kind === "ledger-batch", batchSha256);
  if (
    envelopeSha256 !== undefined &&
    (["classic-batch", "ledger-batch"].includes(kind) ||
      typeof envelopeSha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(envelopeSha256))
  ) {
    invalid("Invalid ordinary account-history envelope identity");
  }
  const last = history.commits.at(-1);
  if (id !== history.head || !last || last.id !== id || last.kind !== kind) {
    invalid("RPC binding does not identify the latest matching native commit");
  }
  return {
    ...history,
    commits: [...history.commits.slice(0, -1), {
      ...last,
      kind: `rpc-${kind}`,
      ...(envelopeSha256 === undefined ? {} : { envelopeSha256 }),
      ...(batchSha256 === undefined ? {} : { batchSha256 }),
    }],
  };
}

/** Mixed receipts must retain their complete identity; other families cannot carry it. */
function checkBatchIdentity(mixed: boolean, digest: unknown): void {
  if (
    mixed
      ? typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)
      : digest !== undefined
  ) {
    invalid("Invalid mixed account-history batch identity");
  }
}

function account(value: unknown, name: string, ledger: number): string | null {
  if (value === null) return null;
  if (typeof value !== "string") {
    invalid("Invalid account-history entry encoding");
  }
  const entry = xdr.LedgerEntry.fromXDR(value, "base64");
  if (
    entry.toXDR("base64") !== value || address(entry) !== name ||
    entry.lastModifiedLedgerSeq > ledger
  ) {
    invalid("Account-history entry disagrees with its commit");
  }
  return value;
}

/** Parse the ordered before/after entries belonging to one commit. */
function checkedChanges(
  values: readonly unknown[],
  sequence: number,
): AccountChange[] {
  let previous = "";
  return values.map((value): AccountChange => {
    const change = object(value, ["address", "before", "after"]);
    if (typeof change.address !== "string" || change.address <= previous) {
      invalid("Account-history changes must have unique ordered identities");
    }
    previous = change.address;
    const before = account(change.before, previous, sequence);
    const after = account(change.after, previous, sequence);
    if (before === after) {
      invalid("Account-history commit contains no account change");
    }
    return { address: previous, before, after };
  });
}

/** Optional identity fields are recognized only on non-null object records. */
function hasOwnIdentity(value: unknown, field: string): boolean {
  return value !== null && typeof value === "object" &&
    Object.hasOwn(value, field);
}

/** Parse one journal record without mixing packet validation with chain replay. */
function checkedCommit(
  value: unknown,
  expectedId: number,
  ledger: number,
): AccountCommit {
  const hasIdentity = hasOwnIdentity(value, "envelopeSha256");
  const hasBatch = hasOwnIdentity(value, "batchSha256");
  const commit = object(value, [
    "id",
    "sequence",
    "kind",
    "changes",
    ...(hasIdentity ? ["envelopeSha256"] : []),
    ...(hasBatch ? ["batchSha256"] : []),
  ]);
  if (
    hasIdentity &&
    (!["rpc-soroban", "rpc-classic"].includes(commit.kind as string) ||
      typeof commit.envelopeSha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(commit.envelopeSha256))
  ) {
    invalid("Invalid account-history envelope identity");
  }
  checkBatchIdentity(commit.kind === "rpc-ledger-batch", commit.batchSha256);
  const id = number(commit.id), sequence = number(commit.sequence, ledger);
  if (
    id !== expectedId ||
    ![
      "direct",
      "soroban",
      "classic",
      "classic-batch",
      "rpc-soroban",
      "rpc-classic",
      "rpc-classic-batch",
      "ledger-batch",
      "rpc-ledger-batch",
    ].includes(commit.kind as string) ||
    !Array.isArray(commit.changes) || commit.changes.length === 0
  ) {
    invalid("Invalid account-history commit");
  }
  return {
    id,
    sequence,
    kind: commit.kind as AccountCommitKind,
    changes: checkedChanges(commit.changes, sequence),
    ...(hasIdentity ? { envelopeSha256: commit.envelopeSha256 as string } : {}),
    ...(hasBatch ? { batchSha256: commit.batchSha256 as string } : {}),
  };
}

/** Replay exact before/after bytes backwards from the independently exported native world. */
function checkNativeContinuity(
  commits: readonly AccountCommit[],
  state: Packet,
): void {
  const current = nativeAccounts(state);
  for (const commit of [...commits].reverse()) {
    for (const change of commit.changes) {
      if ((current.get(change.address) ?? null) !== change.after) {
        invalid(
          "Account-history transition disagrees with the native state chain",
        );
      }
      if (change.before === null) current.delete(change.address);
      else current.set(change.address, change.before);
    }
  }
}

/** Validate the retained suffix and then independently replay it against native bytes. */
function checkedHistory(value: unknown, state: Packet): AccountHistory | null {
  if (value === null) return null;
  const row = object(value, ["version", "base", "head", "commits"]);
  const base = number(row.base), head = number(row.head);
  if (
    row.version !== 1 || head < base || !Array.isArray(row.commits) ||
    row.commits.length !== head - base
  ) {
    invalid("Invalid account-history suffix");
  }
  const ledger = number(
    (state.meta.config as { sequence: number }).sequence,
    0xffffffff,
  );
  const commits = row.commits.map((value, index) =>
    checkedCommit(value, base + index + 1, ledger)
  );
  checkNativeContinuity(commits, state);
  return { version: 1, base, head, commits };
}

/** Reject malformed journal XDR through the portable snapshot error boundary. */
export function validateAccountHistory(
  value: unknown,
  state: Packet,
): AccountHistory | null {
  try {
    return checkedHistory(value, state);
  } catch (cause) {
    if (cause instanceof ERROR.SnapshotError) throw cause;
    throw new ERROR.SnapshotError("Invalid account-transition history", cause);
  }
}
