import { assert, assertEquals, assertRejects } from "@std/assert";
import { createServer } from "node:http";
import { submitHttp } from "@/env/core/admin-submit.ts";
import * as ERROR from "@/env/core/error.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

const { describe, it } = recordColibriTests(import.meta.url);

async function served(
  status: number,
  body: string,
  run: (port: number, requests: () => number) => Promise<void>,
) {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    response.writeHead(status, { Location: "/unexpected-retry" });
    response.end(body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert(address && typeof address !== "string");
  try {
    await run(address.port, () => requests);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done, reject) =>
      server.close((error) => error ? reject(error) : done())
    );
  }
}

describe("Native Core transaction HTTP carrier", () => {
  it("preserves a large percent-encoded query through the owned loopback route", async () => {
    const query = new URLSearchParams({ blob: "A+".repeat(30_000) + "==" })
      .toString();
    const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const port = (listener.addr as Deno.NetAddr).port;
    let path = "";
    const server = (async () => {
      const connection = await listener.accept();
      try {
        const buffer = new Uint8Array(16384);
        let header = "";
        while (!header.includes("\r\n\r\n")) {
          const count = await connection.read(buffer);
          assert(count !== null, "complete request headers required");
          header += new TextDecoder().decode(buffer.subarray(0, count));
          assert(header.length < 200_000, "fixture header bound");
        }
        path = header.split("\r\n")[0].split(" ")[1];
        await connection.write(new TextEncoder().encode(
          'HTTP/1.1 200 OK\r\nContent-Length: 20\r\nConnection: close\r\n\r\n{"status":"PENDING"}',
        ));
      } finally {
        connection.close();
      }
    })();
    try {
      const response = await submitHttp(port, query, 2000);
      assert(response.ok);
      assertEquals(await response.text(), '{"status":"PENDING"}');
      assertEquals(path.length, query.length + 4);
      assert(
        path === `/tx?${query}`,
        "original encoded transaction query retained",
      );
    } finally {
      listener.close();
      await server;
    }
  });

  it("retains success/error bodies and never follows redirects or retries", async () => {
    for (const status of [200, 204, 299, 302, 503]) {
      const body = status === 204 ? "" : "original Core response";
      await served(status, body, async (port, requests) => {
        const response = await submitHttp(port, "blob=AAAA", 1000);
        assertEquals(response.ok, status >= 200 && status < 300);
        assertEquals(await response.text(), body);
        assertEquals(requests(), 1);
      });
    }
  });

  it("bounds response bytes and rejects oversized data before accepting a body", async () => {
    await served(200, "漢字", async (port) => {
      const accepted = await submitHttp(port, "blob=AAAA", 1000, 6);
      assertEquals(await accepted.text(), "漢字");
      await assertRejects(
        () => submitHttp(port, "blob=AAAA", 1000, 5),
        ERROR.ADMIN_FAILURE,
        "byte limit",
      );
    });
  });

  it("keeps a bounded request deadline without replaying a timed-out mutation", async () => {
    let requests = 0;
    const server = createServer(() => requests++);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    assert(address && typeof address !== "string");
    try {
      await assertRejects(() => submitHttp(address.port, "blob=AAAA", 50));
      assertEquals(requests, 1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done, reject) =>
        server.close((error) => error ? reject(error) : done())
      );
    }
  });
});
