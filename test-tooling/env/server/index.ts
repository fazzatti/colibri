/**
 * Loopback RPC and Friendbot for the in-memory Stellar ledger.
 * @module
 */
import { Buffer } from "node:buffer";
import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { NetworkConfig } from "@colibri/core/network";
import { StellarTestLedger } from "@/env/ledger.ts";
import type { EnvConfig, LedgerHostOptions } from "@/env/types.ts";
import * as ERROR from "@/env/error.ts";

export type * from "@/env/types.ts";
export { StellarTestLedger };
// NetworkConfig has public type predicates. Keep their result types visible
// in the generated API reference without exporting any Core runtime helpers.
export type {
  CustomNetworkConfig,
  FutureNetConfig,
  HorizonConfig,
  INetworkConfig,
  MainNetConfig,
  NetworkConfig,
  NetworkPassphrase,
  NetworkType,
  RPCConfig,
  TestNetConfig,
} from "@colibri/core/network";

const HOST = "127.0.0.1";
const BODY_LIMIT = 16 << 20;

/** Start with fresh settings, a saved snapshot or an existing ledger. */
export type ServerOptions =
  & {
    /** Port 0 asks the OS for an available port. This is the default. */
    port?: number;
    /** Optionally close ledgers on a real timer, in milliseconds. Each close advances the virtual clock by closeSeconds. */
    ledgerIntervalMs?: number;
  }
  & (
    | (Partial<EnvConfig> & LedgerHostOptions & {
      snapshot?: never;
      ledger?: never;
    })
    | (LedgerHostOptions & {
      /** Restore a private copy. Closing the listener also disposes this copy. */
      snapshot: string;
      ledger?: never;
    })
    | {
      /** Serve this exact ledger or fork. The caller retains ownership after close. */
      ledger: StellarTestLedger;
      snapshot?: never;
      wasm?: never;
    }
  );

/** Configuration accepted by Colibri clients, including the local archive window. */
export type LocalNetworkConfig =
  & NetworkConfig
  & {
    /** RPC endpoint on IPv4 loopback. */
    readonly rpcUrl: string;
    /** Same RPC endpoint for queries within the retained ledger window. */
    readonly archiveRpcUrl: string;
    /** Local fixture account funding endpoint. */
    readonly friendbotUrl: string;
    /** Plain HTTP is permitted only on this local configuration. */
    readonly allowHttp: true;
  };

/** A running loopback server. It releases only ledgers it creates or restores. */
export interface RunningStellarTestLedger extends AsyncDisposable {
  /** Direct control over the same state used by RPC. */
  readonly ledger: StellarTestLedger;
  /** Pass this directly to a Colibri client or pipeline. */
  readonly networkConfig: LocalNetworkConfig;
  /** Stop the timer and listener. A caller-supplied ledger stays usable. Safe to repeat. */
  close(): Promise<void>;
}

async function dispatch(
  env: StellarTestLedger,
  base: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const url = new URL(request.url!, base);
  if (url.origin !== base || request.headers.host !== url.host) {
    response.writeHead(400).end();
    return;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  // A bodyless HTTP/1 request has no transfer coding or positive length.
  // Older node:http adapters may never finish iterating such a request.
  if (
    request.headers["transfer-encoding"] !== undefined ||
    Number(request.headers["content-length"]) > 0
  ) {
    for await (const part of request) {
      size += part.byteLength;
      if (size > BODY_LIMIT) {
        response.writeHead(413, { connection: "close" }).end();
        return;
      }
      chunks.push(part);
    }
  }
  const reply = await env.handle(
    new Request(url, {
      method: request.method,
      body: size ? Buffer.concat(chunks) : undefined,
    }),
  );
  response.writeHead(reply.status, { "content-type": "application/json" });
  response.end(Buffer.from(await reply.arrayBuffer()));
}

function validateListener(
  port: number,
  ledgerIntervalMs: number | undefined,
): void {
  if (
    ledgerIntervalMs !== undefined &&
    (!Number.isInteger(ledgerIntervalMs) || ledgerIntervalMs < 1 ||
      ledgerIntervalMs > 2147483647)
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      "ledgerIntervalMs must be an integer between 1 and 2147483647 milliseconds.",
    );
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ERROR.INVALID_CONFIGURATION(
      "The port must be an integer in the range 0 to 65535.",
    );
  }
}

/** Start the Rust ledger and return a ready-to-use Colibri network configuration.
 * @param options - Fresh settings, a snapshot or a caller-owned ledger, with an optional port and timer.
 * By default ledgers close on submission. Select manual mode with ledgerIntervalMs
 * to batch queued transactions. A failed tick stops the timer and close() reports the error.
 * @returns A listening server bound only to 127.0.0.1.
 * @throws If the settings, snapshot or port are invalid, or the listener cannot start.
 * @example
 * ```ts
 * import { startStellarTestLedger } from "jsr:@colibri/test-tooling/env/server";
 * await using local = await startStellarTestLedger({ preset: "testnet" });
 * const { networkConfig, ledger } = local;
 * console.log(networkConfig.rpcUrl, ledger.rpc("getLatestLedger").sequence);
 * ```
 */
export async function startStellarTestLedger(
  options: ServerOptions = {},
): Promise<RunningStellarTestLedger> {
  const { port = 0, ledgerIntervalMs, snapshot, ledger, wasm, ...config } =
    options;
  validateListener(port, ledgerIntervalMs);
  if (snapshot !== undefined && Object.keys(config).length) {
    throw new ERROR.INVALID_CONFIGURATION(
      "The snapshot already contains ledger settings.",
    );
  }
  if (
    ledger !== undefined &&
    (snapshot !== undefined || wasm !== undefined || Object.keys(config).length)
  ) {
    throw new ERROR.INVALID_CONFIGURATION(
      "A supplied ledger cannot be combined with a snapshot, Wasm or new ledger settings.",
    );
  }
  const env = ledger ??
    (snapshot === undefined
      ? await StellarTestLedger.create({ ...config, wasm })
      : await StellarTestLedger.restore(snapshot, { wasm }));
  const networkPassphrase = env.config.passphrase;
  let base: string;
  const server = createServer((req, res) => {
    dispatch(env, base, req, res).catch(() => res.writeHead(400).end());
  });
  let interval: ReturnType<typeof setInterval> | undefined;
  let clockError: unknown;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> =>
    closing ??= new Promise<void>((resolve) => {
      clearInterval(interval);
      if (server.listening) {
        server.close(() => resolve());
        server.closeAllConnections();
      } else {
        resolve();
      }
    }).finally(() => {
      if (ledger === undefined) env.free();
      if (clockError !== undefined) throw clockError;
    });
  try {
    server.listen(port, HOST);
    await once(server, "listening");
    base = "http://" + HOST + ":" + (server.address() as AddressInfo).port;
    const networkConfig = NetworkConfig.CustomNet({
      networkPassphrase,
      rpcUrl: base + "/rpc",
      archiveRpcUrl: base + "/rpc",
      friendbotUrl: base + "/friendbot",
      allowHttp: true,
    }) as LocalNetworkConfig;
    if (ledgerIntervalMs !== undefined) {
      interval = setInterval(() => {
        try {
          env.closeLedger();
        } catch (error) {
          clearInterval(interval);
          clockError = error;
        }
      }, ledgerIntervalMs);
    }
    return { ledger: env, networkConfig, close, [Symbol.asyncDispose]: close };
  } catch (error) {
    await close();
    throw new ERROR.SERVER_ERROR(error);
  }
}
