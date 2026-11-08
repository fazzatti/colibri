/** Actual P28 expired resident inputs and separate restoration quote; no hot-archive claim. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { rpc, StrKey, Transaction, xdr } from "stellar-sdk";
import { Env } from "@/env/env.ts";
import { host28Engine } from "@colibri/test-ledger-engines";
import { HostExecutionError } from "@/env/error.ts";
import { b64, hex, sha, unb64 } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import { unpack } from "@/env/engine/wire.ts";
import { RpcModel } from "@/env/rpc/index.ts";
import {
  encodeSnapshot,
  encodeState,
  type SnapshotPayload,
} from "@/env/world/snapshot.ts";

interface PhaseCase {
  name: string;
  envelopeXdr: string;
  transactionHash: string;
  inputKind: string;
  simulation: {
    restorePreamble?: { minResourceFee: string; transactionData: string };
    transactionData?: string;
    minResourceFee?: string;
    results?: { xdr: string; auth: string[] }[];
    events?: string[];
    error?: string;
    latestLedger: number;
  };
}
interface Reference {
  cases: PhaseCase[];
  protocol: number;
  networkPassphrase: string;
  source: string;
  headerXdr: string;
  ledger: { id: string; sequence: number; closeTime: string };
  rawPrestate: { ledgerSeq: number; entries: { entry: string }[] };
  rpcEntries: { entries: { key: string; xdr: string }[] };
}
const packedReference = await Deno.readFile(
  new URL(import.meta.resolve(
    "colibri-internal/env-engine/fixtures/stock-rpc-resource-p28-expired-phases-reference.json.gz",
  )),
);
assertEquals(
  hex(sha(packedReference)),
  "e6246f89c08a88dfd8e59141b1c0a6c43aa9ae37f9921f66f310c0a201203fb7",
);
const referenceBytes = new Uint8Array(
  await new Response(
    new Blob([new Uint8Array(packedReference)]).stream().pipeThrough(
      new DecompressionStream("gzip"),
    ),
  ).arrayBuffer(),
);
const referenceRoot = JSON.parse(
  new TextDecoder().decode(referenceBytes),
) as { contexts: Reference[] };
assertEquals(referenceRoot.contexts.length, 2);
const reference = referenceRoot.contexts[1];
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const stem = root + "/artifacts-p28/host-28-0-2";
const profile = root
  ? createEngineProfile(
    JSON.parse(await Deno.readTextFile(stem + ".json")) as EngineManifest,
    async () => b64(await Deno.readFile(stem + ".wasm.gz")),
  )
  : host28Engine;
const { describe, it } = recordColibriTests(import.meta.url);

async function capturedReadset(row: PhaseCase) {
  assertEquals(reference.protocol, 28);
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
  assertEquals(entries.length, 28);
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
        label: "Matched RPC 28.0.2 exact captured P28 readset",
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
      row.envelopeXdr,
      reference.networkPassphrase,
    );
    assertEquals(hex(transaction.hash()), row.transactionHash);
    return { env, transaction };
  } catch (error) {
    await env.dispose();
    throw error;
  }
}

describe("Matched stock RPC P28 expired-entry phases", () => {
  assertEquals(reference.cases.length, 5);
  for (const row of reference.cases) {
    it(
      row.name +
        " preserves its actual RPC simulation phase and complete state",
      async () => {
        const { env, transaction } = await capturedReadset(row);
        let model: RpcModel | undefined;
        try {
          const expected = row.simulation;
          const before = await env.snapshots.capture();
          if (expected.error) {
            const cause = await assertRejects(
              () => env.transactions.simulate(transaction.toEnvelope()),
              HostExecutionError,
            );
            const category = expected.error.match(/Error\([^)]*\)/)?.[0] ??
              expected.error.split("\n")[0];
            assert(
              category,
              "Canonical error category must remain in the raw reference",
            );
            assert(cause.message.includes(category), cause.message);
          } else {
            assert(expected.transactionData && expected.minResourceFee);
            const direct = await env.transactions.simulate(
              transaction.toEnvelope(),
            );
            assertEquals(
              direct.transactionData.toXdr("base64"),
              expected.transactionData,
            );
            assertEquals(
              direct.resourceFee.toString(),
              expected.minResourceFee,
            );
            assertEquals(
              direct.returnValue?.toXdr("base64"),
              expected.results?.[0]?.xdr,
            );
            assertEquals(
              direct.auth.map((a) => a.toXdr("base64")),
              expected.results?.[0]?.auth ?? [],
            );
            assertEquals(
              direct.restorePreamble?.transactionData.toXDR("base64"),
              expected.restorePreamble?.transactionData,
            );
            assertEquals(
              direct.restorePreamble?.minimumResourceFee.toString(),
              expected.restorePreamble?.minResourceFee,
            );
          }
          assertEquals(await env.snapshots.capture(), before);
          model = new RpcModel(env, { autoClose: false });
          const initial = await model.snapshots.capture();
          const result = await model.server.simulateTransaction(transaction);
          if (expected.error) {
            assert(rpc.Api.isSimulationError(result), JSON.stringify(result));
            const category = expected.error.match(/Error\([^)]*\)/)?.[0] ??
              expected.error.split("\n")[0];
            assert(category);
            assert(result.error.includes(category), result.error);
          } else {
            assert(rpc.Api.isSimulationSuccess(result), JSON.stringify(result));
            assertEquals(
              result.transactionData.build().toXdr("base64"),
              expected.transactionData,
            );
            assertEquals(result.minResourceFee, expected.minResourceFee);
            if (expected.restorePreamble) {
              assert(
                rpc.Api.isSimulationRestore(result),
                JSON.stringify(result),
              );
              assertEquals(
                result.restorePreamble.transactionData.build().toXDR("base64"),
                expected.restorePreamble.transactionData,
              );
              assertEquals(
                result.restorePreamble.minResourceFee,
                expected.restorePreamble.minResourceFee,
              );
            } else {
              assert(
                !rpc.Api.isSimulationRestore(result),
                JSON.stringify(result),
              );
            }
            assertEquals(
              result.result?.retval.toXdr("base64"),
              expected.results?.[0]?.xdr,
            );
          }
          assertEquals(result.latestLedger, expected.latestLedger);
          assertEquals(await model.snapshots.capture(), initial);
        } finally {
          if (model) await model.dispose();
          else await env.dispose();
        }
      },
    );
  }
});
