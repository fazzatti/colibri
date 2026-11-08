/** Actual Core full-inner body/signature mutation and separate renewed outer proofs. */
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
  accountsBefore: { address: string; entry: string }[];
  accountsAfter: { address: string; entry: string }[];
  definition: {
    code: string;
    body: boolean;
    inner: boolean;
    outer: boolean;
    flip: boolean;
  };
  originalEnvelope: string;
  baselineCoreSuccess: boolean;
  admissionHeader: string;
  closedHeader: string | null;
  envelope: string;
  result: string;
  metadata: string | null;
  included: boolean;
}
const corpus = JSON.parse(
  await Deno.readTextFile(
    new URL(
      import.meta.resolve(
        "colibri-internal/env-engine/fixtures/fee-bump-inner-mutation-core.json",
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
assertEquals(corpus.cases.length, 10);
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
  assertEquals(cases.length, 5);
  assertEquals(new Set(cases.map((row) => row.name)).size, 5);
  describe(`Actual Core signed-inner mutation P${protocol}`, () => {
    for (const row of cases) {
      it(`${row.name}: exact proof use, result, fees, account transition and snapshots`, async () => {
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
            assert(envelope.type === "envelopeTypeTxFeeBump");
            const expected = xdr.TransactionResult.fromXDR(
              row.result,
              "base64",
            );
            assertEquals(expected.result.type, row.definition.code);
            const before = await env.snapshots.capture();
            const original = xdr.TransactionEnvelope.fromXDR(
              row.originalEnvelope,
              "base64",
            );
            assert(original.type === "envelopeTypeTxFeeBump");
            assert(row.baselineCoreSuccess);
            assert((await classic.validate(original)).accepted);
            assertEquals(await env.snapshots.capture(), before);
            assert(row.originalEnvelope !== row.envelope);
            if (!row.definition.outer) {
              assertEquals(
                envelope.value.signatures.map((s) => s.toXDR()),
                original.value.signatures.map((s) => s.toXDR()),
              );
            }
            if (!row.definition.body) {
              assertEquals(
                envelope.value.tx.innerTx.value.tx.toXDR(),
                original.value.tx.innerTx.value.tx.toXDR(),
              );
            }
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
                assertEquals(actual.charged, expected.feeCharged);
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
                for (const account of row.accountsBefore) {
                  assertEquals(
                    (await env.accounts.get(account.address))?.toXDR("base64"),
                    account.entry,
                  );
                }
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
          });
        }
      });
    }
  });
}
