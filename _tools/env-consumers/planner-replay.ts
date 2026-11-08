/** Test-only replay assertions for fresh, distinct-bid restoration proposals. */
import {
  AssertionError,
  deepStrictEqual,
  ok,
  rejects,
  strictEqual,
} from "node:assert";
import { createHash } from "node:crypto";
import {
  ERROR_TTO_RPC,
  type RpcModel,
  type RpcSnapshot,
} from "@colibri/test-tooling/env/rpc";
import { rpc, Transaction, TransactionBuilder, xdr } from "stellar-sdk";

type JsonObject = Record<string, unknown>;
type Frame = { meta: JsonObject; blobs: Uint8Array[] };
const object = (value: unknown): JsonObject => {
  ok(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as JsonObject;
};
const hash = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");
const bytes = (value: unknown): Uint8Array => {
  strictEqual(typeof value, "string");
  const result = new Uint8Array(Buffer.from(value as string, "base64"));
  strictEqual(Buffer.from(result).toString("base64"), value);
  return result;
};
const jsonBytes = (value: unknown): Uint8Array =>
  new TextEncoder().encode(JSON.stringify(value));

/** Read the complete frame, including every blob and any unexpected metadata. */
function frame(raw: Uint8Array): Frame {
  ok(raw.length >= 4 && raw.length <= 16 * 1024 * 1024);
  const length = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
    .getUint32(0, true);
  ok(length <= 2 * 1024 * 1024 && length <= raw.length - 4);
  const meta = object(
    JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        raw.subarray(4, 4 + length),
      ),
    ),
  );
  const lengths = meta.blobLengths;
  ok(Array.isArray(lengths) && lengths.length <= 65536);
  let offset = 4 + length;
  const blobs = lengths.map((n: unknown) => {
    ok(
      typeof n === "number" && Number.isSafeInteger(n) && n >= 0 &&
        n <= raw.length - offset,
    );
    const result = raw.slice(offset, offset + n);
    offset += n;
    return result;
  });
  strictEqual(offset, raw.length, "no trailing proof bytes");
  return { meta, blobs };
}

function pack(value: Frame): Uint8Array {
  const header = jsonBytes({
    ...value.meta,
    blobLengths: value.blobs.map((b) => b.length),
  });
  const out = new Uint8Array(
    4 + header.length + value.blobs.reduce((n, b) => n + b.length, 0),
  );
  new DataView(out.buffer).setUint32(0, header.length, true);
  out.set(header, 4);
  let offset = 4 + header.length;
  for (const blob of value.blobs) {
    out.set(blob, offset);
    offset += blob.length;
  }
  return out;
}

function material(snapshot: RpcSnapshot) {
  const encoded = object(
    JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(snapshot.env.bytes),
    ),
  );
  const payload = object(encoded.payload);
  strictEqual(
    encoded.digest,
    hash(jsonBytes(payload)),
    "exact snapshot checksum",
  );
  strictEqual(snapshot.pending.length, 0);
  strictEqual(snapshot.ledgers.length, 1, "one fresh proposal in this fixture");
  const ledger = snapshot.ledgers[0];
  const raw = bytes(ledger.ledgerBatch);
  const batch = frame(raw);
  deepStrictEqual(pack(batch), raw, "forgery controls preserve frame encoding");
  strictEqual(batch.meta.kind, "native-ledger-batch");
  strictEqual(batch.meta.witness, 0);
  const commits = object(payload.accountHistory).commits;
  ok(Array.isArray(commits));
  strictEqual(commits.length, 1);
  const commit = object(commits[0]);
  strictEqual(commit.id, ledger.accountCommit);
  strictEqual(commit.kind, "rpc-ledger-batch");
  strictEqual(commit.batchSha256, hash(raw), "journal binds the entire proof");
  ok(batch.blobs.length > 0);
  const witness = frame(batch.blobs[0]);
  deepStrictEqual(
    pack(witness),
    batch.blobs[0],
    "preserve inner witness encoding",
  );
  const context = object(witness.meta.ledgerBatch);
  strictEqual(context.kind, "native-ledger-batch-v1");
  deepStrictEqual(context.classicAllocationTieKeys, []);
  const originals = context.envelopes;
  const trace = context.sorobanAllocationTieKeys;
  const rows = batch.meta.rows;
  ok(Array.isArray(originals) && Array.isArray(trace) && Array.isArray(rows));
  strictEqual(trace.length, originals.length);
  strictEqual(rows.length, originals.length);
  strictEqual(new Set(trace).size, trace.length);
  for (const key of trace) {
    ok(typeof key === "string" && /^(0|[1-9][0-9]*)$/.test(key));
    ok(BigInt(key) < 2n ** 64n);
  }
  const bids: string[] = [];
  for (const [i, index] of originals.entries()) {
    ok(
      Number.isSafeInteger(index) && index >= 0 && index < witness.blobs.length,
    );
    const tx = TransactionBuilder.fromXDR(
      Buffer.from(witness.blobs[index]).toString("base64"),
      String(payload.networkPassphrase),
    );
    ok(
      tx instanceof Transaction,
      "fee-bump comparison requires separate evidence",
    );
    strictEqual(tx.operations.length, 1);
    strictEqual(tx.operations[0].type, "restoreFootprint");
    const matching: JsonObject[] = rows.map((row: unknown) => object(row))
      .filter((row) => row.inputIndex === i);
    strictEqual(matching.length, 1);
    const row = matching[0];
    strictEqual(row.market, "soroban");
    strictEqual(row.phase, "applied");
    strictEqual(row.success, true);
    strictEqual(typeof row.bid, "string");
    const bid = row.bid as string;
    strictEqual(
      BigInt(tx.fee) - BigInt(bid),
      100000n,
      "unchanged resource allowance",
    );
    bids.push(bid);
  }
  strictEqual(
    new Set(bids).size,
    bids.length,
    "equal-fee selection is outside this comparison",
  );
  return { encoded, payload, commit, batch, witness, context };
}

