/** Original signed Core liability/refund captures through the mixed-ledger WASM adapter. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { stub } from "@std/testing/mock";
import { Asset, StrKey, TransactionBuilder, xdr } from "stellar-sdk";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Env } from "@/env/env.ts";
import { b64, hex, sha } from "@/env/engine/codec.ts";
import { pack, unpack } from "@/env/engine/wire.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import { rpcOwnerAccess } from "@/env/world/port.ts";
import * as ERROR from "@/env/error.ts";
import * as RPC_ERROR from "@/env/rpc/error.ts";
import { RpcModel } from "@/env/rpc/index.ts";
import { decodeLedgerBatch } from "@/env/ledger/receipt.ts";
import { ledgerBatchLedger } from "@/env/rpc/ledger-batch.ts";
import { unb64 } from "@/env/engine/codec.ts";

interface Witness {
  protocol: number;
  headroom: string;
  refunded: string;
  envelopeSha256: string;
  envelopeXdr: number[];
  headerBefore: number[];
  closedHeaderXdr: number[];
  coreResultXdr: number[];
  coreMetaXdr: number[];
  configuration: number[][];
  accountsBefore: number[][];
  accountsAfter: number[][];
  storageBefore: number[][];
  storageAfter: number[][];
}
const corpus = JSON.parse(
  await Deno.readTextFile(
    new URL(import.meta.resolve(
      "colibri-internal/env-engine/fixtures/mixed-set-refund-core-reference.json",
    )),
  ),
) as {
  schema: number;
  sourceSha256: string;
  coreRevision: string;
  coreSha256: string;
  networkPassphrase: string;
  cases: Witness[];
};
assertEquals(corpus.schema, 1);
assertEquals(corpus.coreRevision, "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7");
assertEquals(
  corpus.coreSha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
assertEquals(
  corpus.sourceSha256,
  "4d6fb17aa23f9cd000bf43659d21b532fa057ccba2c87b111053c603e29df937",
);
assertEquals(corpus.cases.length, 4);
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const profiles = root
  ? await Promise.all(([[28, "28-0-2"], [29, "29-0-1"]] as const).map(
    async ([protocol, version]) => {
      const stem = `${root}/artifacts-p${protocol}/host-${version}`;
      const manifest = JSON.parse(
        await Deno.readTextFile(stem + ".json"),
      ) as EngineManifest;
      assertEquals(manifest.protocol, protocol);
      const compressed = await Deno.readFile(stem + ".wasm.gz");
      return createEngineProfile(
        manifest,
        () => Promise.resolve(b64(compressed)),
      );
    },
  ))
  : [host28Engine, currentEngine];
const bytes = (value: number[]) => new Uint8Array(value);

function entry(value: number[]): xdr.LedgerEntry {
  return xdr.LedgerEntry.fromXDR(bytes(value));
}
function accountName(value: xdr.LedgerEntry): string {
  assert(value.data.type === "account");
  return StrKey.encodeEd25519PublicKey(
    value.data.value.accountId.value.toBytes(),
  );
}
async function accounts(env: Env, expected: number[][]) {
  for (const value of expected) {
    assertEquals(
      (await env.accounts.get(accountName(entry(value))))?.toXDR(),
      bytes(value),
    );
  }
}
function key(value: xdr.LedgerEntry): xdr.LedgerKey {
  const data = value.data;
  if (data.type === "account") {
    return xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({ accountId: data.value.accountId }),
    );
  }
  if (data.type === "contractData") {
    return xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: data.value.contract,
        key: data.value.key,
        durability: data.value.durability,
      }),
    );
  }
  assert(
    data.type === "ttl",
    "Original witnesses contain only account, instance and TTL records",
  );
  return xdr.LedgerKey.ttl(
    new xdr.LedgerKeyTtl({ keyHash: data.value.keyHash }),
  );
}
async function storage(env: Env, expected: number[][]) {
  const [view] = await env.storage.inspect([key(entry(expected[0]))]);
  assert(view.state === "live");
  assertEquals(view.entry.toXDR(), bytes(expected[0]));
  assertEquals(view.ttlEntry?.toXDR(), bytes(expected[1]));
}

/** Core leaves distinct-key change order unspecified. Keep same-key order and every phase/value exact. */
function ordered(meta: xdr.TransactionMeta): Uint8Array {
  assert(meta.type === "v4");
  const sort = (changes: xdr.LedgerEntryChange[]) =>
    [...changes].sort((a, b) => {
      const name = (c: xdr.LedgerEntryChange) =>
        hex((c.type === "ledgerEntryRemoved" ? c.value : key(c.value)).toXDR());
      return name(a).localeCompare(name(b));
    });
  return xdr.TransactionMeta.v4(
    new xdr.TransactionMetaV4({
      ...meta.value,
      ext: meta.value.ext,
      txChangesBefore: sort(meta.value.txChangesBefore),
      txChangesAfter: sort(meta.value.txChangesAfter),
      operations: meta.value.operations.map((op) =>
        new xdr.OperationMetaV2({
          ext: op.ext,
          changes: sort(op.changes),
          events: op.events,
        })
      ),
      sorobanMeta: meta.value.sorobanMeta,
      events: meta.value.events,
      diagnosticEvents: meta.value.diagnosticEvents,
    }),
  ).toXDR();
}

