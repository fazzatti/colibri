import { Buffer } from "node:buffer";
import { xdr } from "stellar-sdk";
import * as ERROR from "@/env/core/error.ts";
import { base64, hex, ledger } from "@/env/core/metadata.ts";
import { validateFiles, validateState } from "@/env/core/state.ts";
import type { CoreCheckpoint, CoreStateSnapshot } from "@/env/core/types.ts";
import type {
  CoreFixtureHead,
  CoreFixtureLedger,
  CoreFixtureSnapshot,
  CoreFixtureSnapshotInput,
} from "@/env/core/fixture-types.ts";
import { canonical, digest } from "@/env/core/validation.ts";

const MAX_BYTES = 128 * 1024 * 1024;

function invalid(message: string): never {
  throw new ERROR.INVALID_CHECKPOINT(message);
}

/** Decode a genuine header without constructing fictional LedgerCloseMeta. */
export function fixtureHead(value: string): CoreFixtureHead {
  try {
    if (typeof value !== "string" || value.length > 4096) {
      invalid("Invalid fixture header.");
    }
    const history = xdr.LedgerHeaderHistoryEntry.fromXDR(value, "base64");
    const header = history.header;
    const id = hex(history.hash.toXdrObject());
    if (base64(history.toXDR()) !== value || digest(header.toXDR()) !== id) {
      invalid("Fixture header encoding or hash does not match.");
    }
    return {
      kind: "fixture-checkpoint",
      id,
      sequence: header.ledgerSeq,
      protocolVersion: header.ledgerVersion,
      closeTime: String(header.scpValue.closeTime),
      headerXdr: base64(header.toXDR()),
      headerHistoryXdr: value,
      feePool: String(header.feePool),
      baseFee: header.baseFee,
      maxTxSetSize: header.maxTxSetSize,
    };
  } catch (cause) {
    if (cause instanceof ERROR.INVALID_CHECKPOINT) throw cause;
    throw new ERROR.INVALID_CHECKPOINT("Invalid fixture header XDR.", cause);
  }
}

/** Resolve the original runtime configuration without losing revision ancestry. */
export function fixtureConfiguration(
  value: CoreFixtureSnapshot,
): CoreCheckpoint {
  let previous = value.previous;
  while (previous.schema === "colibri.core.fixture-state/1") {
    previous = previous.previous;
  }
  return previous.checkpoint;
}

/** Current head; only actual subsequent closes carry metadata. */
export function fixtureLatest(value: CoreFixtureSnapshot): CoreFixtureLedger {
  const last = value.recordsXdr.at(-1);
  return last
    ? {
      ...ledger(xdr.LedgerCloseMeta.fromXDR(last, "base64")),
      kind: "closed-ledger",
    }
    : fixtureHead(value.checkpointHeaderXdr);
}

function validateRevision(
  previous: CoreStateSnapshot | CoreFixtureSnapshot,
  encoded: string,
): CoreFixtureHead {
  const prior = previous.schema === "colibri.core.state/1"
    ? ledger(xdr.LedgerCloseMeta.fromXDR(previous.recordsXdr.at(-1)!, "base64"))
    : fixtureLatest(previous);
  const checkpoint = previous.schema === "colibri.core.state/1"
    ? previous.checkpoint
    : fixtureConfiguration(previous);
  if (
    !checkpoint.rpcManifest ||
    checkpoint.manifest.testRuntime !== "colibri-overlay-v1"
  ) {
    invalid(
      "Fixture restoration requires an exact paired Core/RPC overlay runtime.",
    );
  }
  const latest = fixtureHead(encoded);
  if (
    latest.id === prior.id || latest.sequence !== prior.sequence ||
    latest.closeTime !== prior.closeTime ||
    latest.protocolVersion !== prior.protocolVersion
  ) {
    invalid(
      "A fixture revision must change its hash at the same ledger, time and protocol.",
    );
  }
  return latest;
}
function nextRecord(
  encoded: string,
  latest: CoreFixtureLedger,
  consume: (bytes: number) => void,
): CoreFixtureLedger {
  if (
    typeof encoded !== "string" || encoded.length > Math.ceil(MAX_BYTES / 3) * 4
  ) invalid("Invalid fixture ledger record.");
  const bytes = Buffer.from(encoded, "base64");
  consume(bytes.length);
  let record: xdr.LedgerCloseMeta;
  try {
    record = xdr.LedgerCloseMeta.fromXDR(bytes);
  } catch (cause) {
    throw new ERROR.INVALID_CHECKPOINT(
      "Invalid fixture ledger metadata.",
      cause,
    );
  }
  const next = ledger(record), header = record.value.ledgerHeader;
  if (
    bytes.toString("base64") !== encoded ||
    digest(header.header.toXDR()) !== next.id ||
    hex(header.header.previousLedgerHash.toXdrObject()) !== latest.id ||
    next.sequence !== latest.sequence + 1 ||
    BigInt(next.closeTime) <= BigInt(latest.closeTime)
  ) {
    invalid(
      "Fixture records must be consecutive actual closes descending from the checkpoint.",
    );
  }
  return { ...next, kind: "closed-ledger" };
}

