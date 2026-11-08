/**
 * Optional loopback HTTP listener for Node and Deno node:http runtimes.
 *
 * @module @colibri/test-tooling/env/rpc/node
 */
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { Readable } from "node:stream";
import * as ERROR from "@/env/rpc/error.ts";
import { createRpcHandler, type RpcDispatcher } from "@/env/rpc/http.ts";
export type { RpcDispatcher } from "@/env/rpc/http.ts";
export type * from "@/env/rpc/types.ts";
import type { RpcHttpOptions } from "@/env/rpc/types.ts";

/** Explicit local socket and portable handler configuration. */
export interface RpcListenOptions extends RpcHttpOptions {
  /** Loopback port; zero asks the OS for an unused port. Default zero. */
  port?: number;
  /** Loopback address only. Default 127.0.0.1. */
  hostname?: "127.0.0.1" | "::1";
}

/** Running local facade. Closing it does not dispose the caller-owned model. */
export interface RpcListener {
  /** Actual loopback RPC URL, including the selected port. */
  readonly url: string;
  /** Idempotently release the socket and any remaining keepalive connections. */
  close(): Promise<void>;
  /** Integrate with await using scopes. */
  [Symbol.asyncDispose](): Promise<void>;
}

/** Start an optional local HTTP facade without changing global SDK or fetch state. */
export async function serveRpc(
  model: RpcDispatcher,
  options: RpcListenOptions = {},
): Promise<RpcListener> {
  const port = options.port ?? 0, hostname = options.hostname ?? "127.0.0.1";
  if (
    !Number.isInteger(port) || port < 0 || port > 65535 ||
    (hostname !== "127.0.0.1" && hostname !== "::1")
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      "HTTP listener requires a loopback address and port 0..65535",
    );
  }
  const handler = createRpcHandler(model, options);
  const server = createServer((incoming, outgoing) => {
    void serveRequest(handler, incoming, outgoing);
  });
  await new Promise<void>((resolve, reject) => {
    server.once(
      "error",
      (cause) =>
        reject(
          new ERROR.HTTP_FAILURE("Could not start local RPC listener", cause),
        ),
    );
    server.listen(port, hostname, resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new ERROR.HTTP_FAILURE(
      "Local RPC listener did not expose a TCP address",
    );
  }
  let disposal: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (!disposal) {
      disposal = new Promise<void>((resolve, reject) => {
        server.close((cause) =>
          cause
            ? reject(
              new ERROR.HTTP_FAILURE(
                "Could not close local RPC listener",
                cause,
              ),
            )
            : resolve()
        );
        server.closeAllConnections();
      });
    }
    return disposal;
  };
  return {
    url: `http://${hostname === "::1" ? "[::1]" : hostname}:${address.port}`,
    close,
    [Symbol.asyncDispose]: close,
  };
}

/** Adapt one native HTTP request to the portable fetch handler. */
async function serveRequest(
  handler: (request: Request) => Promise<Response>,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
): Promise<void> {
  try {
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (Array.isArray(value)) {
        for (const item of value) headers.append(name, item);
      } else if (value !== undefined) headers.set(name, value);
    }
    const method = incoming.method ?? "POST";
    const body = method === "GET" || method === "HEAD"
      ? undefined
      : Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
    const init: RequestInit & { duplex: "half" } = {
      method,
      headers,
      body,
      duplex: "half",
    };
    const response = await handler(new Request("http://localhost/", init));
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(new Uint8Array(await response.arrayBuffer()));
  } catch (cause) {
    if (!outgoing.headersSent) {
      outgoing.writeHead(503, { "content-type": "application/json" });
    }
    outgoing.end(
      JSON.stringify({
        error:
          new ERROR.HTTP_FAILURE("Local HTTP request failed", cause).message,
      }),
    );
  }
}
