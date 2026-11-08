/** Permanent Core restoration-write boundaries and post-P23 extension accounting. */
import { assert, assertEquals } from "@std/assert";
import { Env } from "@/env/env.ts";
import { b64, hex, sha } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import { host28Engine } from "@colibri/test-ledger-engines";
import { StrKey, xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
interface StorageObservation {
  coreState: "live" | "expired" | "archived" | "missing";
  entry: string | null;
  coreTtlEntry: string | null;
  modelTtlEntry: string | null;
}
interface App {
  preparation?: App[];
  name: string;
  protocol: number;
  envelopeXdr: string;
  envelopeSha256: string;
  sourceBefore: string;
  sourceAfter: string;
  closedHeaderXdr: string;
  coreStatus: "SUCCESS" | "FAILED";
  coreResultXdr: string;
  coreMetaXdr: string;
  configurationBefore: string[];
  storageKeys: string[];
  storageAfter: StorageObservation[];
}
interface Context {
  protocol: number;
  mode: "expired-resident" | "hot-archive";
  headerXdr: string;
  configuration: string[];
  setup: App;
  storageBefore: StorageObservation[];
  availability: {
    ledger: number;
    state: string;
    initialLiveUntilLedger: number;
  }[];
  cases: App[];
}
const packed = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/mainnet-resource-restoration-operation-core-reference.json.gz",
    ),
  ),
);
assertEquals(
  hex(sha(packed)),
  "a5b1ea9b9d8731a7cfea82b787fe206c07d37c9b659488f7383c07b8514c837b",
);
const decoded = new Uint8Array(
  await new Response(
    new Blob([packed]).stream().pipeThrough(new DecompressionStream("gzip")),
  ).arrayBuffer(),
);
assertEquals(
  hex(sha(decoded)),
  "16263f459f518da20380fa373e8e1ae944979e6a3cef588a2a542ddbccd2e15e",
);
const corpus = JSON.parse(new TextDecoder().decode(decoded)) as {
  schema: number;
  coreRevision: string;
  coreSha256: string;
  testingHighLimits: boolean;
  mainnetSourceLedger: number;
  mainnetSourceProtocol: number;
  executionKind: string;
  networkPassphrase: string;
  contexts: Record<string, Context>;
};
assertEquals(corpus.schema, 1);
assertEquals(corpus.coreRevision, "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7");
assertEquals(
  corpus.coreSha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
assertEquals(corpus.testingHighLimits, false);
assertEquals(corpus.mainnetSourceLedger, 65073731);
assertEquals(corpus.mainnetSourceProtocol, 29);
assertEquals(corpus.executionKind, "code-restoration-write-and-extension");
const contexts = Object.entries(corpus.contexts),
  all = contexts.flatMap(([, context]) => context.cases);
assertEquals(contexts.length, 4);
assertEquals(all.length, 20);
assertEquals(new Set(all.map((row) => `${row.protocol}:${row.name}`)).size, 20);

const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const profiles = root
  ? await Promise.all(
    ([[28, "28-0-2"], [29, "29-0-1"]] as const).map(
      async ([protocol, version]) => {
        const stem = `${root}/artifacts-p${protocol}/host-${version}`;
        const manifest = JSON.parse(
          await Deno.readTextFile(stem + ".json"),
        ) as EngineManifest;
        assertEquals(manifest.protocol, protocol);
        const compressed = await Deno.readFile(stem + ".wasm.gz");
        return createEngineProfile(manifest, () =>
          Promise.resolve(b64(compressed)));
      },
    ),
  )
  : [host28Engine, currentEngine];
const { describe, it, beforeAll, afterAll } = recordColibriTests(
  import.meta.url,
);

function accountAddress(entry: xdr.LedgerEntry) {
  assert(entry.data.type === "account");
  return StrKey.encodeEd25519PublicKey(
    entry.data.value.accountId.value.toBytes(),
  );
}
async function configure(env: Env, encoded: string[], ledger: number) {
  const entries = encoded.map((row) => xdr.LedgerEntry.fromXDR(row, "base64"));
  assertEquals(entries.length, 19);
  await env.testing.network.loadConfiguration({
    configSettingEntries: entries.map((entry) => {
      assert(entry.data.type === "configSetting");
      return entry.data.value;
    }),
    ledgerEntries: entries,
    provenance: {
      label: "Original Core explicit TTL/scan fixture state",
      ledger,
    },
  });
}
async function storage(
  env: Env,
  keys: string[],
  expected: StorageObservation[],
  creationTTL: string,
) {
  assertEquals(keys.length, expected.length);
  const views = await env.storage.inspect(
    keys.map((key) => xdr.LedgerKey.fromXDR(key, "base64")),
  );
  for (const [n, view] of views.entries()) {
    const row = expected[n];
    assertEquals(view.state, row.coreState);
    if (view.state !== "missing") {
      assertEquals(view.entry.toXDR("base64"), row.entry);
      if (view.state === "archived") {
        assertEquals(
          row.coreTtlEntry,
          null,
          "Core does not expose invented prior archive TTL",
        );
        assertEquals(
          row.modelTtlEntry,
          creationTTL,
          "prior TTL comes from actual signed upload",
        );
        assertEquals(view.ttlEntry.toXDR("base64"), creationTTL);
      } else {
        assert(row.coreTtlEntry);
        assertEquals(view.ttlEntry?.toXDR("base64"), row.coreTtlEntry);
      }
    }
  }
}
async function apply(env: Env, row: App, creationTTL: string) {
  const before = xdr.LedgerEntry.fromXDR(row.sourceBefore, "base64"),
    address = accountAddress(before);
  assertEquals(
    (await env.accounts.get(address))?.toXDR("base64"),
    row.sourceBefore,
  );
  const header = xdr.LedgerHeader.fromXDR(row.closedHeaderXdr, "base64");
  assertEquals(header.ledgerVersion, row.protocol);
  await env.testing.ledger.set({
    sequence: header.ledgerSeq,
    timestamp: header.scpValue.closeTime,
  });
  await configure(env, row.configurationBefore, header.ledgerSeq - 1);
  const envelope = xdr.TransactionEnvelope.fromXDR(row.envelopeXdr, "base64");
  assertEquals(hex(sha(envelope.toXDR())), row.envelopeSha256);
  const result = await env.transactions.apply(envelope);
  assert(result.phase === "applied");
  assertEquals(result.success, row.coreStatus === "SUCCESS");
  assertEquals(result.transactionResult.toXDR("base64"), row.coreResultXdr);
  assertEquals(
    (await env.accounts.get(address))?.toXDR("base64"),
    row.sourceAfter,
  );
  const meta = xdr.TransactionMeta.fromXDR(row.coreMetaXdr, "base64");
  assert(meta.type === "v4");
  assertEquals(
    result.events.map((e) => e.toXDR("base64")),
    meta.value.operations.flatMap((op) =>
      op.events.map((e) => e.toXDR("base64"))
    ),
  );
  assertEquals(
    result.returnValue?.toXDR("base64") ?? null,
    meta.value.sorobanMeta?.returnValue?.toXDR("base64") ?? null,
  );
  if (!result.success) {
    assertEquals(result.effects, []);
    assertEquals(result.events, []);
  }
  await storage(env, row.storageKeys, row.storageAfter, creationTTL);
  assertEquals(envelope.toXDR("base64"), row.envelopeXdr);
  assertEquals(env.inspect().config.envelope_auth, "enforce");
  assertEquals(env.inspect().config.contract_auth, "enforce");
}
for (const [id, context] of contexts) {
  const profile = profiles.find((p) => p.protocol === context.protocol);
  assert(profile);
  describe(`Original Core restoration writes/extensions ${id}`, () => {
    let env: Env, baseline: Awaited<ReturnType<Env["snapshots"]["capture"]>>;
    const creationTTL = context.setup.storageAfter[0].coreTtlEntry;
    assert(creationTTL);
    beforeAll(async () => {
      env = await Env.create({
        profile,
        networkPassphrase: corpus.networkPassphrase,
      });
      const created = xdr.LedgerHeader.fromXDR(
        context.setup.closedHeaderXdr,
        "base64",
      );
      await env.testing.ledger.set({
        sequence: created.ledgerSeq,
        timestamp: created.scpValue.closeTime,
      });
      await env.testing.network.configure({
        base_fee: BigInt(created.baseFee),
        base_reserve: BigInt(created.baseReserve),
      });
      await configure(
        env,
        context.setup.configurationBefore,
        created.ledgerSeq - 1,
      );
      // Replay the actual signed upload; never import successful code/poststate.
      await env.accounts.import(
        xdr.LedgerEntry.fromXDR(context.setup.sourceBefore, "base64"),
      );
      await apply(env, context.setup, creationTTL);
      const header = xdr.LedgerHeader.fromXDR(context.headerXdr, "base64");
      await env.testing.ledger.set({
        sequence: header.ledgerSeq,
        timestamp: header.scpValue.closeTime,
      });
      await configure(env, context.configuration, header.ledgerSeq);
      assertEquals(context.availability.at(-1)?.ledger, header.ledgerSeq);
      assertEquals(
        context.availability.at(-1)?.state,
        context.mode === "hot-archive" ? "archived" : "expired",
      );
      if (context.mode === "hot-archive") {
        const key = xdr.LedgerKey.fromXDR(
          context.setup.storageKeys[0],
          "base64",
        );
        await env.testing.storage.sweepExpired({ keys: [key], maxEntries: 1 });
      }
      await storage(
        env,
        context.setup.storageKeys,
        context.storageBefore,
        creationTTL,
      );
      baseline = await env.snapshots.capture();
    });
    afterAll(async () => {
      await env?.dispose();
    });
    for (const row of context.cases) {
      it(row.name, async () => {
        await env.snapshots.restore(baseline);
        const tx = xdr.TransactionEnvelope.fromXDR(row.envelopeXdr, "base64");
        assert(
          tx.type === "envelopeTypeTx" &&
            tx.value.tx.ext.type === "sorobanData",
        );
        assertEquals(tx.value.tx.operations.length, 1);
        for (const prep of row.preparation ?? []) {
          await apply(env, prep, creationTTL);
        }
        const body = tx.value.tx.operations[0].body,
          resources = tx.value.tx.ext.value.resources;
        if (row.name.includes("write-")) {
          assert(body.type === "restoreFootprint");
          const expected = row.name.endsWith("write-below")
            ? 4783
            : row.name.endsWith("write-at")
            ? 4784
            : 4785;
          assertEquals(resources.writeBytes, expected);
          assertEquals(resources.diskReadBytes, 4784);
        } else {
          assert(body.type === "extendFootprintTtl");
          assertEquals(body.value.extendTo, 100);
          assertEquals(resources.diskReadBytes, 0);
          assertEquals(resources.writeBytes, 0);
          assertEquals(
            row.preparation?.length,
            row.name.endsWith("restore-extend-live-zero-read") ? 1 : 0,
          );
        }
        await apply(env, row, creationTTL);
      });
    }
  });
}
