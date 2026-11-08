import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { createServer } from "node:http";
import { xdr } from "stellar-sdk";
import { copyEntryKeys, readEntries } from "@/env/core/entries.ts";
import * as ERROR from "@/env/core/error.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const key = xdr.LedgerKey.ttl(
  new xdr.LedgerKeyTtl({ keyHash: new Uint8Array(32) }),
);
const entry = new xdr.LedgerEntry({
  lastModifiedLedgerSeq: 3,
  data: xdr.LedgerEntryData.ttl(
    new xdr.TtlEntry({ keyHash: new Uint8Array(32), liveUntilLedgerSeq: 40 }),
  ),
  ext: xdr.LedgerEntryExt.v0(),
});

async function served(
  body: unknown,
  run: (port: number) => Promise<void>,
  status = 200,
) {
  const server = createServer((request, response) => {
    let data = "";
    request.on("data", (chunk) => data += chunk);
    request.on("end", () => {
      const params = new URLSearchParams(data);
      assertEquals(params.get("ledgerSeq"), "4");
      assertEquals(params.get("key"), key.toXdr("base64"));
      response.writeHead(status);
      response.end(JSON.stringify(body));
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
      server.close((e) => e ? reject(e) : resolve())
    );
  }
}

describe("Exact native resident entry reads", () => {
  it("copies bounded keys and rejects malformed inputs before execution", () => {
    const copy = copyEntryKeys([key, key]);
    assert(copy[0] !== key && copy[0] !== copy[1]);
    assertEquals(
      copy.map((k) => k.toXdr("base64")),
      [key, key].map((k) => k.toXdr("base64")),
    );
    assertEquals(copyEntryKeys([]), []);
    assertEquals(copyEntryKeys(Array(200).fill(key)).length, 200);
    for (const bad of [null, [null], Array(201).fill(key)]) {
      assertThrows(
        () => copyEntryKeys(bad as unknown as xdr.LedgerKey[]),
        ERROR.INVALID_CONFIGURATION,
      );
    }
  });
  it("preserves exact TTL records and duplicates; absence is never a fabricated entry", async () => {
    const body = { ledgerSeq: 4, entries: [{ entry: entry.toXdr("base64") }] };
    await served(body, async (port) => {
      const result = await readEntries(port, [key, key], 4, 1000);
      assertEquals(
        result.map((e) => e?.toXdr("base64")),
        [entry, entry].map((e) => e.toXdr("base64")),
      );
      assert(result[0] !== result[1]);
      assertEquals(await readEntries(port, [], 4, 1000), []);
    });
    for (const body of [{ ledgerSeq: 4 }, { ledgerSeq: 4, entries: [] }]) {
      await served(
        body,
        async (port) =>
          assertEquals(await readEntries(port, [key], 4, 1000), [null]),
      );
    }
  });
  it("rejects stale, unexpected, malformed and future records within one deadline", async () => {
    const wrong = new xdr.LedgerEntry({
      lastModifiedLedgerSeq: entry.lastModifiedLedgerSeq,
      ext: entry.ext,
      data: xdr.LedgerEntryData.ttl(
        new xdr.TtlEntry({
          keyHash: new Uint8Array(32).fill(1),
          liveUntilLedgerSeq: 40,
        }),
      ),
    });
    const future = new xdr.LedgerEntry({
      data: entry.data,
      ext: entry.ext,
      lastModifiedLedgerSeq: 5,
    });
    const value = { entry: entry.toXdr("base64") };
    const cases = [
      null,
      { ledgerSeq: 5 },
      { ledgerSeq: 4, entries: null },
      { ledgerSeq: 4, entries: [value, value] },
      { ledgerSeq: 4, entries: [{ entry: "bad" }] },
      ...[wrong, future].map((e) => ({
        ledgerSeq: 4,
        entries: [{ entry: e.toXdr("base64") }],
      })),
    ];
    for (const body of cases) {
      await served(body, async (port) => {
        await assertRejects(
          () => readEntries(port, [key], 4, 1000),
          ERROR.ADMIN_FAILURE,
        );
      });
    }
    await served({}, async (port) => {
      await assertRejects(
        () => readEntries(port, [key], 4, 1000),
        ERROR.ADMIN_FAILURE,
      );
    }, 404);
    await assertRejects(() => readEntries(1, [key], 4, 0), ERROR.ADMIN_FAILURE);
    await assertRejects(
      () => readEntries(1, [key], 4, 100),
      ERROR.ADMIN_FAILURE,
    );
  });
});
