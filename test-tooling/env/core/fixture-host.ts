import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { hash, xdr } from "stellar-sdk";
import { type Packet, WasmHost } from "@/env/engine/wire.ts";
import { currentEngine } from "@/env/engine/profiles.ts";
import { vector } from "@/env/engine/codec.ts";
import { UncapturedFixtureKeys } from "@/env/core/error.ts";

/** Read dependencies discovered by actual host execution; publication is refused. @internal */
export { UncapturedFixtureKeys };
export interface ResidentInput {
  key: xdr.LedgerKey;
  entry: xdr.LedgerEntry | null;
  ttlEntry?: xdr.LedgerEntry | null;
}
export interface HostInput {
  sequence: number;
  timestamp: bigint;
  networkPassphrase: string;
  source: xdr.AccountId;
  entries: ResidentInput[];
  settings: xdr.LedgerEntry[];
  function: xdr.HostFunction;
  auth?: readonly xdr.SorobanAuthorizationEntry[];
  mockAuth?: readonly {
    address: xdr.ScAddress;
    invocation: xdr.SorobanAuthorizedInvocation;
  }[];
}
/** Experimental adapter: execute actual pinned host, preserve typed XDR state,
 * and reject incomplete read sets before producing importable changes.
 * This is a direct fixture call: no transaction, signature, fee or sequence settlement.
 */
/** Captured native state before choosing a fixture operation. @internal */
export type CapturedInput = Omit<
  HostInput,
  "source" | "function" | "auth" | "mockAuth"
>;

export async function hostDelta(input: HostInput) {
  return await runDelta(input, (host) => {
    const invocationBlobs = [
      input.function.toXDR(),
      input.source.toXDR(),
      vector((input.auth ?? []).map((entry) => entry.toXDR())),
    ];
    const expectedAuth = input.mockAuth?.map((entry) => ({
      address: invocationBlobs.push(entry.address.toXDR()) - 1,
      invocation: invocationBlobs.push(entry.invocation.toXDR()) - 1,
    }));
    return host.request({
      op: "invoke",
      authMode: expectedAuth === undefined ? "enforce" : "record",
      ...(expectedAuth === undefined ? {} : { expectedAuth }),
    }, invocationBlobs);
  });
}

/** Rust constructs a new funded account; this is fixture insertion, not Classic application. @internal */
export async function accountDelta(
  input: CapturedInput,
  account: xdr.AccountId,
  balance: bigint,
  sequence?: bigint,
) {
  return await runDelta(input, (host) =>
    host.request({
      op: "account",
      balance: String(balance),
      ...(sequence === undefined ? {} : { sequence: String(sequence) }),
    }, [account.value.toXDR()]));
}

/** Recreate the complete captured host state before any fixture mutation. */
function importCapturedState(host: WasmHost, input: CapturedInput): Packet {
  host.request({ op: "init" });
  host.request({
    op: "configure",
    patch: {
      sequence: input.sequence,
      timestamp: String(input.timestamp),
      network: Array.from(hash(Buffer.from(input.networkPassphrase))),
    },
  });
  const empty = host.request({ op: "export" });
  const blobs: Uint8Array[] = [];
  const push = (b: Uint8Array) => blobs.push(b) - 1;
  const entries = input.entries.flatMap(({ key, entry, ttlEntry }) => {
    if (!entry) {
      assert(!ttlEntry, "absent data retains TTL: unsupported fixture");
      return [];
    }
    const contract = key.type === "contractData" ||
      key.type === "contractCode";
    assert(
      !contract || ttlEntry?.data.type === "ttl",
      "contract TTL required",
    );
    const ttl = ttlEntry?.data.type === "ttl"
      ? ttlEntry.data.value.liveUntilLedgerSeq
      : null;
    assert(
      ttl === null || ttl >= input.sequence,
      "archived/expired entries require another adapter",
    );
    return [{
      key: push(key.toXDR()),
      value: push(entry.toXDR()),
      ttl,
      ...(ttlEntry ? { ttlEntry: push(ttlEntry.toXDR()) } : {}),
    }];
  });
  assert(
    input.settings.length > 0,
    "captured Core configuration is required",
  );
  const settings = input.settings.map((entry) => {
    assert(entry.data.type === "configSetting");
    return push(entry.data.value.toXDR());
  });
  const ledgerEntries = input.settings.map((entry) => push(entry.toXDR()));
  host.request({
    ...empty.meta,
    op: "import",
    entries,
    archive: [],
    networkConfiguration: {
      settings,
      ledgerEntries,
      ledgerMetadata: "captured",
      provenance: { label: "Core fixture input", ledger: input.sequence },
    },
  }, blobs);
  return host.request({ op: "export" });
}