async function prepare(env: Env, row: Witness) {
  const opening = xdr.LedgerHeader.fromXDR(bytes(row.headerBefore));
  await env.testing.ledger.set({
    sequence: entry(row.storageBefore[0]).lastModifiedLedgerSeq,
    timestamp: opening.scpValue.closeTime,
  });
  await env.testing.network.configure({
    base_fee: BigInt(opening.baseFee),
    base_reserve: BigInt(opening.baseReserve),
  });
  const settings = row.configuration.map(entry);
  await env.testing.network.loadConfiguration({
    configSettingEntries: settings.map((e) => {
      assert(e.data.type === "configSetting");
      return e.data.value;
    }),
    ledgerEntries: settings,
    provenance: {
      label: "Original Core mixed-ledger refund capture",
      ledger: opening.ledgerSeq,
    },
  });
  await env.assets.deploySAC(Asset.native());
  await storage(env, row.storageBefore);
  await env.testing.ledger.set({
    sequence: opening.ledgerSeq,
    timestamp: opening.scpValue.closeTime,
  });
  for (const value of row.accountsBefore) {
    await env.accounts.import(entry(value));
  }
  await env.testing.network.configure({
    classic_planning_context: {
      ledger_sequence: opening.ledgerSeq,
      previous_hash: [...sha(bytes(row.headerBefore))],
      maximum_operations: opening.maxTxSetSize,
      maximum_bytes: 2 * 1024 * 1024,
      comparison_seed: Array(8).fill(7),
    },
    parallel_planning_context: {
      minimum_stages: 1,
      maximum_stages: 4,
      byte_allowance: 2 * 1024 * 1024,
      hash_key: Array(16).fill(0),
      comparison_seed: Array(8).fill(7),
    },
  });
  await accounts(env, row.accountsBefore);
  return opening;
}

