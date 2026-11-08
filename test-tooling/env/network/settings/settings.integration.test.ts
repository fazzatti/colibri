import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { stub } from "@std/testing/mock";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import evidence from "colibri-internal/env-engine/fixtures/complete-local-settings.json" with {
  type: "json",
};
import { xdr } from "stellar-sdk";
import { NetworkSettings } from "@/env/network/settings/index.ts";
import {
  decodeConfiguration,
  encodeConfiguration,
} from "@/env/network/settings/configuration.ts";
import type { NetworkSettingsValues } from "@/env/network/settings/types.ts";
import { createEngineProfile, currentEngine } from "@/env/engine/profiles.ts";
import type { EngineProfile } from "@/env/engine/types.ts";
import { b64, sha } from "@/env/engine/codec.ts";
import { Env } from "@/env/env.ts";
import { encodeCapture } from "@/env/network/settings/capture.ts";
import { pack, unpack, WasmHost } from "@/env/engine/wire.ts";
import type { Packet } from "@/env/engine/packet.ts";
import { networkSettingsAccess } from "@/env/network/settings/port.ts";
import * as ERROR from "@/env/error.ts";

const { describe, it, beforeAll } = recordColibriTests(import.meta.url);
function hex(text: string): Uint8Array {
  return Uint8Array.from(text.match(/../g)!.map((s) => Number.parseInt(s, 16)));
}
function values(full = false): NetworkSettingsValues {
  const row = evidence.profiles.find((p) => p.protocol === 29)!;
  return {
    protocol: 29,
    networkPassphrase: "Colibri settings factory qualification",
    baseFee: 100n,
    baseReserve: 5_000_000n,
    configuration: decodeConfiguration(
      row.records.map((r) => xdr.ConfigSettingEntry.fromXDR(hex(r.settingHex))),
    ),
    ...(full
      ? {
        ledgerEntries: row.records.map((r) =>
          xdr.LedgerEntry.fromXDR(hex(r.entryHex))
        ),
      }
      : {}),
    provenance: {
      label: "complete manual settings from pinned native fixture",
    },
  };
}
function untyped(
  input: unknown,
  profile: EngineProfile,
): Promise<NetworkSettings> {
  return Reflect.apply(NetworkSettings.fromValues, NetworkSettings, [input, {
    profile,
  }]);
}
async function rejects(action: () => Promise<unknown>) {
  const error = await assertRejects(action);
  assert(
    error instanceof ERROR.EnvError,
    "all malformed public inputs use the owned error model",
  );
}

