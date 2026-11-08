/** Real guest execution against original signed, included Core resource witnesses. */
import { assert, assertEquals } from "@std/assert";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { StrKey, xdr } from "stellar-sdk";
import { Env } from "@/env/env.ts";
import { b64, hex, sha } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";

interface Witness {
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
  storageKeys: string[];
  storageAfter: (string | null)[];
  preparation?: Witness[];
  configurationBefore?: string[];
}
interface Context {
  kind?: "per-case-module" | "distinct-contract-chain";
  protocol: number;
  headerXdr: string;
  configuration: string[];
  guestSha256?: string;
  metadataSourceGuestSha256?: string;
  setup: Witness[];
  cases: Witness[];
}
const bytes = await Deno.readFile(
  new URL(import.meta.resolve(
    "colibri-internal/env-engine/fixtures/mainnet-resource-execution-core-reference.json",
  )),
);
assertEquals(
  hex(sha(bytes)),
  "068cc1958549bdbbddc6ff0e1cc669e7a03210b858dfde8677368f76853207c0",
);
const corpus = JSON.parse(new TextDecoder().decode(bytes)) as {
  schema: number;
  coreRevision: string;
  coreSha256: string;
  testingHighLimits: boolean;
  mainnetSourceLedger: number;
  mainnetSourceProtocol: number;
  networkPassphrase: string;
  configurationMode: string;
  guestSha256: string;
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
  corpus.configurationMode,
  "exact-captured-Core-dynamic-state-with-Mainnet-resource-costs",
);
const updateBytes = await Deno.readFile(
  new URL(import.meta.resolve(
    "colibri-internal/env-engine/fixtures/mainnet-resource-entry-update-core-reference.json",
  )),
);
assertEquals(
  hex(sha(updateBytes)),
  "d62f5c2c1d71b82ddffc72a5b1629342cf16e2eb413c440e9f78e437cc2fb74b",
);
const updates = JSON.parse(
  new TextDecoder().decode(updateBytes),
) as typeof corpus;
for (
  const key of [
    "schema",
    "coreRevision",
    "coreSha256",
    "testingHighLimits",
    "mainnetSourceLedger",
    "mainnetSourceProtocol",
    "networkPassphrase",
    "configurationMode",
    "guestSha256",
  ] as const
) assertEquals(updates[key], corpus[key]);
const structureBytes = await Deno.readFile(
  new URL(import.meta.resolve(
    "colibri-internal/env-engine/fixtures/mainnet-resource-vm-structure-core-reference.json",
  )),
);
assertEquals(
  hex(sha(structureBytes)),
  "b62bbd2d8fad5b26f7e7d797fada231b7a6111a1f2111561162add4a13bece1c",
);
const structures = JSON.parse(
  new TextDecoder().decode(structureBytes),
) as typeof corpus;
for (
  const key of [
    "schema",
    "coreRevision",
    "coreSha256",
    "testingHighLimits",
    "mainnetSourceLedger",
    "mainnetSourceProtocol",
    "networkPassphrase",
    "configurationMode",
    "guestSha256",
  ] as const
) assertEquals(structures[key], corpus[key]);
// Keep the large, repetitive XDR corpus compressed without dropping original
// signed inputs, metadata or entry bytes from permanent replay evidence.
const stateBytes = await Deno.readFile(
  new URL(import.meta.resolve(
    "colibri-internal/env-engine/fixtures/mainnet-resource-state-core-reference.json.gz",
  )),
);
assertEquals(
  hex(sha(stateBytes)),
  "bcb4e386812174c1005cf6bd5817fa8988bb0a817805371f3b718ed6955cf0e2",
);
const decodedState = new Uint8Array(
  await new Response(
    new Blob([stateBytes]).stream().pipeThrough(
      new DecompressionStream("gzip"),
    ),
  ).arrayBuffer(),
);
assertEquals(
  hex(sha(decodedState)),
  "8bce4788246a37badeecb1525544e197409441e41d2dbbfad7a0b4da61e05377",
);
const states = JSON.parse(
  new TextDecoder().decode(decodedState),
) as typeof corpus;
for (
  const key of [
    "schema",
    "coreRevision",
    "coreSha256",
    "testingHighLimits",
    "mainnetSourceLedger",
    "mainnetSourceProtocol",
    "networkPassphrase",
    "configurationMode",
  ] as const
) assertEquals(states[key], corpus[key]);
assertEquals(
  states.guestSha256,
  "2693ff8dd5551dc29b0c86725bc336876dd0495d4e0f9d4476f75e63b557b9db",
);
const frameBytes = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/mainnet-resource-frames-core-reference.json.gz",
    ),
  ),
);
assertEquals(
  hex(sha(frameBytes)),
  "0dfe660648ff40958fbf4caf73a77d80bf14ae1704a734a25e7c17f0171a8f0a",
);
const decodedFrames = new Uint8Array(
  await new Response(
    new Blob([frameBytes]).stream().pipeThrough(
      new DecompressionStream("gzip"),
    ),
  ).arrayBuffer(),
);
assertEquals(
  hex(sha(decodedFrames)),
  "0f86b219f99830e280b3b7d6e962d530775207813b1cc2f53396bf636bb86726",
);
const frames = JSON.parse(
  new TextDecoder().decode(decodedFrames),
) as typeof corpus;
for (
  const key of [
    "schema",
    "coreRevision",
    "coreSha256",
    "testingHighLimits",
    "mainnetSourceLedger",
    "mainnetSourceProtocol",
    "networkPassphrase",
    "configurationMode",
  ] as const
) assertEquals(frames[key], corpus[key]);
assertEquals(
  frames.guestSha256,
  "9de26c93f9fabb464890fb239ef243e9237a863a550816d82a20fb3702ab9f9c",
);
const stateUpdateBytes = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/mainnet-resource-state-update-core-reference.json.gz",
    ),
  ),
);
assertEquals(
  hex(sha(stateUpdateBytes)),
  "a0c827f8345daf836f29a18892d487cda8ade81bd4b04b21a7ea0cb3b37a6af0",
);
const decodedStateUpdates = new Uint8Array(
  await new Response(
    new Blob([stateUpdateBytes]).stream().pipeThrough(
      new DecompressionStream("gzip"),
    ),
  ).arrayBuffer(),
);
assertEquals(
  hex(sha(decodedStateUpdates)),
  "5e70fb8316b6a9a9e07ce01fd211b2bf25cadbff22f0fb875121e1dbc4368936",
);
const stateUpdates = JSON.parse(
  new TextDecoder().decode(decodedStateUpdates),
) as typeof corpus;
for (
  const key of [
    "schema",
    "coreRevision",
    "coreSha256",
    "testingHighLimits",
    "mainnetSourceLedger",
    "mainnetSourceProtocol",
    "networkPassphrase",
    "configurationMode",
    "guestSha256",
  ] as const
) assertEquals(stateUpdates[key], states[key]);
const memoryBytes = await Deno.readFile(
  new URL(import.meta.resolve(
    "colibri-internal/env-engine/fixtures/mainnet-resource-initial-memory-core-reference.json.gz",
  )),
);
assertEquals(
  hex(sha(memoryBytes)),
  "e1a9b4bcb69f5689988402bcebb817b5fc4134232b7818cd5bc45f187fc35dc7",
);
const memories = JSON.parse(
  await new Response(
    new Blob([memoryBytes]).stream().pipeThrough(
      new DecompressionStream("gzip"),
    ),
  ).text(),
) as typeof corpus;
for (
  const key of [
    "schema",
    "coreRevision",
    "coreSha256",
    "testingHighLimits",
    "mainnetSourceLedger",
    "mainnetSourceProtocol",
    "networkPassphrase",
    "configurationMode",
    "guestSha256",
  ] as const
) assertEquals(memories[key], structures[key]);
for (const context of Object.values(memories.contexts)) {
  // Upload and creation have different resource costs. Keep both transitions:
  // the largest accepted upload is not a promise of successful creation.
  assertEquals(
    context.cases.map((row) => [row.name, row.coreStatus]),
    [
      ["initial-memory-pages-0/invoke", "SUCCESS"],
      ["initial-memory-pages-10/invoke", "SUCCESS"],
      ["initial-memory-pages-633/create", "FAILED"],
      ["initial-memory-pages-634/create", "FAILED"],
      ["initial-memory-pages-635/upload", "FAILED"],
      ["initial-memory-pages-636/upload", "FAILED"],
    ],
  );
}
const contexts = [
  corpus,
  updates,
  structures,
  states,
  frames,
  stateUpdates,
  memories,
]
  .flatMap((data) =>
    Object.entries(data.contexts).map(([id, context]) => ({
      id,
      context,
      guestSha256: data.guestSha256,
    }))
  );
