import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { stub } from "@std/testing/mock";
import { Buffer } from "node:buffer";
import { FixtureCandidate } from "@/env/core/fixture-candidate.ts";
import type { CoreStateSnapshot, CoreStorageEntry } from "@/env/core/types.ts";
import type { CoreFixtureSnapshot } from "@/env/core/fixture-types.ts";
import { createCoreFixtureSnapshot } from "@/env/core/fixture-state.ts";
import { ledger } from "@/env/core/metadata.ts";
import { vector } from "@/env/engine/codec.ts";
import { residentInput } from "colibri-tools/env-core/fixtures/producer-input.ts";
import {
  changed,
  paired,
} from "colibri-tools/env-core/fixtures/fixture-state.ts";
import { createServer } from "node:http";
import { hash, xdr } from "stellar-sdk";
import {
  copyStorageKeys,
  inspectEntries,
  rpcStorageEntries,
} from "@/env/core/storage.ts";
import * as ERROR from "@/env/core/error.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const code = xdr.LedgerKey.contractCode(
  new xdr.LedgerKeyContractCode({ hash: new Uint8Array(32) }),
);
const record = new xdr.LedgerEntry({
  lastModifiedLedgerSeq: 3,
  ext: xdr.LedgerEntryExt.v0(),
  data: xdr.LedgerEntryData.contractCode(
    new xdr.ContractCodeEntry({
      ext: xdr.ContractCodeEntryExt.v0(),
      hash: new Uint8Array(32),
      code: new Uint8Array(),
    }),
  ),
});
const ttlKey = xdr.LedgerKey.ttl(
  new xdr.LedgerKeyTtl({ keyHash: hash(code.toXDR()) }),
);
const ttl = (until: number) =>
  new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 3,
    ext: xdr.LedgerEntryExt.v0(),
    data: xdr.LedgerEntryData.ttl(
      new xdr.TtlEntry({
        keyHash: hash(code.toXDR()),
        liveUntilLedgerSeq: until,
      }),
    ),
  });