/** Decode data and TTL entries using their original ledger keys. */
function physicalEntries(packet: Packet) {
  const rows = new Map<
    string,
    { key: xdr.LedgerKey; entry: xdr.LedgerEntry }
  >();
  for (
    const row of packet.meta.entries as {
      key: number;
      value: number;
      ttlEntry?: number;
    }[]
  ) {
    const key = xdr.LedgerKey.fromXDR(packet.blobs[row.key]);
    rows.set(key.toXDR("base64"), {
      key,
      entry: xdr.LedgerEntry.fromXDR(packet.blobs[row.value]),
    });
    if (row.ttlEntry !== undefined) {
      const keyTtl = xdr.LedgerKey.ttl(
        new xdr.LedgerKeyTtl({ keyHash: hash(key.toXDR()) }),
      );
      rows.set(keyTtl.toXDR("base64"), {
        key: keyTtl,
        entry: xdr.LedgerEntry.fromXDR(packet.blobs[row.ttlEntry]),
      });
    }
  }
  return rows;
}

async function runDelta(
  input: CapturedInput,
  invoke: (host: WasmHost) => Packet,
) {
  const host = await WasmHost.create(await currentEngine.load());
  try {
    const before = importCapturedState(host, input);
    const result = invoke(host);
    let after = host.request({ op: "export" });
    if (result.meta.success === false) {
      host.request({ ...before.meta, op: "import" }, before.blobs);
      after = host.request({ op: "export" });
      assert.deepEqual(after, before, "failed host call rollback differs");
      return {
        success: false,
        result,
        changes: new Uint8Array(4),
        entries: [],
        before,
        after,
      };
    }
    const supplied = new Set(input.entries.map((e) => e.key.toXDR("base64")));
    if (result.meta.resources !== undefined) {
      const resources = xdr.SorobanResources.fromXDR(
        result.blobs[Number(result.meta.resources)],
      );
      const missing = [
        ...resources.footprint.readOnly,
        ...resources.footprint.readWrite,
      ].filter((key) => !supplied.has(key.toXDR("base64")));
      if (missing.length) throw new UncapturedFixtureKeys(missing);
    }
    const prior = physicalEntries(before), next = physicalEntries(after);
    const changes: xdr.LedgerEntryChange[] = [];
    const changed: {
      key: xdr.LedgerKey;
      before: xdr.LedgerEntry | null;
      after: xdr.LedgerEntry | null;
    }[] = [];
    for (
      const encoded of [...new Set([...prior.keys(), ...next.keys()])].sort()
    ) {
      const a = prior.get(encoded), b = next.get(encoded);
      if (a?.entry.toXDR("base64") === b?.entry.toXDR("base64")) continue;
      const key = (a ?? b)!.key;
      assert(
        ["contractData", "contractCode", "account", "trustline", "ttl"]
          .includes(key.type),
        "unsupported native fixture mutation",
      );
      assert(
        key.type === "ttl" || supplied.has(encoded),
        "uncaptured mutation; import refused",
      );
      if (a) changes.push(xdr.LedgerEntryChange.ledgerEntryState(a.entry));
      if (!b) changes.push(xdr.LedgerEntryChange.ledgerEntryRemoved(key));
      else {changes.push(
          a
            ? xdr.LedgerEntryChange.ledgerEntryUpdated(b.entry)
            : xdr.LedgerEntryChange.ledgerEntryCreated(b.entry),
        );}
      changed.push({ key, before: a?.entry ?? null, after: b?.entry ?? null });
    }
    if (!changed.length) {
      host.request({ ...before.meta, op: "import" }, before.blobs);
      after = host.request({ op: "export" });
    }
    // LedgerEntryChanges is a standard variable-length XDR vector.
    const count = Buffer.alloc(4);
    count.writeUInt32BE(changes.length);
    return {
      success: true,
      result,
      changes: Buffer.concat([count, ...changes.map((c) => c.toXDR())]),
      entries: changed,
      before,
      after,
    };
  } finally {
    host.dispose();
  }
}