assertEquals(contexts.length, 28);
assertEquals(new Set(contexts.map((context) => context.id)).size, 28);
const allCases = contexts.flatMap(({ context }) => context.cases);
assertEquals(allCases.length, 414);
assertEquals(new Set(allCases.map((c) => `${c.protocol}:${c.name}`)).size, 414);
assertEquals(allCases.flatMap((c) => c.preparation ?? []).length, 188);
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

async function applyAndCompare(env: Env, row: Witness) {
  const before = xdr.LedgerEntry.fromXDR(row.sourceBefore, "base64");
  assert(before.data.type === "account");
  const address = StrKey.encodeEd25519PublicKey(
    before.data.value.accountId.value.toBytes(),
  );
  assertEquals((await env.accounts.get(address))?.toXDR(), before.toXDR());
  const closed = xdr.LedgerHeader.fromXDR(row.closedHeaderXdr, "base64");
  assertEquals(closed.ledgerVersion, row.protocol);
  await env.testing.ledger.set({
    sequence: closed.ledgerSeq,
    timestamp: closed.scpValue.closeTime,
  });
  if (row.configurationBefore) {
    const entries = row.configurationBefore.map((encoded) =>
      xdr.LedgerEntry.fromXDR(encoded, "base64")
    );
    assertEquals(entries.length, 19);
    await env.testing.network.loadConfiguration({
      configSettingEntries: entries.map((entry) => {
        assert(entry.data.type === "configSetting");
        return entry.data.value;
      }),
      ledgerEntries: entries,
      provenance: {
        label: "Original Core configuration before application",
        ledger: closed.ledgerSeq - 1,
      },
    });
  }
  const envelope = xdr.TransactionEnvelope.fromXDR(row.envelopeXdr, "base64");
  assertEquals(hex(sha(envelope.toXDR())), row.envelopeSha256);
  const applied = await env.transactions.apply(envelope);
  assert(applied.phase === "applied", "original Core witness was included");
  assertEquals(applied.success, row.coreStatus === "SUCCESS");
  assertEquals(applied.transactionResult.toXDR("base64"), row.coreResultXdr);
  assertEquals(
    (await env.accounts.get(address))?.toXDR("base64"),
    row.sourceAfter,
  );
  const meta = xdr.TransactionMeta.fromXDR(row.coreMetaXdr, "base64");
  assert(meta.type === "v4");
  assertEquals(
    applied.events.map((event) => event.toXDR("base64")),
    meta.value.operations.flatMap((operation) =>
      operation.events.map((event) => event.toXDR("base64"))
    ),
  );
  assertEquals(
    applied.returnValue?.toXDR("base64") ?? null,
    meta.value.sorobanMeta?.returnValue?.toXDR("base64") ?? null,
  );
  const outputBytes = meta.value.operations.reduce(
    (sum, operation) =>
      sum + operation.events.reduce((n, event) => n + event.toXDR().length, 0),
    meta.value.sorobanMeta?.returnValue?.toXDR().length ?? 0,
  );
  if (
    ["event-bytes-16300", "combined-output-8148-8152", "return-bytes-16376"]
      .includes(row.name)
  ) {
    assertEquals(outputBytes, 16_384, "exact native XDR output maximum");
  }
  if (
    ["event-bytes-16296", "combined-output-8148-8148", "return-bytes-16372"]
      .includes(row.name)
  ) {
    assertEquals(outputBytes, 16_380, "nearest lower aligned XDR size");
  }
  if (!applied.success) {
    assertEquals(applied.events, []);
    assertEquals(applied.effects, []);
  }
  const keys = row.storageKeys.map((key) =>
    xdr.LedgerKey.fromXDR(key, "base64")
  );
  assertEquals(row.storageAfter.length, keys.length * 2);
  // The 200-write resource boundary also has TTL witnesses. Keep each
  // inspection below the independent public read API's 200-key limit.
  for (let offset = 0; offset < keys.length; offset += 100) {
    const views = await env.storage.inspect(keys.slice(offset, offset + 100));
    for (let local = 0; local < views.length; local++) {
      const index = offset + local;
      const view = views[local];
      const expected = row.storageAfter[index];
      assertEquals(view.state, expected ? "live" : "missing");
      if (view.state === "live") {
        assertEquals(view.entry.toXDR("base64"), expected);
        assertEquals(
          view.ttlEntry?.toXDR("base64") ?? null,
          row.storageAfter[index + keys.length],
        );
      }
    }
  }
  assertEquals(envelope.toXDR("base64"), row.envelopeXdr);
  assertEquals(env.inspect().config.envelope_auth, "enforce");
  assertEquals(env.inspect().config.contract_auth, "enforce");
}

