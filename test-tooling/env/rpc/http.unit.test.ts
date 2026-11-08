import { assertEquals, assertInstanceOf, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import * as ERROR from "@/env/rpc/error.ts";
import { createRpcHandler } from "@/env/rpc/http.ts";
import type { RpcResponse } from "@/env/rpc/types.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const success: RpcResponse = {
  jsonrpc: "2.0",
  id: 1,
  result: { passphrase: "isolated", protocolVersion: 29 },
};
const post = (body?: BodyInit | null, headers?: HeadersInit) =>
  new Request("http://local/", { method: "POST", body, headers });

describe("Portable RPC HTTP boundary", () => {
  it("allows stock SDK preflight headers without enabling credentials or arbitrary headers", async () => {
    let calls = 0;
    const model = {
      dispatch: () => {
        calls++;
        return Promise.resolve(success);
      },
    };
    for (const allowOrigin of [undefined, "http://browser.local"]) {
      const handler = createRpcHandler(model, { allowOrigin });
      const preflight = await handler(
        new Request("http://local/", {
          method: "OPTIONS",
          headers: {
            origin: "http://browser.local",
            "access-control-request-method": "POST",
            "access-control-request-headers":
              "content-type,x-client-name,x-client-version",
          },
        }),
      );
      assertEquals(preflight.status, 204);
      assertEquals(await preflight.text(), "");
      assertEquals(
        preflight.headers.get("access-control-allow-origin"),
        allowOrigin ?? "*",
      );
      assertEquals(
        preflight.headers.get("access-control-allow-headers")?.split(/,\s*/)
          .sort(),
        [
          "content-type",
          "x-client-name",
          "x-client-version",
        ],
      );
      assertEquals(
        preflight.headers.get("access-control-allow-methods"),
        "POST, OPTIONS",
      );
      assertEquals(
        preflight.headers.has("access-control-allow-credentials"),
        false,
      );
      assertEquals(calls, 0);
      const unsupported = await handler(
        new Request("http://local/", {
          method: "OPTIONS",
          headers: {
            origin: "http://other.local",
            "access-control-request-method": "DELETE",
            "access-control-request-headers": "authorization,x-custom-header",
          },
        }),
      );
      assertEquals(
        unsupported.headers.get("access-control-allow-origin"),
        allowOrigin ?? "*",
      );
      assertEquals(
        unsupported.headers.get("access-control-allow-headers")?.includes(
          "authorization",
        ),
        false,
      );
      assertEquals(
        unsupported.headers.get("access-control-allow-headers")?.includes(
          "x-custom-header",
        ),
        false,
      );
      assertEquals(
        unsupported.headers.get("access-control-allow-methods")?.includes(
          "DELETE",
        ),
        false,
      );
    }
  });

  it("dispatches JSON, provides configurable CORS and rejects unsupported methods", async () => {
    const requests: unknown[] = [];
    const handler = createRpcHandler({
      dispatch: (request) => {
        requests.push(request);
        return Promise.resolve(success);
      },
    }, { allowOrigin: "http://example.local" });
    const response = await handler(post('{"id":1,"method":"getNetwork"}'));
    assertEquals(await response.json(), success);
    assertEquals(requests, [{ id: 1, method: "getNetwork" }]);
    assertEquals(
      response.headers.get("access-control-allow-origin"),
      "http://example.local",
    );
    assertEquals(response.headers.get("cache-control"), "no-store");
    const options = await handler(
      new Request("http://local/", { method: "OPTIONS" }),
    );
    assertEquals(options.status, 204);
    assertEquals(
      options.headers.get("access-control-allow-methods"),
      "POST, OPTIONS",
    );
    const get = await handler(new Request("http://local/"));
    assertEquals(get.status, 405);
    assertEquals(get.headers.get("allow"), "POST, OPTIONS");
    await get.body?.cancel();
  });

  it("returns parse errors for absent, invalid JSON, invalid UTF-8 and failing streams", async () => {
    const handler = createRpcHandler({
      dispatch: () => Promise.resolve(success),
    });
    const broken = new ReadableStream({
      start(controller) {
        controller.error(new Error("broken"));
      },
    });
    for (
      const request of [
        post(),
        post("{"),
        post(new Uint8Array([255])),
        post(broken),
      ]
    ) {
      const result = await handler(request);
      assertEquals(result.status, 200);
      assertEquals((await result.json()).error.code, -32700);
    }
  });

  it("bounds declared and streamed body size before JSON dispatch", async () => {
    let called = false;
    const handler = createRpcHandler({
      dispatch: () => {
        called = true;
        return Promise.resolve(success);
      },
    }, { maxRequestBytes: 10 });
    for (
      const request of [
        post("abcdefghijkl"),
        post("hi", { "content-length": "11" }),
        post(null, { "content-length": "no" }),
      ]
    ) {
      const response = await handler(request);
      assertEquals(response.status, 413);
      await response.body?.cancel();
    }
    assertEquals(called, false);
  });

  it("handles multi-chunk bodies and notifications without emitting a JSON response", async () => {
    const handler = createRpcHandler({ dispatch: () => Promise.resolve(null) });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"method":'));
        controller.enqueue(new TextEncoder().encode('"getHealth"}'));
        controller.close();
      },
    });
    const response = await handler(post(stream));
    assertEquals(response.status, 204);
    assertEquals(await response.text(), "");
  });

  it("exposes deliberate disconnects as HTTP 503 and wraps unknown failures", async () => {
    for (
      const failure of [
        new ERROR.TRANSPORT_FAILURE("lost ack"),
        new Error("private cause"),
      ]
    ) {
      const handler = createRpcHandler({
        dispatch: () => Promise.reject(failure),
      });
      const response = await handler(post("{}"));
      assertEquals(response.status, 503);
      const body = await response.json();
      assertEquals(
        body.error.code,
        failure instanceof ERROR.TRANSPORT_FAILURE
          ? ERROR.Code.TRANSPORT_FAILURE
          : ERROR.Code.INTERNAL_FAILURE,
      );
    }
  });

  it("rejects invalid body-size and header configuration", () => {
    for (const value of [0, -1, 0.5, NaN, Infinity]) {
      assertThrows(
        () =>
          createRpcHandler({ dispatch: () => Promise.resolve(null) }, {
            maxRequestBytes: value,
          }),
        ERROR.INVALID_CONFIGURATION,
      );
    }
    assertThrows(
      () =>
        createRpcHandler({ dispatch: () => Promise.resolve(null) }, {
          allowOrigin: "bad\r\nheader",
        }),
      ERROR.INVALID_CONFIGURATION,
    );
  });
});

