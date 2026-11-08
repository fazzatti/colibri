/** Signed-payload opaque64/65 and key tags, raw Rust against pinned Core XDR. */
import { assert, assertEquals, assertThrows } from "@std/assert";
import { xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { b64 } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import { BridgeFailure } from "@/env/error.ts";
import { pack, type Packet, unpack, WasmHost } from "@/env/engine/wire.ts";
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const core = Deno.env.get("COLIBRI_STRUCTURE_CORE_BINARY");
const output = Deno.env.get("COLIBRI_PAYLOAD_WIRE_CORE_OUTPUT");
assert(root, "Qualified private profiles required");
const { describe, it } = recordColibriTests(import.meta.url);
const corpus = JSON.parse(
  await Deno.readTextFile(
    new URL(
      import.meta.resolve(
        "colibri-internal/env-engine/fixtures/soroban-v2-public-core-reference.json",
      ),
    ),
  ),
) as { cases: { protocol: number; name: string; envelopeHex: string }[] };
const observations: Record<string, unknown>[] = [];
async function compare(
  protocol: number,
  name: string,
  bytes: Uint8Array,
  accepted: boolean,
) {
  if (!core) return;
  assert(output);
  const stem = `${output}/p${protocol}-${name}`;
  await Deno.writeFile(stem + ".xdr", bytes);
  const result = await new Deno.Command(core, {
    args: [
      "print-xdr",
      "--filetype",
      "tx",
      "--raw",
      "--compact",
      stem + ".xdr",
    ],
    cwd: output,
  }).output();
  await Deno.writeFile(stem + ".stdout", result.stdout);
  await Deno.writeFile(stem + ".stderr", result.stderr);
  assertEquals(result.code, 0);
  const stdout = new TextDecoder().decode(result.stdout),
    stderr = new TextDecoder().decode(result.stderr);
  if (accepted) {
    assert(JSON.parse(stdout).TransactionEnvelope);
    assertEquals(stderr.includes("Could not decode with type 'tx'"), false);
  } else {
    assertEquals(stdout.trim(), "");
    assert(stderr.includes("Could not decode with type 'tx' :"));
  }
  observations.push({
    protocol,
    name,
    bytes: bytes.length,
    coreDecoded: accepted,
  });
  await Deno.writeTextFile(
    `${output}/results.json`,
    JSON.stringify(
      {
        scope:
          "Pinned C++ decoder and identical raw Rust bytes; no Core ledger application claimed",
        observations,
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
      `../../../_internal/env-engine/fixtures/cache-quote-p${protocol}.bin`,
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

const fingerprint = (host: WasmHost) => {
  const p = host.request({ op: "export" });
  return pack(p.meta, p.blobs);
};
for (const [protocol, version] of [[28, "28-0-2"], [29, "29-0-1"]] as const) {
  const stem = `${root}/artifacts-p${protocol}/host-${version}`;
  const manifest = JSON.parse(
    await Deno.readTextFile(stem + ".json"),
  ) as EngineManifest;
  const compressed = await Deno.readFile(stem + ".wasm.gz");
  const profile = createEngineProfile(
    manifest,
    () => Promise.resolve(b64(compressed)),
  );
  describe(`Raw signed-payload key boundaries P${protocol}`, () => {
    it("accepts the Core64-byte wire control and rejects over-limit/unknown key forms atomically in Rust", async () => {
      const row = corpus.cases.find((r) =>
        r.protocol === protocol && r.name === "extra-payload64"
      );
      assert(row);
      const original = Uint8Array.from(
        row.envelopeHex.match(/../g)!,
        (part) => parseInt(part, 16),
      );
      const envelope = xdr.TransactionEnvelope.fromXDR(original);
      assert(
        envelope.type === "envelopeTypeTx" &&
          envelope.value.tx.cond.type === "precondV2",
      );
      const key = envelope.value.tx.cond.value.extraSigners.find((candidate) =>
        candidate.type === "signerKeyTypeEd25519SignedPayload"
      );
      assert(key?.type === "signerKeyTypeEd25519SignedPayload");
      assertEquals(key.value.payload.length, 64);
      const encoded = key.toXDR();
      const matches = Array.from({
        length: original.length - encoded.length + 1,
      }, (_, offset) => offset).filter((offset) =>
        encoded.every((byte, i) => original[offset + i] === byte)
      );
      assertEquals(matches.length, 1);
      const offset = matches[0], end = offset + encoded.length;
      assertEquals(
        new DataView(original.buffer).getUint32(offset + 36, false),
        64,
      );
      const oversized = new Uint8Array(original.length + 4);
      oversized.set(original.subarray(0, end));
      oversized[end] = 0x42;
      oversized.set(original.subarray(end), end + 4);
      new DataView(oversized.buffer).setUint32(offset + 36, 65, false);
      const unknown = original.slice();
      new DataView(unknown.buffer).setUint32(offset, 0x7fffffff, false);
      await compare(protocol, "payload64", original, true);
      const host = await WasmHost.create(await profile.load());
      try {
        const control = await capturedWorld(host, protocol),
          before = fingerprint(host);
        for (
          const [name, bytes] of [["payload65", oversized], [
            "unknown-key-tag",
            unknown,
          ]] as const
        ) {
          await compare(protocol, name, bytes, false);
          assertThrows(() => xdr.TransactionEnvelope.fromXDR(bytes));
          for (const op of ["validate_transaction", "apply_transaction"]) {
            assertThrows(
              () =>
                host.request({ ...control.meta, op, signatureValid: true }, [
                  bytes,
                  ...control.blobs.slice(1),
                ]),
              BridgeFailure,
            );
            assertEquals(fingerprint(host), before);
          }
        }
        const recovered = host.request(control.meta, control.blobs);
        assertEquals(recovered.meta.success, true);
      } finally {
        host.dispose();
      }
    });
  });
}
