import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
} from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import evidence from "colibri-internal/env-engine/fixtures/complete-local-settings.json" with {
  type: "json",
};
import { Networks, xdr } from "stellar-sdk";
import { Env, nativeToScVal } from "@/env/env.ts";
import { NetworkSettings } from "@/env/network/settings/index.ts";
import { decodeConfiguration } from "@/env/network/settings/configuration.ts";
import { createEngineProfile, currentEngine } from "@/env/engine/profiles.ts";
import type { EngineProfile } from "@/env/engine/types.ts";
import { b64, hex, sha } from "@/env/engine/codec.ts";
import { unpack } from "@/env/engine/wire.ts";
import * as ERROR from "@/env/error.ts";

const { describe, it, beforeAll } = recordColibriTests(import.meta.url);
const bytes = (text: string) =>
  Uint8Array.from(text.match(/../g)!.map((s) => Number.parseInt(s, 16)));
function values() {
  return {
    protocol: 29,
    networkPassphrase: "complete installed settings qualification",
    baseFee: 513n,
    baseReserve: 20_000_001n,
    provenance: { label: "complete manual installed Core values" },
    configuration: decodeConfiguration(
      evidence.profiles.find((p) => p.protocol === 29)!.records.map((r) =>
        xdr.ConfigSettingEntry.fromXDR(bytes(r.settingHex))
      ),
    ),
  };
}
async function recordedValues(network: "mainnet" | "testnet") {
  const raw = await Deno.readFile(
    new URL(
      `../../../../_internal/env-engine/fixtures/network-settings-${network}-capture.bin`,
      import.meta.url,
    ),
  );
  assertEquals(
    hex(sha(raw)),
    network === "mainnet"
      ? "0f6e67671644a540b51f204b69fe7cb782fde9bf99ca1c566b4c198a128bfae5"
      : "5fab010d2e4bbe977da82740157d0145c3e6a0aa955dcc9328a85d45225c9ebc",
  );
  const source = unpack(raw),
    context = source.meta.context as {
      protocol: number;
      baseFee: number;
      baseReserve: number;
    };
  assertEquals(context.protocol, 29);
  assertEquals(
    source.meta.networkPassphrase,
    network === "mainnet" ? Networks.PUBLIC : Networks.TESTNET,
  );
  return {
    protocol: context.protocol,
    networkPassphrase: source.meta.networkPassphrase as string,
    baseFee: BigInt(context.baseFee),
    baseReserve: BigInt(context.baseReserve),
    provenance: {
      label: "Recorded exact " + network +
        " configuration; offline execution only",
    },
    configuration: decodeConfiguration(
      (source.meta.settings as number[]).map((n) =>
        xdr.ConfigSettingEntry.fromXDR(source.blobs[n])
      ),
    ),
  };
}
describe("complete prepared settings installed into real independent Env worlds", () => {
  let profile: EngineProfile;
  beforeAll(async () => {
    const directory = Deno.env.get("COLIBRI_SETTINGS_TEST_ARTIFACT_DIR");
    profile = directory
      ? createEngineProfile(
        JSON.parse(await Deno.readTextFile(directory + "/host-29-0-1.json")),
        async () =>
          b64(await Deno.readFile(directory + "/host-29-0-1.wasm.gz")),
      )
      : currentEngine;
  });
  it("installs all exact fields/prices/identity while preserving the local world clock and seed", async () => {
    const settings = await NetworkSettings.fromValues(values(), { profile });
    const env = await Env.create({
      settings,
      seed: "installed seed",
      enforceTimeout: true,
    });
    try {
      assertEquals(env.profile, profile);
      assertEquals(env.networkPassphrase, settings.networkPassphrase);
      assertEquals(env.ledger.info(), {
        protocol: 29,
        sequence: 100,
        timestamp: 1_700_000_000n,
      });
      assertEquals(env.inspect().config.base_fee, "513");
      assertEquals(env.inspect().config.base_reserve, "20000001");
      assertEquals(env.inspect().config.enforce_timeout, true);
      const installed = await env.testing.network.getConfiguration();
      assertEquals(installed.fingerprint, settings.fingerprint);
      assertEquals(
        installed.configSettingEntries.map((s) => s.toXDR()),
        settings.ledgerEntries.map((e) => {
          assert(e.data.type === "configSetting");
          return e.data.value.toXDR();
        }),
      );
      assertEquals(installed.ledgerMetadata, "fixture");
      assertEquals(installed.provenance, settings.provenance);
    } finally {
      await env.dispose();
    }
  });
  it("reuses an immutable value without sharing state, and restores/forks/resets exact installed settings", async () => {
    const settings = await NetworkSettings.fromValues(values(), { profile });
    const a = await Env.create({ settings }),
      b = await Env.create({ settings });
    let fork: Env | undefined;
    try {
      const initial = await a.snapshots.capture();
      assertEquals((await b.snapshots.capture()).bytes, initial.bytes);
      await a.accounts.create({ balanceStroops: 1_000_000_000n });
      assertNotEquals(a.storage.digest(), b.storage.digest());
      const saved = await a.snapshots.capture();
      fork = await a.snapshots.fork(saved);
      assertEquals((await fork.snapshots.capture()).bytes, saved.bytes);
      assertEquals(fork.inspect().config.base_reserve, "20000001");
      assertEquals(
        (await fork.testing.network.getConfiguration()).fingerprint,
        settings.fingerprint,
      );
      await a.reset();
      assertEquals((await a.snapshots.capture()).bytes, initial.bytes);
      await a.snapshots.restore(saved);
      assertEquals((await a.snapshots.capture()).bytes, saved.bytes);
      assertEquals((await b.snapshots.capture()).bytes, initial.bytes);
      const detached = settings.configuration
        .liveSorobanStateSizeWindow as bigint[];
      detached[0]++;
      assertEquals(
        (await a.testing.network.getConfiguration()).fingerprint,
        settings.fingerprint,
      );
    } finally {
      await fork?.dispose();
      await a.dispose();
      await b.dispose();
    }
  });
  it("enforces the actual pristine Core CPU limit and preserves state on upload failure", async () => {
    const settings = await NetworkSettings.fromValues(values(), { profile });
    assertEquals(
      settings.configuration.contractCompute.txMaxInstructions.toString(),
      "2500000",
    );
    assertEquals(settings.configuration.contractMaxSizeBytes, 2000);
    const env = await Env.create({ settings });
    try {
      const before = await env.snapshots.capture();
      const wasm = await Deno.readFile(
        new URL(
          "../../../../_internal/env-engine/fixtures/contract.wasm",
          import.meta.url,
        ),
      );
      assertEquals(wasm.length, 4681);
      const error = await assertRejects(() => env.contracts.install(wasm));
      assert(error instanceof ERROR.HostExecutionError);
      assert(String(error).includes("Budget, ExceededLimit"));
      assertEquals(error.receipt.meta.instructions, 2_656_015);
      assertEquals(error.receipt.meta.memory, 14_864);
      assertEquals(
        error.receipt.meta.configurationFingerprint,
        settings.fingerprint,
      );
      assertEquals(error.receipt.meta.effects, []);
      assertEquals(error.receipt.meta.events, []);
      assertEquals((await env.snapshots.capture()).bytes, before.bytes);
    } finally {
      await env.dispose();
    }
  });
  for (const network of ["mainnet", "testnet"] as const) {
    it(`uses exact recorded ${network} costs for the unchanged real WASM scenario and freezes its initial window`, async () => {
      const settings = await NetworkSettings.fromValues(
        await recordedValues(network),
        { profile },
      );
      const env = await Env.create({ settings });
      try {
        const code = await env.contracts.install(
          await Deno.readFile(
            new URL(
              "../../../../_internal/env-engine/fixtures/contract.wasm",
              import.meta.url,
            ),
          ),
        );
        const contract = await env.contracts.deploy({ code });
        const call = {
          contract: contract.address,
          method: "put",
          args: [nativeToScVal(7, { type: "u32" })],
        };
        const simulated = await env.contracts.simulate(call),
          actual = await env.contracts.invoke(call);
        assertEquals(actual.value, 7);
        assertEquals(simulated.value, actual.value);
        assertEquals(actual.configurationFingerprint, settings.fingerprint);
        assertEquals(simulated.configurationFingerprint, settings.fingerprint);
        assert(actual.instructions > 0);
        await env.testing.ledger.set({
          sequence: 10_000,
          timestamp: 1_800_000_000n,
        });
        const after = await env.testing.network.getConfiguration();
        assertEquals(after.fingerprint, settings.fingerprint);
        const window = after.configSettingEntries.find((s) =>
          s.type === "configSettingLiveSorobanStateSizeWindow"
        )!;
        assertEquals(
          window.toXDR(),
          xdr.ConfigSettingEntry.configSettingLiveSorobanStateSizeWindow([
            ...settings.configuration.liveSorobanStateSizeWindow,
          ]).toXDR(),
        );
      } finally {
        await env.dispose();
      }
    });
  }
  it("rejects forged values, mismatched profiles and conflicting domains before publishing a world", async () => {
    const settings = await NetworkSettings.fromValues(values(), { profile });
    for (
      const options of [
        { settings: {} },
        { settings: Object.create(NetworkSettings.prototype) },
        {
          settings,
          profile: Object.freeze({ ...profile, sha256: "0".repeat(64) }),
        },
        { settings, networkPassphrase: "different domain" },
      ]
    ) {
      const error = await assertRejects(() =>
        Reflect.apply(Env.create, Env, [options])
      );
      assert(error instanceof ERROR.EnvError);
    }
    const correct = await Env.create({
      settings,
      profile,
      networkPassphrase: settings.networkPassphrase,
    });
    await correct.dispose();
  });
});
