/** Original Classic fee-bump Core witnesses through current native and normal RPC paths. */
import { assert, assertEquals } from "@std/assert";
import { StrKey, TransactionBuilder, xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  coreBytes,
  coreMetadata,
} from "colibri-internal/tests/env/core-comparison.ts";
import { Env } from "@/env/env.ts";
import { RpcModel } from "@/env/rpc/index.ts";
import { rpcOwnerAccess } from "@/env/world/port.ts";
import { b64, hex, sha } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
interface Entry {
  keyHex: string;
  entryHex: string | null;
}
interface Witness {
  protocol: number;
  name: string;
  admitted: boolean;
  baseFee: number;
  baseReserve: number;
  networkIdHex: string;
  envelopeHex: string;
  resultHex: string;
  admission: {
    ledger: number;
    validationLedger: number;
    timestamp: string;
    headerHex: string;
  };
  beforeTransaction: Entry[];
  application: null | {
    ledger: number;
    timestamp: string;
    metadataHex: string;
    after: Entry[];
  };
}
const network =
  "Colibri original fee-bump validation; isolated synthetic ledger only";
const bytes = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/fee-bump-validation-core.json",
    ),
  ),
);
assertEquals(
  hex(sha(bytes)),
  "fee5141efdc78953255bd72ecac57d1160f087daf627b7beb49c80697c7c81dc",
);
const corpus = JSON.parse(new TextDecoder().decode(bytes)) as {
  schema: number;
  coreRevision: string;
  coreSha256: string;
  casesPerProtocol: number;
  caseNames: string[];
  cases: Witness[];
};
assertEquals(corpus.schema, 1);
assertEquals(corpus.coreRevision, "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7");
assertEquals(
  corpus.coreSha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
assertEquals(corpus.casesPerProtocol, 83);
assertEquals(corpus.cases.length, 166);
function address(record: Entry) {
  const key = xdr.LedgerKey.fromXDR(coreBytes(record.keyHex));
  assert(key.type === "account");
  return StrKey.encodeEd25519PublicKey(key.value.accountId.value.toBytes());
}
async function accounts(env: Env, records: Entry[]) {
  for (const record of records) {
    const actual = await env.accounts.get(address(record));
    if (record.entryHex === null) assertEquals(actual, undefined);
    else {
      assert(actual);
      assertEquals(hex(actual.toXDR()), record.entryHex);
    }
  }
}
function applicationMetadata(row: Witness): xdr.TransactionMeta {
  assert(row.application);
  const ledger = xdr.LedgerCloseMeta.fromXDR(
    coreBytes(row.application.metadataHex),
  );
  assert(ledger.type === "v1" || ledger.type === "v2");
  assertEquals(ledger.value.txProcessing.length, 1);
  assertEquals(ledger.value.ledgerHeader.header.ledgerVersion, row.protocol);
  assertEquals(
    ledger.value.ledgerHeader.header.ledgerSeq,
    row.application.ledger,
  );
  const record = ledger.value.txProcessing[0];
  assertEquals(hex(record.result.result.toXDR()), row.resultHex);
  return record.txApplyProcessing;
}
const selection = Deno.env.get("COLIBRI_CLASSIC_FEE_BUMP_SELECT");
assert(
  selection === undefined || selection === "admitted" ||
    selection === "rejected",
);
for (const row of corpus.cases) {
  assertEquals(hex(sha(new TextEncoder().encode(network))), row.networkIdHex);
  const envelope = xdr.TransactionEnvelope.fromXDR(coreBytes(row.envelopeHex));
  assert(envelope.type === "envelopeTypeTxFeeBump");
  // This retained validation corpus uses SetOptions or the deliberately empty
  // invalid body. No excluded operation is silently substituted or skipped.
  assert(
    envelope.value.tx.innerTx.value.tx.operations.every((op) =>
      op.body.type === "setOptions"
    ),
  );
  assertEquals(Boolean(row.application), row.admitted);
  if (row.application) applicationMetadata(row);
  for (const record of row.beforeTransaction) address(record);
}
if (Deno.args[0] === "preflight") {
  console.log(
    "Prepared all166original wrappers: SetOptions/empty-body shapes, complete actor keys, actual network and application metadata.",
  );
  Deno.exit(0);
}
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
assert(root, "Qualified private profiles required");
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
  const rows = corpus.cases.filter((row) => row.protocol === protocol);
  assertEquals(rows.map((row) => row.name), corpus.caseNames);
  assertEquals(rows.length, 83);
  describe(`Original Classic fee-bump Core witnesses P${protocol}`, () => {
    for (
      const row of rows.filter((row) =>
        selection === undefined || (selection === "admitted") === row.admitted
      )
    ) {
      it(
        row.name +
          ": separate domains, exact fees, accounts, metadata and snapshots",
        async () => {
          for (const mode of ["native", "rpc"] as const) {
            await Env.use({
              profile,
              networkPassphrase: network,
              enforceTimeout: false,
            }, async (env) => {
              assertEquals(env.auth, {
                envelope: "enforce",
                contract: "enforce",
              });
              const header = xdr.LedgerHeader.fromXDR(
                coreBytes(row.admission.headerHex),
              );
              assertEquals(header.ledgerVersion, protocol);
              await env.testing.ledger.set({
                sequence: header.ledgerSeq,
                timestamp: header.scpValue.closeTime,
              });
              await env.testing.network.configure({
                base_fee: BigInt(row.baseFee),
                base_reserve: BigInt(row.baseReserve),
              });
              for (const record of row.beforeTransaction) {
                if (record.entryHex !== null) {
                  await env.accounts.import(
                    xdr.LedgerEntry.fromXDR(coreBytes(record.entryHex)),
                  );
                }
              }
              await accounts(env, row.beforeTransaction);
              const envelope = xdr.TransactionEnvelope.fromXDR(
                coreBytes(row.envelopeHex),
              );
              const expected = xdr.TransactionResult.fromXDR(
                coreBytes(row.resultHex),
              );
              const classic = env[rpcOwnerAccess]().world.creationTransactions;
              assert(classic);
              const before = await env.snapshots.capture();
              const validation = await classic.validate(envelope, "admission");
              assertEquals(validation.envelopeAuth, "enforce");
              assertEquals(validation.accepted, row.admitted);
              if (!row.admitted) {
                assertEquals(
                  validation.transactionResult.toXDR(),
                  expected.toXDR(),
                );
              }
              assertEquals(await env.snapshots.capture(), before);
              if (mode === "native") {
                if (row.application) {
                  await env.testing.ledger.set({
                    sequence: row.application.ledger,
                    timestamp: BigInt(row.application.timestamp),
                  });
                }
                const saved = await env.snapshots.capture();
                const applied = await classic.apply(envelope);
                assertEquals(applied.envelopeAuth, "enforce");
                assertEquals(
                  applied.phase,
                  row.admitted ? "applied" : "rejected",
                );
                assertEquals(
                  applied.transactionResult.toXDR(),
                  expected.toXDR(),
                );
                assertEquals(
                  applied.charged,
                  row.admitted ? expected.feeCharged : 0n,
                );
                if (row.application) {
                  assert(applied.success && applied.transactionMeta);
                  assertEquals(
                    coreMetadata(applied.transactionMeta),
                    coreMetadata(
                      applicationMetadata(row),
                    ),
                  );
                } else assertEquals(await env.snapshots.capture(), saved);
              } else {
                const model = new RpcModel(env, { autoClose: false });
                const beforeRpc = await model.snapshots.capture();
                const original = TransactionBuilder.fromXDR(
                  envelope.toXDR("base64"),
                  network,
                );
                const sent = await model.server.sendTransaction(original);
                assertEquals(
                  hex(original.toEnvelope().toXDR()),
                  row.envelopeHex,
                );
                if (!row.application) {
                  assert(sent.status === "ERROR" && sent.errorResult);
                  assertEquals(sent.errorResult.toXDR(), expected.toXDR());
                  assertEquals(await model.snapshots.capture(), beforeRpc);
                } else {
                  assertEquals(sent.status, "PENDING");
                  await accounts(env, row.beforeTransaction);
                  const pending = await model.snapshots.capture();
                  await model.snapshots.restore(pending);
                  const closed = await model.close({
                    timestamp: BigInt(row.application.timestamp),
                  });
                  assertEquals(closed.included, [sent.hash]);
                  assertEquals(closed.remaining, []);
                  const actual = await model.server.getTransaction(sent.hash);
                  assert(actual.status === "SUCCESS");
                  assertEquals(actual.resultXdr.toXDR(), expected.toXDR());
                  assertEquals(
                    coreMetadata(actual.resultMetaXdr),
                    coreMetadata(
                      applicationMetadata(row),
                    ),
                  );
                  const final = await model.snapshots.capture();
                  assertEquals(
                    final.ledgers[0].transactions[0].envelopeXdr,
                    envelope.toXDR("base64"),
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
              await accounts(
                env,
                row.application?.after ?? row.beforeTransaction,
              );
              assertEquals(hex(envelope.toXDR()), row.envelopeHex);
            });
          }
        },
      );
    }
  });
}