for (const { id, context, guestSha256 } of contexts) {
  const profile = profiles.find((p) => p.protocol === context.protocol);
  assert(profile);
  describe(`Included Core resource execution ${id}`, () => {
    let env: Env;
    let baseline: Awaited<ReturnType<Env["snapshots"]["capture"]>>;
    beforeAll(async () => {
      if (context.kind === "per-case-module") {
        assertEquals(context.metadataSourceGuestSha256, guestSha256);
        assertEquals(context.setup, []);
      } else {
        assertEquals(context.guestSha256, guestSha256);
        assertEquals(
          context.setup.map((r) => r.name),
          context.kind === "distinct-contract-chain"
            ? [
              "setup-upload",
              ...Array.from(
                { length: 100 },
                (_, index) => `setup-create-${99 - index}`,
              ),
            ]
            : ["setup-upload", "setup-create"],
        );
      }
      const header = xdr.LedgerHeader.fromXDR(context.headerXdr, "base64");
      assertEquals(header.ledgerVersion, context.protocol);
      env = await Env.create({
        profile,
        networkPassphrase: corpus.networkPassphrase,
      });
      await env.testing.network.configure({
        base_fee: BigInt(header.baseFee),
        base_reserve: BigInt(header.baseReserve),
      });
      const entries = context.configuration.map((entry) =>
        xdr.LedgerEntry.fromXDR(entry, "base64")
      );
      assertEquals(entries.length, 19);
      await env.testing.network.loadConfiguration({
        configSettingEntries: entries.map((entry) => {
          assert(entry.data.type === "configSetting");
          return entry.data.value;
        }),
        ledgerEntries: entries,
        provenance: {
          label: "Recorded Core resource execution and dynamic state window",
          ledger: header.ledgerSeq,
        },
      });
      // Only original account prestates are imported. Real signed upload and
      // creation establish code/instance state; successful poststate is never
      // imported to make the subsequent invocation pass.
      const firstCase = context.cases[0];
      const originalSource = firstCase.preparation?.[0] ?? firstCase;
      const originalAccounts = context.setup.length
        ? [context.setup[0], originalSource]
        : [originalSource];
      for (const row of originalAccounts) {
        await env.accounts.import(
          xdr.LedgerEntry.fromXDR(row.sourceBefore, "base64"),
        );
      }
      for (const row of context.setup) await applyAndCompare(env, row);
      baseline = await env.snapshots.capture();
    });
    afterAll(async () => {
      await env?.dispose();
    });
    for (const row of context.cases) {
      it(row.name, async () => {
        assertEquals(row.protocol, context.protocol);
        await env.snapshots.restore(baseline);
        for (const preparation of row.preparation ?? []) {
          assertEquals(preparation.coreStatus, "SUCCESS");
          await applyAndCompare(env, preparation);
        }
        await applyAndCompare(env, row);
      });
    }
  });
}
