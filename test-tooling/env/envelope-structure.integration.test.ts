import {
  assert,
  assertEquals,
  assertNotEquals,
  assertThrows,
} from "@std/assert";
import { xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { b64 } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import { BridgeFailure } from "@/env/error.ts";
import { pack, type Packet, unpack, WasmHost } from "@/env/engine/wire.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
assert(root, "Qualified private engines required");

const coreBinary = Deno.env.get("COLIBRI_STRUCTURE_CORE_BINARY");
const coreDirectory = Deno.env.get("COLIBRI_STRUCTURE_CORE_OUTPUT");
const coreResults: {
  protocol: number;
  name: string;
  accepted: boolean;
  bytes: number;
  exitCode: number;
}[] = [];

/** Optional actual-Core oracle; no ledger/configuration/database is started. */
async function compareCore(
  protocol: number,
  name: string,
  bytes: Uint8Array,
  accepted: boolean,
): Promise<void> {
  if (!coreBinary) return;
  assert(coreDirectory, "Core decoder output directory required");
  const stem = `${coreDirectory}/p${protocol}-${coreResults.length}`;
  await Deno.writeFile(stem + ".xdr", bytes);
  const output = await new Deno.Command(coreBinary, {
    args: [
      "print-xdr",
      "--filetype",
      "tx",
      "--raw",
      "--compact",
      stem + ".xdr",
    ],
    cwd: coreDirectory,
  }).output();
  await Deno.writeFile(stem + ".stdout", output.stdout);
  await Deno.writeFile(stem + ".stderr", output.stderr);
  const stdout = new TextDecoder().decode(output.stdout);
  const stderr = new TextDecoder().decode(output.stderr);
  // Core's printXdr catches decoding exceptions and runPrintXdr returns zero.
  // Exit zero alone therefore proves neither decoding nor protocol acceptance.
  assertEquals(output.code, 0, `${name}: Core command failed`);
  if (accepted) {
    assertEquals(
      stderr.includes("Could not decode with type 'tx'"),
      false,
      `${name}: ${stderr}`,
    );
    const decoded = JSON.parse(stdout);
    assert(
      decoded.TransactionEnvelope,
      `${name}: missing decoded Core envelope`,
    );
  } else {
    assertEquals(stdout.trim(), "", `${name}: unexpected decoded output`);
    assert(
      stderr.includes("Could not decode with type 'tx' :"),
      `${name}: ${stderr}`,
    );
  }
  coreResults.push({
    protocol,
    name,
    accepted,
    bytes: bytes.length,
    exitCode: output.code,
  });
  await Deno.writeTextFile(
    `${coreDirectory}/core-structural-results.json`,
    JSON.stringify(
      {
        scope:
          "Actual pinned Core C++ XDR decoder versus identical private Rust inputs; no Core ledger application or separate protocol startup claimed",
        results: coreResults,
      },
      null,
      2,
    ) + "\n",
  );
}

/** Replay original SDK-capture setup, stopping before its original application. */
async function capturedWorld(
  host: WasmHost,
  protocol: number,
): Promise<Packet> {
  const frames = await Deno.readFile(
    new URL(
      `../../_internal/env-engine/fixtures/cache-quote-p${protocol}.bin`,
      import.meta.url,
    ),
  );
  let offset = 0;
  while (offset < frames.length) {
    const length = new DataView(frames.buffer, frames.byteOffset + offset, 4)
      .getUint32(0, true);
    offset += 4;
    const input = unpack(frames.subarray(offset, offset + length));
    offset += length;
    if (input.meta.op === "apply_transaction") {
      assertEquals(offset, frames.length);
      return input;
    }
    host.request(input.meta, input.blobs);
  }
  throw new Error("Missing original signed apply frame");
}

function join(...parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function uint32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
}

function fingerprint(host: WasmHost): Uint8Array {
  const snapshot = host.request({ op: "export" });
  return pack(snapshot.meta, snapshot.blobs);
}

for (const [protocol, version] of [[28, "28-0-2"], [29, "29-0-1"]] as const) {
  const stem = `${root}/artifacts-p${protocol}/host-${version}`;
  const manifest = JSON.parse(
    await Deno.readTextFile(stem + ".json"),
  ) as EngineManifest;
  assertEquals(manifest.protocol, protocol);
  const compressed = await Deno.readFile(stem + ".wasm.gz");
  const profile = createEngineProfile(
    manifest,
    () => Promise.resolve(b64(compressed)),
  );
  describe(`Original envelope structural bounds P${protocol}`, () => {
    it("rejects malformed native XDR before application and preserves the valid signed control", async () => {
      const host = await WasmHost.create(await profile.load());
      try {
        const input = await capturedWorld(host, protocol);
        const original = input.blobs[0];
        const decoded = xdr.TransactionEnvelope.fromXDR(original);
        assert(decoded.type === "envelopeTypeTx");
        assertEquals(decoded.value.signatures.length, 1);
        const signatures = xdr.encodeArray(
          xdr.DecoratedSignature,
          decoded.value.signatures,
        );
        assertEquals(original.slice(-signatures.length), signatures);
        const body = original.slice(0, -signatures.length);
        const signature = decoded.value.signatures[0];
        assertEquals(signature.signature.toBytes().length, 64);
        const before = fingerprint(host);
        const validation = host.request({
          ...input.meta,
          op: "validate_transaction",
        }, input.blobs);
        assertEquals(validation.meta.accepted, true);
        await compareCore(protocol, "original signed envelope", original, true);
        assertEquals(fingerprint(host), before);
        const invalidTag = original.slice();
        invalidTag.set(uint32(0xffffffff));
        const malformed = new Map<string, Uint8Array>([
          ["empty envelope", new Uint8Array()],
          ["unknown envelope discriminator", invalidTag],
          ["truncated signature count", join(body, new Uint8Array(3))],
          [
            "21 signatures exceed native vector bound",
            join(
              body,
              uint32(21),
              ...Array.from({ length: 21 }, () => signature.toXDR()),
            ),
          ],
          [
            "signature length65 exceeds native opaque bound",
            join(
              body,
              uint32(1),
              signature.hint.toBytes(),
              uint32(65),
              new Uint8Array(68),
            ),
          ],
          [
            "truncated hint",
            join(body, uint32(1), signature.hint.toBytes().slice(0, 3)),
          ],
          [
            "truncated opaque length",
            join(body, uint32(1), signature.hint.toBytes(), new Uint8Array(3)),
          ],
          ["truncated signature bytes", original.slice(0, -1)],
          ["trailing complete XDR word", join(original, uint32(0))],
        ]);
        for (const [name, bytes] of malformed) {
          assertNotEquals(bytes, original, name);
          await compareCore(protocol, name, bytes, false);
          for (const op of ["validate_transaction", "apply_transaction"]) {
            assertThrows(
              () =>
                host.request({ ...input.meta, op, signatureValid: true }, [
                  bytes,
                  ...input.blobs.slice(1),
                ]),
              BridgeFailure,
              undefined,
              `${name}: ${op}`,
            );
            assertEquals(
              fingerprint(host),
              before,
              `${name}: no account/storage/sequence/fee effects`,
            );
          }
        }
        for (const count of [0, 20]) {
          const bytes = join(
            body,
            uint32(count),
            ...Array.from({ length: count }, () => signature.toXDR()),
          );
          await compareCore(
            protocol,
            `legal signature count${count}`,
            bytes,
            true,
          );
          // Structurally legal counts reach native authorization, which rejects
          // missing or repeated proofs rather than treating them as extra weight.
          for (const op of ["validate_transaction", "apply_transaction"]) {
            const rejected = host.request({
              ...input.meta,
              op,
              signatureValid: true,
            }, [bytes, ...input.blobs.slice(1)]);
            assertEquals(rejected.meta.accepted, false);
            if (op === "apply_transaction") {
              assertEquals(rejected.meta.phase, "rejected");
            }
            const result = xdr.TransactionResult.fromXDR(
              rejected.blobs[Number(rejected.meta.transactionResult)],
            );
            assertEquals(
              result.result.type,
              count === 0 ? "txBadAuth" : "txBadAuthExtra",
            );
            assertEquals(result.feeCharged, 0n);
            assertEquals(fingerprint(host), before);
          }
        }
        const recovered = host.request(input.meta, input.blobs);
        assertEquals(recovered.meta.success, true);
        assertNotEquals(fingerprint(host), before);
      } finally {
        host.dispose();
      }
    });
  });
}
