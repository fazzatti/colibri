/** Permanent full-wrapper Core fee-bump byte and proof-domain boundaries. */
import { assert, assertEquals } from "@std/assert";
import { Env } from "@/env/env.ts";
import { b64, hex, sha } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import { host28Engine } from "@colibri/test-ledger-engines";
import { Keypair, StrKey, xdr } from "stellar-sdk";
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
  innerEnvelopeBytes: number;
  innerSignatures: number;
  outerSignatures: number;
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
  accountFixture: { sourceAfter: string };
}
const packed = await Deno.readFile(
  new URL(
    import.meta.resolve(
      "colibri-internal/env-engine/fixtures/mainnet-resource-fee-bump-size-core-reference.json.gz",
    ),
  ),
);
assertEquals(
  hex(sha(packed)),
  "9712d2ddd3f8a64e2ee21d5243c9d64a088d3efeef32c353636a8bffe3d99563",
);
const decoded = new Uint8Array(
  await new Response(
    new Blob([packed]).stream().pipeThrough(new DecompressionStream("gzip")),
  ).arrayBuffer(),
);
assertEquals(
  hex(sha(decoded)),
  "cc3d11877a6dc1b5a2d04fa39ceaeff7cafd7f1b921220729a83fa42bf59e20f",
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
assertEquals(corpus.executionKind, "full-fee-bump-size");
const contexts = Object.entries(corpus.contexts),
  all = contexts.flatMap(([, context]) => context.cases);
assertEquals(contexts.length, 4);
assertEquals(all.length, 14);
assertEquals(new Set(all.map((row) => `${row.protocol}:${row.name}`)).size, 14);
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
      label: "Original Core full fee-bump boundary state",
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
function fullWrapper(row: Case) {
  const tx = xdr.TransactionEnvelope.fromXDR(row.envelopeXdr, "base64");
  assert(tx.type === "envelopeTypeTxFeeBump");
  assertEquals(hex(sha(tx.toXDR())), row.input.envelopeSha256);
  assertEquals(tx.toXDR().length, row.input.envelopeBytes);
  const wrapper = tx.value;
  assert(wrapper.tx.innerTx.type === "envelopeTypeTx");
  const inner = wrapper.tx.innerTx.value;
  assertEquals(
    xdr.TransactionEnvelope.envelopeTypeTx(inner).toXDR().length,
    row.input.innerEnvelopeBytes,
  );
  assertEquals(inner.signatures.length, 20);
  assertEquals(wrapper.signatures.length, 20);
  assertEquals(row.input.innerSignatures, 20);
  assertEquals(row.input.outerSignatures, 20);
  const prestate = xdr.LedgerEntry.fromXDR(row.sourceBefore, "base64");
  assert(prestate.data.type === "account");
  const account = prestate.data.value;
  assertEquals(account.thresholds.toBytes(), new Uint8Array([0, 20, 20, 20]));
  assertEquals(account.signers.length, 20);
  const keys = account.signers.map((signer) => {
    assertEquals(signer.weight, 1);
    assert(signer.key.type === "signerKeyTypeEd25519");
    return Keypair.fromPublicKey(
      StrKey.encodeEd25519PublicKey(signer.key.value.toBytes()),
    );
  });
  const actor = xdr.MuxedAccount.keyTypeEd25519(
    account.accountId.value.toBytes(),
  );
  assertEquals(wrapper.tx.feeSource.toXDR(), actor.toXDR());
  assertEquals(inner.tx.sourceAccount.toXDR(), actor.toXDR());
  const networkId = sha(new TextEncoder().encode(corpus.networkPassphrase));
  for (
    const [proofs, payload] of [
      [
        inner.signatures,
        xdr.TransactionSignaturePayloadTaggedTransaction.envelopeTypeTx(
          inner.tx,
        ),
      ],
      [
        wrapper.signatures,
        xdr.TransactionSignaturePayloadTaggedTransaction.envelopeTypeTxFeeBump(
          wrapper.tx,
        ),
      ],
    ] as const
  ) {
    const message = sha(
      new xdr.TransactionSignaturePayload({
        networkId,
        taggedTransaction: payload,
      }).toXDR(),
    );
    const used = new Set<string>();
    for (const proof of proofs) {
      const raw = proof.toXdrObject();
      const signer = keys.find((key) =>
        hex(key.signatureHint()) === hex(raw.hint) &&
        key.verify(message, raw.signature)
      );
      assert(
        signer,
        "every proof must match a real required signer in its original domain",
      );
      assert(
        !used.has(signer.publicKey()),
        "no unused/duplicate signature padding",
      );
      used.add(signer.publicKey());
    }
    assertEquals(used.size, 20);
  }
  assertEquals(inner.tx.operations.length, 1);
  const operation = inner.tx.operations[0];
  assert(operation.body.type === "invokeHostFunction");
  const host = operation.body.value.hostFunction;
  assert(host.type === "hostFunctionTypeUploadContractWasm");
  assertEquals(host.value.length, row.input.wasmBytes);
  assertEquals(hex(sha(host.value)), row.input.wasmSha256);
  assert(WebAssembly.validate(new Uint8Array(host.value)));
  assert(
    row.input.wasmBytes + 100 <= 131072,
    "code-entry size cannot mask wrapper counting",
  );
}
for (const [id, context] of contexts) {
  const profile = profiles.find((p) => p.protocol === context.protocol);
  assert(profile);
  describe(`Original Core full fee-bump bytes ${id}`, () => {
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
      // Import actual Core account-fixture prestate; no target poststate.
      assert(
        context.cases.every((row) =>
          row.sourceBefore === context.accountFixture.sourceAfter
        ),
      );
      // Every code entry starts absent; keep the complete original wrapper.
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
        fullWrapper(row);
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
