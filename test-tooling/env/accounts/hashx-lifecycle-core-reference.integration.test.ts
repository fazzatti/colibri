/** Same Hash-X preimage across actual Core success/failure and later sequence. */
import { assert, assertEquals, assertNotEquals } from "@std/assert";
import { TransactionBuilder, xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { coreMetadata } from "colibri-internal/tests/env/core-comparison.ts";
import { Env } from "@/env/env.ts";
import { RpcModel } from "@/env/rpc/index.ts";
import { b64 } from "@/env/engine/codec.ts";
import { rpcOwnerAccess } from "@/env/world/port.ts";
import {
  createEngineProfile,
  type EngineManifest,
} from "@/env/engine/profiles.ts";

interface Step {
  index: number;
  address: string;
  admissionHeader: string;
  closedHeader: string;
  before: string;
  after: string;
  envelope: string;
  result: string;
  metadata: string;
  status: "SUCCESS" | "FAILED";
  replay: { status: string; error?: string };
}
const corpus = JSON.parse(
  await Deno.readTextFile(
    new URL(import.meta.resolve(
      "colibri-internal/env-engine/fixtures/hashx-lifecycle-core.json",
    )),
  ),
) as {
  schema: number;
  network: string;
  coreRevision: string;
  coreSha256: string;
  cases: {
    protocol: number;
    name: string;
    steps: Step[];
    idleCloses: string[];
    expiredReplays: { index: number; status: string; error: string }[];
  }[];
};
assertEquals(corpus.schema, 1);
assertEquals(corpus.coreRevision, "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7");
assertEquals(
  corpus.coreSha256,
  "1555378719cc9688a781fd40a749b027a6d3a0316a7bbd2cbe9aa74a80c91ab0",
);
assertEquals(corpus.cases.length, 4);
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
assert(root, "Qualified private engines required");
const { describe, it } = recordColibriTests(import.meta.url);

for (const [protocol, version] of [[28, "28-0-2"], [29, "29-0-1"]] as const) {
  const stem = `${root}/artifacts-p${protocol}/host-${version}`;
  const manifest = JSON.parse(
    await Deno.readTextFile(stem + ".json"),
  ) as EngineManifest;
  assertEquals(manifest.protocol, protocol);
  const compressed = await Deno.readFile(stem + ".wasm.gz");
  const profile = createEngineProfile(
    manifest,
    () => Promise.resolve(b64(compressed)),
  );
  const cases = corpus.cases.filter((row) => row.protocol === protocol);
  assertEquals(cases.map((row) => row.name), ["success", "included-failure"]);
  describe(`Core Hash-X persistence and reuse P${protocol}`, () => {
    for (const row of cases) {
      it(`${row.name}: native component and public RPC preserve the signer and reuse the identical preimage`, async () => {
        assertEquals(row.steps.length, 2);
        const first = xdr.TransactionEnvelope.fromXDR(
          row.steps[0].envelope,
          "base64",
        );
        const next = xdr.TransactionEnvelope.fromXDR(
          row.steps[1].envelope,
          "base64",
        );
        assert(
          first.type === "envelopeTypeTx" && next.type === "envelopeTypeTx",
        );
        assertEquals(first.value.signatures.length, 1);
        assertEquals(
          first.value.signatures[0].toXDR(),
          next.value.signatures[0].toXDR(),
        );
        assertNotEquals(first.value.tx.toXDR(), next.value.tx.toXDR());
        assertEquals(next.value.tx.seqNum, first.value.tx.seqNum + 1n);
        assertEquals(row.steps[1].before, row.steps[0].after);
        for (const mode of ["direct", "rpc"] as const) {
          await Env.use({
            profile,
            networkPassphrase: corpus.network,
            enforceTimeout: false,
          }, async (env) => {
            const initial = xdr.LedgerEntry.fromXDR(
              row.steps[0].before,
              "base64",
            );
            await env.accounts.import(initial);
            const classic = env[rpcOwnerAccess]().world.creationTransactions;
            assert(
              classic,
              "Qualified native Classic transaction component required",
            );
            await env.testing.network.configure({
              base_fee: 100n,
              base_reserve: 5_000_000n,
            });
            const initialHeader = xdr.LedgerHeader.fromXDR(
              row.steps[0].admissionHeader,
              "base64",
            );
            await env.testing.ledger.set({
              sequence: initialHeader.ledgerSeq,
              timestamp: initialHeader.scpValue.closeTime,
            });
            const model = mode === "rpc"
              ? new RpcModel(env, { autoClose: false })
              : undefined;
            for (const step of row.steps) {
              const admission = xdr.LedgerHeader.fromXDR(
                step.admissionHeader,
                "base64",
              );
              const closed = xdr.LedgerHeader.fromXDR(
                step.closedHeader,
                "base64",
              );
              if (!model) {
                await env.testing.ledger.set({
                  sequence: admission.ledgerSeq,
                  timestamp: admission.scpValue.closeTime,
                });
              }
              assertEquals(
                (await env.accounts.get(step.address))?.toXDR("base64"),
                step.before,
              );
              const envelope = xdr.TransactionEnvelope.fromXDR(
                step.envelope,
                "base64",
              );
              const pure = await env.snapshots.capture();
              assertEquals(
                (await classic.validate(envelope)).accepted,
                true,
              );
              assertEquals(await env.snapshots.capture(), pure);
              const result = xdr.TransactionResult.fromXDR(
                step.result,
                "base64",
              );
              if (model) {
                const tx = TransactionBuilder.fromXDR(
                  step.envelope,
                  corpus.network,
                );
                const sent = await model.server.sendTransaction(tx);
                assertEquals(sent.status, "PENDING");
                assertEquals(tx.toEnvelope().toXDR("base64"), step.envelope);
                assertEquals(
                  (await env.accounts.get(step.address))?.toXDR("base64"),
                  step.before,
                );
                const pending = await model.snapshots.capture();
                await model.snapshots.restore(pending);
                await model.close({ timestamp: closed.scpValue.closeTime });
                const actual = await model.server.getTransaction(sent.hash);
                assert(actual.status !== "NOT_FOUND");
                assertEquals(actual.status, step.status);
                assertEquals(actual.resultXdr.toXDR(), result.toXDR());
                assertEquals(
                  coreMetadata(actual.resultMetaXdr),
                  coreMetadata(
                    xdr.TransactionMeta.fromXDR(step.metadata, "base64"),
                  ),
                );
                const final = await model.snapshots.capture();
                await model.snapshots.restore(
                  await model.snapshots.import(
                    await model.snapshots.export(final),
                  ),
                );
                assertEquals(await model.snapshots.capture(), final);
                const fork = await model.snapshots.fork();
                try {
                  assertEquals(await fork.snapshots.capture(), final);
                } finally {
                  await fork.dispose();
                }
              } else {
                await env.testing.ledger.set({
                  sequence: closed.ledgerSeq,
                  timestamp: closed.scpValue.closeTime,
                });
                const actual = await classic.apply(envelope);
                assertEquals(actual.phase, "applied");
                assert(actual.phase === "applied");
                assertEquals(actual.success, step.status === "SUCCESS");
                assertEquals(actual.transactionResult.toXDR(), result.toXDR());
              }
              assertEquals(
                (await env.accounts.get(step.address))?.toXDR("base64"),
                step.after,
              );
              // A used sequence rejects; the persistent Hash-X key itself remains.
              assertNotEquals(step.replay.status, "PENDING");
              const saved = await env.snapshots.capture();
              const replay = await classic.apply(envelope);
              assertEquals(replay.phase, "rejected");
              assertEquals(replay.transactionResult.result.type, "txBadSeq");
              assertEquals(replay.charged, 0n);
              assertEquals(await env.snapshots.capture(), saved);
              const entry = await env.accounts.get(step.address);
              assert(
                entry?.data.type === "account" &&
                  initial.data.type === "account",
              );
              assertEquals(
                entry.data.value.signers,
                initial.data.value.signers,
              );
              assertEquals(
                entry.data.value.numSubEntries,
                initial.data.value.numSubEntries,
              );
              if (model) {
                const retained = await model.snapshots.capture();
                await model.snapshots.restore(retained);
                assertEquals(await model.snapshots.capture(), retained);
              } else {
                await env.snapshots.restore(saved);
                assertEquals(await env.snapshots.capture(), saved);
              }
            }
            assertEquals(row.idleCloses.length, 11);
            for (const encoded of row.idleCloses) {
              const header = xdr.LedgerHeader.fromXDR(encoded, "base64");
              if (model) {
                const closed = await model.close({
                  timestamp: header.scpValue.closeTime,
                });
                assertEquals(closed.ledger, header.ledgerSeq);
              } else {
                await env.testing.ledger.set({
                  sequence: header.ledgerSeq,
                  timestamp: header.scpValue.closeTime,
                });
              }
            }
            assertEquals(row.expiredReplays.length, 2);
            for (const observed of row.expiredReplays) {
              assertEquals(observed.status, "ERROR");
              const step = row.steps[observed.index];
              const envelope = xdr.TransactionEnvelope.fromXDR(
                step.envelope,
                "base64",
              );
              const expected = xdr.TransactionResult.fromXDR(
                observed.error,
                "base64",
              );
              assertEquals(expected.result.type, "txBadSeq");
              const before = await env.snapshots.capture();
              const admission = await classic.validate(envelope);
              assertEquals(admission.accepted, false);
              assertEquals(
                admission.transactionResult.toXDR(),
                expected.toXDR(),
              );
              assertEquals(await env.snapshots.capture(), before);
              const rejected = await classic.apply(envelope);
              assertEquals(rejected.phase, "rejected");
              assertEquals(rejected.charged, 0n);
              assertEquals(await env.snapshots.capture(), before);
            }
          });
        }
      });
    }
  });
}
