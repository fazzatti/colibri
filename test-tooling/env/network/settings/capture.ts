import { xdr } from "stellar-sdk";
import * as ERROR from "@/env/error.ts";
import {
  b64,
  hex,
  integer,
  sha,
  textOption,
  unb64,
} from "@/env/engine/codec.ts";
import * as response from "@/env/engine/response.ts";
import type { Packet } from "@/env/engine/packet.ts";
import { exactObject } from "@/env/network/settings/configuration.ts";
import type { NetworkSettingsCapture } from "@/env/network/settings/types.ts";

const ids = Array.from({ length: 21 }, (_, id) => id).filter((id) =>
  id !== 18 && id !== 20
);
const keys = ids.map((id) =>
  xdr.LedgerKey.configSetting(
    new xdr.LedgerKeyConfigSetting({
      configSettingId: xdr.ConfigSettingId.fromValue(id),
    }),
  ).toXDR("base64")
);

/** @internal Owned binary acquisition evidence, without fabricated entry extensions. */
export interface RpcCapture {
  sourceOrigin: string;
  capturedAt: string;
  header: Uint8Array;
  entries: {
    key: Uint8Array;
    data: Uint8Array;
    lastModifiedLedgerSeq: number;
  }[];
}

/** @internal Cancellation never returns a partially usable settings value. */
export function checkCaptureAbort(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new ERROR.InvalidArgument(
      "Network settings acquisition was cancelled",
      signal.reason,
    );
  }
}

function row(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ERROR.InvalidArgument(`Expected RPC ${label}`);
  }
  return value as Record<string, unknown>;
}
function protocol(value: unknown): number {
  return integer(
    typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)
      ? Number(value)
      : value,
    "RPC protocol",
    0xffffffff,
  );
}
function dataBytes(value: unknown): Uint8Array {
  if (typeof value !== "string" || value.length > 4 * 1024 * 1024) {
    throw new ERROR.InvalidArgument("Expected bounded native RPC base64");
  }
  return unb64(value);
}
function entries(
  value: unknown,
): { sequence: number; entries: RpcCapture["entries"] } {
  const data = row(value, "ledger entries");
  const sequence = integer(data.latestLedger, "RPC latest ledger", 0xffffffff);
  if (!Array.isArray(data.entries) || data.entries.length !== ids.length) {
    throw new ERROR.InvalidArgument(
      "RPC must return all19 required configuration records",
    );
  }
  const found = new Map<number, RpcCapture["entries"][number]>();
  for (const item of data.entries) {
    const record = row(item, "configuration record");
    const key = dataBytes(record.key), data = dataBytes(record.xdr);
    const nativeKey = xdr.LedgerKey.fromXDR(key),
      nativeData = configurationData(
        data,
        "RPC returned a non-configuration record",
      );
    if (nativeKey.type !== "configSetting") {
      throw new ERROR.InvalidArgument(
        "RPC returned a non-configuration record",
      );
    }
    const id = nativeKey.value.configSettingId.toXdrObject();
    if (
      !ids.includes(id) || found.has(id) ||
      nativeData.value.toXdrObject().configSettingID !== id
    ) {
      throw new ERROR.InvalidArgument(
        "RPC configuration keys are missing, duplicate or mismatched",
      );
    }
    const lastModifiedLedgerSeq = integer(
      record.lastModifiedLedgerSeq,
      "RPC last modified ledger",
      0xffffffff,
    );
    if (
      lastModifiedLedgerSeq > sequence ||
      record.liveUntilLedgerSeq !== undefined ||
      hex(nativeKey.toXDR()) !== hex(key) ||
      hex(nativeData.toXDR()) !== hex(data)
    ) {
      throw new ERROR.InvalidArgument(
        "RPC configuration metadata or encoding is inconsistent",
      );
    }
    found.set(id, { key, data, lastModifiedLedgerSeq });
  }
  return { sequence, entries: ids.map((id) => found.get(id)!) };
}

