/** Original stock RPC simulation on its captured readset, without importing expected outputs. */
import { assert, assertEquals } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { rpc, StrKey, Transaction, xdr } from "stellar-sdk";
import { Env } from "@/env/env.ts";
import { b64, hex, sha, unb64 } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import { unpack } from "@/env/engine/wire.ts";
import { RpcModel } from "@/env/rpc/index.ts";
import {
  encodeSnapshot,
  encodeState,
  type SnapshotPayload,
} from "@/env/world/snapshot.ts";

interface Reference {
  protocol: number;
  networkPassphrase: string;
  envelopeXdr: string;
  transactionHash: string;
  source: string;
  headerXdr: string;
  ledger: { id: string; sequence: number; closeTime: string };
  rawPrestate: { ledgerSeq: number; entries: { entry: string }[] };
  rpcEntries: { entries: { key: string; xdr: string }[] };
  simulation: {
    transactionData: string;
    minResourceFee: string;
    results: { xdr: string; auth: string[] }[];
    events: string[];
    latestLedger: number;
  };
}
const referenceBytes = await Deno.readFile(
  new URL(import.meta.resolve(
    "colibri-internal/env-engine/fixtures/stock-rpc-resource-simulation-reference.json",
  )),
);
assertEquals(
  hex(sha(referenceBytes)),
  "6f16a75e90986d71c536b7c4a9ba4576c3667022300517cd9108df4bf9388e7c",
);
const reference = JSON.parse(
  new TextDecoder().decode(referenceBytes),
) as Reference;
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const stem = root + "/artifacts-p29/host-29-0-1";
const profile = root
  ? createEngineProfile(
    JSON.parse(await Deno.readTextFile(stem + ".json")) as EngineManifest,
    async () => b64(await Deno.readFile(stem + ".wasm.gz")),
  )
  : currentEngine;
const { describe, it } = recordColibriTests(import.meta.url);

async function capturedReadset() {
  assertEquals(reference.protocol, 29);
  assertEquals(profile.protocol, reference.protocol);
  const header = xdr.LedgerHeader.fromXDR(reference.headerXdr, "base64");
  assertEquals(hex(sha(header.toXdr())), reference.ledger.id);
  assertEquals(header.ledgerSeq, reference.rawPrestate.ledgerSeq);
  assertEquals(header.ledgerSeq, reference.ledger.sequence);
  assertEquals(
    header.scpValue.closeTime.toString(),
    reference.ledger.closeTime,
  );
  const entries = reference.rawPrestate.entries.map((row) =>
    xdr.LedgerEntry.fromXDR(row.entry, "base64")
  );
  assertEquals(entries.length, 26);
  const settings = entries.filter((entry) =>
    entry.data.type === "configSetting"
  );
  assertEquals(settings.length, 19);
  const env = await Env.create({
    profile,
    networkPassphrase: reference.networkPassphrase,
  });
  try {
    await env.testing.ledger.set({
      sequence: header.ledgerSeq,
      timestamp: header.scpValue.closeTime,
    });
    await env.testing.network.configure({
      base_fee: BigInt(header.baseFee),
      base_reserve: BigInt(header.baseReserve),
    });
    await env.testing.network.loadConfiguration({
      configSettingEntries: settings.map((entry) => {
        assert(entry.data.type === "configSetting");
        return entry.data.value;
      }),
      ledgerEntries: settings,
      provenance: {
        label: "Stock RPC 29 exact ledger-67 canary input",
        ledger: header.ledgerSeq,
      },
    });
    const source = entries.find((entry) =>
      entry.data.type === "account" &&
      StrKey.encodeEd25519PublicKey(
          entry.data.value.accountId.value.toBytes(),
        ) === reference.source
    );
    assert(source);
    await env.accounts.import(source);
    const snapshot = await env.snapshots.capture();
    const payload = JSON.parse(new TextDecoder().decode(snapshot.bytes))
      .payload as SnapshotPayload;
    const packet = unpack(unb64(payload.engine));
    const rows = packet.meta.entries as {
      key: number;
      value: number;
      ttl: number | null;
      ttlEntry?: number;
    }[];
    // This fixture imports exact Core *input* entries, not simulated results or ledger effects.
    // The supported public restore validates native key/value/TTL ownership and account history.
    for (const row of reference.rpcEntries.entries) {
      const entry = entries.find((e) => e.data.toXdr("base64") === row.xdr);
      assert(entry, "RPC data and native full record must agree");
      if (
        entry.data.type !== "contractCode" && entry.data.type !== "contractData"
      ) continue;
      const key = xdr.LedgerKey.fromXDR(row.key, "base64");
      const keyHash = hex(sha(key.toXdr()));
      const ttl = entries.find((e) =>
        e.data.type === "ttl" && hex(e.data.value.keyHash.toBytes()) === keyHash
      );
      assert(ttl?.data.type === "ttl");
      const index = packet.blobs.length;
      packet.blobs.push(key.toXdr(), entry.toXdr(), ttl.toXdr());
      rows.push({
        key: index,
        value: index + 1,
        ttl: ttl.data.value.liveUntilLedgerSeq,
        ttlEntry: index + 2,
      });
    }
    assertEquals(rows.filter((row) => row.ttl !== null).length, 3);
    payload.engine = encodeState(packet);
    await env.snapshots.restore(encodeSnapshot(payload));
    const transaction = new Transaction(
      reference.envelopeXdr,
      reference.networkPassphrase,
    );
    assertEquals(hex(transaction.hash()), reference.transactionHash);
    return { env, transaction };
  } catch (error) {
    await env.dispose();
    throw error;
  }
}

describe("Stock RPC resource estimation oracle", () => {
  it("matches original P29 estimation with unchanged account, storage, TTL and ledger state", async () => {
    const { env, transaction } = await capturedReadset();
    let model: RpcModel | undefined;
    try {
      const before = await env.snapshots.capture();
      const direct = await env.transactions.simulate(transaction.toEnvelope());
      assertEquals(await env.snapshots.capture(), before);
      assertEquals(
        direct.transactionData.toXdr("base64"),
        reference.simulation.transactionData,
      );
      assertEquals(
        direct.resourceFee.toString(),
        reference.simulation.minResourceFee,
      );
      assertEquals(
        direct.returnValue?.toXdr("base64"),
        reference.simulation.results[0].xdr,
      );
      assertEquals(
        direct.auth.map((a) => a.toXdr("base64")),
        reference.simulation.results[0].auth,
      );
      model = new RpcModel(env, { autoClose: false });
      const initial = await model.snapshots.capture();
      const result = await model.server.simulateTransaction(transaction);
      assert(rpc.Api.isSimulationSuccess(result), JSON.stringify(result));
      assertEquals(
        result.transactionData.build().toXdr("base64"),
        reference.simulation.transactionData,
      );
      assertEquals(result.minResourceFee, reference.simulation.minResourceFee);
      assertEquals(result.latestLedger, reference.simulation.latestLedger);
      assertEquals(
        result.result?.retval.toXdr("base64"),
        reference.simulation.results[0].xdr,
      );
      assertEquals(await model.snapshots.capture(), initial);
    } finally {
      if (model) await model.dispose();
      else await env.dispose();
    }
  });
});
