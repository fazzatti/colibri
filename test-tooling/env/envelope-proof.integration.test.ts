import { assert, assertEquals, assertNotEquals } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { xdr } from "stellar-sdk";
import { host28Engine } from "@colibri/test-ledger-engines";
import { currentEngine } from "@/env/engine/profiles.ts";
import { pack, type Packet, unpack, WasmHost } from "@/env/engine/wire.ts";

const { describe, it } = recordColibriTests(import.meta.url);

async function capturedWorld(
  host: WasmHost,
  protocol: number,
): Promise<Packet> {
  // Original public SDK-signed capture bytes are immutable. No signing helper
  // or source-signature verifier participates in this Rust-boundary test.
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

function fingerprint(host: WasmHost): Uint8Array {
  const state = host.request({ op: "export" });
  return pack(state.meta, state.blobs);
}

describe("Env Rust envelope proof authority", () => {
  for (const profile of [host28Engine, currentEngine]) {
    it(`P${profile.protocol} verifies original SDK proofs without trusting adapter claims`, async () => {
      const host = await WasmHost.create(await profile.load());
      try {
        const input = await capturedWorld(host, profile.protocol);
        const snapshot = host.request({ op: "export" });
        const before = fingerprint(host);
        for (const claim of [undefined, false, true, "true", {}]) {
          host.request({ ...snapshot.meta, op: "import" }, snapshot.blobs);
          const meta = { ...input.meta };
          delete meta.signatureValid;
          if (claim !== undefined) meta.signatureValid = claim;
          const validation = host.request({
            ...meta,
            op: "validate_transaction",
          }, input.blobs);
          assertEquals(validation.meta.accepted, true);
          assertEquals(fingerprint(host), before);
          const applied = host.request(meta, input.blobs);
          assertEquals(applied.meta.phase, "applied");
          assertEquals(applied.meta.success, true);
          assertNotEquals(fingerprint(host), before);
        }
      } finally {
        host.dispose();
      }
    });

    it(`P${profile.protocol} rejects forged claims, corrupt proofs and unsigned body changes atomically`, async () => {
      const host = await WasmHost.create(await profile.load());
      try {
        const input = await capturedWorld(host, profile.protocol);
        const snapshot = host.request({ op: "export" });
        const before = fingerprint(host);
        for (
          const kind of ["signature", "hint", "missing", "duplicate", "fee"]
        ) {
          const wire = xdr.TransactionEnvelope.fromXDR(input.blobs[0])
            .toXdrObject();
          assert(wire.type === 2);
          const inner = wire.v1;
          if (kind === "signature") inner.signatures[0].signature[0] ^= 1;
          if (kind === "hint") inner.signatures[0].hint[0] ^= 1;
          if (kind === "missing") inner.signatures.length = 0;
          if (kind === "duplicate") inner.signatures.push(inner.signatures[0]);
          if (kind === "fee") inner.tx.fee += 1;
          const encoded = new Uint8Array(
            xdr.TransactionEnvelope.fromXdrObject(wire).toXDR(),
          );
          assertNotEquals(encoded, input.blobs[0], `Changed original ${kind}`);
          for (const op of ["validate_transaction", "apply_transaction"]) {
            host.request({ ...snapshot.meta, op: "import" }, snapshot.blobs);
            const rejected = host.request({
              ...input.meta,
              op,
              signatureValid: true,
            }, [encoded, ...input.blobs.slice(1)]);
            assertEquals(rejected.meta.accepted, false, kind);
            if (op === "apply_transaction") {
              assertEquals(rejected.meta.phase, "rejected");
            }
            const result = xdr.TransactionResult.fromXDR(
              rejected.blobs[Number(rejected.meta.transactionResult)],
            );
            assertEquals(
              result.result.type,
              kind === "duplicate" ? "txBadAuthExtra" : "txBadAuth",
              kind,
            );
            assertEquals(result.feeCharged, 0n);
            assertEquals(fingerprint(host), before);
          }
        }
        const recovered = host.request(input.meta, input.blobs);
        assertEquals(recovered.meta.success, true);
      } finally {
        host.dispose();
      }
    });
  }
});
