/** Permanent Core data/instance multi-entry and automatic restoration resource cases. */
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
  stage: "application";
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
interface Admission {
  stage: "admission";
  name: string;
  protocol: number;
  envelopeXdr: string;
  envelopeSha256: string;
  sourceBefore: string;
  headerXdr: string;
  configuration: string[];
  storageBefore: StorageObservation[];
  storageKeys: string[];
  errorXdr: string;
}
interface Context {
  protocol: number;
  mode: "expired-resident" | "hot-archive";
  headerXdr: string;
  configuration: string[];
  initialAccounts: string[];
  setup: App[];
  storageKeys: string[];
  storageBefore: StorageObservation[];
  priorTtlByKey: Record<string, string>;
  restoredKeys: string[];
  sizes: { total: number; instance: number; data: number };
  cases: (App | Admission)[];
}
const packed = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/mainnet-resource-data-restoration-core-reference.json.gz",
    ),
  ),
);
assertEquals(
  hex(sha(packed)),
  "e2be833954c71d4c09255efc1dcf1499582ec08ee6dc24af6fe8e58e0b45b5a3",
);
const decoded = new Uint8Array(
  await new Response(
    new Blob([packed]).stream().pipeThrough(new DecompressionStream("gzip")),
  ).arrayBuffer(),
);
assertEquals(
  hex(sha(decoded)),
  "dd8b73f35e39a18967d89a704e2a2e4d8801f2ac549193b17cf98fbbd6ebb99d",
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
  fixtureTTLOverridesExplicit: boolean;
  networkCadenceClaimed: boolean;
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
assertEquals(
  corpus.executionKind,
  "data-instance-multiple-and-automatic-restoration",
);
assertEquals(corpus.fixtureTTLOverridesExplicit, true);
assertEquals(corpus.networkCadenceClaimed, false);
const contexts = Object.entries(corpus.contexts),
  all = contexts.flatMap(([, c]) => c.cases);
assertEquals(contexts.length, 4);
assertEquals(all.length, 64);
assertEquals(new Set(all.map((r) => `${r.protocol}:${r.name}`)).size, 64);
assertEquals(all.filter((r) => r.stage === "admission").length, 12);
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
  priorTtl: Record<string, string>,
) {
  assertEquals(keys.length, expected.length);
  const views = await env.storage.inspect(
    keys.map((k) => xdr.LedgerKey.fromXDR(k, "base64")),
  );
  for (const [n, view] of views.entries()) {
    const row = expected[n];
    assertEquals(view.state, row.coreState);
    if (view.state !== "missing") {
      assertEquals(view.entry.toXDR("base64"), row.entry);
      if (view.state === "archived") {
        assertEquals(row.coreTtlEntry, null);
        assertEquals(
          row.modelTtlEntry,
          priorTtl[keys[n]],
          "actual Core pre-expiry TTL from signed setup chain",
        );
        assertEquals(view.ttlEntry.toXDR("base64"), priorTtl[keys[n]]);
      } else {
        assert(row.coreTtlEntry);
        assertEquals(view.ttlEntry?.toXDR("base64"), row.coreTtlEntry);
      }
    }
  }
}
async function apply(env: Env, row: App, priorTtl: Record<string, string>) {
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
  await storage(env, row.storageKeys, row.storageAfter, priorTtl);
  assertEquals(envelope.toXDR("base64"), row.envelopeXdr);
  assertEquals(env.inspect().config.envelope_auth, "enforce");
  assertEquals(env.inspect().config.contract_auth, "enforce");
}

async function reject(
  env: Env,
  row: Admission,
  priorTtl: Record<string, string>,
) {
  const h = xdr.LedgerHeader.fromXDR(row.headerXdr, "base64");
  await env.testing.ledger.set({
    sequence: h.ledgerSeq,
    timestamp: h.scpValue.closeTime,
  });
  await configure(env, row.configuration, h.ledgerSeq);
  const envelope = xdr.TransactionEnvelope.fromXDR(row.envelopeXdr, "base64");
  assertEquals(hex(sha(envelope.toXDR())), row.envelopeSha256);
  const account = xdr.LedgerEntry.fromXDR(row.sourceBefore, "base64"),
    address = accountAddress(account);
  assertEquals(
    (await env.accounts.get(address))?.toXDR("base64"),
    row.sourceBefore,
  );
  await storage(env, row.storageKeys, row.storageBefore, priorTtl);
  const before = await env.snapshots.capture(),
    result = await env.transactions.validate(envelope, "admission"),
    native = xdr.TransactionResult.fromXDR(row.errorXdr, "base64");
  assert(!result.accepted);
  assertEquals(result.transactionResult.result.toXDR(), native.result.toXDR());
  assertEquals(result.admissionFeeQuote, native.feeCharged);
  assertEquals(result.transactionResult.feeCharged, 0n);
  assertEquals((await env.snapshots.capture()).bytes, before.bytes);
  assertEquals(envelope.toXDR("base64"), row.envelopeXdr);
}
for (const [id, context] of contexts) {
  const profile = profiles.find((p) => p.protocol === context.protocol);
  assert(profile);
  describe(`Original Core data/instance restoration ${id}`, () => {
    let env: Env, baseline: Awaited<ReturnType<Env["snapshots"]["capture"]>>;
    beforeAll(async () => {
      env = await Env.create({
        profile,
        networkPassphrase: corpus.networkPassphrase,
      });
      const first = xdr.LedgerHeader.fromXDR(
        context.setup[0].closedHeaderXdr,
        "base64",
      );
      await env.testing.ledger.set({
        sequence: first.ledgerSeq,
        timestamp: first.scpValue.closeTime,
      });
      await env.testing.network.configure({
        base_fee: BigInt(first.baseFee),
        base_reserve: BigInt(first.baseReserve),
      });
      await configure(
        env,
        context.setup[0].configurationBefore,
        first.ledgerSeq - 1,
      );
      assertEquals(context.initialAccounts.length, 2);
      for (const row of context.initialAccounts) {
        await env.accounts.import(xdr.LedgerEntry.fromXDR(row, "base64"));
      }
      assertEquals(context.setup.length, 5);
      for (const row of context.setup) {
        await apply(env, row, context.priorTtlByKey);
      }
      const h = xdr.LedgerHeader.fromXDR(context.headerXdr, "base64");
      await env.testing.ledger.set({
        sequence: h.ledgerSeq,
        timestamp: h.scpValue.closeTime,
      });
      await configure(env, context.configuration, h.ledgerSeq);
      if (context.mode === "hot-archive") {
        await env.testing.storage.sweepExpired({
          keys: context.restoredKeys.map((k) =>
            xdr.LedgerKey.fromXDR(k, "base64")
          ),
          maxEntries: 4,
        });
      }
      await storage(
        env,
        context.storageKeys,
        context.storageBefore,
        context.priorTtlByKey,
      );
      assertEquals(context.sizes, { total: 396, instance: 132, data: 92 });
      baseline = await env.snapshots.capture();
    });
    afterAll(async () => {
      await env?.dispose();
    });
    for (const row of context.cases) {
      it(row.name, async () => {
        await env.snapshots.restore(baseline);
        if (row.stage === "admission") {
          await reject(env, row, context.priorTtlByKey);
        } else await apply(env, row, context.priorTtlByKey);
      });
    }
  });
}
