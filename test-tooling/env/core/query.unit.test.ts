import { assert, assertEquals, assertRejects } from "@std/assert";
import { stub } from "@std/testing/mock";
import { createServer } from "node:http";
import { xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { verifyQuerySnapshot } from "@/env/core/query.ts";
import * as ERROR from "@/env/core/error.ts";
const { describe, it } = recordColibriTests(import.meta.url);
// Canonical synthetic account/SAC entries captured from the native fixture.
const accountXdr =
  "AAAABAAAAAAAAAAArNzISU1Fj0SnqqwdaoTsYk2u6IQ22yribme6ZFoQYigAAAAAO5m0XwAAAAMAAAABAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAACAAAAAAAAAAAAAAAAAAAAAwAAAAAAAAAEAAAAAGVT+NAAAAAA";
const contractXdr =
  "AAAABAAAAAYAAAAAAAAAASLYJPZJ5jVhLogwRlNlX5hxFNZQ/2+BHH6bIutSkg45AAAAFAAAAAEAAAATAAAAAQAAAAEAAAACAAAADwAAAAhNRVRBREFUQQAAABEAAAABAAAAAwAAAA8AAAAHZGVjaW1hbAAAAAADAAAABwAAAA8AAAAEbmFtZQAAAA4AAAAGbmF0aXZlAAAAAAAPAAAABnN5bWJvbAAAAAAADgAAAAZuYXRpdmUAAAAAABAAAAABAAAAAQAAAA8AAAAJQXNzZXRJbmZvAAAAAAAAEAAAAAEAAAABAAAADwAAAAZOYXRpdmUAAAAAAAA=";
const account = xdr.LedgerEntry.fromXDR(accountXdr, "base64");
if (account.data.type !== "account") throw new Error("Invalid fixture");
const root = account.data.value.accountId.toXDR().slice(4);
const valid = JSON.stringify({
  ledgerSeq: 4,
  entries: [{ entry: accountXdr }],
});
async function served(
  respond: (
    body: string,
    headers: string[],
  ) => { status: number; body: string } | undefined,
  run: (port: number) => Promise<void>,
) {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (data) => body += data);
    request.on("end", () => {
      const result = respond(body, request.rawHeaders);
      if (result) {
        response.writeHead(result.status);
        response.end(result.body);
      }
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
const verify = (
  port: number,
  expected: xdr.LedgerEntry | undefined = account,
  timeout = 300,
) => verifyQuerySnapshot(port, root, 4, expected, timeout);

describe("Native query snapshot readiness", () => {
  it("waits only for an absent snapshot and validates canonical bytes at the requested ledger", async () => {
    let count = 0;
    let observedBody = "", observedHeaders: string[] = [];
    await served((body, headers) => {
      observedBody = body;
      observedHeaders = headers;
      return ++count === 1
        ? { status: 404, body: "Ledger not found\n" }
        : { status: 200, body: valid };
    }, async (port) => {
      await verify(port);
      await verifyQuerySnapshot(port, root, 4, undefined, 300);
    });
    assertEquals(count, 3);
    assert(observedHeaders.includes("Content-Length"));
    assertEquals(new URLSearchParams(observedBody).get("ledgerSeq"), "4");
  });
  it("rejects stale, malformed, missing or different entries instead of advancing the ledger", async () => {
    const cases = [
      { status: 503, body: "Unavailable" },
      { status: 404, body: "Different route error" },
      { status: 200, body: "invalid-json" },
      {
        status: 200,
        body: JSON.stringify({
          ledgerSeq: 5,
          entries: [{ entry: accountXdr }],
        }),
      },
      { status: 200, body: JSON.stringify({ ledgerSeq: 4, entries: [] }) },
      { status: 200, body: JSON.stringify({ ledgerSeq: 4, entries: null }) },
      {
        status: 200,
        body: JSON.stringify({ ledgerSeq: 4, entries: [{ entry: "invalid" }] }),
      },
      {
        status: 200,
        body: JSON.stringify({
          ledgerSeq: 4,
          entries: [{ entry: contractXdr }],
        }),
      },
    ];
    for (const result of cases) {
      await served(() => result, async (port) => {
        await assertRejects(() => verify(port), ERROR.INVALID_CHECKPOINT);
      });
    }
    await served(() => ({ status: 200, body: valid }), async (port) => {
      await assertRejects(
        () => verifyQuerySnapshot(port, new Uint8Array(32), 4, undefined, 300),
        ERROR.INVALID_CHECKPOINT,
      );
      const changed = new xdr.LedgerEntry({
        lastModifiedLedgerSeq: account.lastModifiedLedgerSeq + 1,
        data: account.data,
        ext: account.ext,
      });
      await assertRejects(
        () => verify(port, changed),
        ERROR.INVALID_CHECKPOINT,
      );
    });
  });
  it("bounds missing, stalled, oversized and disconnected query responses", async () => {
    await served(
      () => ({ status: 404, body: "Ledger not found" }),
      async (port) => {
        await assertRejects(
          () => verify(port, account, 50),
          ERROR.INVALID_CHECKPOINT,
        );
      },
    );
    await served(() => undefined, async (port) => {
      await assertRejects(
        () => verify(port, account, 30),
        ERROR.INVALID_CHECKPOINT,
      );
    });
    let stoppedPort = 0;
    await served(
      () => ({ status: 200, body: "x".repeat(65537) }),
      async (port) => {
        stoppedPort = port;
        await assertRejects(() => verify(port), ERROR.INVALID_CHECKPOINT);
      },
    );
    await assertRejects(() => verify(stoppedPort), ERROR.INVALID_CHECKPOINT);
  });
  it("expires an absent snapshot after its response without retrying or changing ledger context", async () => {
    let now = 0;
    let requests = 0;
    let body = "";
    await served((input) => {
      requests++;
      body = input;
      now = 301;
      return { status: 404, body: "Ledger not found\n" };
    }, async (port) => {
      using _clock = stub(performance, "now", () => now);
      const error = await assertRejects(
        () => verify(port, account, 300),
        ERROR.INVALID_CHECKPOINT,
        "Native Core query snapshot is not ready or does not match the saved ledger.",
      );
      assertEquals(error.code, ERROR.Code.INVALID_CHECKPOINT);
      assertEquals(
        error.message,
        "Native Core query snapshot is not ready or does not match the saved ledger.",
      );
      assert(error.cause instanceof ERROR.INVALID_CHECKPOINT);
      assertEquals(error.cause.code, ERROR.Code.INVALID_CHECKPOINT);
      assertEquals(
        error.cause.message,
        "Core query snapshot readiness deadline exceeded",
      );
      assert(error.meta.cause === error.cause);
    });
    assertEquals(requests, 1, "an expired readiness window must not retry");
    const sent = new URLSearchParams(body);
    assertEquals(sent.get("ledgerSeq"), "4");
    const encodedKey = sent.get("key");
    assert(encodedKey !== null);
    const key = xdr.LedgerKey.fromXDR(encodedKey, "base64");
    assert(key.type === "account");
    assert(account.data.type === "account");
    assertEquals(
      key.value.accountId.toXDR(),
      account.data.value.accountId.toXDR(),
    );
  });
});
