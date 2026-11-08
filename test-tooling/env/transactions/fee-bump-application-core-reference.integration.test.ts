/** Original actual-Core wrapper applications through the public portable facade. */
import { assert, assertEquals, assertThrows } from "@std/assert";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Transaction, xdr } from "stellar-sdk";
import { Env } from "@/env/env.ts";
import { b64, hex, sha } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import { decodeTransactionApply } from "@/env/transactions/receipt.ts";
import * as ERROR from "@/env/error.ts";

interface Witness {
  protocol: number;
  name: string;
  phase: "applied" | "rejected";
  envelopeXdr: string;
  resultXdr: string;
  closedHeaderXdr: string | null;
  admissionHeaderXdr: string;
  configurationLedgerEntries: string[];
  sourceAddress: string;
  payerAddress: string;
  sourceBefore: string;
  payerBefore: string;
  sourceAfter: string;
  payerAfter: string;
  storageKeys: string[];
  storageBefore: (string | null)[];
  storageAfter: (string | null)[];
}
const fixture = await Deno.readFile(
  new URL(import.meta.resolve(
    "colibri-internal/env-engine/fixtures/soroban-fee-bump-application-core-reference.json",
  )),
);
assertEquals(
  hex(sha(fixture)),
  "ef1df958b1f943ccde2adc363b9daec721120ac6e4bc4b88f304f8aabf2caf43",
);
const corpus = JSON.parse(new TextDecoder().decode(fixture)) as {
  coreSha256: string;
  testingHighLimits: boolean;
  networkPassphrase: string;
  caseNames: string[];
  cases: Witness[];
};
assertEquals(
  corpus.coreSha256,
  "1555378719cc9688a781fd40a749b027a6d3a0316a7bbd2cbe9aa74a80c91ab0",
);
assertEquals(corpus.testingHighLimits, true);
assertEquals(corpus.cases.length, 16);
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const profiles = root
  ? await Promise.all(
    ([[28, "28.0.2"], [29, "29.0.1"]] as const).map(
      async ([protocol, version]) => {
        const stem = `${root}/artifacts-p${protocol}/host-${
          version.replaceAll(".", "-")
        }`;
        const manifest = JSON.parse(
          await Deno.readTextFile(`${stem}.json`),
        ) as EngineManifest;
        const compressed = await Deno.readFile(`${stem}.wasm.gz`);
        assertEquals(manifest.protocol, protocol);
        return createEngineProfile(manifest, () =>
          Promise.resolve(b64(compressed)));
      },
    ),
  )
  : [host28Engine, currentEngine];
const { describe, it, beforeAll, afterAll } = recordColibriTests(
  import.meta.url,
);

async function checkAccounts(env: Env, row: Witness) {
  for (
    const [address, expected] of [[row.sourceAddress, row.sourceAfter], [
      row.payerAddress,
      row.payerAfter,
    ]]
  ) {
    assertEquals((await env.accounts.get(address))?.toXDR("base64"), expected);
  }
}

async function checkStorage(env: Env, row: Witness) {
  assert(row.storageBefore.every((value) => value === null));
  for (let i = 0; i < row.storageKeys.length; i++) {
    const key = xdr.LedgerKey.fromXDR(row.storageKeys[i], "base64");
    if (key.type === "ttl") continue;
    const [view] = await env.storage.inspect([key]);
    const expected = row.storageAfter[i];
    if (expected === null) assertEquals(view.state, "missing");
    else {
      assert(view.state === "live");
      assertEquals(view.entry.toXDR("base64"), expected);
      const ttlIndex = row.storageKeys.findIndex((encoded) => {
        const candidate = xdr.LedgerKey.fromXDR(encoded, "base64");
        return candidate.type === "ttl" &&
          hex(candidate.value.keyHash.toBytes()) === hex(sha(key.toXDR()));
      });
      assert(ttlIndex >= 0);
      const encoded = row.storageAfter[ttlIndex];
      assert(encoded !== null);
      const ttl = xdr.LedgerEntry.fromXDR(encoded, "base64");
      assert(ttl.data.type === "ttl");
      assertEquals(view.liveUntilLedger, ttl.data.value.liveUntilLedgerSeq);
    }
  }
}

