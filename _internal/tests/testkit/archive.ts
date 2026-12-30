import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { loadLedgerFixtures } from "colibri-internal/tests/fixtures/rpc/get_ledgers/index.ts";
import { gunzipSync } from "node:zlib";
import { once } from "node:events";
import { createServer } from "node:http";
import { Buffer } from "node:buffer";
import type { AddressInfo } from "node:net";
import { Networks, rpc } from "stellar-sdk";
import { startClientNetwork } from "./network.ts";

const { afterAll } = recordColibriTests(import.meta.url);
const fixtures = new Map(
  loadLedgerFixtures().map((row) => [row.sequence, row]),
);
for (const sequence of [59895694, 59895695, 60044284]) {
  const name = "xdr_lcm-v2_" + sequence + ".json.gz";
  const raw = await Deno.readFile(new URL(name, import.meta.url));
  fixtures.set(sequence, readRecording(sequence, raw));
}

/** Check the requested sequence before serving any recording to an SDK client. */
export function readRecording(
  sequence: number,
  raw: Uint8Array,
): rpc.Api.RawLedgerResponse {
  const row: rpc.Api.RawLedgerResponse = JSON.parse(gunzipSync(raw).toString());
  if (row.sequence !== sequence) {
    throw new Error("Mismatched ledger " + sequence);
  }
  return row;
}

const live = await startClientNetwork("mainnet");

const server = createServer(async (req, res) => {
  const chunks: Uint8Array[] = [];
  for await (const part of req) chunks.push(part);
  const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
  const start = Number(params?.startLedger);
  const first = fixtures.get(30_000_000)!;
  const last = fixtures.get(60_661_501)!;
  const info = {
    latestLedger: last.sequence,
    oldestLedger: first.sequence,
    oldestLedgerCloseTime: first.ledgerCloseTime,
    latestLedgerCloseTime: last.ledgerCloseTime,
  };
  const response = method === "getNetwork"
    ? { result: { passphrase: Networks.PUBLIC, protocolVersion: 30 } }
    : method === "getHealth"
    ? { result: { ...info, status: "healthy" } }
    : method === "getLedgers" && fixtures.has(start)
    ? {
      result: {
        ...info,
        ledgers: [fixtures.get(start)],
        cursor: String(start),
      },
    }
    : {
      error: {
        code: -32602,
        message: "No public recording at the requested sequence",
      },
    };
  res.writeHead(200, { "content-type": "application/json" }).end(
    JSON.stringify({ jsonrpc: "2.0", id, ...response }),
  );
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const archiveRpcUrl = "http://127.0.0.1:" +
  (server.address() as AddressInfo).port + "/rpc";
export const mainnetArchiveTestConfig = {
  networkPassphrase: live.networkConfig.networkPassphrase,
  rpcUrl: live.networkConfig.rpcUrl,
  archiveRpcUrl,
  allowHttp: true,
} as const;
export const mainnetArchiveTestRpc = new rpc.Server(archiveRpcUrl, {
  allowHttp: true,
});
afterAll(async () => {
  await live.close();
  const closed = once(server, "close");
  server.close();
  await closed;
});