const body = (entries: unknown[]) => ({ ledgerSeq: 7, entries });
async function served(
  reply: (path: string, key: string) => unknown,
  run: (port: number) => Promise<void>,
) {
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => text += chunk);
    req.on("end", () => {
      const params = new URLSearchParams(text);
      assertEquals(params.get("ledgerSeq"), "7");
      res.end(JSON.stringify(reply(req.url!, params.get("key")!)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  try {
    await run(address.port);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve())
    );
  }
}

describe("Native resident and hot-archive inspection", () => {
  it("copies keys and rejects standalone TTL inspection", () => {
    const keys = copyStorageKeys([code, code]);
    assert(keys[0] !== code && keys[1] !== keys[0]);
    assertEquals(copyStorageKeys([]), []);
    assertThrows(() => copyStorageKeys([ttlKey]), ERROR.INVALID_CONFIGURATION);
  });
  it("retains exact TTL equality and expired resident bytes in input order", async () => {
    for (const until of [7, 6]) {
      await served((path, key) => {
        assertEquals(path, "/getledgerentryraw");
        return body([{
          entry: (key === ttlKey.toXdr("base64") ? ttl(until) : record).toXdr(
            "base64",
          ),
        }]);
      }, async (port) => {
        const views = await inspectEntries(port, [code, code], 7, 1000);
        assertEquals(
          views.map((v) => v.state),
          until === 7 ? ["live", "live"] : ["expired", "expired"],
        );
        for (const view of views) {
          assert(view.state === "live" || view.state === "expired");
          assertEquals(view.entry.toXdr("base64"), record.toXdr("base64"));
          assertEquals(
            view.ttlEntry?.toXdr("base64"),
            ttl(until).toXdr("base64"),
          );
        }
        assertEquals(
          rpcStorageEntries(views, ["a", "b"]).map((v) => v.liveUntilLedgerSeq),
          until === 7 ? [7, 7] : [0, 0],
        );
      });
    }
  });
  it("reads actual archive records without fabricating TTL or eviction metadata", async () => {
    await served(
      (path) =>
        path === "/getledgerentryraw" ? body([]) : body([{
          state: "archived",
          entry: record.toXdr("base64"),
          liveUntilLedgerSeq: 0,
        }]),
      async (port) => {
        const views = await inspectEntries(port, [code], 7, 1000);
        assertEquals(views, [{ state: "archived", key: code, entry: record }]);
        assertEquals(rpcStorageEntries(views, ["key"]), [{
          key: "key",
          xdr: record.data.toXdr("base64"),
          lastModifiedLedgerSeq: 3,
          liveUntilLedgerSeq: 0,
        }]);
      },
    );
    await served(
      (path) =>
        path === "/getledgerentryraw"
          ? body([])
          : body([{ state: "not-found" }]),
      async (port) => {
        const views = await inspectEntries(port, [code], 7, 1000);
        assertEquals(views, [{ state: "missing", key: code }]);
        assertEquals(rpcStorageEntries(views, ["key"]), []);
      },
    );
  });
  it("handles nonexpiring entries and temporary expiry without archive guesses", async () => {
    const config = xdr.LedgerKey.configSetting(
      new xdr.LedgerKeyConfigSetting({
        configSettingId: xdr.ConfigSettingId.configSettingContractMaxSizeBytes,
      }),
    );
    const entry = new xdr.LedgerEntry({
      lastModifiedLedgerSeq: 3,
      ext: xdr.LedgerEntryExt.v0(),
      data: xdr.LedgerEntryData.configSetting(
        xdr.ConfigSettingEntry.configSettingContractMaxSizeBytes(2000),
      ),
    });
    await served(
      () => body([{ entry: entry.toXdr("base64") }]),
      async (port) => {
        const views = await inspectEntries(port, [config], 7, 1000);
        assertEquals(views, [{ state: "live", key: config, entry }]);
        assertEquals(
          "liveUntilLedgerSeq" in rpcStorageEntries(views, ["c"])[0],
          false,
        );
      },
    );
    const key = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: xdr.ScAddress.scAddressTypeContract(
          new xdr.ContractId(new Uint8Array(32)),
        ),
        key: xdr.ScVal.scvSymbol("t"),
        durability: xdr.ContractDataDurability.temporary,
      }),
    );
    await served((path) => {
      assertEquals(path, "/getledgerentryraw");
      return body([]);
    }, async (port) => {
      assertEquals(await inspectEntries(port, [key, config], 7, 1000), [{
        state: "missing",
        key,
      }, { state: "missing", key: config }]);
      assertEquals(await inspectEntries(port, [], 7, 1000), []);
    });
    assertEquals(
      rpcStorageEntries([{
        state: "expired",
        key,
        entry: record,
        liveUntilLedger: 6,
        ttlEntry: ttl(6),
      }], ["temporary"]),
      [],
    );
  });
  it("rejects inconsistent archive/TTL snapshots, malformed entries and expired deadlines", async () => {
    const future = new xdr.LedgerEntry({
      lastModifiedLedgerSeq: 8,
      ext: record.ext,
      data: record.data,
    });
    const wrong = new xdr.LedgerEntry({
      lastModifiedLedgerSeq: 3,
      ext: record.ext,
      data: xdr.LedgerEntryData.ttl(
        new xdr.TtlEntry({
          keyHash: new Uint8Array(32),
          liveUntilLedgerSeq: 9,
        }),
      ),
    });
    for (
      const reply of [
        null,
        { ledgerSeq: 8, entries: [] },
        body([]),
        body([{ state: "live" }]),
        body([{ state: "not-found", entry: "unexpected" }]),
        body([{ state: "archived", entry: "bad" }]),
        body([{ state: "archived", entry: future.toXdr("base64") }]),
        body([{ state: "archived", entry: wrong.toXdr("base64") }]),
      ]
    ) {
      await served(
        (path) => path === "/getledgerentryraw" ? body([]) : reply,
        async (port) => {
          await assertRejects(
            () => inspectEntries(port, [code], 7, 1000),
            ERROR.ADMIN_FAILURE,
          );
        },
      );
    }
    await served(
      (_path, key) =>
        key === code.toXdr("base64")
          ? body([{ entry: record.toXdr("base64") }])
          : body([]),
      async (port) => {
        await assertRejects(
          () => inspectEntries(port, [code], 7, 1000),
          ERROR.ADMIN_FAILURE,
        );
      },
    );
    await assertRejects(
      () => inspectEntries(1, [code], 7, 0),
      ERROR.ADMIN_FAILURE,
    );
  });
});