/**
 * R07 permits fresh proposer allocation choices; R09/T65/T66 still require
 * exact historical restore. This assertion is only for the distinct-bid,
 * single-ledger restoration stress fixture, before any proposal existed.
 * It validates both complete proofs and permits no opaque-byte exclusions.
 */
export async function assertFreshDistinctBidReplay(
  model: RpcModel,
  expected: RpcSnapshot,
  actual: RpcSnapshot,
): Promise<void> {
  const before = material(expected), after = material(actual);
  deepStrictEqual(
    after.batch.meta,
    before.batch.meta,
    "all result/fee/order metadata",
  );
  deepStrictEqual(
    after.batch.blobs.slice(1),
    before.batch.blobs.slice(1),
    "all results, fees, events and application bytes",
  );
  deepStrictEqual(
    after.witness.blobs,
    before.witness.blobs,
    "all original inputs and native prestate",
  );
  const comparableWitness = structuredClone(after.witness.meta);
  object(comparableWitness.ledgerBatch).sorobanAllocationTieKeys =
    before.context.sorobanAllocationTieKeys;
  deepStrictEqual(
    comparableWitness,
    before.witness.meta,
    "only fresh Soroban allocation keys may differ",
  );
  const comparablePayload = structuredClone(after.payload);
  const commits = object(comparablePayload.accountHistory).commits;
  ok(Array.isArray(commits));
  object(commits[0]).batchSha256 = before.commit.batchSha256;
  deepStrictEqual(
    comparablePayload,
    before.payload,
    "exact native state and complete account history",
  );
  const comparableEncoded = structuredClone(after.encoded);
  comparableEncoded.payload = before.payload;
  comparableEncoded.digest = before.encoded.digest;
  deepStrictEqual(
    comparableEncoded,
    before.encoded,
    "all snapshot envelope fields",
  );
  const comparableRpc = structuredClone(actual);
  comparableRpc.env = { ...comparableRpc.env, bytes: expected.env.bytes };
  comparableRpc.ledgers[0].ledgerBatch = expected.ledgers[0].ledgerBatch;
  deepStrictEqual(
    comparableRpc,
    expected,
    "all RPC state, results and history",
  );
  // Matching invalid proofs must not pass, even if their outer hashes agree.
  for (const snapshot of [expected, actual]) {
    await model.restore(snapshot);
    deepStrictEqual(
      await model.snapshot(),
      snapshot,
      "completed snapshot restores byte-for-byte",
    );
  }
}

/** Rebind a deliberately forged test proof so validation must inspect its body. */
function rebind(
  snapshot: RpcSnapshot,
  change: (batch: Frame, witness: Frame) => void,
): void {
  const data = material(snapshot);
  change(data.batch, data.witness);
  data.batch.blobs[0] = pack(data.witness);
  const raw = pack(data.batch);
  snapshot.ledgers[0].ledgerBatch = Buffer.from(raw).toString("base64");
  data.commit.batchSha256 = hash(raw);
  snapshot.env = {
    bytes: jsonBytes({
      digest: hash(jsonBytes(data.payload)),
      payload: data.payload,
    }),
  };
}