/** @internal Validate and detach exact source bytes against already prepared native context. */
export function validateCapture(
  value: RpcCapture,
  context: {
    protocol: number;
    baseFee: bigint;
    baseReserve: bigint;
    settings: readonly Uint8Array[];
  },
): RpcCapture {
  try {
    const endpoint = new URL(value.sourceOrigin);
    if (
      !["http:", "https:"].includes(endpoint.protocol) ||
      endpoint.origin !== value.sourceOrigin
    ) {
      throw new ERROR.InvalidArgument(
        "Saved RPC source must contain only its origin",
      );
    }
    if (new Date(value.capturedAt).toISOString() !== value.capturedAt) {
      throw new ERROR.InvalidArgument("Invalid capture timestamp");
    }
    const history = xdr.LedgerHeaderHistoryEntry.fromXDR(value.header);
    const header = history.header;
    if (
      hex(sha(header.toXDR())) !== hex(history.hash.toXdrObject()) ||
      hex(history.toXDR()) !== hex(value.header)
    ) {
      throw new ERROR.InvalidArgument(
        "RPC header hash or encoding is inconsistent",
      );
    }
    if (
      header.ledgerVersion !== context.protocol ||
      BigInt(header.baseFee) !== context.baseFee ||
      BigInt(header.baseReserve) !== context.baseReserve
    ) {
      throw new ERROR.InvalidArgument(
        "Captured header differs from prepared settings context",
      );
    }
    const source = entries({
      latestLedger: header.ledgerSeq,
      entries: value.entries.map((e) => ({
        key: b64(e.key),
        xdr: b64(e.data),
        lastModifiedLedgerSeq: e.lastModifiedLedgerSeq,
      })),
    });
    const expected = new Map(context.settings.map((b) => {
      const s = xdr.ConfigSettingEntry.fromXDR(b);
      return [s.type, hex(b)] as const;
    }));
    if (expected.size !== 19) {
      throw new ERROR.InvalidArgument(
        "Incomplete prepared settings for RPC capture",
      );
    }
    for (const record of source.entries) {
      const data = xdr.LedgerEntryData.fromXDR(record.data);
      if (
        data.type !== "configSetting" ||
        expected.get(data.value.type) !== hex(data.value.toXDR())
      ) {
        throw new ERROR.InvalidArgument(
          "Captured RPC settings differ from prepared native inputs",
        );
      }
      expected.delete(data.value.type);
    }
    return {
      sourceOrigin: endpoint.origin,
      capturedAt: value.capturedAt,
      header: value.header.slice(),
      entries: source.entries,
    };
  } catch (cause) {
    if (cause instanceof ERROR.EnvError) throw cause;
    throw new ERROR.InvalidArgument("Malformed native RPC capture", cause);
  }
}

/** @internal Expose detached SDK objects without a mutable alias into a reusable value. */
export function captureView(value: RpcCapture): NetworkSettingsCapture {
  const header = xdr.LedgerHeaderHistoryEntry.fromXDR(value.header);
  return Object.freeze({
    sourceOrigin: value.sourceOrigin,
    capturedAt: value.capturedAt,
    ledgerHash: hex(header.hash.toXdrObject()),
    header,
    verification: "rpc-coherence",
    entries: Object.freeze(
      value.entries.map((e) =>
        Object.freeze({
          key: xdr.LedgerKey.fromXDR(e.key),
          data: xdr.LedgerEntryData.fromXDR(e.data),
          lastModifiedLedgerSeq: e.lastModifiedLedgerSeq,
        })
      ),
    ),
  });
}

/** @internal Extend an existing binary save with typed evidence and explicit blob ownership. */
export function encodeCapture(
  value: RpcCapture,
  offset: number,
): { meta: Record<string, unknown>; blobs: Uint8Array[] } {
  return {
    meta: {
      schema: 1,
      sourceOrigin: value.sourceOrigin,
      capturedAt: value.capturedAt,
      header: offset,
      entries: value.entries.map((e, n) => ({
        key: offset + 1 + n * 2,
        data: offset + 2 + n * 2,
        lastModifiedLedgerSeq: e.lastModifiedLedgerSeq,
      })),
    },
    blobs: [
      value.header.slice(),
      ...value.entries.flatMap((e) => [e.key.slice(), e.data.slice()]),
    ],
  };
}

/** @internal Parse evidence references; caller includes them in its complete ownership check. */
export function decodeCapture(
  packet: Packet,
  input: unknown,
): { capture: RpcCapture; refs: unknown[] } {
  const value = exactObject(input, [
    "schema",
    "sourceOrigin",
    "capturedAt",
    "header",
    "entries",
  ], "saved RPC capture");
  if (value.schema !== 1) {
    throw new ERROR.InvalidArgument("Unsupported RPC capture schema");
  }
  const refs: unknown[] = [value.header];
  const entries = response.array(value.entries, "saved capture entries").map(
    (e) => {
      const record = exactObject(
        e,
        ["key", "data", "lastModifiedLedgerSeq"],
        "saved RPC record",
      );
      refs.push(record.key, record.data);
      return {
        key: response.blob(packet, record.key).slice(),
        data: response.blob(packet, record.data).slice(),
        lastModifiedLedgerSeq: integer(
          record.lastModifiedLedgerSeq,
          "last modified ledger",
          0xffffffff,
        ),
      };
    },
  );
  return {
    capture: {
      sourceOrigin: textOption(value.sourceOrigin, "source origin"),
      capturedAt: textOption(value.capturedAt, "capture time"),
      header: response.blob(packet, value.header).slice(),
      entries,
    },
    refs,
  };
}

/** @internal Bounded, coherent read-only acquisition; native semantic validation follows. */
export async function captureRpc(
  rpcUrl: string,
  expectedProtocol: number,
  expectedPassphrase: string | undefined,
  signal?: AbortSignal,
): Promise<
  {
    capture: RpcCapture;
    networkPassphrase: string;
    settings: Uint8Array[];
    baseFee: bigint;
    baseReserve: bigint;
  }
