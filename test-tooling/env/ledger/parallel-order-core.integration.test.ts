/** Original actual-Core mixed set through normal public nomination and settlement. */
import { assert, assertEquals, assertNotEquals } from "@std/assert";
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
import type { EngineProfile } from "@/env/types.ts";
import { decodeLedgerBatch } from "@/env/ledger/receipt.ts";
import { RpcModel } from "@/env/rpc/index.ts";

interface Witness {
  protocol: number;
  openingHeaderXdr: string;
  headerXdr: string;
  metadataXdr: string;
  generalizedSetXdr: string;
  contentsHash: string;
  configuration: string[];
  candidates: string[];
  before: string[];
  after: string[];
  outcomes: {
    hash: string;
    applicationOrder: number;
    status: string;
  }[];
}
const corpus = JSON.parse(
  await Deno.readTextFile(
    new URL(import.meta.resolve(
      "colibri-internal/tests/env/mixed-parallel-application-core-reference.json",
    )),
  ),
) as {
  coreSha256: string;
  captureWitnessSha256: string;
  networkPassphrase: string;
  cases: Witness[];
};
assertEquals(
  corpus.coreSha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
assertEquals(
  corpus.captureWitnessSha256,
  "25f610d75b55a9fb1688e0c265ea8964f968eee30f8a2ee76188f5570790b687",
);
assertEquals(corpus.cases.map((row) => row.protocol), [28, 29]);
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

function changeKey(change: xdr.LedgerEntryChange): string {
  if (change.type === "ledgerEntryRemoved") return hex(change.value.toXDR());
  assert(change.value.data.type === "account");
  return hex(
    xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({
        accountId: change.value.data.value.accountId,
      }),
    ).toXDR(),
  );
}

/**
 * Core's distinct-key change groups are unordered. As in core-refund's existing
 * comparator, stable sorting preserves every same-key transition and all phases,
 * operation/event order and values. These original witnesses change accounts
 * only; an unexpected entry kind fails rather than being discarded.
 */
function orderedMetadata(meta: xdr.TransactionMeta): Uint8Array {
  assert(meta.type === "v4");
  const ordered = (changes: xdr.LedgerEntryChange[]) =>
    [...changes].sort((a, b) => changeKey(a).localeCompare(changeKey(b)));
  return xdr.TransactionMeta.v4(
    new xdr.TransactionMetaV4({
      ...meta.value,
      txChangesBefore: ordered(meta.value.txChangesBefore),
      txChangesAfter: ordered(meta.value.txChangesAfter),
      operations: meta.value.operations.map((operation) =>
        new xdr.OperationMetaV2({
          ext: operation.ext,
          changes: ordered(operation.changes),
          events: operation.events,
        })
      ),
    }),
  ).toXDR();
}

async function accounts(env: Env, values: string[]) {
  for (const wire of values) {
    const entry = xdr.LedgerEntry.fromXDR(wire, "base64");
    assert(entry.data.type === "account");
    const address = StrKey.encodeEd25519PublicKey(
      entry.data.value.accountId.value.toBytes(),
    );
    assertEquals((await env.accounts.get(address))?.toXDR(), unb64(wire));
  }
}

