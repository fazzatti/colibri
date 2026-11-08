/** Qualify clean-world preset inputs using actual network captures and measured Core genesis. */
import { assert, assertEquals } from "@std/assert";
import local from "colibri-internal/env-engine/fixtures/complete-local-settings.json" with {
  type: "json",
};
import { xdr } from "stellar-sdk";
import { NetworkSettings } from "colibri-env-internal/network/settings/index.ts";
import { decodeConfiguration } from "colibri-env-internal/network/settings/configuration.ts";
import { createEngineProfile } from "colibri-env-internal/engine/profiles.ts";
import { b64, hex, sha } from "colibri-env-internal/engine/codec.ts";
import { Env } from "colibri-env-internal/env.ts";

const [captureDirectory, outputDirectory] = Deno.args;
const directory = Deno.env.get("COLIBRI_SETTINGS_TEST_ARTIFACT_DIR"),
  previous = Deno.env.get("COLIBRI_SETTINGS_PREVIOUS_ARTIFACT_DIR");
assert(
  directory && previous && captureDirectory?.startsWith("/") &&
    outputDirectory?.startsWith("/"),
);
const selectedManifest = JSON.parse(
  await Deno.readTextFile(directory + "/host-29-0-1.json"),
);
assertEquals(selectedManifest.networkSettingsInstallation, "empty-world-v1");
const selected = createEngineProfile(
  selectedManifest,
  async () => b64(await Deno.readFile(directory + "/host-29-0-1.wasm.gz")),
);
const priorManifest = JSON.parse(
  await Deno.readTextFile(previous + "/host-29-0-1.json"),
);
assertEquals(
  priorManifest.sha256,
  "11c25666a2525081aafb4d69e1f04657bfc0346981fb86d36f0acc2c16eb54ca",
);
const prior = createEngineProfile(
  priorManifest,
  async () => b64(await Deno.readFile(previous + "/host-29-0-1.wasm.gz")),
);
const unhex = (s: string) =>
  Uint8Array.from(s.match(/../g)!.map((b) => Number.parseInt(b, 16)));