const { describe, it } = recordColibriTests(import.meta.url);
for (const profile of profiles) {
  describe(`native ledger WASM/Core refund P${profile.protocol}`, () => {
    for (
      const row of corpus.cases.filter((c) => c.protocol === profile.protocol)
    ) {
      it(`normal RPC close preserves Core result, metadata, refunds and bound history with headroom ${row.headroom}`, async () => {
        const env = await Env.create({
          profile,
          networkPassphrase: corpus.networkPassphrase,
        });
        let model: RpcModel | undefined;
        try {
          const opening = await prepare(env, row);
          const world = env[rpcOwnerAccess]().world;
          const native = world.ledgerBatches!;
          const originalWorld = await world.snapshots.capture();
          model = new RpcModel(env);
          const tx = TransactionBuilder.fromXDR(
            b64(bytes(row.envelopeXdr)),
            corpus.networkPassphrase,
          );
          assertEquals(hex(sha(tx.toEnvelope().toXDR())), row.envelopeSha256);
          const sent = await model.server.sendTransaction(tx);
          assertEquals(sent.status, "PENDING");
          const pending = await model.snapshots.capture();
          const closed = xdr.LedgerHeader.fromXDR(bytes(row.closedHeaderXdr));
          const options = {
            timestamp: closed.scpValue.closeTime,
            nativeMetadata: { feeEvents: true },
          };
          // A decoder/projection fault after native commit must restore all state,
          // the pending queue and the account journal. This uses the real engine.
          if (row.headroom === "0") {
            const descriptor = Object.getOwnPropertyDescriptor(
              world,
              "ledgerBatches",
            );
            assert(descriptor);
            Object.defineProperty(world, "ledgerBatches", { value: undefined });
            try {
              await assertRejects(
                () => model!.close(options),
                RPC_ERROR.UNSUPPORTED_CAPABILITY,
              );
            } finally {
              Object.defineProperty(world, "ledgerBatches", descriptor);
            }
            assertEquals(await model.snapshots.capture(), pending);
            const preview = native.preview;
            for (const field of ["sequence", "timestamp"] as const) {
              using _clock = stub(native, "preview", async (...args) => {
                const plan = await preview(...args);
                return field === "sequence"
                  ? { ...plan, sequence: plan.sequence + 1 }
                  : { ...plan, timestamp: plan.timestamp + 1n };
              });
              await assertRejects(
                () => model!.close(options),
                RPC_ERROR.INTERNAL_FAILURE,
              );
              assertEquals(await model.snapshots.capture(), pending);
            }
            const commit = native.commit;
            native.commit = async (token) => ({
              ...await commit(token),
              setHash: new Uint8Array(32),
            });
            try {
              await assertRejects(
                () => model!.close(options),
                RPC_ERROR.INTERNAL_FAILURE,
              );
            } finally {
              native.commit = commit;
            }
            assertEquals(await model.snapshots.capture(), pending);
          }
          const receipt = await model.close(options);
          assertEquals(receipt.included, [sent.hash]);
          assertEquals(receipt.remaining, []);
          assertEquals(receipt.modelClearingBid, null);
          assert(receipt.nativeLedger);
          assertEquals(
            opening.feePool + BigInt(receipt.nativeLedger.feePoolDelta),
            closed.feePool,
          );
          const result = await model.server.getTransaction(sent.hash);
          assert(result.status === "SUCCESS");
          assertEquals(result.resultXdr.toXDR(), bytes(row.coreResultXdr));
          assertEquals(
            ordered(result.resultMetaXdr),
            ordered(xdr.TransactionMeta.fromXDR(bytes(row.coreMetaXdr))),
          );
          const snapshot = await model.snapshots.capture();
          const ledger = snapshot.ledgers[0];
          assert(ledger.ledgerBatch && ledger.accountCommit !== undefined);
          const batch = decodeLedgerBatch(unb64(ledger.ledgerBatch));
          assertEquals(batch.rows[0].refunded.toString(), row.refunded);
          const history = world.accountHistory!.read()!;
          assertEquals(history.commits.at(-1)?.kind, "rpc-ledger-batch");
          assertEquals(
            history.commits.at(-1)?.batchSha256,
            hex(sha(batch.packetBytes)),
          );
          await accounts(env, row.accountsAfter);
          await storage(env, row.storageAfter);
          for (
            const change of [
              "missing",
              "row",
              "result",
              "metadata",
              "refund",
              "binding",
            ]
          ) {
            const bad = structuredClone(snapshot), retained = bad.ledgers[0];
            if (change === "missing") delete retained.ledgerBatch;
            if (change === "row") {
              retained.transactions[0].ledgerBatch!.inputIndex = 1;
            }
            if (change === "result") {
              retained.transactions[0].resultXdr = "AAAA";
            }
            if (change === "metadata") {
              retained.transactions[0].resultMetaXdr = "AAAA";
            }
            if (change === "binding") delete retained.accountCommit;
            if (change === "refund") {
              const packet = unpack(unb64(retained.ledgerBatch!));
              (packet.meta.rows as Record<string, unknown>[])[0].refunded = "1";
              retained.ledgerBatch = b64(pack(packet.meta, packet.blobs));
            }
            await assertRejects(
              () => model!.snapshots.restore(bad),
              RPC_ERROR.INVALID_SNAPSHOT,
            );
            assertEquals(await model.snapshots.capture(), snapshot);
          }
          if (row.headroom === "0") {
            // This alternative is natively replayable and has identical account
            // effects, but its different metadata must not replace the owned packet.
            const alternate = await world.snapshots.fork(originalWorld);
            try {
              const plan = await alternate.ledgerBatches!.preview([
                tx.toEnvelope(),
              ], closed.scpValue.closeTime);
              const other = await alternate.ledgerBatches!.commit(plan.token);
              assertEquals(await native.verify(other.packetBytes), true);
              assertEquals(
                other.rows[0].transactionResult.toXDR(),
                bytes(row.coreResultXdr),
              );
              const forged = structuredClone(snapshot);
              forged.ledgers[0] = {
                ...ledgerBatchLedger(other, corpus.networkPassphrase),
                accountCommit: ledger.accountCommit,
              };
              await assertRejects(
                () => model!.snapshots.restore(forged),
                RPC_ERROR.INVALID_SNAPSHOT,
                "identity",
              );
            } finally {
              await alternate.dispose();
            }
          }
          if (row.headroom === "0") {
            const snapshots = world.snapshots;
            const fork = snapshots.fork.bind(snapshots);
            for (
              const mode of [
                "missing",
                "false",
                "history-before",
                "history-absent",
              ] as const
            ) {
              let disposed = 0;
              using _proofFault = stub(snapshots, "fork", async (...args) => {
                const child = await fork(...args);
                const dispose = child.dispose.bind(child);
                Object.defineProperty(child, "dispose", {
                  value: async () => {
                    disposed++;
                    await dispose();
                  },
                });
                if (mode === "missing" || mode === "false") {
                  Object.defineProperty(child, "ledgerBatches", {
                    value: mode === "missing" ? undefined : {
                      ...child.ledgerBatches!,
                      verify: () => Promise.resolve(false),
                    },
                  });
                } else {
                  const history = child.accountHistory!.read()!;
                  const change = history.commits.at(-1)!.changes.find((value) =>
                    value.before !== null
                  );
                  assert(change?.before);
                  if (mode === "history-absent") change.before = null;
                  else {
                    const wire = xdr.LedgerEntry.fromXDR(
                      change.before,
                      "base64",
                    ).toXdrObject();
                    assert(wire.data.type === 0);
                    wire.data.account.balance -= 1n;
                    change.before = xdr.LedgerEntry.fromXdrObject(wire).toXDR(
                      "base64",
                    );
                  }
                  Object.defineProperty(child, "accountHistory", {
                    value: {
                      ...child.accountHistory!,
                      read: () => structuredClone(history),
                    },
                  });
                }
                return child;
              });
              await assertRejects(
                () => model!.snapshots.restore(snapshot),
                RPC_ERROR.INVALID_SNAPSHOT,
              );
              assertEquals(disposed, 1);
              assertEquals(await model.snapshots.capture(), snapshot);
            }
          }
          const exported = await model.snapshots.export(snapshot);
          await model.snapshots.restore(await model.snapshots.import(exported));
          const child = await model.snapshots.fork();
          try {
            assertEquals(await child.snapshots.capture(), snapshot);
            await accounts(child.env, row.accountsAfter);
            await storage(child.env, row.storageAfter);
          } finally {
            await child.dispose();
          }
          assertEquals(
            (await model.server.sendTransaction(tx)).status,
            "DUPLICATE",
          );
          assertEquals(await model.snapshots.capture(), snapshot);
        } finally {
          if (model) await model.dispose();
          else await env.dispose();
        }
      });
      it(`preserves original signed transfer, metadata and final refund with headroom ${row.headroom}`, async () => {
        const env = await Env.create({
          profile,
          networkPassphrase: corpus.networkPassphrase,
        });
        try {
          const opening = await prepare(env, row);
          const world = env[rpcOwnerAccess]().world;
          const native = world.ledgerBatches;
          assert(native && world.accountHistory);
          world.accountHistory.enable();
          const before = await env.snapshots.capture();
          const envelope = xdr.TransactionEnvelope.fromXDR(
            bytes(row.envelopeXdr),
          );
          assertEquals(hex(sha(envelope.toXDR())), row.envelopeSha256);
          const closed = xdr.LedgerHeader.fromXDR(bytes(row.closedHeaderXdr));
          const plan = await native.preview(
            [envelope],
            closed.scpValue.closeTime,
            { feeEvents: true },
          );
          assertEquals((await env.snapshots.capture()).bytes, before.bytes);
          assertEquals(plan.selection.rejected, []);
          assertEquals(plan.selection.deferred, []);
          const batch = await native.commit(plan.token);
          assertEquals(batch.rows.length, 1);
          const applied = batch.rows[0];
          assert(applied.success && applied.market === "soroban");
          assertEquals(
            applied.transactionResult.toXDR(),
            bytes(row.coreResultXdr),
          );
          assertEquals(
            ordered(applied.transactionMeta),
            ordered(xdr.TransactionMeta.fromXDR(bytes(row.coreMetaXdr))),
          );
          assertEquals(applied.refunded.toString(), row.refunded);
          assertEquals(
            applied.postFeeChanges.length === 0,
            row.refunded === "0",
          );
          assertEquals(opening.feePool + batch.feePoolDelta, closed.feePool);
          assertEquals(batch.sequence, closed.ledgerSeq);
          assertEquals(batch.timestamp, closed.scpValue.closeTime);
          assertEquals(
            world.accountHistory.read()?.commits.at(-1)?.kind,
            "ledger-batch",
          );
          await accounts(env, row.accountsAfter);
          await storage(env, row.storageAfter);
          assertEquals(await native.verify(batch.packetBytes), true);
          const forged = unpack(batch.packetBytes);
          (forged.meta.rows as Record<string, unknown>[])[0].refunded = "1";
          assertEquals(
            await native.verify(pack(forged.meta, forged.blobs)),
            false,
          );
          const snapshot = await env.snapshots.capture();
          await assertRejects(
            () => native.commit(plan.token),
            ERROR.BridgeFailure,
          );
          assertEquals((await env.snapshots.capture()).bytes, snapshot.bytes);
          await env.snapshots.restore(snapshot);
          const child = await env.snapshots.fork(snapshot);
          try {
            assertEquals(
              await child[rpcOwnerAccess]().world.ledgerBatches?.verify(
                batch.packetBytes,
              ),
              true,
            );
            await accounts(child, row.accountsAfter);
            await storage(child, row.storageAfter);
          } finally {
            await child.dispose();
          }
          assertEquals((await env.snapshots.capture()).bytes, snapshot.bytes);
        } finally {
          await env.dispose();
        }
      });
    }
  });
}
