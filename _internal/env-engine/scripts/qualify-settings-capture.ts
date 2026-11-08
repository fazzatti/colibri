/** Actual read-only network qualification for the candidate SDK factories. */
import { assert, assertEquals } from "@std/assert";
import { NetworkSettings } from "colibri-env-internal/network/settings/index.ts";
import { createEngineProfile } from "colibri-env-internal/engine/profiles.ts";
import { b64, hex, sha } from "colibri-env-internal/engine/codec.ts";

const [network, rpcUrl, output] = Deno.args;
assert(
  (network === "mainnet" || network === "testnet") && rpcUrl &&
    output?.startsWith("/"),
);
const directory = Deno.env.get("COLIBRI_SETTINGS_TEST_ARTIFACT_DIR");
assert(
  directory,
  "explicit qualified candidate required; no public artifact substitution",
);
const manifest = JSON.parse(
  await Deno.readTextFile(directory + "/host-29-0-1.json"),
);
assertEquals(
  manifest.sha256,
  "11c25666a2525081aafb4d69e1f04657bfc0346981fb86d36f0acc2c16eb54ca",
);
const profile = createEngineProfile(
  manifest,
  async () => b64(await Deno.readFile(directory + "/host-29-0-1.wasm.gz")),
);
const original = globalThis.fetch;
let calls = 0;
// Observe real calls while forbidding writes. No response is mocked or changed.
globalThis.fetch = (input, options) => {
  const request = JSON.parse(String(options?.body));
  assert(
    ["getNetwork", "getLedgerEntries", "getLedgers"].includes(request.method),
    "read-only network boundary",
  );
  calls++;
  return original(input, options);
};
const startedAt = new Date().toISOString();
try {
  const value = await (network === "mainnet"
    ? NetworkSettings.fromMainnet
    : NetworkSettings.fromTestnet).call(NetworkSettings, {
      rpcUrl,
      profile,
      signal: AbortSignal.timeout(240_000),
    });
  const capture = value.capture;
  assert(capture);
  assertEquals(capture.entries.length, 19);
  assertEquals(
    value.ledgerMetadata,
    "fixture",
    "RPC data must not masquerade as full LedgerEntry metadata",
  );
  const saved = value.toBytes(), callsAfterCapture = calls;
  // The same exact bytes must revalidate without a second fetch.
  const restored = await NetworkSettings.fromBytes(saved, { profile });
  assertEquals(calls, callsAfterCapture);
  assertEquals(restored.toBytes(), saved);
  assertEquals(restored.fingerprint, value.fingerprint);
  assertEquals(restored.capture!.header.toXDR(), capture.header.toXDR());
  assertEquals(
    restored.configuration.liveSorobanStateSizeWindow,
    value.configuration.liveSorobanStateSizeWindow,
  );
  await Deno.writeFile(output + ".bin", saved, { createNew: true });
  const receipt = {
    status: "PASS",
    network,
    sourceOrigin: capture.sourceOrigin,
    startedAt,
    finishedAt: new Date().toISOString(),
    protocol: value.protocol,
    ledger: capture.header.header.ledgerSeq,
    ledgerHash: capture.ledgerHash,
    baseFee: value.baseFee.toString(),
    baseReserve: value.baseReserve.toString(),
    settings: capture.entries.length,
    fingerprint: value.fingerprint,
    serializedSha256: hex(sha(saved)),
    serializedBytes: saved.length,
    calls,
    windowSamples: value.configuration.liveSorobanStateSizeWindow.length,
    frozenKeys: value.configuration.frozenLedgerKeys.keys.length,
    scope:
      "Actual coherent current-network settings through the real SDK and pinned Rust/WASM; offline reload exact. No network account clone, transaction, Testnet execution/settlement or full-task parity claim.",
  };
  await Deno.writeTextFile(
    output + ".json",
    JSON.stringify(receipt, null, 2) + "\n",
    { createNew: true },
  );
  console.log(JSON.stringify(receipt));
} catch (cause) {
  const chain: { name: string; message: string }[] = [];
  for (let error = cause; error instanceof Error; error = error.cause) {
    chain.push({ name: error.name, message: error.message });
  }
  const receipt = {
    status: "FAIL",
    network,
    sourceOrigin: new URL(rpcUrl).origin,
    startedAt,
    finishedAt: new Date().toISOString(),
    calls,
    errors: chain,
    scope:
      "A failed real RPC case remains unqualified; no preset, private data or skip substitutes for it.",
  };
  await Deno.writeTextFile(
    output + ".json",
    JSON.stringify(receipt, null, 2) + "\n",
    { createNew: true },
  );
  console.error(JSON.stringify(receipt));
  Deno.exitCode = 1;
} finally {
  globalThis.fetch = original;
}