> {
  checkCaptureAbort(signal);
  const endpoint = captureEndpoint(rpcUrl);
  let requestId = 0;
  async function request(
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    checkCaptureAbort(signal);
    const id = ++requestId;
    const timeout = AbortSignal.timeout(15_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const result = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: requestSignal,
    });
    if (!result.ok) {
      await result.body?.cancel();
      throw new ERROR.InvalidArgument(
        `Settings RPC HTTP failure (${result.status})`,
      );
    }
    const reader = result.body?.getReader();
    if (!reader) {
      throw new ERROR.InvalidArgument("Settings RPC returned no response body");
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        checkCaptureAbort(signal);
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > 8 * 1024 * 1024) {
          throw new ERROR.InvalidArgument("Settings RPC response exceeds8MiB");
        }
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const message = row(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
      "response envelope",
    );
    if (
      message.jsonrpc !== "2.0" || message.id !== id ||
      Object.hasOwn(message, "error")
    ) {
      throw new ERROR.InvalidArgument(
        "Settings RPC returned an error or mismatched JSON-RPC envelope",
      );
    }
    return row(message.result, "result");
  }
  let networkPassphrase: string | undefined;
  function network(input: unknown): void {
    const value = row(input, "network");
    const passphrase = textOption(value.passphrase, "RPC passphrase");
    if (protocol(value.protocolVersion) !== expectedProtocol) {
      throw new ERROR.InvalidArgument(
        "RPC protocol differs from the selected engine profile",
      );
    }
    if (
      (expectedPassphrase !== undefined && passphrase !== expectedPassphrase) ||
      (networkPassphrase !== undefined && passphrase !== networkPassphrase)
    ) {
      throw new ERROR.InvalidArgument(
        "RPC returned the wrong or an inconsistent network identity",
      );
    }
    networkPassphrase = passphrase;
  }
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      network(await request("getNetwork", {}));
      const first = entries(await request("getLedgerEntries", { keys }));
      const result = row(
        await request("getLedgers", {
          startLedger: first.sequence,
          pagination: { limit: 1 },
          xdrFormat: "base64",
        }),
        "ledgers",
      );
      if (!Array.isArray(result.ledgers) || result.ledgers.length !== 1) {
        throw new ERROR.InvalidArgument(
          "RPC did not return the exact source ledger header",
        );
      }
      const ledger = row(result.ledgers[0], "source ledger"),
        headerBytes = dataBytes(ledger.headerXdr);
      const header = xdr.LedgerHeaderHistoryEntry.fromXDR(headerBytes);
      if (
        integer(ledger.sequence, "source sequence", 0xffffffff) !==
          first.sequence ||
        header.header.ledgerSeq !== first.sequence ||
        ledger.hash !== hex(header.hash.toXdrObject()) ||
        String(ledger.ledgerCloseTime) !==
          header.header.scpValue.closeTime.toString()
      ) {
        throw new ERROR.InvalidArgument(
          "RPC source ledger/header context is inconsistent",
        );
      }
      network(await request("getNetwork", {}));
      const last = entries(await request("getLedgerEntries", { keys }));
      const signature = (data: RpcCapture["entries"]) =>
        data.map((e) =>
          `${hex(e.key)}:${hex(e.data)}:${e.lastModifiedLedgerSeq}`
        ).join("/");
      if (
        first.sequence !== last.sequence ||
        signature(first.entries) !== signature(last.entries)
      ) continue;
      checkCaptureAbort(signal);
      const settings = first.entries.map((e) => {
        const data = configurationData(e.data, "Expected configuration data");
        return new Uint8Array(data.value.toXDR());
      });
      const baseFee = BigInt(header.header.baseFee),
        baseReserve = BigInt(header.header.baseReserve);
      const capture = validateCapture({
        sourceOrigin: endpoint.origin,
        capturedAt: new Date().toISOString(),
        header: headerBytes,
        entries: first.entries,
      }, { protocol: expectedProtocol, baseFee, baseReserve, settings });
      return {
        capture,
        networkPassphrase: networkPassphrase!,
        settings,
        baseFee,
        baseReserve,
      };
    }
    throw new ERROR.InvalidArgument(
      "RPC configuration did not stabilize within3 bounded attempts",
    );
  } catch (cause) {
    if (cause instanceof ERROR.EnvError) throw cause;
    throw new ERROR.InvalidArgument(
      "Failed to capture complete RPC network settings",
      cause,
    );
  }
}

function captureEndpoint(rpcUrl: string): URL {
  let endpoint: URL;
  try {
    endpoint = new URL(textOption(rpcUrl, "rpcUrl"));
  } catch (cause) {
    throw new ERROR.InvalidArgument(
      "Expected an absolute HTTP(S) RPC URL",
      cause,
    );
  }
  if (
    !["http:", "https:"].includes(endpoint.protocol) || endpoint.username ||
    endpoint.password || endpoint.hash
  ) {
    throw new ERROR.InvalidArgument(
      "Expected an HTTP(S) RPC endpoint without userinfo or a fragment",
    );
  }
  return endpoint;
}

function configurationData(
  bytes: Uint8Array,
  message: string,
): Extract<xdr.LedgerEntryData, { type: "configSetting" }> {
  const data = xdr.LedgerEntryData.fromXDR(bytes);
  if (data.type !== "configSetting") {
    throw new ERROR.InvalidArgument(message);
  }
  return data;
}
