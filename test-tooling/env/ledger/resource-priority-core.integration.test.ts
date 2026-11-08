/** Original T15 signed Core resource-priority witnesses through RPC close and snapshots. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { StrKey, TransactionBuilder, xdr } from "stellar-sdk";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Env } from "@/env/env.ts";
import { b64, hex, sha, unb64 } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import type { EngineProfile } from "@/env/engine/types.ts";
import { decodeLedgerBatch } from "@/env/ledger/receipt.ts";
import { RpcModel } from "@/env/rpc/index.ts";
import * as ERROR from "@/env/rpc/error.ts";

interface Witness {
  protocol: number;
  name: string;
  reverse: boolean;
  wrapped: boolean;
  networkPassphrase: string;
  openingHeader: number[];
  closedHeader: number[];
  configuration: number[][];
  before: number[][];
  after: number[][];
  candidates: number[][];
  selectedIndices: number[];
  set: number[];
  hash: number[];
  metadata: number[];
}
const corpus = JSON.parse(
  await Deno.readTextFile(
    new URL(import.meta.resolve(
      "colibri-internal/env-engine/fixtures/resource-priority-core-reference.json",
    )),
  ),
) as {
  source: string;
  binarySha256: string;
  captureSha256: string;
  cases: Witness[];
};
assertEquals(
  corpus.binarySha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
assertEquals(
  corpus.captureSha256,
  "15474e55774afd0b07886141a4a09718e325e173e827a512f4aa826068287084",
);
assertEquals(corpus.cases.length, 8);
const bytes = (value: number[]) => new Uint8Array(value);
const entry = (value: number[]) => xdr.LedgerEntry.fromXDR(bytes(value));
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

async function accounts(env: Env, expected: number[][]) {
  for (const value of expected) {
    const account = entry(value);
    assert(account.data.type === "account");
    const address = StrKey.encodeEd25519PublicKey(
      account.data.value.accountId.value.toBytes(),
    );
    assertEquals((await env.accounts.get(address))?.toXDR(), bytes(value));
  }
}

async function prepare(profile: EngineProfile, row: Witness) {
  const env = await Env.create({
    profile,
    networkPassphrase: row.networkPassphrase,
  });
  try {
    const opening = xdr.LedgerHeader.fromXDR(bytes(row.openingHeader));
    const closed = xdr.LedgerHeader.fromXDR(bytes(row.closedHeader));
    assertEquals(opening.ledgerVersion, profile.protocol);
    assertEquals(
      closed.previousLedgerHash.toBytes(),
      sha(bytes(row.openingHeader)),
    );
    await env.testing.ledger.set({
      sequence: opening.ledgerSeq,
      timestamp: opening.scpValue.closeTime,
    });
    await env.testing.network.configure({
      base_fee: BigInt(opening.baseFee),
      base_reserve: BigInt(opening.baseReserve),
    });
    const settings = row.configuration.map(entry);
    await env.testing.network.loadConfiguration({
      configSettingEntries: settings.map((value) => {
        assert(value.data.type === "configSetting");
        return value.data.value;
      }),
      ledgerEntries: settings,
      provenance: {
        label: "Original Core resource-priority capture",
        ledger: opening.ledgerSeq,
      },
    });
    for (const value of row.before) await env.accounts.import(entry(value));
    await env.testing.network.configure({
      classic_planning_context: {
        ledger_sequence: opening.ledgerSeq,
        previous_hash: [...sha(bytes(row.openingHeader))],
        maximum_operations: opening.maxTxSetSize,
        maximum_bytes: 2 * 1024 * 1024,
        comparison_seed: Array(8).fill(7),
      },
      parallel_planning_context: {
        minimum_stages: 1,
        maximum_stages: 4,
        byte_allowance: 2 * 1024 * 1024,
        hash_key: Array(16).fill(3),
        comparison_seed: Array(8).fill(7),
      },
    });
    await accounts(env, row.before);
    return { env, opening, closed };
  } catch (error) {
    await env.dispose();
    throw error;
  }
}

const { describe, it } = recordColibriTests(import.meta.url);
for (const profile of profiles) {
  describe(`Original resource-priority Core RPC P${profile.protocol}`, () => {
    for (
      const row of corpus.cases.filter((item) =>
        item.protocol === profile.protocol
      )
    ) {
      for (const reverse of [row.reverse]) {
        it(`${row.name}, ${reverse ? "reversed" : "original"} submission: exact set, fees, metadata, accounts and retained pending state`, async () => {
          const { env, opening, closed } = await prepare(profile, row);
          const model = new RpcModel(env, { autoClose: false });
          try {
            const transactions = row.candidates.map((wire) => {
              const tx = TransactionBuilder.fromXDR(
                b64(bytes(wire)),
                row.networkPassphrase,
              );
              assertEquals(tx.toEnvelope().toXDR(), bytes(wire));
              return tx;
            });
            const low = transactions[0].toEnvelope();
            const high = transactions[1].toEnvelope();
            assert(high.type === "envelopeTypeTx");
            assert(high.value.tx.ext.type === "sorobanData");
            assertEquals(high.value.tx.fee, 1_101);
            assertEquals(high.value.tx.ext.value.resourceFee, 1_000n);
            if (row.wrapped) {
              assert(low.type === "envelopeTypeTxFeeBump");
              assertEquals(low.value.tx.fee, 1_000_201n);
              assert(low.value.tx.innerTx.value.tx.ext.type === "sorobanData");
              assertEquals(
                low.value.tx.innerTx.value.tx.ext.value.resourceFee,
                1_000_000n,
              );
            } else {
              assert(low.type === "envelopeTypeTx");
              assertEquals(low.value.tx.fee, 1_000_100);
              assert(low.value.tx.ext.type === "sorobanData");
              assertEquals(low.value.tx.ext.value.resourceFee, 1_000_000n);
            }
            const input = reverse ? [...transactions].reverse() : transactions;
            for (const tx of input) {
              assertEquals(
                (await model.server.sendTransaction(tx)).status,
                "PENDING",
              );
            }
            // Queue admission and pending snapshot restoration must not debit
            // the payer or alter either original signed envelope.
            await accounts(env, row.before);
            const pending = await model.snapshots.capture();
            await model.snapshots.restore(
              await model.snapshots.import(
                await model.snapshots.export(pending),
              ),
            );
            assertEquals(await model.snapshots.capture(), pending);
            const receipt = await model.close({
              timestamp: closed.scpValue.closeTime,
              nativeMetadata: { feeEvents: true },
            });
            assert(receipt.nativeLedger);
            assertEquals(receipt.ledger, closed.ledgerSeq);
            assertEquals(receipt.modelClearingBid, null);
            assertEquals(
              opening.feePool + BigInt(receipt.nativeLedger.feePoolDelta),
              closed.feePool,
            );
            const included = row.selectedIndices.map((index) =>
              hex(transactions[index].hash())
            );
            assertEquals([...receipt.included].sort(), [...included].sort());
            assertEquals(receipt.remaining, [hex(transactions[0].hash())]);
            assertEquals(receipt.nativeLedger.rejected, []);
            const snapshot = await model.snapshots.capture();
            assertEquals(snapshot.ledgers.length, 1);
            const ledger = snapshot.ledgers[0];
            assert(ledger.ledgerBatch);
            assert(ledger.accountCommit !== undefined);
            const forged = structuredClone(snapshot);
            forged.ledgers[0].accountCommit = ledger.accountCommit + 1;
            await assertRejects(
              () => model.snapshots.restore(forged),
              ERROR.INVALID_SNAPSHOT,
            );
            assertEquals(await model.snapshots.capture(), snapshot);
            const batch = decodeLedgerBatch(unb64(ledger.ledgerBatch));
            assertEquals(batch.transactionSet.toXDR(), bytes(row.set));
            assertEquals(batch.setHash, bytes(row.hash));
            assertEquals(
              batch.envelopes.map((tx) => tx.toXDR()),
              input.map((tx) => tx.toEnvelope().toXDR()),
            );
            assertEquals(batch.envelopeAuth, "enforce");
            assertEquals(batch.contractAuth, "enforce");
            const metadata = xdr.LedgerCloseMeta.fromXDR(bytes(row.metadata));
            assert(metadata.type === "v2");
            assertEquals(batch.rows.length, metadata.value.txProcessing.length);
            for (const actual of batch.rows) {
              const hash = hex(input[actual.inputIndex].hash());
              const expected = metadata.value.txProcessing.find((value) =>
                hex(value.result.transactionHash.toBytes()) === hash
              );
              assert(expected);
              assertEquals(
                actual.transactionResult.toXDR(),
                expected.result.result.toXDR(),
              );
              assertEquals(
                actual.transactionMeta.toXDR(),
                expected.txApplyProcessing.toXDR(),
              );
              assertEquals(
                actual.feeChanges.map((value) => value.toXDR()),
                expected.feeProcessing.map((value) => value.toXDR()),
              );
              assertEquals(
                actual.postFeeChanges.map((value) => value.toXDR()),
                expected.postTxApplyFeeProcessing.map((value) => value.toXDR()),
              );
              const reported = await model.server.getTransaction(hash);
              assert(
                reported.status === "SUCCESS" || reported.status === "FAILED",
              );
              assertEquals(
                reported.resultXdr.toXDR(),
                expected.result.result.toXDR(),
              );
              assertEquals(
                reported.resultMetaXdr.toXDR(),
                expected.txApplyProcessing.toXDR(),
              );
            }
            for (const tx of transactions) {
              if (!included.includes(hex(tx.hash()))) {
                assertEquals(
                  (await model.server.getTransaction(hex(tx.hash()))).status,
                  "NOT_FOUND",
                );
              }
            }
            await accounts(env, row.after);
            await model.snapshots.restore(
              await model.snapshots.import(
                await model.snapshots.export(snapshot),
              ),
            );
            assertEquals(await model.snapshots.capture(), snapshot);
            const fork = await model.snapshots.fork();
            try {
              assertEquals(await fork.snapshots.capture(), snapshot);
              await accounts(fork.env, row.after);
            } finally {
              await fork.dispose();
            }
          } finally {
            await model.dispose();
          }
        });
      }
    }
  });
}
