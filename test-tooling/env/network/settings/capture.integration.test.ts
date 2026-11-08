import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { stub } from "@std/testing/mock";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import evidence from "colibri-internal/env-engine/fixtures/mainnet-settings-capture.json" with {
  type: "json",
};
import { Networks, xdr } from "stellar-sdk";
import { NetworkSettings } from "@/env/network/settings/index.ts";
import { createEngineProfile, currentEngine } from "@/env/engine/profiles.ts";
import type { EngineProfile } from "@/env/engine/types.ts";
import { b64 } from "@/env/engine/codec.ts";
import { pack, unpack } from "@/env/engine/wire.ts";
import * as ERROR from "@/env/error.ts";
import {
  type RpcCapture,
  validateCapture,
} from "@/env/network/settings/capture.ts";

const { describe, it, beforeAll } = recordColibriTests(import.meta.url);
const bytes = (text: string) =>
  Uint8Array.from(text.match(/../g)!.map((s) => Number.parseInt(s, 16)));
const history = xdr.LedgerHeaderHistoryEntry.fromXDR(
  bytes(evidence.historyHeaderHex),
);
interface Request {
  id: number;
  method: string;
  params: Record<string, unknown>;
}
type Mutate = (
  value: Record<string, unknown>,
  request: Request,
  count: number,
) => void;
function fixture(passphrase: string = Networks.PUBLIC, mutate?: Mutate) {
  const calls: Request[] = [];
  const transport = stub(globalThis, "fetch", (_url, init) => {
    assert(
      init?.signal instanceof AbortSignal,
      "every request is bounded by a signal",
    );
    assertEquals(init.redirect, "error");
    const request: Request = JSON.parse(String(init.body));
    calls.push(request);
    let result: Record<string, unknown>;
    if (request.method === "getNetwork") {
      result = { passphrase, protocolVersion: "29" };
    } else if (request.method === "getLedgerEntries") {
      assertEquals((request.params.keys as string[]).length, 19);
      result = {
        latestLedger: evidence.ledgerSequence,
        entries: evidence.records.map((r) => ({
          key: r.keyXdr,
          xdr: r.dataXdr,
          lastModifiedLedgerSeq: r.lastModifiedLedgerSeq,
        })),
      };
    } else {
      assertEquals(
        request.method,
        "getLedgers",
        "capture must never submit, fund or simulate a transaction",
      );
      assertEquals(request.params, {
        startLedger: evidence.ledgerSequence,
        pagination: { limit: 1 },
        xdrFormat: "base64",
      });
      result = {
        ledgers: [{
          sequence: evidence.ledgerSequence,
          hash: evidence.ledgerHash,
          ledgerCloseTime: history.header.scpValue.closeTime.toString(),
          headerXdr: b64(bytes(evidence.historyHeaderHex)),
        }],
      };
    }
    mutate?.(result, request, calls.length);
    return Promise.resolve(
      Response.json({ jsonrpc: "2.0", id: request.id, result }),
    );
  });
  return {
    calls,
    [Symbol.dispose]() {
      transport.restore();
    },
  };
}
async function rejects(action: () => Promise<unknown>): Promise<void> {
  assert(
    (await assertRejects(action)) instanceof ERROR.EnvError,
    "capture uses owned errors",
  );
}

function recordedCapture() {
  const capture: RpcCapture = {
    sourceOrigin: "https://example.invalid",
    capturedAt: "2026-10-21T00:00:00.000Z",
    header: bytes(evidence.historyHeaderHex),
    entries: evidence.records.map((record) => ({
      key: xdr.LedgerKey.fromXDR(record.keyXdr, "base64").toXDR(),
      data: xdr.LedgerEntryData.fromXDR(record.dataXdr, "base64").toXDR(),
      lastModifiedLedgerSeq: record.lastModifiedLedgerSeq,
    })),
  };
  return {
    capture,
    context: {
      protocol: 29,
      baseFee: BigInt(evidence.baseFee),
      baseReserve: BigInt(evidence.baseReserve),
      settings: capture.entries.map((record) => {
        const data = xdr.LedgerEntryData.fromXDR(record.data);
        assert(data.type === "configSetting");
        return data.value.toXDR();
      }),
    },
  };
}

