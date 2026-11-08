/** Permanent original-envelope Core upload and encoded code-entry boundaries. */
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
interface App {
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
  storageAfter: (string | null)[];
}
interface UploadInput {
  wasmBytes: number;
  wasmSha256: string;
  envelopeBytes: number;
  envelopeSha256: string;
}
type Case =
  & ((App & { phase: "application" }) | {
    phase: "admission";
    name: string;
    protocol: number;
    envelopeXdr: string;
    headerXdr: string;
    sourceBefore: string;
    errorXdr: string;
  })
  & { input: UploadInput };
interface Context {
  protocol: number;
  headerXdr: string;
  configuration: string[];
  cases: Case[];
}
const packed = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/mainnet-resource-upload-core-reference.json.gz",
    ),
  ),
);
assertEquals(
  hex(sha(packed)),
  "2f1b2cd89928cb13659cb3273583ed9600cb1ad2025990d47af8e9a551526222",
);
const decoded = new Uint8Array(
  await new Response(
    new Blob([packed]).stream().pipeThrough(new DecompressionStream("gzip")),
  ).arrayBuffer(),
);
assertEquals(
  hex(sha(decoded)),
  "79d242fab9d0c9e3d360ee1896fc295d766ebb0202d721e424b0539f715a715a",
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
assertEquals(corpus.executionKind, "valid-wasm-uploads");
const contexts = Object.entries(corpus.contexts),
  all = contexts.flatMap(([, context]) => context.cases);
assertEquals(contexts.length, 6);
assertEquals(all.length, 16);
assertEquals(new Set(all.map((row) => `${row.protocol}:${row.name}`)).size, 16);
assertEquals(all.filter((row) => row.phase === "admission").length, 2);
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
      label: "Original Core upload boundary state",
      ledger,
    },
  });
}
async function apply(env: Env, row: App) {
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
    assertEquals(result.events, []);
    assertEquals(result.effects, []);
  }
  const keys = row.storageKeys.map((key) =>
    xdr.LedgerKey.fromXDR(key, "base64")
  );
  assertEquals(row.storageAfter.length, keys.length * 2);
  for (let offset = 0; offset < keys.length; offset += 100) {
    const views = await env.storage.inspect(keys.slice(offset, offset + 100));
    for (let j = 0; j < views.length; j++) {
      const index = offset + j, view = views[j];
      assertEquals(view.state, row.storageAfter[index] ? "live" : "missing");
      if (view.state === "live") {
        assertEquals(view.entry.toXDR("base64"), row.storageAfter[index]);
        if (row.name === "stored-entry-at") {
          assertEquals(view.entry.toXDR().length, 131072);
        }
        if (row.name === "stored-entry-below") {
          assertEquals(view.entry.toXDR().length, 131068);
        }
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
function upload(row: Case) {
  const tx = xdr.TransactionEnvelope.fromXDR(row.envelopeXdr, "base64");
  assert(
    tx.type === "envelopeTypeTx" && tx.value.tx.ext.type === "sorobanData",
  );
  assertEquals(hex(sha(tx.toXDR())), row.input.envelopeSha256);
  assertEquals(tx.toXDR().length, row.input.envelopeBytes);
  assertEquals(tx.value.tx.operations.length, 1);
  const operation = tx.value.tx.operations[0];
  assert(operation.body.type === "invokeHostFunction");
  const host = operation.body.value.hostFunction;
  assert(host.type === "hostFunctionTypeUploadContractWasm");
  assertEquals(host.value.length, row.input.wasmBytes);
  assertEquals(hex(sha(host.value)), row.input.wasmSha256);
  assertEquals(
    WebAssembly.validate(new Uint8Array(host.value)),
    row.input.wasmBytes > 0,
  );
}
for (const [id, context] of contexts) {
  const profile = profiles.find((p) => p.protocol === context.protocol);
  assert(profile);
  describe(`Original Core upload boundaries ${id}`, () => {
    let env: Env, baseline: Awaited<ReturnType<Env["snapshots"]["capture"]>>;
    beforeAll(async () => {
      env = await Env.create({
        profile,
        networkPassphrase: corpus.networkPassphrase,
      });
      const header = xdr.LedgerHeader.fromXDR(context.headerXdr, "base64");
      await env.testing.ledger.set({
        sequence: header.ledgerSeq,
        timestamp: header.scpValue.closeTime,
      });
      await env.testing.network.configure({
        base_fee: BigInt(header.baseFee),
        base_reserve: BigInt(header.baseReserve),
      });
      await configure(env, context.configuration, header.ledgerSeq);
      // Import the original payer prestate only; every code entry starts absent.
      // No successful operation poststate or substituted envelope is installed.
      const imported = new Set<string>();
      for (const row of context.cases) {
        const entry = xdr.LedgerEntry.fromXDR(row.sourceBefore, "base64"),
          address = accountAddress(entry);
        if (!imported.has(address)) {
          await env.accounts.import(entry);
          imported.add(address);
        }
      }
      baseline = await env.snapshots.capture();
    });
    afterAll(async () => {
      await env?.dispose();
    });
    for (const row of context.cases) {
      it(row.name, async () => {
        assertEquals(row.protocol, context.protocol);
        await env.snapshots.restore(baseline);
        upload(row);
        if (row.phase === "application") await apply(env, row);
        else {
          const before = await env.snapshots.capture(),
            tx = xdr.TransactionEnvelope.fromXDR(row.envelopeXdr, "base64"),
            expected = xdr.TransactionResult.fromXDR(row.errorXdr, "base64"),
            validation = await env.transactions.validate(tx, "admission");
          assert(!validation.accepted);
          assertEquals(
            validation.transactionResult.result.toXDR(),
            expected.result.toXDR(),
          );
          assertEquals(validation.admissionFeeQuote, expected.feeCharged);
          assertEquals(validation.transactionResult.feeCharged, 0n);
          const rejected = await env.transactions.apply(tx);
          assert(rejected.phase === "rejected");
          assertEquals(
            rejected.transactionResult.result.toXDR(),
            expected.result.toXDR(),
          );
          assertEquals((await env.snapshots.capture()).bytes, before.bytes);
          assertEquals(tx.toXDR("base64"), row.envelopeXdr);
        }
      });
    }
  });
}
