/** Actual Core verification-work edges through native Classic and public RPC paths. */
import { assert, assertEquals } from "@std/assert";
import { TransactionBuilder, xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { coreMetadata } from "colibri-internal/tests/env/core-comparison.ts";
import { Env } from "@/env/env.ts";
import { RpcModel } from "@/env/rpc/index.ts";
import { rpcOwnerAccess } from "@/env/world/port.ts";
import { b64 } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  type EngineManifest,
} from "@/env/engine/profiles.ts";

interface Witness {
  protocol: number;
  name: string;
  address: string;
  definition: {
    rank: number;
    clean: boolean;
    requiredLookups: number;
    code: string;
  };
  admissionHeader: string;
  closedHeader: string | null;
  before: string;
  accountsBefore: { address: string; entry: string }[];
  accountsAfter: { address: string; entry: string }[];
  after: string;
  envelope: string;
  result: string;
  metadata: string | null;
  included: boolean;
}
const corpus = JSON.parse(
  await Deno.readTextFile(
    new URL(
      import.meta.resolve(
        "colibri-internal/env-engine/fixtures/signature-work-core.json",
      ),
    ),
  ),
) as {
  schema: number;
  network: string;
  coreRevision: string;
  coreSha256: string;
  cases: Witness[];
};
assertEquals(corpus.schema, 1);
assertEquals(corpus.coreRevision, "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7");
assertEquals(
  corpus.coreSha256,
  "1555378719cc9688a781fd40a749b027a6d3a0316a7bbd2cbe9aa74a80c91ab0",
);
assertEquals(corpus.cases.length, 8);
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
  assertEquals(cases.length, 4);
  assertEquals(new Set(cases.map((row) => row.name)).size, 4);
  assertEquals(cases.map((row) => row.definition.requiredLookups), [
    999,
    1000,
    1001,
    47,
  ]);
  // Counts describe the pinned source traversal, not an instrumented Core
  // counter. Cache hits count; the valid proof is last after colliding hints.
  describe(`Actual Core verification work P${protocol}`, () => {
    for (const row of cases) {
      it(`${row.name}: exact work-limit result, fees, both accounts and snapshots`, async () => {
        for (const mode of ["native", "rpc"] as const) {
          await Env.use({
            profile,
            networkPassphrase: corpus.network,
            enforceTimeout: false,
          }, async (env) => {
            assertEquals(env.auth, {
              envelope: "enforce",
              contract: "enforce",
            });
            const header = xdr.LedgerHeader.fromXDR(
              row.admissionHeader,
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
            assertEquals(row.accountsBefore.length, 2);
            assertEquals(row.accountsAfter.length, 2);
            for (const account of row.accountsBefore) {
              await env.accounts.import(
                xdr.LedgerEntry.fromXDR(account.entry, "base64"),
              );
            }
            const classic = env[rpcOwnerAccess]().world.creationTransactions;
            assert(classic);
            const envelope = xdr.TransactionEnvelope.fromXDR(
              row.envelope,
              "base64",
            );
            assert(envelope.type === "envelopeTypeTx");
            const expected = xdr.TransactionResult.fromXDR(
              row.result,
              "base64",
            );
            assertEquals(expected.result.type, row.definition.code);
            const before = await env.snapshots.capture();
            const admission = await classic.validate(envelope);
            assertEquals(admission.envelopeAuth, "enforce");
            assertEquals(admission.accepted, row.included);
            assertEquals(await env.snapshots.capture(), before);
            if (!row.included) {
              assertEquals(
                admission.transactionResult.toXDR(),
                expected.toXDR(),
              );
            }
            if (mode === "native") {
              if (row.closedHeader) {
                const closed = xdr.LedgerHeader.fromXDR(
                  row.closedHeader,
                  "base64",
                );
                await env.testing.ledger.set({
                  sequence: closed.ledgerSeq,
                  timestamp: closed.scpValue.closeTime,
                });
              }
              const saved = await env.snapshots.capture();
              const actual = await classic.apply(envelope);
              assertEquals(actual.envelopeAuth, "enforce");
              assertEquals(actual.phase, row.included ? "applied" : "rejected");
              assertEquals(
                actual.transactionResult.result.type,
                expected.result.type,
              );
              if (row.included) {
                assertEquals(
                  actual.transactionResult.toXDR(),
                  expected.toXDR(),
                );
                assert(actual.transactionMeta && row.metadata);
                assertEquals(
                  coreMetadata(actual.transactionMeta),
                  coreMetadata(
                    xdr.TransactionMeta.fromXDR(row.metadata, "base64"),
                  ),
                );
                assertEquals(actual.charged, 200n);
              } else {
                assertEquals(
                  actual.transactionResult.toXDR(),
                  expected.toXDR(),
                );
                assertEquals(actual.charged, 0n);
                assertEquals(await env.snapshots.capture(), saved);
              }
            } else {
              const model = new RpcModel(env, { autoClose: false });
              const beforeRpc = await model.snapshots.capture();
              const original = TransactionBuilder.fromXDR(
                row.envelope,
                corpus.network,
              );
              const sent = await model.server.sendTransaction(original);
              assertEquals(original.toEnvelope().toXDR("base64"), row.envelope);
              if (!row.included) {
                assert(sent.status === "ERROR");
                assert(sent.errorResult);
                assertEquals(sent.errorResult.toXDR(), expected.toXDR());
                assertEquals(await model.snapshots.capture(), beforeRpc);
              } else {
                assertEquals(sent.status, "PENDING");
                assertEquals(
                  (await env.accounts.get(row.address))?.toXDR("base64"),
                  row.before,
                );
                const pending = await model.snapshots.capture();
                await model.snapshots.restore(pending);
                assert(row.closedHeader && row.metadata);
                const closed = xdr.LedgerHeader.fromXDR(
                  row.closedHeader,
                  "base64",
                );
                await model.close({ timestamp: closed.scpValue.closeTime });
                const actual = await model.server.getTransaction(sent.hash);
                assert(actual.status === "SUCCESS");
                assertEquals(actual.resultXdr.toXDR(), expected.toXDR());
                assertEquals(
                  coreMetadata(actual.resultMetaXdr),
                  coreMetadata(
                    xdr.TransactionMeta.fromXDR(row.metadata, "base64"),
                  ),
                );
                const final = await model.snapshots.capture();
                assertEquals(
                  final.ledgers[0].transactions[0].envelopeXdr,
                  row.envelope,
                );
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
              }
            }
            for (const account of row.accountsAfter) {
              assertEquals(
                (await env.accounts.get(account.address))?.toXDR("base64"),
                account.entry,
              );
            }
            const sourceBefore = xdr.LedgerEntry.fromXDR(
              row.accountsBefore[0].entry,
              "base64",
            );
            const sourceAfter = xdr.LedgerEntry.fromXDR(
              row.accountsAfter[0].entry,
              "base64",
            );
            const actorBefore = xdr.LedgerEntry.fromXDR(
              row.accountsBefore[1].entry,
              "base64",
            );
            const actorAfter = xdr.LedgerEntry.fromXDR(
              row.accountsAfter[1].entry,
              "base64",
            );
            assert(
              sourceBefore.data.type === "account" &&
                sourceAfter.data.type === "account",
            );
            assert(
              actorBefore.data.type === "account" &&
                actorAfter.data.type === "account",
            );
            assertEquals(
              sourceAfter.data.value.seqNum,
              sourceBefore.data.value.seqNum + (row.included ? 1n : 0n),
            );
            assertEquals(
              sourceBefore.data.value.balance - sourceAfter.data.value.balance,
              row.included ? 200n : 0n,
            );
            assertEquals(
              actorAfter.data.value.seqNum,
              actorBefore.data.value.seqNum,
            );
            assertEquals(
              actorAfter.data.value.balance,
              actorBefore.data.value.balance,
            );
          });
        }
      });
    }
  });
}