/** Permanent negative controls: reject semantic changes and self-consistent forgeries. */
export async function rejectReplayMutations(
  model: RpcModel,
  expected: RpcSnapshot,
  actual: RpcSnapshot,
): Promise<string[]> {
  const cases: [string, (value: RpcSnapshot) => void][] = [
    ["fee", (s) => {
      const row = s.ledgers[0].transactions[0];
      const result = xdr.TransactionResult.fromXDR(row.resultXdr, "base64")
        .toXdrObject();
      result.feeCharged += 1n;
      row.resultXdr = xdr.TransactionResult.fromXdrObject(result).toXDR(
        "base64",
      );
    }],
    ["result", (s) => {
      s.ledgers[0].transactions[0].status = rpc.Api.GetTransactionStatus.FAILED;
    }],
    ["event", (s) => {
      s.ledgers[0].events.push({
        ...s.ledgers[0].events[0],
        id: "unexpected-event",
        topic: [],
      });
    }],
    ["checksum", (s) => {
      s.env.bytes[12] ^= 1;
    }],
    ["unexpected-env-field", (s) => {
      Object.assign(s.env, { unexpected: true });
    }],
    ["unexpected-snapshot-envelope-field", (s) => {
      const encoded = object(JSON.parse(new TextDecoder().decode(s.env.bytes)));
      encoded.unexpected = true;
      s.env = { ...s.env, bytes: jsonBytes(encoded) };
    }],
    ["state-with-valid-checksum", (s) => {
      const encoded = object(JSON.parse(new TextDecoder().decode(s.env.bytes)));
      const payload = object(encoded.payload);
      payload.accountCounter = Number(payload.accountCounter) + 1;
      s.env = {
        bytes: jsonBytes({ digest: hash(jsonBytes(payload)), payload }),
      };
    }],
    ["native-state-with-valid-checksum", (s) => {
      const encoded = object(JSON.parse(new TextDecoder().decode(s.env.bytes)));
      const payload = object(encoded.payload);
      const native = frame(bytes(payload.engine));
      const config = object(native.meta.config);
      config.base_fee = String(BigInt(String(config.base_fee)) + 1n);
      payload.engine = Buffer.from(pack(native)).toString("base64");
      s.env = {
        bytes: jsonBytes({ digest: hash(jsonBytes(payload)), payload }),
      };
    }],
    ["proof-binding", (s) => {
      const raw = bytes(s.ledgers[0].ledgerBatch);
      raw[raw.length - 1] ^= 1;
      s.ledgers[0].ledgerBatch = Buffer.from(raw).toString("base64");
    }],
    ["unexpected-witness-field", (s) =>
      rebind(s, (_b, w) => {
        object(w.meta.ledgerBatch).unexpected = true;
      })],
    ["fee-metadata-with-valid-bindings", (s) =>
      rebind(s, (b) => {
        b.meta.feePoolDelta = String(BigInt(String(b.meta.feePoolDelta)) + 1n);
      })],
  ];
  const accepted: string[] = [];
  for (const [name, mutate] of cases) {
    const forged = structuredClone(actual);
    mutate(forged);
    await rejects(
      () => assertFreshDistinctBidReplay(model, expected, forged),
      (error: unknown) =>
        error instanceof AssertionError ||
        error instanceof ERROR_TTO_RPC.INVALID_SNAPSHOT,
      name,
    );
    accepted.push(name);
  }
  const forged = structuredClone(actual);
  rebind(forged, (_b, w) => {
    const originals = object(w.meta.ledgerBatch).envelopes;
    ok(Array.isArray(originals));
    const original = w.blobs[Number(originals[0])];
    original[original.length - 1] ^= 1;
  });
  await rejects(
    () => assertFreshDistinctBidReplay(model, forged, forged),
    ERROR_TTO_RPC.INVALID_SNAPSHOT,
    "matching forged proofs require native validation",
  );
  accepted.push("matching-forged-proof");
  await model.restore(actual);
  deepStrictEqual(
    await model.snapshot(),
    actual,
    "negative controls leave exact valid state",
  );
  return accepted;
}
