/** Actual Core stale-domain proofs and LOW/HIGH threshold edges, without envelope rewrites. */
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
  classic: boolean;
  definition: { name: string; code: string };
  accountsBefore: { address: string; entry: string }[];
  accountsAfter: { address: string; entry: string }[];
  configurationEntries: string[];
  admissionHeader: string;
  closedHeader: string | null;
  originalSigned: string;
  envelope: string;
  result: string;
  metadata: string | null;
  included: boolean;
}
const corpus = JSON.parse(
  await Deno.readTextFile(
    new URL(
      import.meta.resolve(
        "colibri-internal/env-engine/fixtures/signature-domain-edges-core.json",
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
assertEquals(corpus.cases.length, 44);
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
assert(root, "Qualified private engines required");
const { describe, it } = recordColibriTests(import.meta.url);
// Core exposes node-optional transaction events and Soroban fee extensions.
// Env's documented projection has no transaction fee events and does include
// fee-breakdown v1. Assert each presentation explicitly, then compare every
// remaining protocol metadata field and per-account transition byte.
function compareMetadata(
  actual: xdr.TransactionMeta,
  expected: xdr.TransactionMeta,
  row: Witness,
  maximumFee: bigint,
) {
  if (row.classic) {
    assertEquals(coreMetadata(actual), coreMetadata(expected));
    return;
  }
  assert(actual.type === "v4" && expected.type === "v4");
  assert(actual.value.sorobanMeta?.ext.type === "v1");
  assert(expected.value.sorobanMeta?.ext.type === "v0");
  const fees = actual.value.sorobanMeta.ext.value;
  const charged =
    xdr.TransactionResult.fromXDR(row.result, "base64").feeCharged;
  assertEquals(fees.totalNonRefundableResourceFeeCharged, charged - 100n);
  assertEquals(fees.totalRefundableResourceFeeCharged, 0n);
  assertEquals(fees.rentFeeCharged, 0n);
  assertEquals(actual.value.events, []);
  assertEquals(expected.value.events.length, 2);
  const [reserveEvent, refundEvent] = expected.value.events;
  assertEquals(
    reserveEvent.stage,
    xdr.TransactionEventStage.transactionEventStageBeforeAllTxs,
  );
  assertEquals(
    refundEvent.stage,
    xdr.TransactionEventStage.transactionEventStageAfterAllTxs,
  );
  for (const event of [reserveEvent, refundEvent]) {
    assert(event.event.body.type === "v0");
    assertEquals(
      event.event.body.value.topics[0].toXDR(),
      xdr.ScVal.scvSymbol("fee").toXDR(),
    );
    const account = xdr.LedgerEntry.fromXDR(
      row.accountsBefore[0].entry,
      "base64",
    );
    assert(account.data.type === "account");
    assertEquals(
      event.event.body.value.topics[1].toXDR(),
      xdr.ScVal.scvAddress(
        xdr.ScAddress.scAddressTypeAccount(account.data.value.accountId),
      ).toXDR(),
    );
  }
  const amount = (event: xdr.TransactionEvent) => {
    const value = event.event.body.value.data;
    assert(value.type === "scvI128");
    return (value.value.hi << 64n) + value.value.lo;
  };
  const source = xdr.LedgerEntry.fromXDR(row.accountsBefore[0].entry, "base64");
  assert(source.data.type === "account");
  const sourceId = source.data.value.accountId.toXDR("base64");
  const state = expected.value.txChangesBefore.find((change) =>
    change.type === "ledgerEntryState" &&
    change.value.data.type === "account" &&
    change.value.data.value.accountId.toXDR("base64") === sourceId
  );
  assert(
    state?.type === "ledgerEntryState" && state.value.data.type === "account",
  );
  // Read Core's actual post-reservation STATE. A maximum inclusion bid is not
  // the amount reserved in a non-congested ledger; no envelope is rewritten.
  const reserved = source.data.value.balance - state.value.data.value.balance;
  assert(reserved > charged && reserved <= maximumFee);
  assertEquals(amount(reserveEvent), reserved);
  assertEquals(amount(refundEvent), -(reserved - charged));
  const portable = coreMetadata(actual), core = coreMetadata(expected);
  assert(portable.sorobanMeta && core.sorobanMeta);
  assertEquals({
    ...portable,
    events: [],
    sorobanMeta: { ...portable.sorobanMeta, ext: { v: 0 } },
  }, { ...core, events: [] });
}

const selectedNames = Deno.env.get("COLIBRI_SIGNATURE_DOMAIN_CASES")?.split(
  ",",
);
if (selectedNames) {
  assert(
    selectedNames.length > 0 &&
      new Set(selectedNames).size === selectedNames.length,
  );
  for (const name of selectedNames) {
    assert(corpus.cases.some((row) => row.name === name));
  }
}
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
  assertEquals(cases.length, 22);
  assertEquals(new Set(cases.map((row) => row.name)).size, 22);
  describe(`Actual Core signature/domain/threshold edges P${protocol}`, () => {
    for (
      const row of cases.filter((row) =>
        !selectedNames || selectedNames.includes(row.name)
      )
    ) {
      it(`${row.name}: original proofs, exact phase/result, both accounts and snapshots`, async () => {
        for (const mode of ["direct", "rpc"] as const) {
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
            const entries = row.configurationEntries.map((wire) =>
              xdr.LedgerEntry.fromXDR(wire, "base64")
            );
            assertEquals(entries.length, 13);
            await env.testing.network.loadConfiguration({
              configSettingEntries: entries.map((entry) => {
                assert(entry.data.type === "configSetting");
                return entry.data.value;
              }),
              ledgerEntries: entries,
              provenance: {
                label: "Pinned Core signature/domain/threshold witness",
                ledger: header.ledgerSeq,
              },
            });
            assertEquals(row.accountsBefore.length, 2);
            assertEquals(row.accountsAfter.length, 2);
            for (const account of row.accountsBefore) {
              await env.accounts.import(
                xdr.LedgerEntry.fromXDR(account.entry, "base64"),
              );
            }
            const envelope = xdr.TransactionEnvelope.fromXDR(
              row.envelope,
              "base64",
            );
            assert(envelope.type === "envelopeTypeTx");
            if (row.name.startsWith("mutated-")) {
              const original = xdr.TransactionEnvelope.fromXDR(
                row.originalSigned,
                "base64",
              );
              assert(original.type === "envelopeTypeTx");
              assert(row.originalSigned !== row.envelope);
              assertEquals(
                envelope.value.signatures.map((p) => p.toXDR()),
                original.value.signatures.map((p) => p.toXDR()),
              );
            }
            const expected = xdr.TransactionResult.fromXDR(
              row.result,
              "base64",
            );
            assertEquals(expected.result.type, row.definition.code);
            // Soroban's direct rejection receipt is actual debit0; Core/RPC's
            // error wire retains the separately asserted ingress fee quote.
            const debitResult = row.classic || row.included
              ? expected
              : new xdr.TransactionResult({
                feeCharged: 0n,
                result: expected.result,
                ext: expected.ext,
              });
            const classic = env[rpcOwnerAccess]().world.creationTransactions;
            assert(classic);
            const before = await env.snapshots.capture();
            if (row.classic) {
              const admission = await classic.validate(envelope);
              assertEquals(admission.accepted, row.included);
              if (!admission.accepted) {
                assertEquals(
                  admission.transactionResult.toXDR(),
                  expected.toXDR(),
                );
              }
            } else {
              const admission = await env.transactions.validate(
                envelope,
                "admission",
              );
              assertEquals(admission.accepted, row.included);
              if (!admission.accepted) {
                assertEquals(admission.admissionFeeQuote, expected.feeCharged);
                assertEquals(
                  admission.transactionResult.toXDR(),
                  debitResult.toXDR(),
                );
              }
            }
            assertEquals(await env.snapshots.capture(), before);
            if (mode === "direct") {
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
              if (row.classic) {
                const actual = await classic.apply(envelope);
                assertEquals(
                  actual.phase,
                  row.included ? "applied" : "rejected",
                );
                assertEquals(
                  actual.transactionResult.toXDR(),
                  expected.toXDR(),
                );
                assertEquals(
                  actual.charged,
                  row.included ? expected.feeCharged : 0n,
                );
                if (row.included) {
                  assert(actual.transactionMeta && row.metadata);
                  assertEquals(
                    coreMetadata(actual.transactionMeta),
                    coreMetadata(
                      xdr.TransactionMeta.fromXDR(row.metadata, "base64"),
                    ),
                  );
                }
              } else {
                const actual = await env.transactions.apply(envelope);
                assertEquals(
                  actual.phase,
                  row.included ? "applied" : "rejected",
                );
                assertEquals(
                  actual.transactionResult.toXDR(),
                  debitResult.toXDR(),
                );
                if (actual.phase === "applied") {
                  assert(actual.success);
                  assertEquals(actual.fees.charged, expected.feeCharged);
                  assertEquals(actual.events, []);
                  assertEquals(actual.effects, []);
                }
              }
              if (!row.included) {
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
                assert(sent.status === "ERROR" && sent.errorResult);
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
                compareMetadata(
                  actual.resultMetaXdr,
                  xdr.TransactionMeta.fromXDR(row.metadata, "base64"),
                  row,
                  BigInt(envelope.value.tx.fee),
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