describe("RPC typed error family", () => {
  it("each code has its concrete constructor and wire diagnostic", () => {
    const cause = new Error("cause");
    const errors = [
      new ERROR.INVALID_REQUEST("request", cause),
      new ERROR.INVALID_PARAMS("params", cause),
      new ERROR.METHOD_NOT_FOUND("missing"),
      new ERROR.UNSUPPORTED_CAPABILITY("core"),
      new ERROR.DISPOSED(),
      new ERROR.BUSY(),
      new ERROR.INVALID_CONFIGURATION("option"),
      new ERROR.INVALID_SNAPSHOT("snapshot", cause),
      new ERROR.TRANSPORT_FAILURE("transport"),
      new ERROR.INJECTED_FAILURE(),
      new ERROR.INTERNAL_FAILURE(cause),
      new ERROR.STATE_CONFLICT("ledger"),
      new ERROR.HTTP_FAILURE("listener", cause),
      new ERROR.INGESTION_BACKLOG_LIMIT(1),
    ];
    assertEquals(
      new Set(errors.map((error) => error.code)).size,
      Object.keys(ERROR.ERROR_TTO_RPC).length,
    );
    for (const error of errors) {
      assertInstanceOf(error, ERROR.RpcModelError);
      assertInstanceOf(error, ERROR.ERROR_TTO_RPC[error.code]);
      assertEquals(error.source, "@colibri/test-tooling/env/rpc");
      assertEquals(error.domain, "tools");
      assertEquals(error.details, error.message);
      assertEquals(error.meta.cause, error.cause);
    }
    new ERROR.INVALID_REQUEST("request");
    new ERROR.INVALID_PARAMS("params");
    new ERROR.INVALID_SNAPSHOT("snapshot");
    new ERROR.HTTP_FAILURE("listener");
  });
});
