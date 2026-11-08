/** Native/WASM byte differential and raw ABI adversarial tests; no dependencies. */
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const protocol = process.argv[2] ?? "29";
assert(["28", "29"].includes(protocol), "select protocol 28 or 29");
const version = protocol === "29" ? "29.0.1" : "28.0.2";
const asset = resolve(
  repo,
  protocol === "29"
    ? "test-tooling/env/engine/artifacts"
    : "test-ledger-engines/engines",
  `host-${version.replaceAll(".", "-")}`,
);
const receipt = JSON.parse(readFileSync(`${asset}.json`, "utf8"));
const wasm = readFileSync(`${asset}.wasm`);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
assert.equal(sha(wasm), receipt.sha256);
const payload = readFileSync(`${asset}.ts`, "utf8").match(
  /gzipBase64: string =\s*"([^"]+)";/,
)[1];
const zipped = Buffer.from(payload, "base64");
assert.equal(sha(zipped), receipt.gzipSha256);
assert.deepEqual(gunzipSync(zipped), wasm);
const nativePath = resolve(
  process.argv[3] ??
    resolve(
      repo,
      `_internal/env-engine/target/protocol-${protocol}/release/colibri-env-native`,
    ),
);
assert.equal(sha(readFileSync(nativePath)), receipt.nativeDifferential.sha256);
for (const [source, digest] of Object.entries(receipt.sourceFiles)) {
  assert.equal(
    sha(readFileSync(resolve(repo, source))),
    digest,
    `source provenance ${source}`,
  );
}
const module = new WebAssembly.Module(wasm);
let calledImport = false;
const imports = {};
for (const item of WebAssembly.Module.imports(module)) {
  assert.equal(item.kind, "function", "unexpected engine import");
  (imports[item.module] ??= {})[item.name] = () => {
    calledImport = true;
    throw new Error(`Unexpected platform import ${item.module}.${item.name}`);
  };
}
const api = new WebAssembly.Instance(module, imports).exports;
const pack = (meta, blobs = []) => {
  const header = Buffer.from(
    JSON.stringify({ ...meta, blobLengths: blobs.map((b) => b.length) }),
  );
  const length = Buffer.alloc(4);
  length.writeUInt32LE(header.length);
  return Buffer.concat([length, header, ...blobs]);
};
const unpack = (bytes) => {
  const n = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .getUint32(0, true);
  const meta = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + n)));
  let offset = n + 4;
  const blobs = meta.blobLengths.map((length) => {
    const result = bytes.subarray(offset, offset + length);
    offset += length;
    return Buffer.from(result);
  });
  assert.equal(offset, bytes.length);
  return { meta, blobs };
};
const takeOutput = (packed) => {
  const pointer = Number(packed >> 32n);
  const length = Number(packed & 0xffffffffn);
  const bytes = Buffer.from(new Uint8Array(api.memory.buffer, pointer, length));
  api.env_free(pointer, length);
  return bytes;
};
const request = (bytes) => {
  const ptr = api.env_alloc(bytes.length);
  assert.notEqual(ptr, 0);
  new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes);
  try {
    return takeOutput(api.env_request(ptr, bytes.length));
  } finally {
    api.env_free(ptr, bytes.length);
  }
};
const retained = JSON.parse(
  readFileSync(
    resolve(repo, "_internal/env-engine/fixtures/replay-frames.json"),
    "utf8",
  ),
);
const frames = [];
const outputs = [];
const retainedExports = [];
for (const { input, expected } of retained.frames) {
  let frame = unpack(Buffer.from(input, "base64"));
  if (frame.meta.op === "import") {
    // The retained corpus resets to a preceding exported world. Prove that
    // relationship using its original bytes, then reset to the corresponding
    // fresh export; schema 1 lacks the TTL provenance required by schema 3.
    const { op: _op, ...snapshotMeta } = frame.meta;
    const prior = retainedExports.find(({ original }) =>
      JSON.stringify(original.meta) === JSON.stringify(snapshotMeta) &&
      original.blobs.length === frame.blobs.length &&
      original.blobs.every((blob, i) => blob.equals(frame.blobs[i]))
    );
    assert(prior, "retained import must exactly match a prior retained export");
    const fresh = unpack(prior.current);
    frame = { meta: { ...fresh.meta, op: "import" }, blobs: fresh.blobs };
  }
  frames.push(pack(frame.meta, frame.blobs));
  outputs.push(request(frames.at(-1)));
  if (frame.meta.op === "export") {
    retainedExports.push({
      original: unpack(Buffer.from(expected, "base64")),
      current: outputs.at(-1),
    });
  }
}
assert(
  outputs.every((o) => unpack(o).meta.ok),
  "all retained host operations should be valid bridge requests",
);
const originalWorld = outputs.at(-1);
const snapshot = unpack(originalWorld);
for (const schema of [1, 2]) {
  frames.push(pack({ ...snapshot.meta, op: "import", schema }, snapshot.blobs));
  outputs.push(request(frames.at(-1)));
  const rejected = unpack(outputs.at(-1)).meta;
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error, "INCOMPATIBLE_SNAPSHOT");
  frames.push(pack({ op: "export" }));
  outputs.push(request(frames.at(-1)));
  assert.deepEqual(outputs.at(-1), originalWorld, "old schema rejection is atomic");
}
const candidate = structuredClone(snapshot.meta);
candidate.op = "validate";
candidate.config.sequence += 20;
frames.push(pack(candidate, snapshot.blobs));
outputs.push(request(frames.at(-1)));
assert.equal(unpack(outputs.at(-1)).meta.ok, true);
frames.push(pack({ op: "export" }));
outputs.push(request(frames.at(-1)));
assert.deepEqual(
  outputs.at(-1),
  originalWorld,
  "validate must not commit the candidate",
);
for (const value of [-1, 0.5, 4294967296, "1"]) {
  const header = Buffer.from(
    JSON.stringify({ op: "export", blobLengths: [value] }),
  );
  const length = Buffer.alloc(4);
  length.writeUInt32LE(header.length);
  frames.push(Buffer.concat([length, header]));
  outputs.push(request(frames.at(-1)));
  assert.equal(unpack(outputs.at(-1)).meta.ok, false);
}
frames.push(pack({ op: "metadata" }));
outputs.push(request(frames.at(-1)));
const metadata = unpack(outputs.at(-1)).meta;
assert.equal(metadata.engine, receipt.engine);
assert.equal(metadata.protocol, Number(protocol));
assert.equal(metadata.bridgeVersion, 5);
assert.equal(metadata.snapshotSchema, 3);
assert.equal(metadata.modeledTransactionApplication, "single-source-soroban-v1");
assert.equal(metadata.interpreter, receipt.interpreter);
const nativeInput = Buffer.concat(frames.flatMap((frame) => {
  const length = Buffer.alloc(4);
  length.writeUInt32LE(frame.length);
  return [length, frame];
}));
const native = spawnSync(nativePath, [], {
  input: nativeInput,
  maxBuffer: 128 * 1024 * 1024,
});
assert.equal(native.status, 0, native.stderr?.toString());
let offset = 0;
for (let i = 0; i < outputs.length; i++) {
  const size = native.stdout.readUInt32LE(offset);
  offset += 4;
  assert.deepEqual(
    native.stdout.subarray(offset, offset + size),
    outputs[i],
    `native/WASM response ${i} differs`,
  );
  offset += size;
}
assert.equal(offset, native.stdout.length);
assert.equal(api.env_alloc(0), 0);
assert.equal(api.env_alloc(0xffffffff), 0);
assert.equal(unpack(takeOutput(api.env_request(1, 1))).meta.ok, false);
const requestBytes = pack({ op: "metadata" });
const pointer = api.env_alloc(requestBytes.length);
new Uint8Array(api.memory.buffer, pointer, requestBytes.length).set(
  requestBytes,
);
api.env_free(pointer, requestBytes.length + 1); // Refuse a mismatched free.
assert.equal(
  unpack(takeOutput(api.env_request(pointer, requestBytes.length))).meta.ok,
  true,
);
api.env_free(pointer, requestBytes.length);
api.env_free(pointer, requestBytes.length); // Refuse a double free.
assert.equal(
  unpack(takeOutput(api.env_request(pointer, requestBytes.length))).meta.ok,
  false,
);
assert.equal(
  calledImport,
  false,
  "tested host operations must not require platform entropy/glue",
);
for (
  const invalid of [Buffer.from([255, 255, 255, 255]), Buffer.from([1, 0])]
) {
  const result = spawnSync(nativePath, [], { input: invalid });
  assert.notEqual(result.status, 0);
  assert(!result.stderr.toString().includes("panicked"));
}
const report = {
  protocol: Number(protocol),
  engine: receipt.engine,
  wasmSha256: receipt.sha256,
  nativeSha256: receipt.nativeDifferential.sha256,
  responseFrames: outputs.length,
  nativeWasmByteIdentical: true,
  retainedSemanticFrames: retained.frames.length,
  retainedResetUsesExactFreshExport: true,
  olderSnapshotSchemasRejectedAtomically: [1, 2],
  abiAllocationGuards: true,
  metadataAndPayloadHashChecks: true,
  dryRunSnapshotValidation: true,
  malformedFramingRejected: true,
  nativeMalformedOuterFramesExitWithoutPanic: true,
  platformImportsCalled: false,
  runtime: process.version,
  limitations:
    "In-process host differential only; this is not a comparison against Core, RPC, Quickstart or browser execution.",
};
if (process.argv[4]) {
  writeFileSync(process.argv[4], JSON.stringify(report, null, 2) + "\n");
}
console.log(JSON.stringify(report, null, 2));
