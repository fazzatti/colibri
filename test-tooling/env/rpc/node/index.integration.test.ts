import { assertEquals, assertRejects } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { rpc } from "stellar-sdk";
import { type IncomingMessage, Server } from "node:http";
import { stub } from "@std/testing/mock";
import * as ERROR from "@/env/rpc/error.ts";
import { serveRpc } from "@/env/rpc/node/index.ts";
import type { RpcDispatcher } from "@/env/rpc/http.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const model: RpcDispatcher = {
  dispatch: (request) =>
    Promise.resolve({
      jsonrpc: "2.0",
      id: (request as { id: number }).id,
      result: { passphrase: "isolated listener", protocolVersion: 29 },
    }),
};

describe("Node/Deno optional RPC listener", () => {
  it("serves a real SDK HTTP client and independent concurrent listeners, then closes idempotently", async () => {
    const a = await serveRpc(model), b = await serveRpc(model);
    try {
      const servers = [a, b].map((listener) =>
        new rpc.Server(listener.url, { allowHttp: true })
      );
      const results = await Promise.all(
        servers.map((server) => server.getNetwork()),
      );
      assertEquals(results.map((network) => network.passphrase), [
        "isolated listener",
        "isolated listener",
      ]);
      const get = await fetch(a.url);
      assertEquals(get.status, 405);
      await get.body?.cancel();
      const options = await fetch(a.url, { method: "OPTIONS" });
      assertEquals(options.status, 204);
      const malformed = await fetch(a.url, { method: "POST", body: "bad" });
      assertEquals((await malformed.json()).error.code, -32700);
      await a.close();
      await a.close();
      await a[Symbol.asyncDispose]();
      assertEquals(
        (await servers[1].getNetwork()).passphrase,
        "isolated listener",
      );
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("reports invalid configuration and actual port conflicts as typed failures", async () => {
    await assertRejects(
      () => serveRpc(model, { port: -1 }),
      ERROR.INVALID_CONFIGURATION,
    );
    await assertRejects(
      () => serveRpc(model, { hostname: "0.0.0.0" as "127.0.0.1" }),
      ERROR.INVALID_CONFIGURATION,
    );
    const first = await serveRpc(model);
    try {
      await assertRejects(
        () => serveRpc(model, { port: Number(new URL(first.url).port) }),
        ERROR.HTTP_FAILURE,
      );
    } finally {
      await first.close();
    }
  });

  it("serves IPv6 loopback when explicitly requested", async () => {
    const listener = await serveRpc(model, { hostname: "::1" });
    try {
      const response = await fetch(listener.url, {
        method: "POST",
        body: '{"id":1}',
      });
      assertEquals(
        (await response.json()).result.passphrase,
        "isolated listener",
      );
    } finally {
      await listener.close();
    }
  });

  it("owns runtime-provided header arrays, handles absent method/headers and releases startup failures", async () => {
    const originalEmit = Server.prototype.emit;
    const intercepted = stub(
      Server.prototype,
      "emit",
      function (this: Server, event: string | symbol, ...args: unknown[]) {
        if (event === "request") {
          const incoming = args[0] as IncomingMessage;
          incoming.method = undefined;
          incoming.headers["optional"] = undefined;
          incoming.headers["set-cookie"] = ["a=1", "b=2"];
        }
        return Reflect.apply(originalEmit, this, [event, ...args]) as boolean;
      },
    );
    const listener = await serveRpc(model);
    try {
      const response = await fetch(listener.url, {
        method: "POST",
        body: '{"id":1}',
      });
      assertEquals(
        (await response.json()).result.passphrase,
        "isolated listener",
      );
    } finally {
      intercepted.restore();
      await listener.close();
    }
    for (const invalid of [null, "unix.socket"]) {
      const address = stub(Server.prototype, "address", () => invalid);
      try {
        await assertRejects(
          () => serveRpc(model),
          ERROR.HTTP_FAILURE,
          "TCP address",
        );
      } finally {
        address.restore();
      }
    }
  });

  it("reports adapter decoding and cleanup failures while closing actual sockets", async () => {
    const originalEmit = Server.prototype.emit;
    const intercepted = stub(
      Server.prototype,
      "emit",
      function (this: Server, event: string | symbol, ...args: unknown[]) {
        if (event === "request") {
          (args[0] as IncomingMessage)
            .headers["invalid"] = "bad\nvalue";
        }
        return Reflect.apply(originalEmit, this, [event, ...args]) as boolean;
      },
    );
    const listener = await serveRpc(model);
    try {
      const response = await fetch(listener.url, {
        method: "POST",
        body: "{}",
      });
      assertEquals(response.status, 503);
      assertEquals((await response.json()).error, "Local HTTP request failed");
    } finally {
      intercepted.restore();
      await listener.close();
    }
    const another = await serveRpc(model);
    const bytes = stub(
      Response.prototype,
      "arrayBuffer",
      () => Promise.reject(new Error("body read failed")),
    );
    try {
      const response = await fetch(another.url, { method: "POST", body: "{}" });
      assertEquals((await response.json()).error, "Local HTTP request failed");
    } finally {
      bytes.restore();
      await another.close();
    }
    const closing = await serveRpc(model);
    const originalClose = Server.prototype.close;
    const close = stub(
      Server.prototype,
      "close",
      function (this: Server, callback?: (error?: Error) => void) {
        return originalClose.call(
          this,
          () => callback?.(new Error("close acknowledgement failed")),
        );
      },
    );
    try {
      await assertRejects(
        () => closing.close(),
        ERROR.HTTP_FAILURE,
        "Could not close",
      );
    } finally {
      close.restore();
    }
  });
});