for (const profile of profiles) {
  for (const contractPolicy of ["enforce", "bypass"] as const) {
    const label = contractPolicy === "enforce"
      ? `Actual Core fee-bump public application P${profile.protocol}`
      : `Fee-bump contract-bypass isolation P${profile.protocol} (policy control, not Core parity)`;
    describe(label, () => {
      let env: Env;
      beforeAll(async () => {
        env = await Env.create({
          profile,
          networkPassphrase: corpus.networkPassphrase,
          enforceTimeout: false,
          auth: { contract: contractPolicy },
        });
      });
      afterAll(async () => {
        await env?.dispose();
      });
      const rows = corpus.cases.filter((row) =>
        row.protocol === profile.protocol
      );
      assertEquals(rows.map((row) => row.name), corpus.caseNames);
      for (const row of rows) {
        it(`${row.name}: exact settlement, rollback, restore and fork`, async () => {
          await env.reset();
          assertEquals(env.auth, {
            envelope: "enforce",
            contract: contractPolicy,
          });
          const header = xdr.LedgerHeader.fromXDR(
            row.closedHeaderXdr ?? row.admissionHeaderXdr,
            "base64",
          );
          await env.testing.ledger.set({
            sequence: header.ledgerSeq,
            timestamp: header.scpValue.closeTime,
          });
          await env.testing.network.configure({
            base_fee: BigInt(header.baseFee),
            base_reserve: BigInt(header.baseReserve),
          });
          const entries = row.configurationLedgerEntries.map((v) =>
            xdr.LedgerEntry.fromXDR(v, "base64")
          );
          await env.testing.network.loadConfiguration({
            configSettingEntries: entries.map((entry) => {
              assert(entry.data.type === "configSetting");
              return entry.data.value;
            }),
            ledgerEntries: entries,
            provenance: {
              label:
                "Actual Core wrapper application; explicit test high limits",
              ledger: header.ledgerSeq,
            },
          });
          for (const value of [row.sourceBefore, row.payerBefore]) {
            await env.accounts.import(
              xdr.LedgerEntry.fromXDR(value, "base64"),
              {
                onExists: "replace",
              },
            );
          }
          const envelope = xdr.TransactionEnvelope.fromXDR(
            row.envelopeXdr,
            "base64",
          );
          assert(envelope.type === "envelopeTypeTxFeeBump");
          const before = await env.snapshots.capture();
          const receipt = await env.transactions.apply(envelope);
          const expected = xdr.TransactionResult.fromXDR(
            row.resultXdr,
            "base64",
          );
          const coreResult = row.phase === "rejected"
            ? new xdr.TransactionResult({
              feeCharged: 0n,
              result: expected.result,
              ext: expected.ext,
            })
            : expected;
          assertEquals(receipt.phase, row.phase);
          assertEquals(receipt.transactionResult.toXDR(), coreResult.toXDR());
          assertEquals(envelope.toXDR("base64"), row.envelopeXdr);
          await checkAccounts(env, row);
          await checkStorage(env, row);
          const after = await env.snapshots.capture();
          if (receipt.phase === "rejected") {
            assertEquals(after.bytes, before.bytes);
          } else {
            assertEquals(receipt.fees.charged, expected.feeCharged);
            assertEquals(receipt.fees.inclusionCharged, 200n);
            if (!receipt.success) {
              assertEquals(receipt.effects, []);
              assertEquals(receipt.events, []);
              assertEquals(receipt.changes, []);
            }
            // The original signed wrapper/hash belongs to this native response.
            const identity = { envelope, network: corpus.networkPassphrase };
            const context = {
              engineId: profile.id,
              protocol: profile.protocol,
              sequence: header.ledgerSeq,
            };
            assertThrows(
              () => decodeTransactionApply(receipt.packet, context),
              ERROR.BridgeFailure,
            );
            const inner = new Transaction(
              xdr.TransactionEnvelope.envelopeTypeTx(
                envelope.value.tx.innerTx.value,
              ),
              corpus.networkPassphrase,
            );
            assertEquals(
              inner.hash(),
              expected.result.type === "txFeeBumpInnerSuccess" ||
                expected.result.type === "txFeeBumpInnerFailed"
                ? expected.result.value.transactionHash.toBytes()
                : new Uint8Array(),
            );
            assertEquals(
              decodeTransactionApply(receipt.packet, context, identity)
                .transactionResult.toXDR(),
              expected.toXDR(),
            );
          }
          const fork = await env.snapshots.fork(
            await env.snapshots.import(await env.snapshots.export(after)),
          );
          try {
            await checkAccounts(fork, row);
            await checkStorage(fork, row);
            const repeated = await fork.transactions.apply(envelope);
            assertEquals(repeated.phase, "rejected");
            assertEquals((await fork.snapshots.capture()).bytes, after.bytes);
          } finally {
            await fork.dispose();
          }
          await env.snapshots.restore(before);
          const replay = await env.transactions.apply(envelope);
          assertEquals(
            replay.transactionResult.toXDR(),
            receipt.transactionResult.toXDR(),
          );
          assertEquals((await env.snapshots.capture()).bytes, after.bytes);
        });
      }
    });
  }
}
