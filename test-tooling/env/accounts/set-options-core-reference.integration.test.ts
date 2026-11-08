/** Original signed Core SetOptions witnesses through normal SDK/RPC, never fixture edits. */
import { assert, assertEquals } from "@std/assert";
import { StrKey, TransactionBuilder, xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  coreBytes,
  coreChangeGroups,
  coreMetadata,
} from "colibri-internal/tests/env/core-comparison.ts";
import { Env } from "@/env/env.ts";
import { RpcModel } from "@/env/rpc/index.ts";
import { b64, hex, sha, unb64 } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  type EngineManifest,
} from "@/env/engine/profiles.ts";

interface Witness {
  protocol: number;
  name: string;
  included: boolean;
  ledger: number;
  timestamp: string;
  networkIdHex: string;
  beforeTransaction: { keyHex: string; entryHex: string }[];
  after: { keyHex: string; entryHex: string }[];
  envelopeHex: string;
  transactionResultHex: string;
  transactionMetaHex: string | null;
  feeProcessingHex: string[];
}
const encoded = await Deno.readFile(
  new URL(import.meta.resolve(
    "colibri-internal/env-engine/fixtures/set-options-core.json",
  )),
);
assertEquals(
  hex(sha(encoded)),
  "ba501c7d47edaa4a6552281fffe20a7d4fa1f85b252bbc59bdc1c445e6b11e38",
);
const corpus = JSON.parse(new TextDecoder().decode(encoded)) as {
  schema: number;
  coreRevision: string;
  coreSha256: string;
  testingHighLimits: boolean;
  classicEventsEnabled: boolean;
  casesPerProtocol: number;
  cases: Witness[];
};
assertEquals(corpus.schema, 1);
assertEquals(corpus.coreRevision, "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7");
assertEquals(
  corpus.coreSha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
assertEquals(corpus.testingHighLimits, false);
assertEquals(corpus.classicEventsEnabled, true);
assertEquals(corpus.casesPerProtocol, 50);
assertEquals(corpus.cases.length, 100);
const requested = Deno.env.get("COLIBRI_SET_OPTIONS_REFERENCE_NAMES")?.split(
  ",",
);
const names = corpus.cases.filter((row) => row.protocol === 28).map((row) =>
  row.name
);
assertEquals(names.length, new Set(names).size);
if (requested) {
  assertEquals(requested.length, new Set(requested).size);
  for (const name of requested) assert(names.includes(name));
}
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
assert(root, "Qualified private engines required");
const network = "Colibri SetOptions witnesses; isolated synthetic ledger only";
const { describe, it } = recordColibriTests(import.meta.url);

async function accounts(env: Env, rows: Witness["after"]) {
  for (const row of rows) {
    const expected = xdr.LedgerEntry.fromXDR(coreBytes(row.entryHex));
    assert(expected.data.type === "account");
    const key = xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({
        accountId: expected.data.value.accountId,
      }),
    );
    assertEquals(hex(key.toXDR()), row.keyHex);
    const address = StrKey.encodeEd25519PublicKey(
      expected.data.value.accountId.value.toBytes(),
    );
    assertEquals(hex((await env.accounts.get(address))!.toXDR()), row.entryHex);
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
  const rows = corpus.cases.filter((row) => row.protocol === protocol);
  assertEquals(rows.map((row) => row.name), names);
  describe(`Original Core SetOptions public RPC P${protocol}`, () => {
    for (
      const row of rows.filter((row) =>
        !requested || requested.includes(row.name)
      )
    ) {
      it(`${row.name}: exact native admission, metadata, fees, account state and replay`, async () => {
        await Env.use({
          profile,
          networkPassphrase: network,
          enforceTimeout: false,
        }, async (env) => {
          assertEquals(
            hex(sha(new TextEncoder().encode(network))),
            row.networkIdHex,
          );
          await env.testing.ledger.set({
            sequence: row.ledger - 1,
            timestamp: BigInt(row.timestamp) - 1n,
          });
          await env.testing.network.configure({
            base_fee: 100n,
            base_reserve: 5_000_000n,
          });
          for (const account of row.beforeTransaction) {
            await env.accounts.import(
              xdr.LedgerEntry.fromXDR(coreBytes(account.entryHex)),
            );
          }
          const model = new RpcModel(env, { autoClose: false });
          const before = await model.snapshots.capture();
          const original = xdr.TransactionEnvelope.fromXDR(
            coreBytes(row.envelopeHex),
          );
          const tx = TransactionBuilder.fromXDR(
            original.toXDR("base64"),
            network,
          );
          const expectedResult = xdr.TransactionResult.fromXDR(
            coreBytes(row.transactionResultHex),
          );
          const sent = await model.server.sendTransaction(tx);
          assertEquals(hex(tx.toEnvelope().toXDR()), row.envelopeHex);
          if (!row.included) {
            assert(sent.status === "ERROR");
            assert(sent.errorResult);
            assertEquals(sent.errorResult.toXDR(), expectedResult.toXDR());
            assertEquals(await model.snapshots.capture(), before);
            await accounts(env, row.after);
            return;
          }
          assertEquals(sent.status, "PENDING");
          await accounts(env, row.beforeTransaction);
          assertEquals(
            (await model.server.sendTransaction(tx)).status,
            "DUPLICATE",
          );
          const pending = await model.snapshots.capture();
          await model.snapshots.restore(pending);
          await model.close({ timestamp: BigInt(row.timestamp) });
          const actual = await model.server.getTransaction(sent.hash);
          assert(actual.status !== "NOT_FOUND");
          assertEquals(actual.resultXdr.toXDR(), expectedResult.toXDR());
          assert(row.transactionMetaHex);
          assertEquals(
            coreMetadata(actual.resultMetaXdr),
            coreMetadata(
              xdr.TransactionMeta.fromXDR(coreBytes(row.transactionMetaHex)),
            ),
          );
          await accounts(env, row.after);
          const final = await model.snapshots.capture();
          assertEquals(final.ledgers.length, 1);
          assertEquals(final.ledgers[0].transactions.length, 1);
          const retained = final.ledgers[0].transactions[0];
          assertEquals(retained.envelopeXdr, original.toXDR("base64"));
          // This normal RPC close applies one transaction, so its native proof
          // is retained as classicReplay rather than an explicit planning batch.
          assert(retained.classicReplay);
          assertEquals(retained.classicBatch, undefined);
          const charged = xdr.decodeArray(
            xdr.LedgerEntryChange,
            unb64(retained.classicReplay.feeChanges),
          );
          assertEquals(
            coreChangeGroups(charged),
            coreChangeGroups(row.feeProcessingHex.map(
              (value) => xdr.LedgerEntryChange.fromXDR(coreBytes(value)),
            )),
          );
          await model.snapshots.restore(
            await model.snapshots.import(await model.snapshots.export(final)),
          );
          assertEquals(await model.snapshots.capture(), final);
          const fork = await model.snapshots.fork();
          try {
            assertEquals(await fork.snapshots.capture(), final);
          } finally {
            await fork.dispose();
          }
          await model.snapshots.restore(pending);
          await model.close({ timestamp: BigInt(row.timestamp) });
          assertEquals(await model.snapshots.capture(), final);
        });
      });
    }
  });
}
