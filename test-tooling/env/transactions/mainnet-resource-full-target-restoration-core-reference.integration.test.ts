/** Permanent full pinned-settings Core restoration, rollback and extension cases. */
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
  preparation?: App[];
}
interface Context {
  kind: "code" | "data";
  protocol: number;
  mode: "expired-resident" | "hot-archive";
  originalHeaderXdr: string;
  originalConfiguration: string[];
  originalStorageBefore: StorageObservation[];
  setup: App[];
  initialAccounts: string[];
  headerXdr: string;
  configuration: string[];
  storageKeys: string[];
  storageBefore: StorageObservation[];
  restoredKeys: string[];
  priorTtlByKey: Record<string, string>;
  targetSettings: string[];
  governanceWitness: {
    sourceUnchanged: boolean;
    representedAdminUnchanged: boolean;
    targetStorageUnchanged: boolean;
    comparisonClaim: boolean;
  };
  fullPersistentTtl: number;
  extendTo: number;
  cases: App[];
}
const packed = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/mainnet-resource-full-target-restoration-core-reference.json.gz",
    ),
  ),
);
assertEquals(
  hex(sha(packed)),
  "13611b163f7bc60a81269faee7aef3ebd0908c28793b1268fe09b8fd83ff5e43",
);
const decoded = new Uint8Array(
  await new Response(
    new Blob([packed]).stream().pipeThrough(new DecompressionStream("gzip")),
  ).arrayBuffer(),
);
assertEquals(
  hex(sha(decoded)),
  "c3b1cac3d4e9202690779dc84f826e0ddcaee03b1656df6e8785a56c49a68db6",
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
  fullPersistentTtl: number;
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
assertEquals(corpus.executionKind, "full-pinned-settings-restoration");
assertEquals(corpus.fullPersistentTtl, 2073600);
assertEquals(corpus.networkCadenceClaimed, false);
const contexts = Object.entries(corpus.contexts),
  all = contexts.flatMap(([, c]) => c.cases);
assertEquals(contexts.length, 8);
assertEquals(all.length, 40);
assertEquals(new Set(all.map((r) => `${r.protocol}:${r.name}`)).size, 40);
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

for (const [id, context] of contexts) {
  const profile = profiles.find((p) => p.protocol === context.protocol);
  assert(profile);
  describe(`Original Core full-settings restoration ${id}`, () => {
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
      assertEquals(context.setup.length, context.kind === "code" ? 1 : 5);
      assertEquals(
        context.initialAccounts.length,
        context.kind === "code" ? 1 : 2,
      );
      for (const row of context.initialAccounts) {
        await env.accounts.import(xdr.LedgerEntry.fromXDR(row, "base64"));
      }
      for (const row of context.setup) {
        await apply(env, row, context.priorTtlByKey);
      }
      const expired = xdr.LedgerHeader.fromXDR(
        context.originalHeaderXdr,
        "base64",
      );
      await env.testing.ledger.set({
        sequence: expired.ledgerSeq,
        timestamp: expired.scpValue.closeTime,
      });
      await configure(env, context.originalConfiguration, expired.ledgerSeq);
      if (context.mode === "hot-archive") {
        await env.testing.storage.sweepExpired({
          keys: context.restoredKeys.map((k) =>
            xdr.LedgerKey.fromXDR(k, "base64")
          ),
          maxEntries: context.restoredKeys.length,
        });
      }
      await storage(
        env,
        context.storageKeys,
        context.originalStorageBefore,
        context.priorTtlByKey,
      );
      const proof = context.governanceWitness;
      assert(
        proof.sourceUnchanged && proof.representedAdminUnchanged &&
          proof.targetStorageUnchanged && !proof.comparisonClaim,
      );
      const target = xdr.LedgerHeader.fromXDR(context.headerXdr, "base64");
      await env.testing.ledger.set({
        sequence: target.ledgerSeq,
        timestamp: target.scpValue.closeTime,
      });
      await configure(env, context.configuration, target.ledgerSeq);
      await storage(
        env,
        context.storageKeys,
        context.storageBefore,
        context.priorTtlByKey,
      );
      const actual =
        (await env.testing.network.getConfiguration()).configSettingEntries;
      assertEquals(context.targetSettings.length, 13);
      for (const raw of context.targetSettings) {
        const wanted = xdr.ConfigSettingEntry.fromXDR(raw, "base64");
        assert(
          actual.some((e) => hex(e.toXDR()) === hex(wanted.toXDR())),
          "every pinned target resource input must be present unchanged",
        );
      }
      assertEquals(context.fullPersistentTtl, 2073600);
      assertEquals(context.extendTo, 2073700);
      baseline = await env.snapshots.capture();
    });
    afterAll(async () => {
      await env?.dispose();
    });
    for (const row of context.cases) {
      it(row.name, async () => {
        await env.snapshots.restore(baseline);
        for (const prep of row.preparation ?? []) {
          await apply(env, prep, context.priorTtlByKey);
        }
        await apply(env, row, context.priorTtlByKey);
        if (row.coreStatus === "SUCCESS") {
          const h = xdr.LedgerHeader.fromXDR(row.closedHeaderXdr, "base64");
          const wanted = h.ledgerSeq +
            (row.name.endsWith(":extend-after-restore")
              ? context.extendTo
              : context.fullPersistentTtl - 1);
          for (
            const [k, obs] of row.storageKeys.map((k, n) =>
              [k, row.storageAfter[n]] as const
            )
          ) {
            if (context.restoredKeys.includes(k)) {
              assert(obs.coreTtlEntry);
              const ttl = xdr.LedgerEntry.fromXDR(obs.coreTtlEntry, "base64");
              assert(ttl.data.type === "ttl");
              assertEquals(ttl.data.value.liveUntilLedgerSeq, wanted);
            }
          }
        }
      });
    }
  });
}