function nativeSettingId(entry: xdr.LedgerEntry): number {
  assert(entry.data.type === "configSetting");
  const raw = entry.data.value.toXDR();
  return new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(
    0,
    false,
  );
}
const heldSequence = 100;
const oldFixtureHash = "a".repeat(64), newFixtureHash = "b".repeat(64);
const fixtureTime = "1700001066";
function fixtureView(
  name: string,
  state: CoreStorageEntry["state"],
  temporary = false,
): CoreStorageEntry {
  const source = residentInput().entries.find((e) =>
    e.entry?.data.type === "contractData"
  )!;
  assert(source.entry?.data.type === "contractData");
  const native = source.entry.data.value;
  const durability = temporary
    ? xdr.ContractDataDurability.temporary
    : xdr.ContractDataDurability.persistent;
  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: native.contract,
      key: xdr.ScVal.scvSymbol(name),
      durability,
    }),
  );
  const entry = new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 1,
    ext: xdr.LedgerEntryExt.v0(),
    data: xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: native.ext,
        contract: native.contract,
        key: key.value.key,
        durability,
        val: xdr.ScVal.scvU32(7),
      }),
    ),
  });
  return fixtureState(key, entry, state);
}
function fixtureState(
  key: xdr.LedgerKey,
  entry: xdr.LedgerEntry,
  state: CoreStorageEntry["state"],
): CoreStorageEntry {
  if (state === "missing") return { key, state };
  if (state === "archived") return { key, state, entry };
  const until = state === "expired" ? heldSequence - 1 : heldSequence + 1000;
  const ttlEntry = new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 1,
    ext: xdr.LedgerEntryExt.v0(),
    data: xdr.LedgerEntryData.ttl(
      new xdr.TtlEntry({
        keyHash: hash(key.toXDR()),
        liveUntilLedgerSeq: until,
      }),
    ),
  });
  return { key, state, entry, ttlEntry, liveUntilLedger: until };
}
function fixtureCode(state: CoreStorageEntry["state"]): CoreStorageEntry {
  const value = residentInput().entries.find((e) =>
    e.key.type === "contractCode"
  )!;
  assert(value.entry);
  return fixtureState(value.key, value.entry, state);
}
interface CandidateScenario {
  operation: "archiveExpired" | "restore";
  before: CoreStorageEntry[];
  after: CoreStorageEntry[];
  count: number;
  damageReceipt?: (receipt: Record<string, unknown>) => void;
}
/** Real HTTP/XDR transport with controlled observations/process/publication; no Core databases or persistence are qualified here. */
async function fixtureCandidateScenario(
  s: CandidateScenario,
  run: (
    candidate: FixtureCandidate,
    events: string[],
    published: CoreFixtureSnapshot,
    previous: CoreStateSnapshot,
  ) => Promise<void>,
) {
  let resumed = false;
  const events: string[] = [];
  const queryPaths: string[] = [];
  const settings = residentInput().settings;
  const expectedReceipt = {
    oldHash: oldFixtureHash,
    newHash: s.count ? newFixtureHash : oldFixtureHash,
    ledger: heldSequence,
    closeTime: Number(fixtureTime),
    changedCount: s.count,
    operation: s.operation,
    settlement: "none",
    requiresRestart: s.count > 0,
  };
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => text += chunk);
    req.on("end", () => {
      try {
        const url = new URL(req.url!, "http://127.0.0.1");
        res.setHeader("Connection", "close");
        res.setHeader("Content-Type", "application/json");
        if (url.pathname === "/colibri-storage-fixture") {
          assertEquals(url.searchParams.get("operation"), s.operation);
          assertEquals(url.searchParams.get("expectedHash"), oldFixtureHash);
          assertEquals(
            url.searchParams.get("keys"),
            Buffer.from(vector(s.before.map((v) => v.key.toXDR()))).toString(
              "base64",
            ),
          );
          events.push("admin");
          const receipt: Record<string, unknown> = { ...expectedReceipt };
          s.damageReceipt?.(receipt);
          res.end(JSON.stringify(receipt));
          return;
        }
        const params = new URLSearchParams(text);
        assertEquals(params.get("ledgerSeq"), String(heldSequence));
        const key = xdr.LedgerKey.fromXDR(params.get("key")!, "base64");
        queryPaths.push(url.pathname + ":" + key.type);
        const views = resumed ? s.after : s.before;
        let entry: xdr.LedgerEntry | undefined;
        if (key.type === "configSetting") {
          entry = settings.find((e) =>
            e.data.type === "configSetting" &&
            nativeSettingId(e) === key.value.configSettingId.toXdrObject()
          );
        }
        if (key.type === "ttl") {
          const view = views.find((v) =>
            Buffer.from(hash(v.key.toXDR())).equals(
              Buffer.from(key.value.keyHash.toXdrObject()),
            )
          );
          if (view?.state === "live" || view?.state === "expired") {
            entry = view.ttlEntry;
          }
        }
        const view = views.find((v) =>
          v.key.toXDR("base64") === key.toXDR("base64")
        );
        if (view?.state === "live" || view?.state === "expired") {
          entry = view.entry;
        }
        if (url.pathname === "/getledgerentry") {
          res.end(
            JSON.stringify({
              ledgerSeq: heldSequence,
              entries: view?.state === "archived"
                ? [{ state: "archived", entry: view.entry.toXDR("base64") }]
                : [{ state: "not-found" }],
            }),
          );
          return;
        }
        assertEquals(url.pathname, "/getledgerentryraw");
        res.end(
          JSON.stringify({
            ledgerSeq: heldSequence,
            entries: entry ? [{ entry: entry.toXDR("base64") }] : [],
          }),
        );
      } catch (error) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: String(error) }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  const previous = paired();
  const envelope = xdr.LedgerCloseMeta.fromXDR(
    previous.recordsXdr[0],
    "base64",
  );
  const published = createCoreFixtureSnapshot({
    previous,
    files: previous.files,
    checkpointHeaderXdr: changed(ledger(envelope).headerHistoryXdr),
  });
  const candidate = Object.create(
    FixtureCandidate.prototype,
  ) as FixtureCandidate;
  Object.assign(candidate, {
    context: {
      previous,
      config: previous.checkpoint,
      before: {
        id: oldFixtureHash,
        sequence: heldSequence,
        closeTime: fixtureTime,
      },
      envelope,
    },
    options: { requestTimeoutMs: 2000, keepDirectory: true },
    port: address.port,
    query: address.port,
    process: {
      stop: () => {
        events.push("stop");
        return Promise.resolve();
      },
    },
  });
  const start = stub(candidate, "start", (id) => {
    assertEquals(id, expectedReceipt.newHash);
    events.push("start");
    resumed = true;
    return Promise.resolve();
  });
  const publish = stub(
    candidate as unknown as {
      publish: (id: string) => Promise<CoreFixtureSnapshot>;
    },
    "publish",
    (id) => {
      assertEquals(id, expectedReceipt.newHash);
      events.push("publish");
      return Promise.resolve(published);
    },
  );
  try {
    await run(candidate, events, published, previous);
  } finally {
    await candidate.dispose();
    publish.restore();
    start.restore();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((e) => e ? reject(e) : resolve())
    );
  }
  return queryPaths;
}
function archiveScenario(): CandidateScenario {
  const before = [
    fixtureCode("expired"),
    fixtureView("persistent-expired", "expired"),
    fixtureView("temporary-expired", "expired", true),
    fixtureView("live", "live"),
    fixtureView("archived", "archived"),
    fixtureView("absent", "missing"),
  ];
  const after = before.map((v, index) =>
    index < 2
      ? (assert(v.state !== "missing"),
        fixtureState(v.key, v.entry, "archived"))
      : index === 2
      ? { key: v.key, state: "missing" as const }
      : v
  );
  return { operation: "archiveExpired", before, after, count: 3 };
}
describe("Native fixture candidate storage boundary (controlled Core HTTP observations)", () => {
  it("captures ordered native records, exact TTLs/settings, missing storage and invocation input", async () => {
    const base = residentInput();
    const views: CoreStorageEntry[] = base.entries.map((v) =>
      v.entry
        ? {
          key: v.key,
          state: "live",
          entry: v.entry,
          ...(v.ttlEntry ? { ttlEntry: v.ttlEntry } : {}),
        }
        : { key: v.key, state: "missing" }
    );
    views.push(
      fixtureView("capture-missing-persistent", "missing"),
      fixtureView("capture-missing-temporary", "missing", true),
    );
    const absentCode = xdr.LedgerKey.contractCode(
      new xdr.LedgerKeyContractCode({ hash: new Uint8Array(32).fill(199) }),
    );
    views.push({ key: absentCode, state: "missing" });
    await fixtureCandidateScenario({
      operation: "archiveExpired",
      before: views,
      after: views,
      count: 0,
    }, async (candidate, events) => {
      const result = await candidate.input(
        views.map((v) => v.key),
        base.source,
        base.function,
      );
      assertStrictEquals(result.source, base.source);
      assertStrictEquals(result.function, base.function);
      assertEquals(result.sequence, heldSequence);
      assertEquals(result.timestamp, BigInt(fixtureTime));
      assertEquals(
        result.entries.map((e) => e.key.toXDR()),
        views.map((v) => v.key.toXDR()),
      );
      assertEquals(
        result.entries.map((e) => e.entry?.toXDR() ?? null),
        views.map((v) => v.state === "missing" ? null : v.entry.toXDR()),
      );
      assertEquals(
        result.settings.map((e) => e.toXDR()).sort(),
        base.settings.map((e) => e.toXDR()).sort(),
      );
      assertEquals(events, []);
    });
  });
  it("refuses archived persistent code/data before treating them as an absent resident input", async () => {
    for (
      const view of [
        fixtureCode("archived"),
        fixtureView("archived-capture", "archived"),
      ]
    ) {
      await fixtureCandidateScenario({
        operation: "archiveExpired",
        before: [view],
        after: [view],
        count: 0,
      }, async (candidate, events) => {
        await assertRejects(
          () => candidate.capture([view.key]),
          ERROR.UNSUPPORTED_CAPABILITY,
          "Restore archived storage",
        );
        assertEquals(events, []);
      });
    }
  });
  it("archives only expired selected rows while preserving live/archive/missing state and publishes after verification", async () => {
    const s = archiveScenario();
    await fixtureCandidateScenario(s, async (candidate, events, published) => {
      const result = await candidate.maintain(
        s.operation,
        s.before.map((v) => v.key),
      );
      assertEquals(result.changedCount, 3);
      assertEquals(result.settlement, { kind: "none" });
      assertStrictEquals(result.snapshot, published);
      assertEquals(events, ["admin", "stop", "start", "publish"]);
    });
  });
  it("restores expired and archived persistent rows without changing other entries", async () => {
    const before = [
      fixtureCode("archived"),
      fixtureView("restore-expired", "expired"),
      fixtureView("restore-live", "live"),
      fixtureView("restore-missing", "missing"),
    ];
    const after = before.map((v, n) =>
      n < 2
        ? (assert(v.state !== "missing"), fixtureState(v.key, v.entry, "live"))
        : v
    );
    const s: CandidateScenario = {
      operation: "restore",
      before,
      after,
      count: 2,
    };
    await fixtureCandidateScenario(s, async (candidate, events, published) => {
      const result = await candidate.maintain(
        s.operation,
        before.map((v) => v.key),
      );
      assertStrictEquals(result.snapshot, published);
      assertEquals(result.changedCount, 2);
      assertEquals(events, ["admin", "stop", "start", "publish"]);
    });
  });
  it("retains exact parent identity without restarting or publishing a no-op", async () => {
    for (const operation of ["archiveExpired", "restore"] as const) {
      const before = [
        fixtureView("no-op-live", "live"),
        fixtureView("no-op-missing", "missing"),
        ...(operation === "archiveExpired"
          ? [fixtureView("no-op-archived", "archived")]
          : []),
      ];
      await fixtureCandidateScenario({
        operation,
        before,
        after: before,
        count: 0,
      }, async (candidate, events, _published, previous) => {
        const result = await candidate.maintain(
          operation,
          before.map((v) => v.key),
        );
        assertStrictEquals(result.snapshot, previous);
        assertEquals(result.changedCount, 0);
        assertEquals(result.snapshot.schema, "colibri.core.state/1");
        assertEquals(result.settlement, { kind: "none" });
        assertEquals(events, ["admin"]);
      });
    }
  });
  it("rejects temporary restoration before a mutation request", async () => {
    const v = fixtureView("temporary-cannot-restore", "expired", true);
    await fixtureCandidateScenario({
      operation: "restore",
      before: [v],
      after: [v],
      count: 0,
    }, async (candidate, events) => {
      await assertRejects(
        () => candidate.maintain("restore", [v.key]),
        ERROR.INVALID_CONFIGURATION,
        "Temporary storage cannot be restored",
      );
      assertEquals(events, []);
    });
  });
  it("rejects nonstorage restoration and propagates native administration errors", async () => {
    const account = residentInput().entries.find((v) =>
      v.key.type === "account" && v.entry
    )!;
    const view: CoreStorageEntry = {
      key: account.key,
      state: "live",
      entry: account.entry!,
    };
    await fixtureCandidateScenario({
      operation: "restore",
      before: [view],
      after: [view],
      count: 0,
    }, async (candidate, events) => {
      await assertRejects(
        () => candidate.maintain("restore", [view.key]),
        ERROR.INVALID_CONFIGURATION,
      );
      assertEquals(events, []);
    });
    const scenario = archiveScenario();
    scenario.damageReceipt = (r) =>
      r.exception = "controlled native administration failure";
    await fixtureCandidateScenario(scenario, async (candidate, events) => {
      await assertRejects(
        () =>
          candidate.maintain(
            scenario.operation,
            scenario.before.map((v) => v.key),
          ),
        ERROR.ADMIN_FAILURE,
        "controlled native administration failure",
      );
      assertEquals(events, ["admin"]);
      await assertRejects(
        () => candidate.api("unavailable-control-endpoint"),
        ERROR.ADMIN_FAILURE,
        "Fixture Core HTTP failure",
      );
    });
  });
  it("rejects every mismatched receipt field before restart/publication", async () => {
    const mutations: ((r: Record<string, unknown>) => void)[] = [
      (r) => r.oldHash = "c".repeat(64),
      (r) => delete r.newHash,
      (r) => r.newHash = 7,
      (r) => r.newHash = "invalid",
      (r) => r.ledger = heldSequence + 1,
      (r) => r.closeTime = Number(fixtureTime) + 1,
      (r) => r.changedCount = 2,
      (r) => r.operation = "restore",
      (r) => r.settlement = "charged",
      (r) => r.requiresRestart = false,
      (r) => r.newHash = oldFixtureHash,
    ];
    for (const damageReceipt of mutations) {
      const s = archiveScenario();
      s.damageReceipt = damageReceipt;
      await fixtureCandidateScenario(s, async (candidate, events) => {
        await assertRejects(
          () => candidate.maintain(s.operation, s.before.map((v) => v.key)),
          ERROR.INVALID_METADATA,
          "Invalid native storage fixture receipt",
        );
        assertEquals(events, ["admin"]);
      });
    }
  });
  it("rejects wrong physical state or changed entry data without publishing", async () => {
    for (const mismatch of ["state", "data"] as const) {
      const s = archiveScenario();
      const original = s.before[1];
      assert(
        original.state !== "missing" &&
          original.entry.data.type === "contractData",
      );
      if (mismatch === "state") {
        s.after[1] = fixtureState(original.key, original.entry, "live");
      } else {
        const value = original.entry.data.value;
        const entry = new xdr.LedgerEntry({
          lastModifiedLedgerSeq: original.entry.lastModifiedLedgerSeq,
          ext: original.entry.ext,
          data: xdr.LedgerEntryData.contractData(
            new xdr.ContractDataEntry({
              ext: value.ext,
              contract: value.contract,
              key: value.key,
              durability: value.durability,
              val: xdr.ScVal.scvU32(999),
            }),
          ),
        });
        s.after[1] = fixtureState(original.key, entry, "archived");
      }
      await fixtureCandidateScenario(s, async (candidate, events) => {
        await assertRejects(
          () => candidate.maintain(s.operation, s.before.map((v) => v.key)),
          ERROR.INVALID_CHECKPOINT,
          "Native storage fixture differs",
        );
        assertEquals(events, ["admin", "stop", "start"]);
      });
    }
  });
});