/** Validate and detach a bounded fixture snapshot, including every parent revision. */
export function validateFixtureState(value: unknown): CoreFixtureSnapshot {
  let total = 0;
  function consume(bytes: number): void {
    total += bytes;
    if (total > MAX_BYTES) invalid("Fixture ancestry exceeds 128 MiB.");
  }
  function visit(
    value: unknown,
    depth: number,
  ): CoreFixtureSnapshot | CoreStateSnapshot {
    if (!value || typeof value !== "object" || depth > 16) {
      invalid("Invalid or excessive fixture ancestry.");
    }
    const input = value as CoreFixtureSnapshot | CoreStateSnapshot;
    if (input.schema === "colibri.core.state/1") {
      const parent = validateState(input).snapshot;
      consume(parent.files.reduce(
        (size, file) => size + Buffer.from(file.dataBase64, "base64").length,
        0,
      ));
      consume(parent.recordsXdr.reduce(
        (size, record) => size + Buffer.from(record, "base64").length,
        0,
      ));
      return parent;
    }
    if (
      input.schema !== "colibri.core.fixture-state/1" ||
      !Array.isArray(input.files) || input.files.length > 10000 ||
      !Array.isArray(input.recordsXdr) || input.recordsXdr.length > 100000
    ) {
      invalid("Malformed fixture snapshot.");
    }
    const previous = visit(input.previous, depth + 1);
    let latest: CoreFixtureLedger = validateRevision(
      previous,
      input.checkpointHeaderXdr,
    );
    const files = validateFiles(input.files, true);
    consume(files.bytes);
    for (const encoded of input.recordsXdr) {
      latest = nextRecord(encoded, latest, consume);
    }
    const body = {
      schema: "colibri.core.fixture-state/1" as const,
      previous,
      checkpointHeaderXdr: input.checkpointHeaderXdr,
      recordsXdr: [...input.recordsXdr],
      files: files.files,
    };
    if (digest(canonical(body)) !== input.checksum) {
      invalid("Fixture snapshot checksum does not match.");
    }
    return { ...body, checksum: input.checksum };
  }
  const result = visit(value, 0);
  if (result.schema !== "colibri.core.fixture-state/1") {
    invalid("An explicit fixture snapshot is required.");
  }
  return result;
}

/**
 * Package exact stopped files from a qualified fixture producer. This validates
 * integrity and revision history; actual Core/RPC identity is checked on restore.
 * It does not execute a host call or manufacture native database contents.
 */
export function createCoreFixtureSnapshot(
  input: CoreFixtureSnapshotInput,
): CoreFixtureSnapshot {
  const body = {
    schema: "colibri.core.fixture-state/1" as const,
    ...input,
    recordsXdr: [],
  };
  return validateFixtureState({ ...body, checksum: digest(canonical(body)) });
}