describe("coherent RPC settings acquisition through real Rust/WASM", () => {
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
  it("retains exact recorded Mainnet bytes and reloads offline without fabricating full entries", async () => {
    const saved = await (async () => {
      using server = fixture();
      const value = await NetworkSettings.fromMainnet({
        rpcUrl: "https://example.invalid/secret-path?token=do-not-save",
        profile,
      });
      assertEquals(server.calls.length, 5);
      assertEquals(value.networkPassphrase, Networks.PUBLIC);
      assertEquals(value.protocol, 29);
      assertEquals(value.baseFee, BigInt(evidence.baseFee));
      assertEquals(value.baseReserve, BigInt(evidence.baseReserve));
      assertEquals(
        value.ledgerMetadata,
        "fixture",
        "LedgerEntry.ext was not returned by RPC",
      );
      assertEquals(value.capture!.verification, "rpc-coherence");
      assertEquals(
        value.capture!.header.toXDR(),
        bytes(evidence.historyHeaderHex),
      );
      assertEquals(
        value.capture!.entries.map((
          e,
        ) => [
          e.key.toXDR("base64"),
          e.data.toXDR("base64"),
          e.lastModifiedLedgerSeq,
        ]),
        evidence.records.map((
          e,
        ) => [e.keyXdr, e.dataXdr, e.lastModifiedLedgerSeq]),
      );
      assertEquals(value.capture!.ledgerHash, evidence.ledgerHash);
      assertEquals(value.provenance, {
        label: "Coherent RPC network settings capture",
        source: "https://example.invalid",
        ledger: evidence.ledgerSequence,
      });
      const saved = value.toBytes();
      assert(!new TextDecoder().decode(saved).includes("secret-path"));
      assert(!new TextDecoder().decode(saved).includes("do-not-save"));
      const leaked = value.capture!.header.hash.toXdrObject();
      leaked.fill(0);
      assertEquals(
        value.capture!.ledgerHash,
        evidence.ledgerHash,
        "native getters cannot mutate private evidence",
      );
      return { saved, fingerprint: value.fingerprint };
    })();
    using noFetch = stub(globalThis, "fetch", () => {
      throw new Error("offline reload must not fetch");
    });
    const restored = await NetworkSettings.fromBytes(saved.saved, { profile });
    assertEquals(noFetch.calls.length, 0);
    assertEquals(restored.fingerprint, saved.fingerprint);
    assertEquals(restored.toBytes(), saved.saved);
    assertEquals(
      restored.capture!.header.toXDR(),
      bytes(evidence.historyHeaderHex),
    );
  });
  it("verifies named identities and supports custom identity without pretending it is live Testnet proof", async () => {
    {
      using _server = fixture();
      await rejects(() =>
        NetworkSettings.fromTestnet({
          rpcUrl: "https://example.invalid",
          profile,
        })
      );
    }
    {
      using _server = fixture(Networks.TESTNET);
      const value = await NetworkSettings.fromTestnet({
        rpcUrl: "https://example.invalid",
        profile,
      });
      assertEquals(value.networkPassphrase, Networks.TESTNET);
    }
    {
      using _server = fixture("custom local world");
      const value = await NetworkSettings.fromRpc({
        rpcUrl: "http://localhost:1234",
        profile,
      });
      assertEquals(value.networkPassphrase, "custom local world");
    }
  });
  it("retries a moving ledger or changed configuration only within the bounded capture window", async () => {
    {
      using server = fixture(Networks.PUBLIC, (result, request, count) => {
        if (request.method === "getLedgerEntries" && count === 5) {
          result.latestLedger = evidence.ledgerSequence + 1;
        }
      });
      const value = await NetworkSettings.fromMainnet({
        rpcUrl: "https://example.invalid",
        profile,
      });
      assert(value.capture);
      assertEquals(server.calls.length, 10);
    }
    {
      using server = fixture(Networks.PUBLIC, (result, request, count) => {
        if (request.method === "getLedgerEntries" && count % 5 === 0) {
          (result.entries as { lastModifiedLedgerSeq: number }[])[0]
            .lastModifiedLedgerSeq--;
        }
      });
      await rejects(() =>
        NetworkSettings.fromMainnet({
          rpcUrl: "https://example.invalid",
          profile,
        })
      );
      assertEquals(server.calls.length, 15);
    }
  });
  const mutations: {
    label: string;
    method: string;
    change: (row: Record<string, unknown>) => void;
  }[] = [
    {
      label: "non-string configuration bytes",
      method: "getLedgerEntries",
      change: (r) => {
        (r.entries as Record<string, unknown>[])[0].key = 0;
      },
    },
    {
      label: "oversized configuration bytes",
      method: "getLedgerEntries",
      change: (r) => {
        (r.entries as Record<string, unknown>[])[0].xdr = "A".repeat(
          4 * 1024 * 1024 + 1,
        );
      },
    },
    {
      label: "non-configuration key",
      method: "getLedgerEntries",
      change: (r) => {
        (r.entries as { key: string }[])[0].key = xdr.LedgerKey.ttl(
          new xdr.LedgerKeyTtl({ keyHash: new Uint8Array(32) }),
        ).toXDR("base64");
      },
    },
    {
      label: "non-configuration data",
      method: "getLedgerEntries",
      change: (r) => {
        (r.entries as { xdr: string }[])[0].xdr = xdr.LedgerEntryData.ttl(
          new xdr.TtlEntry({
            keyHash: new Uint8Array(32),
            liveUntilLedgerSeq: 1,
          }),
        ).toXDR("base64");
      },
    },
    {
      label: "wrong protocol",
      method: "getNetwork",
      change: (r) => {
        r.protocolVersion = "30";
      },
    },
    {
      label: "imprecise protocol",
      method: "getNetwork",
      change: (r) => {
        r.protocolVersion = 29.1;
      },
    },
    {
      label: "wrong identity",
      method: "getNetwork",
      change: (r) => {
        r.passphrase = Networks.TESTNET;
      },
    },
    {
      label: "missing settings",
      method: "getLedgerEntries",
      change: (r) => {
        (r.entries as unknown[]).pop();
      },
    },
    {
      label: "duplicate settings",
      method: "getLedgerEntries",
      change: (r) => {
        (r.entries as unknown[])[0] = (r.entries as unknown[])[1];
      },
    },
    {
      label: "mismatched key/data",
      method: "getLedgerEntries",
      change: (r) => {
        (r.entries as { key: string }[])[0].key = evidence.records[1].keyXdr;
      },
    },
    {
      label: "future modification",
      method: "getLedgerEntries",
      change: (r) => {
        (r.entries as { lastModifiedLedgerSeq: number }[])[0]
          .lastModifiedLedgerSeq = evidence.ledgerSequence + 1;
      },
    },
    {
      label: "unexpected TTL",
      method: "getLedgerEntries",
      change: (r) => {
        Object.assign((r.entries as object[])[0], { liveUntilLedgerSeq: 1 });
      },
    },
    {
      label: "noncanonical base64",
      method: "getLedgerEntries",
      change: (r) => {
        (r.entries as { xdr: string }[])[0].xdr += "\n";
      },
    },
    {
      label: "malformed native XDR",
      method: "getLedgerEntries",
      change: (r) => {
        (r.entries as { xdr: string }[])[0].xdr = "AA==";
      },
    },
    {
      label: "missing source ledger",
      method: "getLedgers",
      change: (r) => {
        r.ledgers = [];
      },
    },
    {
      label: "wrong header hash",
      method: "getLedgers",
      change: (r) => {
        (r.ledgers as { hash: string }[])[0].hash = "0".repeat(64);
      },
    },
    {
      label: "wrong source sequence",
      method: "getLedgers",
      change: (r) => {
        (r.ledgers as { sequence: number }[])[0].sequence++;
      },
    },
    {
      label: "wrong close time",
      method: "getLedgers",
      change: (r) => {
        (r.ledgers as { ledgerCloseTime: string }[])[0].ledgerCloseTime = "0";
      },
    },
  ];
  for (const mutation of mutations) {
    it(`rejects ${mutation.label} without partial fallback`, async () => {
      using _server = fixture(Networks.PUBLIC, (r, request) => {
        if (request.method === mutation.method) mutation.change(r);
      });
      await rejects(() =>
        NetworkSettings.fromMainnet({
          rpcUrl: "https://example.invalid",
          profile,
        })
      );
    });
  }
  it("rejects malformed transport responses and bounds body consumption", async () => {
    const cases = [
      () => new Response("no", { status: 503 }),
      () => new Response(null),
      () => new Response("not json"),
      () => Response.json({ jsonrpc: "2.0", id: 999, result: {} }),
      () =>
        Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {},
          error: { code: -1 },
        }),
      () => Response.json({ jsonrpc: "1.0", id: 1, result: {} }),
      () => Response.json({ jsonrpc: "2.0", id: 1, result: [] }),
      () => new Response(new Uint8Array(8 * 1024 * 1024 + 1)),
      () => {
        throw new TypeError("network failure");
      },
    ];
    for (const make of cases) {
      using server = stub(globalThis, "fetch", () => Promise.resolve(make()));
      await rejects(() =>
        NetworkSettings.fromRpc({ rpcUrl: "https://example.invalid", profile })
      );
      assertEquals(server.calls.length, 1);
    }
  });
  it("retains the original transport cause without publishing settings", async () => {
    const cause = new TypeError("controlled acquisition failure");
    using transport = stub(globalThis, "fetch", () => Promise.reject(cause));
    const error = await assertRejects(() =>
      NetworkSettings.fromRpc({ rpcUrl: "https://example.invalid", profile })
    );
    assert(error instanceof ERROR.InvalidArgument);
    assertEquals(error.code, ERROR.Code.INVALID_ARGUMENT);
    assertEquals(
      error.message,
      "Failed to capture complete RPC network settings",
    );
    assertEquals(error.cause, cause);
    assertEquals(transport.calls.length, 1);
  });
  it("rejects a custom network identity changing within one capture window", async () => {
    using server = fixture(
      "custom acquisition world",
      (result, request, count) => {
        if (request.method === "getNetwork" && count === 4) {
          result.passphrase = "different acquisition world";
        }
      },
    );
    const error = await assertRejects(() =>
      NetworkSettings.fromRpc({ rpcUrl: "https://example.invalid", profile })
    );
    assert(error instanceof ERROR.InvalidArgument);
    assertEquals(
      error.message,
      "RPC returned the wrong or an inconsistent network identity",
    );
    assertEquals(server.calls.length, 4);
  });
  it("rejects mixed JavaScript routes and invalid URLs before making requests", async () => {
    using server = stub(globalThis, "fetch", () => {
      throw new Error("must validate first");
    });
    for (
      const options of [
        { profile },
        { profile, rpcUrl: "file:///tmp/x" },
        { profile, rpcUrl: "https://user:secret@example.invalid" },
        { profile, rpcUrl: "https://example.invalid#x" },
        { profile, rpcUrl: "not a url" },
        { profile, rpcUrl: "https://example.invalid", configuration: {} },
        { profile, rpcUrl: "https://example.invalid", source: "rpc" },
        { profile, rpcUrl: "https://example.invalid", signal: {} },
      ]
    ) {
      await rejects(() =>
        Reflect.apply(NetworkSettings.fromRpc, NetworkSettings, [options])
      );
    }
    assertEquals(server.calls.length, 0);
  });
  it("cancels before fetch, during capture and during engine preparation without publishing a value", async () => {
    {
      const controller = new AbortController();
      controller.abort();
      using server = fixture();
      await rejects(() =>
        NetworkSettings.fromMainnet({
          rpcUrl: "https://example.invalid",
          profile,
          signal: controller.signal,
        })
      );
      assertEquals(server.calls.length, 0);
    }
    {
      const controller = new AbortController();
      using _server = fixture(Networks.PUBLIC, () => controller.abort());
      await rejects(() =>
        NetworkSettings.fromMainnet({
          rpcUrl: "https://example.invalid",
          profile,
          signal: controller.signal,
        })
      );
    }
    {
      const controller = new AbortController();
      using _server = fixture();
      const delayed = Object.freeze({
        ...profile,
        load: () => {
          controller.abort();
          return profile.load();
        },
      });
      await rejects(() =>
        NetworkSettings.fromMainnet({
          rpcUrl: "https://example.invalid",
          profile: delayed,
          signal: controller.signal,
        })
      );
    }
  });
  it("revalidates saved source bytes, header context and ownership offline", async () => {
    let saved: Uint8Array;
    {
      using _server = fixture();
      saved = (await NetworkSettings.fromMainnet({
        rpcUrl: "https://example.invalid",
        profile,
      })).toBytes();
    }
    const corruptions: ((p: ReturnType<typeof unpack>) => void)[] = [
      (p) => {
        (p.meta.capture as Record<string, unknown>).sourceOrigin =
          "https://example.invalid/secret";
      },
      (p) => {
        (p.meta.capture as Record<string, unknown>).capturedAt = "invalid";
      },
      (p) => {
        (p.meta.capture as Record<string, unknown>).schema = 2;
      },
      (p) => {
        const c = p.meta.capture as { header: number };
        p.blobs[c.header][0] ^= 1;
      },
      (p) => {
        const c = p.meta.capture as {
          entries: {
            key: number;
            data: number;
            lastModifiedLedgerSeq: number;
          }[];
        };
        c.entries[0].lastModifiedLedgerSeq = evidence.ledgerSequence + 1;
      },
      (p) => {
        const c = p.meta.capture as {
          entries: { key: number; data: number }[];
        };
        c.entries[0].key = c.entries[1].key;
      },
      (p) => {
        const c = p.meta.capture as { entries: { data: number }[] };
        p.blobs[c.entries[0].data] = xdr.LedgerEntryData.configSetting(
          xdr.ConfigSettingEntry.configSettingContractMaxSizeBytes(65536),
        ).toXDR();
      },
    ];
    using noFetch = stub(globalThis, "fetch", () => {
      throw new Error("offline");
    });
    for (const corrupt of corruptions) {
      const p = unpack(saved);
      corrupt(p);
      await rejects(() =>
        NetworkSettings.fromBytes(pack(p.meta, p.blobs), { profile })
      );
    }
    assertEquals(noFetch.calls.length, 0);
  });
});

