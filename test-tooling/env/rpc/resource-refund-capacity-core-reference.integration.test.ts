/** Exact signed Core refund-capacity witnesses through direct and RPC application. */
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Asset, StrKey, Transaction, xdr } from "stellar-sdk";
import { Env } from "@/env/env.ts";
import { b64, hex, sha } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import { RpcModel } from "@/env/rpc/index.ts";
import * as ERROR from "@/env/rpc/error.ts";
import { validateFeeMetadata } from "@/env/rpc/snapshot-fees.ts";

interface Witness {
  protocol: number;
  headroom: string;
  refunded: string;
  envelopeXdr: string;
  envelopeSha256: string;
  headerBefore: string;
  closedHeaderXdr: string;
  configuration: string[];
  accountsBefore: string[];
  accountsAfter: string[];
  storageKeys: string[];
  storageBefore: string[];
  storageAfter: string[];
  coreResultXdr: string;
  coreMetaXdr: string;
  coreStatus: string;
}
const packed = await Deno.readFile(
  new URL(import.meta.resolve(
    "colibri-internal/env-engine/fixtures/resource-refund-capacity-core-reference.json.gz",
  )),
);
assertEquals(
  hex(sha(packed)),
  "4d6fb17aa23f9cd000bf43659d21b532fa057ccba2c87b111053c603e29df937",
);
const corpus = JSON.parse(
  await new Response(
    new Blob([packed]).stream().pipeThrough(new DecompressionStream("gzip")),
  ).text(),
) as {
  schema: number;
  coreRevision: string;
  coreSha256: string;
  testingHighLimits: boolean;
  networkPassphrase: string;
  cases: Witness[];
};
assertEquals(corpus.schema, 1);
assertEquals(corpus.coreRevision, "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7");
assertEquals(
  corpus.coreSha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
assertEquals(corpus.testingHighLimits, false);
assertEquals(corpus.cases.length, 4);
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const profiles = root
  ? await Promise.all(
    ([[28, "28-0-2"], [29, "29-0-1"]] as const).map(
      async ([protocol, version]) => {
        const stem = `${root}/artifacts-p${protocol}/host-${version}`;
        const manifest = JSON.parse(
          await Deno.readTextFile(stem + ".json"),
        ) as EngineManifest;
        assertEquals(manifest.protocol, protocol);
        const compressed = await Deno.readFile(stem + ".wasm.gz");
        return createEngineProfile(manifest, () =>
          Promise.resolve(b64(compressed)));
      },
    ),
  )
  : [host28Engine, currentEngine];
function address(encoded: string) {
  const entry = xdr.LedgerEntry.fromXDR(encoded, "base64");
  assert(entry.data.type === "account");
  return StrKey.encodeEd25519PublicKey(
    entry.data.value.accountId.value.toBytes(),
  );
}
async function accounts(env: Env, expected: string[]) {
  for (const encoded of expected) {
    assertEquals(
      (await env.accounts.get(address(encoded)))?.toXDR("base64"),
      encoded,
    );
  }
}
async function storage(env: Env, row: Witness, expected: string[]) {
  const [view] = await env.storage.inspect([
    xdr.LedgerKey.fromXDR(row.storageKeys[0], "base64"),
  ]);
  assert(view.state === "live");
  assertEquals(view.entry.toXDR("base64"), expected[0]);
  assertEquals(view.ttlEntry?.toXDR("base64"), expected[1]);
}
async function prepare(env: Env, row: Witness) {
  const opening = xdr.LedgerHeader.fromXDR(row.headerBefore, "base64");
  const instance = xdr.LedgerEntry.fromXDR(row.storageBefore[0], "base64");
  await env.testing.ledger.set({
    sequence: instance.lastModifiedLedgerSeq,
    timestamp: opening.scpValue.closeTime,
  });
  await env.testing.network.configure({
    base_fee: BigInt(opening.baseFee),
    base_reserve: BigInt(opening.baseReserve),
  });
  const entries = row.configuration.map((e) =>
    xdr.LedgerEntry.fromXDR(e, "base64")
  );
  assertEquals(entries.length, 19);
  await env.testing.network.loadConfiguration({
    configSettingEntries: entries.map((e) => {
      assert(e.data.type === "configSetting");
      return e.data.value;
    }),
    ledgerEntries: entries,
    provenance: {
      label: "Exact Core refund-capacity configuration",
      ledger: opening.ledgerSeq,
    },
  });
  await env.assets.deploySAC(Asset.native());
  await storage(env, row, row.storageBefore);
  await env.testing.ledger.set({
    sequence: opening.ledgerSeq,
    timestamp: opening.scpValue.closeTime,
  });
  for (const encoded of row.accountsBefore) {
    await env.accounts.import(xdr.LedgerEntry.fromXDR(encoded, "base64"));
  }
  await accounts(env, row.accountsBefore);
}
const { describe, it } = recordColibriTests(import.meta.url);
for (const profile of profiles) {
  describe("Core refund receive capacity P" + profile.protocol, () => {
    const cases = corpus.cases.filter((r) => r.protocol === profile.protocol);
    assertEquals(cases.map((r) => r.headroom), ["0", "1000000"]);
    for (const row of cases) {
      for (const mode of ["direct", "rpc"] as const) {
        it(`${mode} preserves operation and exact fees with headroom ${row.headroom}`, async () => {
          const env = await Env.create({
            profile,
            networkPassphrase: corpus.networkPassphrase,
          });
          let model: RpcModel | undefined;
          try {
            await prepare(env, row);
            const envelope = xdr.TransactionEnvelope.fromXDR(
              row.envelopeXdr,
              "base64",
            );
            assertEquals(hex(sha(envelope.toXDR())), row.envelopeSha256);
            const before = await env.snapshots.capture();
            assert(
              (await env.transactions.validate(envelope, "admission")).accepted,
            );
            assertEquals((await env.snapshots.capture()).bytes, before.bytes);
            const closed = xdr.LedgerHeader.fromXDR(
              row.closedHeaderXdr,
              "base64",
            );
            assertEquals(row.coreStatus, "SUCCESS");
            if (mode === "direct") {
              await env.testing.ledger.set({
                sequence: closed.ledgerSeq,
                timestamp: closed.scpValue.closeTime,
              });
              const applied = await env.transactions.apply(envelope);
              assert(applied.phase === "applied" && applied.success);
              assertEquals(
                applied.transactionResult.toXDR("base64"),
                row.coreResultXdr,
              );
              assertEquals(applied.fees.refunded.toString(), row.refunded);
              const snapshot = await env.snapshots.capture();
              await env.snapshots.restore(snapshot);
              const child = await env.snapshots.fork(snapshot);
              try {
                await accounts(child, row.accountsAfter);
                await storage(child, row, row.storageAfter);
              } finally {
                await child.dispose();
              }
            } else {
              model = new RpcModel(env);
              const sent = await model.server.sendTransaction(
                new Transaction(row.envelopeXdr, corpus.networkPassphrase),
              );
              assertEquals(sent.status, "PENDING");
              const receipt = await model.close({
                timestamp: closed.scpValue.closeTime,
              });
              assertEquals(receipt.ledger, closed.ledgerSeq);
              assertEquals(receipt.included, [sent.hash]);
              const result = await model.server.getTransaction(sent.hash);
              assert(result.status === "SUCCESS");
              assertEquals(result.resultXdr.toXDR("base64"), row.coreResultXdr);
              const snapshot = await model.snapshots.capture();
              const retained = snapshot.ledgers.flatMap((l) => l.transactions)
                .find((r) => r.txHash === sent.hash);
              assert(retained);
              // RPC wire projection intentionally strips the model's original
              // reservation witness. Validate the retained history, not wire metadata.
              const metadata = xdr.TransactionMeta.fromXDR(
                retained.resultMetaXdr,
                "base64",
              );
              assert(metadata.type === "v4");
              const tx = new Transaction(
                row.envelopeXdr,
                corpus.networkPassphrase,
              );
              const original = [result.resultXdr.toXDR(), metadata.toXDR()];
              validateFeeMetadata(
                result.resultXdr,
                metadata.value,
                tx,
                closed.ledgerSeq,
                closed.scpValue.closeTime,
                true,
              );
              // A result cannot invent a partial refund or suppress a possible
              // refund. Keep this structural control separate from native replay.
              const forged = result.resultXdr.toXdrObject();
              forged.feeCharged = row.headroom === "0"
                ? 1_000_099n
                : 1_000_100n;
              assertThrows(
                () =>
                  validateFeeMetadata(
                    xdr.TransactionResult.fromXdrObject(forged),
                    metadata.value,
                    tx,
                    closed.ledgerSeq,
                    closed.scpValue.closeTime,
                    true,
                  ),
                ERROR.INVALID_PARAMS,
                "Retained refund refusal lacks receive-capacity evidence",
              );
              const tooMuch = result.resultXdr.toXdrObject();
              assert(metadata.value.sorobanMeta?.ext.type === "v1");
              const cost = metadata.value.sorobanMeta.ext.value;
              tooMuch.feeCharged = cost.totalNonRefundableResourceFeeCharged +
                cost.totalRefundableResourceFeeCharged;
              assertThrows(
                () =>
                  validateFeeMetadata(
                    xdr.TransactionResult.fromXdrObject(tooMuch),
                    metadata.value,
                    tx,
                    closed.ledgerSeq,
                    closed.scpValue.closeTime,
                    true,
                  ),
                ERROR.INVALID_PARAMS,
                "Retained refund disagrees with the reserved fee and charged result",
              );
              assertEquals(
                [result.resultXdr.toXDR(), metadata.toXDR()],
                original,
              );
              await model.snapshots.restore(snapshot);
              const bad = structuredClone(snapshot);
              const corrupted = bad.ledgers.flatMap((l) => l.transactions).find(
                (r) => r.txHash === sent.hash,
              );
              assert(corrupted);
              corrupted.resultXdr = xdr.TransactionResult.fromXdrObject(forged)
                .toXDR("base64");
              await assertRejects(
                () => model!.snapshots.restore(bad),
                ERROR.INVALID_SNAPSHOT,
              );
              assertEquals(await model.snapshots.capture(), snapshot);
              const child = await model.snapshots.fork();
              try {
                const replay = await child.server.getTransaction(sent.hash);
                assert(replay.status === "SUCCESS");
                assertEquals(
                  replay.resultXdr.toXDR("base64"),
                  row.coreResultXdr,
                );
              } finally {
                await child.dispose();
              }
            }
            await accounts(env, row.accountsAfter);
            await storage(env, row, row.storageAfter);
            assertEquals(envelope.toXDR("base64"), row.envelopeXdr);
            assertEquals(env.inspect().config.envelope_auth, "enforce");
            assertEquals(env.inspect().config.contract_auth, "enforce");
          } finally {
            if (model) await model.dispose();
            else await env.dispose();
          }
        });
      }
    }
  });
}