async function prepare(profile: EngineProfile, row: Witness) {
  const env = await Env.create({
    profile,
    networkPassphrase: corpus.networkPassphrase,
  });
  try {
    const opening = xdr.LedgerHeader.fromXDR(row.openingHeaderXdr, "base64");
    const closed = xdr.LedgerHeader.fromXDR(row.headerXdr, "base64");
    assertEquals(opening.ledgerVersion, profile.protocol);
    assertEquals(
      closed.previousLedgerHash.toBytes(),
      sha(unb64(row.openingHeaderXdr)),
    );
    await env.testing.ledger.set({
      sequence: opening.ledgerSeq,
      timestamp: opening.scpValue.closeTime,
    });
    await env.testing.network.configure({
      base_fee: BigInt(opening.baseFee),
      base_reserve: BigInt(opening.baseReserve),
    });
    const entries = row.configuration.map((wire) =>
      xdr.LedgerEntry.fromXDR(wire, "base64")
    );
    await env.testing.network.loadConfiguration({
      configSettingEntries: entries.map((entry) => {
        assert(entry.data.type === "configSetting");
        return entry.data.value;
      }),
      ledgerEntries: entries,
      provenance: {
        label: "Original Core mixed parallel set capture",
        ledger: opening.ledgerSeq,
      },
    });
    for (const wire of row.before) {
      await env.accounts.import(xdr.LedgerEntry.fromXDR(wire, "base64"));
    }
    await env.testing.network.configure({
      classic_planning_context: {
        ledger_sequence: opening.ledgerSeq,
        previous_hash: [...sha(unb64(row.openingHeaderXdr))],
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
  describe(`Original Core public parallel order P${profile.protocol}`, () => {
    const row = corpus.cases.find((value) =>
      value.protocol === profile.protocol
    );
    assert(row);
    it("metadata comparison preserves same-key transitions, values, phases and events", () => {
      const close = xdr.LedgerCloseMeta.fromXDR(row.metadataXdr, "base64");
      assert(close.type === "v2");
      const original = close.value.txProcessing[0].txApplyProcessing;
      assert(original.type === "v4");
      const clone = () => {
        const copy = xdr.TransactionMeta.fromXDR(original.toXDR());
        assert(copy.type === "v4");
        return copy;
      };
      const independent = clone();
      const changes = independent.value.operations[0].changes;
      const keys = [...new Set(changes.map(changeKey))];
      assertEquals(keys.length, 2);
      const regrouped = keys.reverse().flatMap((key) =>
        changes.filter((change) => changeKey(change) === key)
      );
      changes.splice(0, changes.length, ...regrouped);
      assertNotEquals(independent.toXDR(), original.toXDR());
      assertEquals(orderedMetadata(independent), orderedMetadata(original));

      const reversed = clone();
      reversed.value.operations[0].changes.reverse();
      assertNotEquals(orderedMetadata(reversed), orderedMetadata(original));
      const value = clone();
      const update = value.value.operations[0].changes.find((change) =>
        change.type === "ledgerEntryUpdated"
      );
      assert(update?.type === "ledgerEntryUpdated");
      assert(update.value.data.type === "account");
      const valueChanges = value.value.operations[0].changes;
      valueChanges[valueChanges.indexOf(update)] = xdr.LedgerEntryChange
        .ledgerEntryUpdated(
          new xdr.LedgerEntry({
            ...update.value,
            data: xdr.LedgerEntryData.account(
              new xdr.AccountEntry({
                ...update.value.data.value,
                balance: update.value.data.value.balance + 1n,
              }),
            ),
          }),
        );
      assertNotEquals(orderedMetadata(value), orderedMetadata(original));
      const phase = clone();
      phase.value.txChangesAfter.push(...phase.value.operations[0].changes);
      phase.value.operations[0].changes.length = 0;
      assertNotEquals(orderedMetadata(phase), orderedMetadata(original));
      const events = clone();
      assert(events.value.operations[0].events.length > 0);
      events.value.operations[0].events.length = 0;
      assertNotEquals(orderedMetadata(events), orderedMetadata(original));
    });
    for (const reverse of [false, true]) {
      it(`preserves actual application order, fees and state with reversed input=${reverse}`, async () => {
        const { env, opening, closed } = await prepare(profile, row);
        const model = new RpcModel(env);
        try {
          const transactions = row.candidates.map((wire) => {
            const tx = TransactionBuilder.fromXDR(
              wire,
              corpus.networkPassphrase,
            );
            assertEquals(tx.toXDR(), wire);
            return tx;
          });
          const input = reverse ? [...transactions].reverse() : transactions;
          for (const tx of input) {
            assertEquals(
              (await model.server.sendTransaction(tx)).status,
              "PENDING",
            );
          }
          await accounts(env, row.before);
          const pending = await model.snapshot();
          const receipt = await model.close({
            timestamp: closed.scpValue.closeTime,
            nativeMetadata: { feeEvents: true },
          });
          assert(receipt.nativeLedger);
          assertEquals(receipt.ledger, closed.ledgerSeq);
          assertEquals(receipt.remaining, []);
          assertEquals(receipt.nativeLedger.rejected, []);
          assertEquals(receipt.nativeLedger.setHash, row.contentsHash);
          assertEquals(
            receipt.nativeLedger.transactionSetXdr,
            row.generalizedSetXdr,
          );
          assertEquals(
            opening.feePool + BigInt(receipt.nativeLedger.feePoolDelta),
            closed.feePool,
          );
          const metadata = xdr.LedgerCloseMeta.fromXDR(
            row.metadataXdr,
            "base64",
          );
          assert(metadata.type === "v2");
          const expectedOrder = metadata.value.txProcessing.map((value) =>
            hex(value.result.transactionHash.toBytes())
          );
          assertEquals(expectedOrder.length, 5);
          // The observed application order is not descending inclusion bid:
          // Classic first, followed by Soroban bids 20k,10k,5k,30k.
          assertEquals(
            expectedOrder,
            [4, 1, 2, 3, 0].map((index) => hex(transactions[index].hash())),
          );
          assertEquals(receipt.included, expectedOrder);
          const snapshot = await model.snapshot();
          const ledger = snapshot.ledgers[0];
          assert(ledger.ledgerBatch);
          const batch = decodeLedgerBatch(unb64(ledger.ledgerBatch));
          assertEquals(
            batch.envelopes.map((tx) => b64(tx.toXDR())),
            input.map((tx) => tx.toXDR()),
          );
          assertEquals(batch.rows.length, 5);
          assertEquals(
            batch.selection.soroban.map((stage) =>
              stage.map((cluster) => cluster.length)
            ),
            [[1, 1, 1, 1]],
          );
          assertEquals(batch.envelopeAuth, "enforce");
          assertEquals(batch.contractAuth, "enforce");
          for (const [index, actual] of batch.rows.entries()) {
            const expected = metadata.value.txProcessing[index];
            const hash = hex(input[actual.inputIndex].hash());
            assertEquals(hash, expectedOrder[index]);
            assertEquals(actual.transactionIndex, index);
            assertEquals(
              actual.transactionResult.toXDR(),
              expected.result.result.toXDR(),
            );
            assertEquals(
              orderedMetadata(actual.transactionMeta),
              orderedMetadata(expected.txApplyProcessing),
            );
            assertEquals(
              actual.feeChanges.map((entry) => entry.toXDR()),
              expected.feeProcessing.map((entry) => entry.toXDR()),
            );
            assertEquals(
              actual.postFeeChanges.map((entry) => entry.toXDR()),
              expected.postTxApplyFeeProcessing.map((entry) => entry.toXDR()),
            );
            const reported = await model.server.getTransaction(hash);
            assert(reported.status === "SUCCESS");
            assertEquals(
              reported.resultXdr.toXDR(),
              expected.result.result.toXDR(),
            );
            assertEquals(
              orderedMetadata(reported.resultMetaXdr),
              orderedMetadata(expected.txApplyProcessing),
            );
          }
          await accounts(env, row.after);
          await model.snapshots.restore(
            await model.snapshots.import(
              await model.snapshots.export(snapshot),
            ),
          );
          assertEquals(await model.snapshot(), snapshot);
          const fork = await model.snapshots.fork();
          try {
            assertEquals(await fork.snapshot(), snapshot);
            await accounts(fork.env, row.after);
          } finally {
            await fork.dispose();
          }
          await model.restore(pending);
          assertEquals(
            await model.close({
              timestamp: closed.scpValue.closeTime,
              nativeMetadata: { feeEvents: true },
            }),
            receipt,
          );
          await accounts(env, row.after);
        } finally {
          await model.dispose();
        }
      });
    }
  });
}
