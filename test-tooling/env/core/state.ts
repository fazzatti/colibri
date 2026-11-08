import { Buffer } from "node:buffer";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { xdr } from "stellar-sdk";
import { coreEnvelopeHash } from "@/env/core/envelope.ts";
import * as ERROR from "@/env/core/error.ts";
import { ledger, transactionResult } from "@/env/core/metadata.ts";
import type {
  CoreCheckpoint,
  CoreStateFile,
  CoreStateSnapshot,
} from "@/env/core/types.ts";
import {
  canonical,
  digest,
  validateCheckpoint,
} from "@/env/core/validation.ts";

const MAX_BYTES = 128 * 1024 * 1024;
const MAX_FILES = 10000;
const database = /^core(?:-misc)?\.db(?:-(?:wal|shm))?$/;

function rpcStatePath(value: string): boolean {
  return /^rpc\/rpc\.sqlite(?:-(?:wal|shm))?$/.test(value) ||
    /^rpc\/captive\/captive-core\/stellar(?:-misc)?\.db(?:-(?:wal|shm))?$/.test(
      value,
    ) ||
    (value.startsWith("rpc/captive/captive-core/buckets/") &&
      !value.endsWith("/stellar-core.lock")) ||
    value.startsWith("history/");
}

function statePath(value: unknown): asserts value is string {
  if (
    typeof value !== "string" || value.length > 1024 ||
    !/^[a-zA-Z0-9._/-]+$/.test(value) ||
    value.split("/").some((part) => !part || part === "." || part === "..") ||
    !(database.test(value) || value.startsWith("buckets/") ||
      rpcStatePath(value)) ||
    value === "buckets/stellar-core.lock"
  ) throw new ERROR.INVALID_CHECKPOINT("Invalid physical Core state path.");
}

function decode(value: unknown): Buffer {
  if (
    typeof value !== "string" || value.length > Math.ceil(MAX_BYTES / 3) * 4
  ) {
    throw new ERROR.INVALID_CHECKPOINT("Invalid or oversized state file data.");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) {
    throw new ERROR.INVALID_CHECKPOINT("State data must be canonical base64.");
  }
  return bytes;
}

/** Read only a stopped world's database and bucket files, rejecting symlinks. */
export async function captureStateFiles(
  directory: string,
  rpc = false,
): Promise<CoreStateFile[]> {
  const files: CoreStateFile[] = [];
  let total = 0;
  async function visit(path: string): Promise<void> {
    const stat = await lstat(join(directory, path));
    if (
      stat.isDirectory() &&
      (path === "buckets" || path.startsWith("buckets/") ||
        path === "history" || rpcStatePath(path + "/"))
    ) {
      for (const child of (await readdir(join(directory, path))).sort()) {
        if (path.endsWith("buckets") && child === "stellar-core.lock") continue;
        await visit(`${path}/${child}`);
      }
      return;
    }
    statePath(path);
    if (
      !stat.isFile() || files.length >= MAX_FILES ||
      total + stat.size > MAX_BYTES
    ) {
      throw new ERROR.INVALID_CHECKPOINT(
        "Physical state requires bounded regular files.",
      );
    }
    const bytes = await readFile(join(directory, path));
    total += bytes.length;
    if (bytes.length !== stat.size || total > MAX_BYTES) {
      throw new ERROR.INVALID_CHECKPOINT(
        "Physical state changed while being captured.",
      );
    }
    files.push({
      path,
      dataBase64: bytes.toString("base64"),
      sha256: digest(bytes),
    });
  }
  for (
    const path of (await readdir(directory)).filter((name) =>
      database.test(name)
    ).sort()
  ) {
    await visit(path);
  }
  await visit("buckets");
  if (rpc) {
    await visit("history");
    for (
      const name of (await readdir(join(directory, "rpc"))).filter((name) =>
        /^rpc\.sqlite(?:-(?:wal|shm))?$/.test(name)
      ).sort()
    ) await visit(`rpc/${name}`);
    const captive = "rpc/captive/captive-core";
    for (
      const name of (await readdir(join(directory, captive))).filter((name) =>
        /^stellar(?:-misc)?\.db(?:-(?:wal|shm))?$/.test(name)
      ).sort()
    ) await visit(`${captive}/${name}`);
    await visit(`${captive}/buckets`);
  }
  requireDatabases(files, rpc);
  return files;
}

function requireDatabases(files: readonly CoreStateFile[], rpc = false): void {
  for (
    const required of [
      "core.db",
      "core-misc.db",
      ...(rpc
        ? [
          "rpc/rpc.sqlite",
          "rpc/captive/captive-core/stellar.db",
          "rpc/captive/captive-core/stellar-misc.db",
          "history/.well-known/stellar-history.json",
        ]
        : []),
    ]
  ) {
    if (!files.some((file) => file.path === required)) {
      throw new ERROR.INVALID_CHECKPOINT(
        `Physical state is missing ${required}.`,
      );
    }
  }
}