describe("complete manual network settings through real Rust/WASM", () => {
  it("rejects each missing required native configuration kind without changing the supplied records", () => {
    const row = evidence.profiles.find((value) => value.protocol === 29);
    assert(row);
    const records = row.records.map((record) =>
      xdr.ConfigSettingEntry.fromXDR(hex(record.settingHex))
    );
    const before = records.map((entry) => entry.toXDR("base64"));
    const decoded = decodeConfiguration(records);
    const required = encodeConfiguration(decoded).map((bytes) =>
      xdr.ConfigSettingEntry.fromXDR(bytes).type
    );
    assert(required.length > 0);
    for (const kind of required) {
      assertThrows(
        () =>
          decodeConfiguration(records.filter((entry) => entry.type !== kind)),
        ERROR.BridgeFailure,
        `Missing native setting ${kind}`,
      );
      assertEquals(records.map((entry) => entry.toXDR("base64")), before);
    }
    assertEquals(decodeConfiguration(records), decoded);
  });

  let profile: EngineProfile;
  beforeAll(async () => {
    const directory = Deno.env.get("COLIBRI_SETTINGS_TEST_ARTIFACT_DIR");
    if (directory) {
      const manifest = JSON.parse(
        await Deno.readTextFile(directory + "/host-29-0-1.json"),
      );
      profile = createEngineProfile(
        manifest,
        async () =>
          b64(await Deno.readFile(directory + "/host-29-0-1.wasm.gz")),
      );
    } else profile = currentEngine;
    // No missing-artifact skip or synthetic validation fallback. This requires
    // the corresponding feature in the selected current/candidate engine.
    assertEquals(profile.protocol, 29);
  });
  for (const full of [false, true]) {
    it(`preserves every named native field and ${full ? "full" : "values-only"} metadata`, async () => {
      const original = values(full);
      const value = await NetworkSettings.fromValues(original, { profile });
      assertEquals(value.protocol, 29);
      assertEquals(value.networkPassphrase, original.networkPassphrase);
      assertEquals(value.baseFee, 100n);
      assertEquals(value.baseReserve, 5_000_000n);
      assertEquals(value.pricingWindow, "fixed-input");
      assertEquals(value.ledgerMetadata, full ? "captured" : "fixture");
      const raw = unpack(value.toBytes());
      const native = evidence.profiles.find((p) => p.protocol === 29)!.records;
      assertEquals(
        (raw.meta.settings as number[]).map((n) => raw.blobs[n]),
        native.map((r) => hex(r.settingHex)),
        "all19 actual Core values stay exact through the named JS construction boundary",
      );
      assertEquals(
        value.configuration.cpuCostParams.map((v) => v.toXDR()),
        original.configuration.cpuCostParams.map((v) => v.toXDR()),
      );
      assertEquals(
        value.configuration.memoryCostParams.map((v) => v.toXDR()),
        original.configuration.memoryCostParams.map((v) => v.toXDR()),
      );
      if (full) {
        assertEquals(
          value.ledgerEntries.map((e) => e.toXDR()),
          original.ledgerEntries!.map((e) => e.toXDR()),
        );
      }
      const saved = value.toBytes();
      const restored = await NetworkSettings.fromBytes(saved, { profile });
      assertEquals(restored.fingerprint, value.fingerprint);
      assertEquals(
        restored.toBytes(),
        saved,
        "offline reload uses the same exact profile and frozen window",
      );
    });
  }
  it("detaches caller inputs before awaiting the engine and every returned vector", async () => {
    const baseline = values();
    const expected = await NetworkSettings.fromValues(baseline, { profile });
    const window = [...baseline.configuration.liveSorobanStateSizeWindow];
    const provenance = { label: baseline.provenance.label };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => release = resolve);
    const delayed: EngineProfile = Object.freeze({
      ...profile,
      load: async () => {
        await gate;
        return await profile.load();
      },
    });
    const pending = NetworkSettings.fromValues({
      ...baseline,
      configuration: {
        ...baseline.configuration,
        liveSorobanStateSizeWindow: window,
      },
      provenance,
    }, { profile: delayed });
    window[0] += 77n;
    provenance.label = "changed after construction started";
    release();
    const value = await pending;
    assertEquals(value.fingerprint, expected.fingerprint);
    assertEquals(value.provenance.label, baseline.provenance.label);
    const bytes = value.toBytes();
    (value.configuration.liveSorobanStateSizeWindow as bigint[])[0] += 5n;
    (value.ledgerEntries as xdr.LedgerEntry[]).pop();
    assertEquals(value.toBytes(), bytes);
    assertEquals(Reflect.set(value, "baseFee", 123n), false);
    assertEquals(Reflect.set(value.provenance, "label", "mutated"), false);
  });
  it("binds protocol/network/base fee/base reserve and the actual pricing window", async () => {
    const input = values();
    const original = await NetworkSettings.fromValues(input, { profile });
    for (
      const patch of [
        { networkPassphrase: "another domain" },
        { baseFee: 101n },
        { baseReserve: 5_000_001n },
        {
          configuration: {
            ...input.configuration,
            liveSorobanStateSizeWindow: input.configuration
              .liveSorobanStateSizeWindow.map((n, index) => index ? n : n + 1n),
          },
        },
      ]
    ) {
      assert(
        (await NetworkSettings.fromValues({ ...input, ...patch }, { profile }))
          .fingerprint !== original.fingerprint,
      );
    }
    await rejects(() =>
      NetworkSettings.fromValues({ ...input, protocol: 28 }, { profile })
    );
  });
  it("rejects all missing manual configuration fields and mixed acquisition inputs", async () => {
    const input = values();
    for (const field of Object.keys(input.configuration)) {
      const configuration: Record<string, unknown> = { ...input.configuration };
      delete configuration[field];
      await rejects(() => untyped({ ...input, configuration }, profile));
    }
    for (
      const field of [
        "protocol",
        "networkPassphrase",
        "baseFee",
        "baseReserve",
        "configuration",
        "provenance",
      ]
    ) {
      const missing: Record<string, unknown> = { ...input };
      delete missing[field];
      await rejects(() => untyped(missing, profile));
    }
    for (const field of ["rpcUrl", "source", "unknown"]) {
      await rejects(() => untyped({ ...input, [field]: undefined }, profile));
      await rejects(() =>
        untyped({ ...input, [field]: "unexpected" }, profile)
      );
      await rejects(() =>
        untyped({
          ...input,
          configuration: { ...input.configuration, [field]: "unexpected" },
        }, profile)
      );
    }
    for (const field of ["baseFee", "baseReserve"]) {
      for (const value of [0n, -1n, 4_294_967_296n, 100, NaN]) {
        await rejects(() => untyped({ ...input, [field]: value }, profile));
      }
    }
    await rejects(() =>
      untyped({
        ...input,
        configuration: { ...input.configuration, contractMaxSizeBytes: 1 },
      }, profile)
    );
    await rejects(() =>
      untyped({
        ...input,
        configuration: { ...input.configuration, contractMaxSizeBytes: 2000.5 },
      }, profile)
    );
    await rejects(() =>
      untyped({
        ...input,
        configuration: {
          ...input.configuration,
          cpuCostParams: input.configuration.cpuCostParams.slice(1),
        },
      }, profile)
    );
  });
  it("rejects corrupt saved context, identity, schema, profile, ownership and source metadata", async () => {
    const value = await NetworkSettings.fromValues(values(), { profile });
    const original = value.toBytes();
    const changes = [
      (p: ReturnType<typeof unpack>) => p.meta.kind = "wrong",
      (p: ReturnType<typeof unpack>) => p.meta.schema = 2,
      (p: ReturnType<typeof unpack>) => p.meta.fingerprint = "0".repeat(64),
      (p: ReturnType<typeof unpack>) =>
        (p.meta.context as Record<string, unknown>).baseFee = 101,
      (p: ReturnType<typeof unpack>) =>
        (p.meta.context as Record<string, unknown>).networkId = Array(32).fill(
          0,
        ),
      (p: ReturnType<typeof unpack>) =>
        p.meta.networkPassphrase = "wrong domain",
      (p: ReturnType<typeof unpack>) =>
        (p.meta.profile as Record<string, unknown>).sha256 = "0".repeat(64),
      (p: ReturnType<typeof unpack>) => p.meta.rpcUrl = "mixed",
      (p: ReturnType<typeof unpack>) =>
        (p.meta.provenance as Record<string, unknown>).unexpected = true,
      (p: ReturnType<typeof unpack>) => (p.meta.settings as number[])[18] = 0,
      (p: ReturnType<typeof unpack>) => p.meta.ledgerEntries = [],
      (p: ReturnType<typeof unpack>) => p.blobs.push(Uint8Array.of(0)),
    ];
    for (const change of changes) {
      const corrupted = unpack(original);
      change(corrupted);
      await rejects(() =>
        NetworkSettings.fromBytes(pack(corrupted.meta, corrupted.blobs), {
          profile,
        })
      );
    }
    await rejects(() =>
      NetworkSettings.fromBytes(original.subarray(0, original.length - 1), {
        profile,
      })
    );
    assertEquals(value.toBytes(), original);
    assertThrows(
      () => Reflect.construct(NetworkSettings, [Symbol(), profile, "fake", {}]),
      ERROR.InvalidArgument,
    );
  });

  it("rejects wrong saved-byte and native-record types with the original cause", async () => {
    for (const input of [null, {}, new ArrayBuffer(8), "bytes"]) {
      await assertRejects(
        () =>
          Reflect.apply(NetworkSettings.fromBytes, NetworkSettings, [input, {
            profile,
          }]),
        ERROR.InvalidArgument,
        "Expected saved settings bytes",
      );
    }
    const error = await assertRejects(
      () => untyped({ ...values(), ledgerEntries: [null] }, profile),
      ERROR.InvalidArgument,
      "Expected native configuration ledger records",
    );
    assert(error.cause instanceof TypeError);
  });
  it("rejects a foreign protocol and invalid RPC signals before acquisition", async () => {
    await assertRejects(
      () =>
        NetworkSettings.fromValues({ ...values(), protocol: 28 }, { profile }),
      ERROR.InvalidArgument,
      "Settings protocol differs from the selected engine profile",
    );
    using transport = stub(globalThis, "fetch", () => {
      throw new Error("Malformed acquisition must not reach RPC");
    });
    for (const signal of [null, false, {}, 1]) {
      await assertRejects(
        () =>
          Reflect.apply(NetworkSettings.fromRpc, NetworkSettings, [{
            rpcUrl: "http://127.0.0.1:1",
            profile,
            signal,
          }]),
        ERROR.InvalidArgument,
        "Expected an AbortSignal for RPC acquisition",
      );
    }
    assertEquals(transport.calls.length, 0);
  });
  it("reloads with the current default and rejects a different installation profile", async () => {
    const value = await NetworkSettings.fromValues(values());
    const restored = await NetworkSettings.fromBytes(value.toBytes());
    assertEquals(restored.profile.id, currentEngine.id);
    assertEquals(restored.fingerprint, value.fingerprint);
    assertEquals(
      value.capture,
      undefined,
      "manual values do not fabricate RPC evidence",
    );
    assertThrows(
      () =>
        value[networkSettingsAccess]({
          ...currentEngine,
          sha256: "0".repeat(64),
        }),
      ERROR.InvalidArgument,
      "Prepared settings require their exact pinned engine profile",
    );
    const bad = unpack(value.toBytes());
    (bad.meta.context as Record<string, unknown>).networkId = Array(31).fill(0);
    await assertRejects(
      () => NetworkSettings.fromBytes(pack(bad.meta, bad.blobs)),
      ERROR.InvalidArgument,
      "Saved settings network identity disagrees with its passphrase",
    );
  });
  const damagedReplies: {
    name: string;
    mutate: (packet: Packet) => void;
    message: string;
  }[] = [
    {
      name: "prepared schema",
      mutate: (p) => prepared(p).schema = 2,
      message: "Incompatible prepared settings schema/window",
    },
    {
      name: "pricing window",
      mutate: (p) => prepared(p).pricingWindow = "moving",
      message: "Incompatible prepared settings schema/window",
    },
    {
      name: "network identity length",
      mutate: (p) => context(p).networkId = Array(31).fill(0),
      message: "Invalid prepared network identity",
    },
    {
      name: "missing settings",
      mutate: (p) => (prepared(p).settings as number[]).pop(),
      message: "Incomplete prepared configuration",
    },
    {
      name: "duplicate setting",
      mutate: (p) => {
        const refs = prepared(p).settings as number[];
        refs[18] = refs[0];
      },
      message: "Incomplete prepared configuration",
    },
    {
      name: "missing native record",
      mutate: (p) => (prepared(p).ledgerEntries as number[]).pop(),
      message: "Incomplete prepared configuration",
    },
    {
      name: "wrong native record type",
      mutate: (p) => {
        const ref = (prepared(p).ledgerEntries as number[])[0];
        const entry = xdr.LedgerEntry.fromXDR(p.blobs[ref]);
        p.blobs[ref] = new xdr.LedgerEntry({
          lastModifiedLedgerSeq: entry.lastModifiedLedgerSeq,
          ext: entry.ext,
          data: xdr.LedgerEntryData.ttl(
            new xdr.TtlEntry({
              keyHash: new Uint8Array(32),
              liveUntilLedgerSeq: 1,
            }),
          ),
        }).toXDR();
      },
      message: "Native settings record mismatch",
    },
    {
      name: "mismatched native record",
      mutate: (p) => {
        const refs = prepared(p).ledgerEntries as number[];
        p.blobs[refs[18]] = p.blobs[refs[0]].slice();
      },
      message: "Native settings record mismatch",
    },
    ...["protocol", "baseFee", "baseReserve"].map((field) => ({
      name: `request ${field} mismatch`,
      mutate: (p: Packet) => context(p)[field] = Number(context(p)[field]) + 1,
      message: "Prepared settings context differs from its request",
    })),
    {
      name: "request network mismatch",
      mutate: (p) => {
        const id = context(p).networkId as number[];
        id[0] ^= 1;
      },
      message: "Prepared settings context differs from its request",
    },
  ];
  function prepared(packet: Packet): Record<string, unknown> {
    return packet.meta.preparedSettings as Record<string, unknown>;
  }
  function context(packet: Packet): Record<string, unknown> {
    return prepared(packet).context as Record<string, unknown>;
  }
  for (const test of damagedReplies) {
    it(`rejects ${test.name} in a damaged real-engine reply and disposes the host`, async () => {
      let owned: WasmHost | undefined;
      const original = WasmHost.prototype.request;
      using replacement = stub(
        WasmHost.prototype,
        "request",
        function (this: WasmHost, meta, blobs) {
          const packet = original.call(this, meta, blobs);
          if (meta.op === "network_settings_prepare") {
            owned = this;
            test.mutate(packet);
          }
          return packet;
        },
      );
      await assertRejects(
        () => NetworkSettings.fromValues(values(true), { profile }),
        ERROR.BridgeFailure,
        test.message,
      );
      assert(replacement.calls.length > 0);
      assert(owned);
      assertEquals(owned.memoryBytes, 0);
    });
  }
  it("rejects a missing engine capability and retains preparation failures without leaking a host", async () => {
    for (const mode of ["capability", "rejection"] as const) {
      const original = WasmHost.prototype.request;
      const failure = new Error("controlled native preparation rejection");
      let owned: WasmHost | undefined;
      using replacement = stub(
        WasmHost.prototype,
        "request",
        function (this: WasmHost, meta, blobs) {
          owned = this;
          if (
            meta.op === "network_settings_prepare" && mode === "rejection"
          ) throw failure;
          const packet = original.call(this, meta, blobs);
          if (meta.op === "metadata" && mode === "capability") {
            delete packet.meta.networkSettingsPreparation;
          }
          return packet;
        },
      );
      const error = await assertRejects(
        () => NetworkSettings.fromValues(values(), { profile }),
        mode === "capability" ? ERROR.Unsupported : ERROR.InvalidArgument,
        mode === "capability"
          ? "Selected engine lacks complete native settings preparation"
          : "Rust rejected the complete network settings",
      );
      if (mode === "rejection") assertEquals(error.cause, failure);
      assert(replacement.calls.length > 0);
      assert(owned);
      assertEquals(owned.memoryBytes, 0);
    }
  });

  it("installs supplied full native records without losing their explicit origin", async () => {
    const original = values(true);
    const settings = await NetworkSettings.fromValues(original, { profile });
    const encoded = settings.toBytes();
    const env = await Env.create({ settings });
    try {
      const actual = await env.testing.network.getConfiguration();
      assertEquals(actual.ledgerMetadata, "captured");
      assertEquals(actual.fingerprint, settings.fingerprint);
      assertEquals(
        actual.configSettingLedgerEntries.map((e) => e.toXDR()),
        original.ledgerEntries!.map((e) => e.toXDR()),
      );
      assertEquals(env.inspect().config.base_fee, original.baseFee.toString());
      assertEquals(
        env.inspect().config.base_reserve,
        original.baseReserve.toString(),
      );
      assertEquals(settings.capture, undefined);
      assertEquals(settings.toBytes(), encoded);
    } finally {
      await env.dispose();
    }
  });
  it("round-trips full native records together with exact local Core source evidence offline", async () => {
    // Every native record/header byte is from the retained actual Core fixture.
    // The RPC-shaped envelope is a local coherence fixture, not a live capture.
    const native = evidence.profiles.find((p) => p.protocol === 29)!;
    const header = xdr.LedgerHeader.fromXDR(hex(native.headerHex));
    const history = new xdr.LedgerHeaderHistoryEntry({
      hash: xdr.Hash.fromXDR(sha(header.toXDR())),
      header,
      ext: xdr.LedgerHeaderHistoryEntryExt.v0(),
    });
    const input = {
      ...values(true),
      baseFee: BigInt(header.baseFee),
      baseReserve: BigInt(header.baseReserve),
    };
    const value = await NetworkSettings.fromValues(input, { profile });
    const packet = unpack(value.toBytes());
    const source = encodeCapture({
      sourceOrigin: "http://127.0.0.1:8000",
      capturedAt: "2026-10-24T00:00:00.000Z",
      header: history.toXDR(),
      entries: native.records.map((row) => {
        const bytes = hex(row.settingHex);
        const entry = xdr.LedgerEntry.fromXDR(hex(row.entryHex));
        assertEquals(entry.data.type, "configSetting");
        const id = new DataView(
          bytes.buffer,
          bytes.byteOffset,
          bytes.byteLength,
        ).getUint32(0, false);
        const key = xdr.LedgerKey.configSetting(
          new xdr.LedgerKeyConfigSetting({
            configSettingId: xdr.ConfigSettingId.fromValue(id),
          }),
        );
        return {
          key: key.toXDR(),
          data: entry.data.toXDR(),
          lastModifiedLedgerSeq: entry.lastModifiedLedgerSeq,
        };
      }),
    }, packet.blobs.length);
    delete packet.meta.blobLengths; // pack recalculates lengths after adding evidence.
    const saved = pack({ ...packet.meta, capture: source.meta }, [
      ...packet.blobs,
      ...source.blobs,
    ]);
    using noFetch = stub(globalThis, "fetch", () => {
      throw new Error("Saved native source evidence must reload offline");
    });
    const restored = await NetworkSettings.fromBytes(saved, { profile });
    assertEquals(restored.ledgerMetadata, "captured");
    assertEquals(restored.fingerprint, value.fingerprint);
    assertEquals(restored.capture!.verification, "rpc-coherence");
    assertEquals(restored.capture!.header.toXDR(), history.toXDR());
    assertEquals(
      restored.ledgerEntries.map((e) => e.toXDR()),
      input.ledgerEntries!.map((e) => e.toXDR()),
    );
    assertEquals(restored.toBytes(), saved);
    assertEquals(
      (await NetworkSettings.fromBytes(restored.toBytes(), { profile }))
        .toBytes(),
      saved,
    );
    assertEquals(noFetch.calls.length, 0);
  });
});
