/** Core before/after authority witnesses; Env validates, changes authority, and rechecks in one world. */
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
interface Outcome {
  result: string;
  metadata: string;
  closedHeader: string;
  accountsAfter: { address: string; entry: string }[];
}
interface Witness {
  protocol: number;
  name: string;
  owner: string;
  admin: string;
  configurationEntries: string[];
  beforeHeader: string;
  accountsBefore: { address: string; entry: string }[];
  targetEnvelope: string;
  baseline: Outcome;
  mutation: Outcome & { envelope: string };
  rejectedResult: string;
  sourceSequenceUnchangedByMutation: boolean;
  replayScope: string;
}
const corpus = JSON.parse(
  await Deno.readTextFile(
    new URL(
      import.meta.resolve(
        "colibri-internal/env-engine/fixtures/live-authority-core.json",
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
function compareMetadata(
  actual: xdr.TransactionMeta,
  expected: xdr.TransactionMeta,
  row: Witness,
  maximumFee: bigint,
) {
  assert(actual.type === "v4" && expected.type === "v4");
  assert(actual.value.sorobanMeta?.ext.type === "v1");
  assert(expected.value.sorobanMeta?.ext.type === "v0");
  const fees = actual.value.sorobanMeta.ext.value;
  const charged =
    xdr.TransactionResult.fromXDR(row.baseline.result, "base64").feeCharged;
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

async function setHeader(env: Env, wire: string) {
  const h = xdr.LedgerHeader.fromXDR(wire, "base64");
  await env.testing.ledger.set({
    sequence: h.ledgerSeq,
    timestamp: h.scpValue.closeTime,
  });
}
async function accounts(
  env: Env,
  expected: { address: string; entry: string }[],
) {
  for (const row of expected) {
    assertEquals(
      (await env.accounts.get(row.address))?.toXDR("base64"),
      row.entry,
    );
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
  assertEquals(cases.length, 4);
  assertEquals(new Set(cases.map((row) => row.name)).size, 4);
  describe(`Live authority Core references P${protocol}`, () => {
    for (const row of cases) {
      it(
        row.name + ": original signature, live state, fee purity and snapshots",
        async () => {
          assert(row.sourceSequenceUnchangedByMutation);
          for (const mutation of [false, true]) {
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
                await setHeader(env, row.beforeHeader);
                const header = xdr.LedgerHeader.fromXDR(
                  row.beforeHeader,
                  "base64",
                );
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
                    label: "Pinned Core live authority",
                    ledger: header.ledgerSeq,
                  },
                });
                for (const account of row.accountsBefore) {
                  await env.accounts.import(
                    xdr.LedgerEntry.fromXDR(account.entry, "base64"),
                  );
                }
                const original = xdr.TransactionEnvelope.fromXDR(
                  row.targetEnvelope,
                  "base64",
                );
                assert(original.type === "envelopeTypeTx");
                const before = await env.snapshots.capture();
                assert(
                  (await env.transactions.validate(original, "admission"))
                    .accepted,
                );
                assertEquals(await env.snapshots.capture(), before);
                if (mutation) {
                  // Actual native SetOptions, independent payer/sequence and owner's HIGH proof.
                  // Public transactions is Soroban-only; this explicit fixture boundary uses
                  // the same native Classic component as the normal RPC dispatcher.
                  const classic =
                    env[rpcOwnerAccess]().world.creationTransactions;
                  assert(classic);
                  const change = xdr.TransactionEnvelope.fromXDR(
                    row.mutation.envelope,
                    "base64",
                  );
                  const pure = await env.snapshots.capture();
                  assert((await classic.validate(change)).accepted);
                  assertEquals(await env.snapshots.capture(), pure);
                  await setHeader(env, row.mutation.closedHeader);
                  const changed = await classic.apply(change);
                  assertEquals(changed.phase, "applied");
                  assertEquals(
                    changed.transactionResult.toXDR(),
                    xdr.TransactionResult.fromXDR(row.mutation.result, "base64")
                      .toXDR(),
                  );
                  assertEquals(changed.charged, 100n);
                  assert(changed.transactionMeta);
                  assertEquals(
                    coreMetadata(changed.transactionMeta),
                    coreMetadata(
                      xdr.TransactionMeta.fromXDR(
                        row.mutation.metadata,
                        "base64",
                      ),
                    ),
                  );
                  await accounts(env, row.mutation.accountsAfter);
                  const saved = await env.snapshots.capture();
                  const decision = await env.transactions.validate(
                    original,
                    "admission",
                  );
                  assert(!decision.accepted);
                  const expected = xdr.TransactionResult.fromXDR(
                    row.rejectedResult,
                    "base64",
                  );
                  assertEquals(
                    decision.transactionResult.result.type,
                    "txBadAuth",
                  );
                  assertEquals(decision.admissionFeeQuote, expected.feeCharged);
                  assertEquals(decision.transactionResult.feeCharged, 0n);
                  assertEquals(await env.snapshots.capture(), saved);
                  if (mode === "direct") {
                    const rejected = await env.transactions.apply(original);
                    assertEquals(rejected.phase, "rejected");
                    assertEquals(
                      rejected.transactionResult.result.toXDR(),
                      expected.result.toXDR(),
                    );
                    assertEquals(rejected.transactionResult.feeCharged, 0n);
                    assertEquals(await env.snapshots.capture(), saved);
                  } else {
                    const model = new RpcModel(env, { autoClose: false });
                    const pending = await model.snapshots.capture();
                    const sent = await model.server.sendTransaction(
                      TransactionBuilder.fromXDR(
                        row.targetEnvelope,
                        corpus.network,
                      ),
                    );
                    assert(sent.status === "ERROR" && sent.errorResult);
                    assertEquals(sent.errorResult.toXDR(), expected.toXDR());
                    assertEquals(await model.snapshots.capture(), pending);
                    await model.snapshots.restore(pending);
                    assertEquals(await model.snapshots.capture(), pending);
                  }
                  await accounts(env, row.mutation.accountsAfter);
                } else {
                  const expected = xdr.TransactionResult.fromXDR(
                    row.baseline.result,
                    "base64",
                  );
                  if (mode === "direct") {
                    await setHeader(env, row.baseline.closedHeader);
                    const applied = await env.transactions.apply(original);
                    assert(applied.phase === "applied" && applied.success);
                    assertEquals(
                      applied.transactionResult.toXDR(),
                      expected.toXDR(),
                    );
                    assertEquals(applied.fees.charged, expected.feeCharged);
                  } else {
                    const model = new RpcModel(env, { autoClose: false });
                    const sent = await model.server.sendTransaction(
                      TransactionBuilder.fromXDR(
                        row.targetEnvelope,
                        corpus.network,
                      ),
                    );
                    assertEquals(sent.status, "PENDING");
                    await accounts(env, row.accountsBefore);
                    const pending = await model.snapshots.capture();
                    await model.snapshots.restore(pending);
                    await model.close({
                      timestamp: xdr.LedgerHeader.fromXDR(
                        row.baseline.closedHeader,
                        "base64",
                      ).scpValue.closeTime,
                    });
                    const receipt = await model.server.getTransaction(
                      sent.hash,
                    );
                    assert(receipt.status === "SUCCESS");
                    assertEquals(receipt.resultXdr.toXDR(), expected.toXDR());
                    compareMetadata(
                      receipt.resultMetaXdr,
                      xdr.TransactionMeta.fromXDR(
                        row.baseline.metadata,
                        "base64",
                      ),
                      row,
                      BigInt(original.value.tx.fee),
                    );
                    const final = await model.snapshots.capture();
                    assertEquals(
                      final.ledgers[0].transactions[0].envelopeXdr,
                      row.targetEnvelope,
                    );
                    await model.snapshots.restore(final);
                    assertEquals(await model.snapshots.capture(), final);
                    const fork = await model.fork();
                    try {
                      assertEquals(await fork.snapshots.capture(), final);
                    } finally {
                      await fork.dispose();
                    }
                  }
                  await accounts(env, row.baseline.accountsAfter);
                }
                assertEquals(original.toXDR("base64"), row.targetEnvelope);
              });
            }
          }
        },
      );
    }
  });
}