assertEquals(local.coreRevision, "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7");
assertEquals(
  local.coreSha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
const genesis = local.profiles.find((p) => p.protocol === 29)!;
const pristine = decodeConfiguration(
  genesis.records.map((r) =>
    xdr.ConfigSettingEntry.fromXDR(unhex(r.settingHex))
  ),
);
assertEquals(
  pristine.liveSorobanStateSizeWindow,
  Array<bigint>(30).fill(0n),
  "numeric baseline measured from actual pristine P29 Core, not a universal default",
);
assertEquals(pristine.evictionIterator.toXdrObject(), {
  bucketListLevel: 6,
  isCurrBucket: true,
  bucketFileOffset: 0n,
});
const sourcePins = {
  mainnet: "0f6e67671644a540b51f204b69fe7cb782fde9bf99ca1c566b4c198a128bfae5",
  testnet: "5fab010d2e4bbe977da82740157d0145c3e6a0aa955dcc9328a85d45225c9ebc",
};
for (const network of ["mainnet", "testnet"] as const) {
  const original = await Deno.readFile(
    captureDirectory + "/" + network + ".bin",
  );
  assertEquals(hex(sha(original)), sourcePins[network]);
  // Explicit release preparation revalidates inputs under the new exact engine;
  // user save/reload still forbids a silent profile/binary upgrade.
  const captured = await NetworkSettings.fromBytes(original, {
    profile: prior,
  });
  const source = captured.capture;
  assert(source);
  const values = captured.configuration;
  assertEquals(
    values.liveSorobanStateSizeWindow.length,
    pristine.liveSorobanStateSizeWindow.length,
  );
  assertEquals(
    values.stateArchival.liveSorobanStateSizeWindowSampleSize,
    pristine.liveSorobanStateSizeWindow.length,
  );
  assertEquals(
    values.stateArchival.startingEvictionScanLevel,
    pristine.evictionIterator.bucketListLevel,
    "different bootstrap geometry needs fresh Core qualification",
  );
  const preset = await NetworkSettings.fromValues({
    protocol: captured.protocol,
    networkPassphrase: captured.networkPassphrase,
    baseFee: captured.baseFee,
    baseReserve: captured.baseReserve,
    provenance: {
      label: "Versioned " + network +
        " parameters with measured pristine Core29 size/cursor",
      source: source.sourceOrigin,
      ledger: source.header.header.ledgerSeq,
    },
    configuration: {
      ...values,
      liveSorobanStateSizeWindow: pristine.liveSorobanStateSizeWindow,
      evictionIterator: pristine.evictionIterator,
    },
  }, { profile: selected });
  assertEquals(
    preset.capture,
    undefined,
    "derived clean presets are not current-network captures",
  );
  assertEquals(preset.ledgerMetadata, "fixture");
  assertEquals(
    preset.configuration.liveSorobanStateSizeWindow,
    pristine.liveSorobanStateSizeWindow,
  );
  assertEquals(
    preset.configuration.evictionIterator.toXDR(),
    pristine.evictionIterator.toXDR(),
  );
  assertEquals(
    preset.configuration.frozenLedgerKeys.toXDR(),
    values.frozenLedgerKeys.toXDR(),
    "retain selected network policy; do not erase frozen keys as a convenience",
  );
  assertEquals(
    preset.configuration.freezeBypassTxs.toXDR(),
    values.freezeBypassTxs.toXDR(),
  );
  const expected = source.entries.map((e) => {
    assert(e.data.type === "configSetting");
    return e.data.value;
  });
  for (const entry of preset.ledgerEntries) {
    assert(entry.data.type === "configSetting");
    const setting = entry.data.value;
    if (
      setting.type === "configSettingLiveSorobanStateSizeWindow" ||
      setting.type === "configSettingEvictionIterator"
    ) continue;
    assertEquals(
      setting.toXDR(),
      expected.find((s) => s.type === setting.type)!.toXDR(),
      "all other17 actual network parameters stay exact",
    );
  }
  const saved = preset.toBytes();
  assertEquals(
    (await NetworkSettings.fromBytes(saved, { profile: selected })).toBytes(),
    saved,
  );
  const world = await Env.create({ settings: preset });
  try {
    assertEquals(
      (await world.testing.network.getConfiguration()).fingerprint,
      preset.fingerprint,
    );
    assertEquals(
      world.inspect().config.base_reserve,
      captured.baseReserve.toString(),
    );
    assertEquals(
      world.ledger.info().sequence,
      100,
      "source ledger is not cloned",
    );
    assertEquals(
      (await world.testing.network.getConfiguration()).configSettingEntries
        .length,
      19,
    );
  } finally {
    await world.dispose();
  }
  const descriptor = {
    schema: 1,
    version: "2026-10-22-p29-v1",
    network,
    protocol: 29,
    profileSha256: selected.sha256,
    fingerprint: preset.fingerprint,
    serializedSha256: hex(sha(saved)),
    serializedBytes: saved.length,
    parameterSource: {
      ledger: source.header.header.ledgerSeq,
      ledgerHash: source.ledgerHash,
      origin: source.sourceOrigin,
      savedCaptureSha256: sourcePins[network],
    },
    baseline: {
      coreRevision: local.coreRevision,
      coreSha256: local.coreSha256,
      nativeGenesisLedger: genesis.ledgerSequence,
      replacedSettingIds: [12, 13],
      windowSampleBytes: pristine.liveSorobanStateSizeWindow.map(String),
      windowSampleCount: 30,
      evictionIterator: {
        bucketListLevel: 6,
        isCurrBucket: true,
        bucketFileOffset: "0",
      },
    },
    policy:
      "Retain all17 other selected-network settings, including freeze policy. Reset only the measured fresh-world size window and native eviction cursor. No account, contract or source-ledger history clone; local growth does not resample prices.",
    limits:
      "Private candidate inputs qualified through real Rust/WASM installation; not public namespace/default integration or complete pricing/settlement/coverage qualification.",
  };
  await Deno.writeFile(outputDirectory + "/preset-" + network + ".bin", saved, {
    createNew: true,
  });
  await Deno.writeTextFile(
    outputDirectory + "/preset-" + network + ".json",
    JSON.stringify(descriptor, null, 2) + "\n",
    { createNew: true },
  );
  console.log(
    JSON.stringify({
      network,
      status: "PRIVATE_PRESET_INPUTS_QUALIFIED",
      fingerprint: preset.fingerprint,
      bytes: saved.length,
    }),
  );
}
