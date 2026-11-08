import * as ERROR from "@/env/rpc/error.ts";
import type { RpcHttpOptions, RpcResponse } from "@/env/rpc/types.ts";

/** Minimal portable dispatch boundary implemented by RpcModel. */
export interface RpcDispatcher {
  /** Execute one JSON-RPC envelope; notifications produce no response. */
  dispatch(request: unknown): Promise<RpcResponse | null>;
}

/** Create a fetch-style handler usable in browser Workers, Deno, or Node adapters. */
export function createRpcHandler(
  model: RpcDispatcher,
  options: RpcHttpOptions = {},
): (request: Request) => Promise<Response> {
  const limit = options.maxRequestBytes ?? 2 * 1024 * 1024;
  const origin = options.allowOrigin ?? "*";
  if (
    !Number.isSafeInteger(limit) || limit < 1 || typeof origin !== "string" ||
    /[\r\n]/.test(origin)
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Invalid HTTP body limit or CORS origin",
    );
  }
  const headers = {
    "content-type": "application/json",
    "access-control-allow-origin": origin,
    "access-control-allow-headers":
      "content-type, x-client-name, x-client-version",
    "access-control-allow-methods": "POST, OPTIONS",
    "cache-control": "no-store",
  };
  return (request) => handleRequest(model, request, limit, headers);
}

/** Apply HTTP method, parse and dispatch response semantics. */
async function handleRequest(
  model: RpcDispatcher,
  request: Request,
  limit: number,
  headers: Record<string, string>,
): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== "POST") {
    return new Response("JSON-RPC requires POST", {
      status: 405,
      headers: { ...headers, allow: "POST, OPTIONS" },
    });
  }
  let payload: unknown;
  try {
    const bytes = await readRequestBody(request, limit);
    if (bytes === null) {
      return new Response("Request body too large", { status: 413, headers });
    }
    payload = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    return Response.json({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    }, { headers });
  }
  try {
    const response = await model.dispatch(payload);
    return response === null
      ? new Response(null, { status: 204, headers })
      : Response.json(response, { headers });
  } catch (cause) {
    const error = cause instanceof ERROR.RpcModelError
      ? cause
      : new ERROR.INTERNAL_FAILURE(cause);
    return Response.json({
      error: { code: error.code, message: error.message },
    }, { status: 503, headers });
  }
}

/** Read a bounded stream; null denotes a declared or observed size overflow. */
async function readRequestBody(
  request: Request,
  limit: number,
): Promise<Uint8Array | null> {
  const declared = request.headers.get("content-length");
  if (
    declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit)
  ) {
    await request.body?.cancel();
    return null;
  }
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (reader) {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        length += chunk.value.byteLength;
        if (length > limit) {
          await reader.cancel();
          return null;
        }
        chunks.push(chunk.value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