export function validateFiles(
  values: CoreStateFile[],
  rpc: boolean,
): { files: CoreStateFile[]; bytes: number } {
  let total = 0;
  const seen = new Set<string>();
  const files = values.map((file) => {
    statePath(file?.path);
    if (!rpc && rpcStatePath(file.path)) {
      throw new ERROR.INVALID_CHECKPOINT(
        "RPC state requires its exact manifest.",
      );
    }
    const bytes = decode(file.dataBase64);
    total += bytes.length;
    if (
      seen.has(file.path) || digest(bytes) !== file.sha256 || total > MAX_BYTES
    ) {
      throw new ERROR.INVALID_CHECKPOINT(
        "Duplicate, corrupt or oversized state file.",
      );
    }
    seen.add(file.path);
    return {
      path: file.path,
      dataBase64: file.dataBase64,
      sha256: file.sha256,
    };
  });
  requireDatabases(files, rpc);
  return { files, bytes: total };
}

function decodeRecords(
  values: string[],
  fileBytes: number,
): xdr.LedgerCloseMeta[] {
  let total = fileBytes;
  const records = values.map((value) => {
    const bytes = decode(value);
    total += bytes.length;
    if (total > MAX_BYTES) {
      throw new ERROR.INVALID_CHECKPOINT("Physical state exceeds 128 MiB.");
    }
    try {
      return xdr.LedgerCloseMeta.fromXDR(bytes);
    } catch (cause) {
      throw new ERROR.INVALID_CHECKPOINT(
        "Invalid physical-state ledger metadata.",
        cause,
      );
    }
  });
  return records;
}

/** Validate and detach every physical file and facade record before starting Core. */
export function validateState(value: unknown): {
  snapshot: CoreStateSnapshot;
  records: xdr.LedgerCloseMeta[];
} {
  if (!value || typeof value !== "object") {
    throw new ERROR.INVALID_CHECKPOINT(
      "Malformed physical Core state snapshot.",
    );
  }
  const input = value as CoreStateSnapshot;
  if (
    input.schema !== "colibri.core.state/1" || !Array.isArray(input.files) ||
    input.files.length > MAX_FILES || !Array.isArray(input.recordsXdr) ||
    !input.recordsXdr.length || input.recordsXdr.length > 100000
  ) {
    throw new ERROR.INVALID_CHECKPOINT(
      "Malformed physical Core state snapshot.",
    );
  }
  const checkpoint = validateCheckpoint(input.checkpoint);
  const validated = validateFiles(input.files, Boolean(checkpoint.rpcManifest));
  const files = validated.files;
  const records = decodeRecords(input.recordsXdr, validated.bytes);
  const latest = ledger(records.at(-1)!);
  if (
    latest.id !== checkpoint.ledgerHash ||
    records.some((record, index) =>
      index > 0 &&
      ledger(record).sequence !== ledger(records[index - 1]).sequence + 1
    )
  ) {
    throw new ERROR.INVALID_CHECKPOINT(
      "Physical-state ledger history does not match its checkpoint.",
    );
  }
  const body = {
    schema: "colibri.core.state/1" as const,
    checkpoint,
    recordsXdr: [...input.recordsXdr],
    files,
  };
  if (digest(canonical(body)) !== input.checksum) {
    throw new ERROR.INVALID_CHECKPOINT(
      "Physical Core state checksum does not match.",
    );
  }
  assertSettled(checkpoint, records);
  return { snapshot: { ...body, checksum: input.checksum }, records };
}

/** Reject process-memory mutations that cannot be reconstructed from physical files. */
export function assertSettled(
  checkpoint: CoreCheckpoint,
  records: readonly xdr.LedgerCloseMeta[],
): void {
  const envelopes = new Map<string, string>();
  const pending = new Set<string>();
  let upgradePending = false;
  for (const step of checkpoint.transcript) {
    if (step.kind === "upgrade") upgradePending = true;
    else if (step.kind === "close") upgradePending = false;
    else {
      const hash = coreEnvelopeHash(
        step.envelopeXdr,
        checkpoint.networkPassphrase,
      );
      envelopes.set(hash, step.envelopeXdr);
      if (step.status === "PENDING" || step.status === "DUPLICATE") {
        pending.add(hash);
      }
    }
  }
  for (const hash of pending) {
    if (
      transactionResult([...records], hash, envelopes).status === "NOT_FOUND"
    ) {
      throw new ERROR.INVALID_CHECKPOINT(
        "Cannot capture physical state with pending or unobserved queued transactions.",
      );
    }
  }
  if (upgradePending) {
    throw new ERROR.INVALID_CHECKPOINT(
      "Close the pending upgrade before capturing physical state.",
    );
  }
}

/** Materialize already-validated files only inside a newly owned empty world. */
export async function writeStateFiles(
  directory: string,
  files: readonly CoreStateFile[],
): Promise<void> {
  await mkdir(join(directory, "buckets"), { recursive: true, mode: 0o700 });
  for (const file of files) {
    await mkdir(dirname(join(directory, file.path)), {
      recursive: true,
      mode: 0o700,
    });
    await writeFile(
      join(directory, file.path),
      Buffer.from(file.dataBase64, "base64"),
      {
        flag: "wx",
        mode: 0o600,
      },
    );
  }
}