describe("exact native capture validation before offline settings installation", () => {
  it("retains every native byte while detaching returned evidence", () => {
    const { capture, context } = recordedCapture();
    const result = validateCapture(capture, context);
    assertEquals(result, capture);
    assert(result.header !== capture.header);
    for (let n = 0; n < result.entries.length; n++) {
      assert(result.entries[n].key !== capture.entries[n].key);
      assert(result.entries[n].data !== capture.entries[n].data);
    }
    result.header.fill(0);
    result.entries[0].data.fill(0);
    assertEquals(capture.header, bytes(evidence.historyHeaderHex));
    assertEquals(
      xdr.LedgerEntryData.fromXDR(capture.entries[0].data).toXDR("base64"),
      evidence.records[0].dataXdr,
    );
  });
  const corruptions: {
    label: string;
    message: string;
    change: (input: ReturnType<typeof recordedCapture>) => void;
  }[] = [
    {
      label: "non-HTTP source",
      message: "Saved RPC source must contain only its origin",
      change: ({ capture }) => {
        capture.sourceOrigin = "file:///tmp/recorded-settings";
      },
    },
    {
      label: "source path",
      message: "Saved RPC source must contain only its origin",
      change: ({ capture }) => {
        capture.sourceOrigin = "https://example.invalid/private-path";
      },
    },
    {
      label: "noncanonical timestamp",
      message: "Invalid capture timestamp",
      change: ({ capture }) => {
        capture.capturedAt = "2026-10-21T00:00:00Z";
      },
    },
    {
      label: "header hash mismatch",
      message: "RPC header hash or encoding is inconsistent",
      change: ({ capture }) => {
        capture.header[0] ^= 1;
      },
    },
    {
      label: "prepared protocol mismatch",
      message: "Captured header differs from prepared settings context",
      change: ({ context }) => {
        context.protocol++;
      },
    },
    {
      label: "prepared base fee mismatch",
      message: "Captured header differs from prepared settings context",
      change: ({ context }) => {
        context.baseFee++;
      },
    },
    {
      label: "prepared reserve mismatch",
      message: "Captured header differs from prepared settings context",
      change: ({ context }) => {
        context.baseReserve++;
      },
    },
    {
      label: "incomplete prepared configuration",
      message: "Incomplete prepared settings for RPC capture",
      change: ({ context }) => {
        context.settings.pop();
      },
    },
    {
      label: "different prepared native setting",
      message: "Captured RPC settings differ from prepared native inputs",
      change: ({ context }) => {
        context.settings[0] = xdr.ConfigSettingEntry
          .configSettingContractMaxSizeBytes(1).toXDR();
      },
    },
  ];
  for (const corruption of corruptions) {
    it(`rejects ${corruption.label} at the native evidence boundary`, () => {
      const input = recordedCapture();
      corruption.change(input);
      const error = assertThrows(
        () => validateCapture(input.capture, input.context),
        ERROR.InvalidArgument,
        corruption.message,
      );
      assertEquals(error.code, ERROR.Code.INVALID_ARGUMENT);
      assertEquals(error.message, corruption.message);
    });
  }
});
