/** Public installed consumer: reject a malformed snapshot without losing its diagnostic. */
import { currentEngine, Env, EnvError } from "@colibri/test-tooling/env";
import { host28Engine } from "@colibri/test-ledger-engines";
import { hash } from "stellar-sdk";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
function equal(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) throw new Error(`Diagnostic consumer: ${label}`);
}
function base64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
  }
  return btoa(chunks.join(""));
}
function digest(bytes: Uint8Array): string {
  return Array.from(hash(bytes), (byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** Exercise actual bundled profiles through only published Env and SDK exports. */
export async function runDiagnosticConsumer() {
  const results = [];
  for (const profile of [host28Engine, currentEngine]) {
    const env = await Env.create({ profile, seed: "installed-diagnostic" });
    try {
      await env.accounts.create({
        name: "preserved",
        balanceStroops: 100_000_000n,
      });
      const before = await env.snapshots.export(await env.snapshots.capture());
      const envelope = JSON.parse(decoder.decode(before));
      const state = Uint8Array.from(
        atob(envelope.payload.engine),
        (c) => c.charCodeAt(0),
      );
      const size = new DataView(state.buffer).getUint32(0, true);
      const meta = JSON.parse(decoder.decode(state.subarray(4, 4 + size)));
      // Keep network/protocol identity valid so Rust rejects the malformed u64.
      // Equal-length op names keep the actual validate request at exactly 2 MiB.
      meta.op = "validate";
      meta.config.cpu_limit = "";
      const count = 2 * 1024 * 1024 -
        encoder.encode(JSON.stringify(meta)).length;
      meta.config.cpu_limit = "\x7f".repeat(count);
      const header = encoder.encode(JSON.stringify(meta));
      equal(header.length, 2 * 1024 * 1024, "maximum metadata request");
      const malformed = new Uint8Array(
        4 + header.length + state.length - 4 - size,
      );
      new DataView(malformed.buffer).setUint32(0, header.length, true);
      malformed.set(header, 4);
      malformed.set(state.subarray(4 + size), 4 + header.length);
      envelope.payload.engine = base64(malformed);
      envelope.digest = digest(
        encoder.encode(JSON.stringify(envelope.payload)),
      );
      let rejected: unknown;
      try {
        await env.snapshots.import(encoder.encode(JSON.stringify(envelope)));
      } catch (error) {
        rejected = error;
      }
      equal(rejected instanceof EnvError, true, "typed public error");
      equal(
        (rejected as EnvError).code,
        "TTO_ENV_007",
        "snapshot rejection code",
      );
      let cause = rejected;
      while (
        cause instanceof Error &&
        !(cause instanceof EnvError && cause.code === "TTO_ENV_005")
      ) {
        cause = cause.cause;
      }
      equal(cause instanceof EnvError, true, "bridge cause preserved");
      const expected = 'invalid type: string "' + "\\u{7f}".repeat(count) +
        '", expected u64';
      equal(
        (cause as Error).message,
        expected,
        "complete unnormalized diagnostic",
      );
      const after = await env.snapshots.export(await env.snapshots.capture());
      equal(digest(after), digest(before), "whole-world rollback");
      await env.snapshots.restore(await env.snapshots.import(before));
      equal(
        digest(await env.snapshots.export(await env.snapshots.capture())),
        digest(before),
        "recovery",
      );
      results.push({
        protocol: profile.protocol,
        bridgeVersion: profile.bridgeVersion,
        engineSha256: profile.sha256,
        diagnosticBytes: encoder.encode(expected).length,
        diagnosticSha256: digest(encoder.encode(expected)),
        wholeWorldUnchanged: true,
        recovery: true,
      });
    } finally {
      await env.dispose();
    }
  }
  return results;
}
