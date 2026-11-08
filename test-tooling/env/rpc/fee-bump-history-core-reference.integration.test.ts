/** Original Core fee bumps through RPC queue, wire receipts and retained history. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { FeeBumpTransaction, xdr } from "stellar-sdk";
import { Env } from "@/env/env.ts";
import { b64, hex, sha } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import { RpcModel } from "@/env/rpc/index.ts";
import { rpcOwnerAccess } from "@/env/world/port.ts";
import type { RpcSnapshot } from "@/env/rpc/types.ts";
import * as ERROR from "@/env/rpc/error.ts";

interface Witness {
  protocol: number;
  name: string;
  phase: "applied" | "rejected";
  envelopeXdr: string;
  resultXdr: string;
  resultMetaXdr: string | null;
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
const { describe, it } = recordColibriTests(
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

async function rejectedSnapshot(
  model: RpcModel,
  before: RpcSnapshot,
  bad: RpcSnapshot,
  reason?: string,
) {
  const failure = await assertRejects(
    () => model.snapshots.restore(bad),
    ERROR.INVALID_SNAPSHOT,
  );
  if (reason) assert(failure.message.includes(reason), failure.message);
  assertEquals(await model.snapshots.capture(), before);
}

for (const profile of profiles) {
  describe(`Actual Core fee-bump RPC history P${profile.protocol}`, () => {
    const rows = corpus.cases.filter((row) =>
      row.protocol === profile.protocol
    );
    assertEquals(rows.map((row) => row.name), corpus.caseNames);
    for (const row of rows) {
      it(`${row.name}: original queue identity, settlement and historical snapshots`, async () => {
        const env = await Env.create({
          profile,
          networkPassphrase: corpus.networkPassphrase,
          enforceTimeout: false,
        });
        try {
          const admission = xdr.LedgerHeader.fromXDR(
            row.admissionHeaderXdr,
            "base64",
          );
          await env.testing.ledger.set({
            sequence: admission.ledgerSeq,
            timestamp: admission.scpValue.closeTime,
          });
          await env.testing.network.configure({
            base_fee: BigInt(admission.baseFee),
            base_reserve: BigInt(admission.baseReserve),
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
              label: "Actual Core fee-bump RPC fixture, captured high limits",
              ledger: admission.ledgerSeq,
            },
          });
          for (const encoded of [row.sourceBefore, row.payerBefore]) {
            await env.accounts.import(
              xdr.LedgerEntry.fromXDR(encoded, "base64"),
              { onExists: "replace" },
            );
          }
          const model = new RpcModel(env, { autoClose: false });
          const before = await model.snapshots.capture();
          const envelope = xdr.TransactionEnvelope.fromXDR(
            row.envelopeXdr,
            "base64",
          );
          const tx = new FeeBumpTransaction(envelope, corpus.networkPassphrase);
          const core = xdr.TransactionResult.fromXDR(row.resultXdr, "base64");
          const sent = await model.server.sendTransaction(tx);
          assertEquals(sent.hash, hex(tx.hash()));
          if (row.phase === "rejected") {
            assertEquals(sent.status, "ERROR");
            assert(sent.status === "ERROR" && sent.errorResult);
            assertEquals(sent.errorResult.toXDR(), core.toXDR());
            await checkAccounts(env, row);
            assertEquals(await model.snapshots.capture(), before);
            return;
          }
          assertEquals(sent.status, "PENDING");
          assertEquals(
            (await model.server.sendTransaction(tx)).status,
            "DUPLICATE",
          );
          const pending = await model.snapshots.capture();
          assertEquals(pending.pending.length, 1);
          assertEquals(pending.pending[0].envelope, row.envelopeXdr);
          assertEquals(pending.pending[0].source, row.sourceAddress);
          assertEquals(pending.pending[0].bid, "200");
          await model.snapshots.restore(
            await model.snapshots.import(await model.snapshots.export(pending)),
          );
          const badPending = structuredClone(pending);
          assert(envelope.type === "envelopeTypeTxFeeBump");
          const unsigned = xdr.TransactionEnvelope.envelopeTypeTxFeeBump(
            new xdr.FeeBumpTransactionEnvelope({
              tx: envelope.value.tx,
              signatures: [],
            }),
          );
          badPending.pending[0].envelope = unsigned.toXDR("base64");
          await rejectedSnapshot(model, pending, badPending);
          assert(row.closedHeaderXdr && row.resultMetaXdr);
          const closedHeader = xdr.LedgerHeader.fromXDR(
            row.closedHeaderXdr,
            "base64",
          );
          assertEquals(closedHeader.ledgerSeq, admission.ledgerSeq + 1);
          await model.close({ timestamp: closedHeader.scpValue.closeTime });
          const found = await model.server.getTransaction(sent.hash);
          assert(found.status === "SUCCESS" || found.status === "FAILED");
          assertEquals(
            found.status,
            core.result.type === "txFeeBumpInnerSuccess" ? "SUCCESS" : "FAILED",
          );
          assertEquals(found.feeBump, true);
          assertEquals(found.envelopeXdr.toXDR("base64"), row.envelopeXdr);
          assertEquals(found.resultXdr.toXDR(), core.toXDR());
          const actualMeta = found.resultMetaXdr;
          const coreMeta = xdr.TransactionMeta.fromXDR(
            row.resultMetaXdr,
            "base64",
          );
          assert(actualMeta.type === "v4" && coreMeta.type === "v4");
          assertEquals(
            xdr.encodeArray(
              xdr.LedgerEntryChange,
              actualMeta.value.txChangesBefore,
            ),
            xdr.encodeArray(
              xdr.LedgerEntryChange,
              coreMeta.value.txChangesBefore,
            ),
          );
          assertEquals(
            actualMeta.value.txChangesAfter,
            coreMeta.value.txChangesAfter,
          );
          await checkAccounts(env, row);
          await checkStorage(env, row);
          const applied = await model.snapshots.capture();
          const retained = applied.ledgers[0].transactions[0];
          assertEquals(retained.feeBump, true);
          assertEquals(retained.envelopeXdr, row.envelopeXdr);
          assert(retained.accountCommit !== undefined);
          const journal = env[rpcOwnerAccess]().world.accountHistory!.read()!;
          assertEquals(
            journal.commits[0].envelopeSha256,
            hex(sha(envelope.toXDR())),
          );
          await model.snapshots.restore(
            await model.snapshots.import(await model.snapshots.export(applied)),
          );
          const fork = await model.snapshots.fork();
          try {
            assertEquals(await fork.snapshots.capture(), applied);
            await checkAccounts(fork.env, row);
            await checkStorage(fork.env, row);
          } finally {
            await fork.dispose();
          }
          const changedSignature = structuredClone(applied);
          changedSignature.ledgers[0].transactions[0].envelopeXdr = unsigned
            .toXDR("base64");
          await rejectedSnapshot(model, applied, changedSignature);
          const missingCommit = structuredClone(applied);
          delete missingCommit.ledgers[0].transactions[0].accountCommit;
          await rejectedSnapshot(model, applied, missingCommit);
          // Preserve local fee conservation and valid signer weights, but shift
          // every account phase away from the actual native journal predecessor.
          const forged = structuredClone(applied),
            forgedRow = forged.ledgers[0].transactions[0];
          const decoded = xdr.TransactionMeta.fromXDR(
            forgedRow.resultMetaXdr,
            "base64",
          );
          assert(decoded.type === "v4");
          const mutable = decoded.value.toXdrObject();
          for (
            const changes of [
              mutable.txChangesBefore,
              ...mutable.operations.map((op) => op.changes),
              mutable.txChangesAfter,
            ]
          ) {
            for (const change of changes) {
              const entry = change.type === 3
                ? change.state
                : change.type === 1
                ? change.updated
                : undefined;
              if (entry?.data.type === 0) entry.data.account.balance += 1n;
            }
          }
          forgedRow.resultMetaXdr = xdr.TransactionMeta.v4(
            xdr.TransactionMetaV4.fromXdrObject(mutable),
          ).toXDR("base64");
          await rejectedSnapshot(
            model,
            applied,
            forged,
            "authorization witness",
          );
          // A later direct authority edit cannot retroactively replace the
          // original wrapper's account contexts, and remains a journal commit.
          const current = await env.accounts.get(row.payerAddress);
          assert(current?.data.type === "account");
          const changed = current.toXdrObject();
          assert(changed.data.type === 0);
          changed.data.account.thresholds = new Uint8Array([0, 1, 1, 1]);
          await env.accounts.import(xdr.LedgerEntry.fromXdrObject(changed), {
            onExists: "replace",
          });
          const historical = await model.snapshots.capture();
          await model.snapshots.restore(
            await model.snapshots.import(
              await model.snapshots.export(historical),
            ),
          );
          assertEquals(await model.snapshots.capture(), historical);
          await model.snapshots.restore(pending);
          await model.close({ timestamp: closedHeader.scpValue.closeTime });
          assertEquals(await model.snapshots.capture(), applied);
          await checkAccounts(env, row);
          await checkStorage(env, row);
        } finally {
          await env.dispose();
        }
      });
    }
  });
}
