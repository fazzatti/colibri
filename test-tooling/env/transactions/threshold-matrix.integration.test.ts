/** Task1112 master/threshold boundary matrix through real enforcing application. */
import { assert, assertEquals } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { Env } from "@/env/env.ts";
import { envelopeThresholdCases } from "colibri-internal/tests/env/envelope-threshold-cases.ts";
import { b64, hex } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  type EngineManifest,
} from "@/env/engine/profiles.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
assert(root, "This regression requires the qualified private engines");
const guest = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
const keyPool = Array.from(
  { length: 20 },
  (_, index) =>
    Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(219 + index)),
);
const wrong = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(217));

for (const [protocol, version] of [[28, "28.0.2"], [29, "29.0.1"]] as const) {
  const stem = `${root}/artifacts-p${protocol}/host-${
    version.replaceAll(".", "-")
  }`;
  const manifest = JSON.parse(await Deno.readTextFile(`${stem}.json`)) as
    & EngineManifest
    & { contractAuthPolicy?: string };
  assertEquals(manifest.protocol, protocol);
  assertEquals(manifest.host, version);
  assertEquals(manifest.contractAuthPolicy, "explicit-policy-v1");
  const compressed = await Deno.readFile(`${stem}.wasm.gz`);
  const profile = createEngineProfile(
    manifest,
    () => Promise.resolve(b64(compressed)),
  );

  describe(`Envelope threshold matrix P${protocol}`, () => {
    for (const matrix of envelopeThresholdCases) {
      const signers = keyPool.slice(0, matrix.signerWeights.length).sort((
        a,
        b,
      ) => hex(a.rawPublicKey()).localeCompare(hex(b.rawPublicKey())));
      const activeSigners = signers.map((key, index) => ({
        key,
        weight: matrix.signerWeights[index],
      })).filter((item) => item.weight > 0);
      for (const item of matrix.proofs) {
        it(`${matrix.name}: ${item.name}`, async () => {
          const env = await Env.create({ profile });
          try {
            assertEquals(env.auth, {
              envelope: "enforce",
              contract: "enforce",
            });
            const owner = await env.accounts.create({
              balanceStroops: 1000_0000000n,
            });
            const original = await env.accounts.get(owner.address);
            assert(original?.data.type === "account");
            const object = original.toXdrObject();
            assert(object.data.type === 0);
            object.data.account.thresholds = new Uint8Array([
              matrix.masterWeight,
              ...matrix.thresholds,
            ]);
            object.data.account.numSubEntries = activeSigners.length;
            object.data.account.signers = activeSigners.map(({ key, weight }) =>
              new xdr.Signer({
                key: xdr.SignerKey.signerKeyTypeEd25519(key.rawPublicKey()),
                weight,
              }).toXdrObject()
            );
            await env.accounts.import(xdr.LedgerEntry.fromXdrObject(object), {
              onExists: "replace",
            });
            const before = await env.accounts.get(owner.address);
            assert(before?.data.type === "account");
            assertEquals(
              before.data.value.thresholds.toBytes(),
              new Uint8Array([matrix.masterWeight, ...matrix.thresholds]),
            );
            assertEquals(
              before.data.value.signers.length,
              activeSigners.length,
            );
            const sequence = before.data.value.seqNum;
            const builder = () => {
              const builder = new TransactionBuilder(
                new Account(owner.address, sequence.toString()),
                { networkPassphrase: env.networkPassphrase, fee: "100" },
              ).addOperation(
                matrix.operation === "restore"
                  ? Operation.restoreFootprint({})
                  : Operation.uploadContractWasm({ wasm: guest }),
              )
                .setTimeout(0);
              return matrix.operation === "restore"
                ? builder.setSorobanData(new SorobanDataBuilder().build())
                : builder;
            };
            const snapshot = await env.snapshots.capture();
            const simulated = await env.transactions.simulate(
              builder().build().toEnvelope(),
            );
            assertEquals(simulated.auth, []);
            assertEquals((await env.snapshots.capture()).bytes, snapshot.bytes);
            const data = new SorobanDataBuilder(simulated.transactionData)
              .setResourceFee((simulated.resourceFee + 1_000_000n).toString())
              .build();
            const transaction = builder().setSorobanData(data).build();
            const keys = item.keys.map((key) =>
              typeof key === "number"
                ? signers[key]
                : key === "master"
                ? owner.keypair
                : wrong
            );
            assert(keys.every(Boolean));
            if (keys.length) transaction.sign(...keys);
            const wire = transaction.toEnvelope().toXDR("base64");
            const receipt = await env.transactions.apply(
              transaction.toEnvelope(),
            );
            assertEquals(transaction.toEnvelope().toXDR("base64"), wire);
            if (item.result !== "success") {
              assertEquals(receipt.phase, "rejected");
              const result = receipt.transactionResult.result;
              if (item.result === "opBadAuth") {
                assertEquals(result.type, "txFailed");
                assert(result.type === "txFailed");
                assertEquals(result.value.length, 1);
                assertEquals(result.value[0].type, "opBadAuth");
              } else assertEquals(result.type, item.result);
              assertEquals(
                (await env.snapshots.capture()).bytes,
                snapshot.bytes,
              );
            } else {
              assert(receipt.phase === "applied");
              assertEquals(receipt.success, true);
              const after = await env.accounts.get(owner.address);
              assert(after?.data.type === "account");
              assertEquals(
                after.data.value.seqNum,
                before.data.value.seqNum + 1n,
              );
              assertEquals(
                after.data.value.balance,
                before.data.value.balance - receipt.fees.charged,
              );
              assertEquals(after.data.value.signers, before.data.value.signers);
              assertEquals(
                after.data.value.thresholds,
                before.data.value.thresholds,
              );
              assertEquals(
                after.data.value.numSubEntries,
                activeSigners.length,
              );
              const committed = await env.snapshots.capture();
              const restored = await Env.create({ profile });
              try {
                await restored.snapshots.restore(committed);
                assertEquals(
                  (await restored.accounts.get(owner.address))?.toXDR(),
                  after.toXDR(),
                );
                assertEquals(
                  (await restored.snapshots.capture()).bytes,
                  committed.bytes,
                );
              } finally {
                await restored.dispose();
              }
            }
          } finally {
            await env.dispose();
          }
        });
      }
    }
  });
}
