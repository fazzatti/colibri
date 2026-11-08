/** Read-only coherent settings evidence. This is NOT a prepared Env preset. */
import { assert, assertEquals } from "@std/assert";
import { hash, xdr } from "stellar-sdk";

const [output, rpcUrl, expectedPassphrase, protocolText] = Deno.args;
assert(output?.startsWith("/") && rpcUrl && expectedPassphrase);
const protocol = Number(protocolText);
assert(
  [28, 29].includes(protocol),
  "only actually supported profile protocols",
);
const endpoint = new URL(rpcUrl);
assert(
  endpoint.protocol === "https:" && !endpoint.username && !endpoint.password &&
    !endpoint.search && !endpoint.hash,
  "evidence probe accepts credential-free HTTPS RPC URLs",
);
const ids = Array.from({ length: 21 }, (_, id) => id).filter((id) =>
  id !== 18 && id !== 20
);
assertEquals(
  ids.length,
  19,
  "P28/P29 stored settings; deltas are upgrade payloads, not stored settings",
);
const keys = ids.map((configSettingId) =>
  xdr.LedgerKey.configSetting(
    new xdr.LedgerKeyConfigSetting({
      configSettingId: xdr.ConfigSettingId.fromValue(configSettingId),
    }),
  ).toXDR("base64")
);
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("");
const calls: {
  method: string;
  requestId: number;
  responseSha256: string;
  bytes: number;
}[] = [];
async function request(method: string, params: Record<string, unknown>) {
  const requestId = calls.length + 1;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }),
    signal: AbortSignal.timeout(15_000),
  });
  assert(response.ok, method + " HTTP " + response.status);
  const reader = response.body?.getReader();
  assert(reader);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      assert(size <= 8 * 1024 * 1024, "bounded public response size");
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
  const decoded = JSON.parse(new TextDecoder().decode(bytes));
  assertEquals(decoded.jsonrpc, "2.0");
  assertEquals(decoded.id, requestId);
  assert(!decoded.error, method + " returned RPC error");
  assert(
    decoded.result && typeof decoded.result === "object" &&
      !Array.isArray(decoded.result),
  );
  calls.push({
    method,
    requestId,
    responseSha256: hex(hash(bytes)),
    bytes: size,
  });
  return decoded.result as Record<string, unknown>;
}
function integer(value: unknown) {
  assert(
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 &&
      value <= 0xffffffff,
    "uint32 RPC field",
  );
  return value;
}
function network(value: Record<string, unknown>) {
  assertEquals(value.passphrase, expectedPassphrase, "named network identity");
  const version = typeof value.protocolVersion === "string"
    ? (/^(0|[1-9][0-9]*)$/.test(value.protocolVersion)
      ? Number(value.protocolVersion)
      : NaN)
    : value.protocolVersion;
  assertEquals(
    integer(version),
    protocol,
    "current source/engine protocol compatibility",
  );
}
function entries(value: Record<string, unknown>) {
  const sequence = integer(value.latestLedger);
  assert(Array.isArray(value.entries));
  assertEquals(value.entries.length, 19, "no partial/missing settings");
  const found = new Map<
    number,
    {
      keyXdr: string;
      dataXdr: string;
      settingHex: string;
      lastModifiedLedgerSeq: number;
    }
  >();
  for (const record of value.entries) {
    assert(
      record && typeof record === "object" && typeof record.key === "string" &&
        typeof record.xdr === "string",
    );
    const key = xdr.LedgerKey.fromXDR(record.key, "base64"),
      data = xdr.LedgerEntryData.fromXDR(record.xdr, "base64");
    assert(
      key.type === "configSetting" && data.type === "configSetting",
      "native kinds",
    );
    const id = key.value.configSettingId.toXdrObject();
    assert(ids.includes(id));
    assertEquals(id, data.value.toXdrObject().configSettingID);
    assert(!found.has(id), "duplicate settings");
    assert(record.liveUntilLedgerSeq === undefined, "settings have no TTL");
    const lastModifiedLedgerSeq = integer(record.lastModifiedLedgerSeq);
    assert(
      lastModifiedLedgerSeq <= sequence,
      "entry age must fit captured ledger",
    );
    found.set(id, {
      keyXdr: key.toXDR("base64"),
      dataXdr: data.toXDR("base64"),
      settingHex: hex(data.value.toXDR()),
      lastModifiedLedgerSeq,
    });
  }
  return {
    sequence,
    records: ids.map((id) => {
      const row = found.get(id);
      assert(row);
      return row;
    }),
  };
}
const startedAt = new Date().toISOString();
const attempts: {
  attempt: number;
  firstLedger: number;
  lastLedger: number;
  stable: boolean;
}[] = [];
try {
  for (let attempt = 1; attempt <= 3; attempt++) {
    network(await request("getNetwork", {}));
    const first = entries(await request("getLedgerEntries", { keys }));
    const ledgers = await request("getLedgers", {
      startLedger: first.sequence,
      pagination: { limit: 1 },
      xdrFormat: "base64",
    });
    assert(
      Array.isArray(ledgers.ledgers) && ledgers.ledgers.length === 1,
      "exact matching header retained",
    );
    const row = ledgers.ledgers[0];
    assertEquals(integer(row.sequence), first.sequence);
    assert(typeof row.headerXdr === "string" && typeof row.hash === "string");
    const history = xdr.LedgerHeaderHistoryEntry.fromXDR(
      row.headerXdr,
      "base64",
    );
    assertEquals(history.header.ledgerSeq, first.sequence);
    assertEquals(history.header.ledgerVersion, protocol);
    assertEquals(hex(history.hash.toXdrObject()), row.hash);
    assertEquals(
      hex(hash(history.header.toXDR())),
      row.hash,
      "native header hash",
    );
    assertEquals(
      history.header.scpValue.closeTime.toString(),
      String(row.ledgerCloseTime),
    );
    network(await request("getNetwork", {}));
    const last = entries(await request("getLedgerEntries", { keys }));
    const stable = first.sequence === last.sequence &&
      JSON.stringify(first.records) === JSON.stringify(last.records);
    attempts.push({
      attempt,
      firstLedger: first.sequence,
      lastLedger: last.sequence,
      stable,
    });
    if (!stable) continue;
    const capture = {
      schema: 1,
      kind: "unvalidated-rpc-settings-evidence",
      rpcUrl: endpoint.toString(),
      networkPassphrase: expectedPassphrase,
      protocol,
      startedAt,
      capturedAt: new Date().toISOString(),
      ledgerSequence: first.sequence,
      ledgerHash: row.hash,
      headerHex: hex(history.header.toXDR()),
      historyHeaderHex: hex(history.toXDR()),
      baseFee: history.header.baseFee,
      baseReserve: history.header.baseReserve,
      maxTxSetSize: history.header.maxTxSetSize,
      records: first.records,
      metadataScope:
        "RPC LedgerEntryData plus last-modified sequence; LedgerEntry extension is not returned or fabricated",
      pricingScope:
        "actual captured window; not a pristine-world baseline or automatic future evolution",
      semanticStatus:
        "Acquisition/XDR/identity/coherence checked. Native full semantic validation and Env integration still required.",
      attempts,
      calls,
    };
    await Deno.writeTextFile(output, JSON.stringify(capture, null, 2) + "\n", {
      createNew: true,
    });
    console.log(
      JSON.stringify({
        status: "CAPTURED_NOT_PRESET",
        protocol,
        ledger: first.sequence,
        records: first.records.length,
        hash: row.hash,
        baseFee: history.header.baseFee,
        baseReserve: history.header.baseReserve,
        attempt,
      }),
    );
    Deno.exit(0);
  }
  throw new Error(
    "coherent settings capture unavailable after3 bounded attempts",
  );
} catch (error) {
  await Deno.writeTextFile(
    output + ".failure.json",
    JSON.stringify(
      {
        startedAt,
        at: new Date().toISOString(),
        protocol,
        rpcUrl: endpoint.toString(),
        error: String(error),
        attempts,
        calls,
      },
      null,
      2,
    ) + "\n",
    { createNew: true },
  );
  throw error;
}
