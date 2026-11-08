/** Task1112 disabled-master envelope thresholds through actual host application. */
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
const signers = [219, 220, 221].map((seed) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(seed))
).sort((a, b) => hex(a.rawPublicKey()).localeCompare(hex(b.rawPublicKey())));
const wrong = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(222));
const cases = [
  { name: "missing proof", keys: [], result: "txBadAuth" },
  { name: "unrelated key", keys: [wrong], result: "txBadAuth" },
  {
    name: "one signer meets low but misses medium",
    keys: [signers[0]],
    result: "opBadAuth",
  },
  {
    name: "duplicate proof cannot add weight",
    keys: [signers[0], signers[0]],
    result: "opBadAuth",
  },
  {
    name: "all three include an unused signature",
    keys: signers,
    result: "txBadAuthExtra",
  },
  {
    name: "first and second signer",
    keys: [signers[0], signers[1]],
    result: "success",
  },
  {
    name: "first and third signer",
    keys: [signers[0], signers[2]],
    result: "success",
  },
  {
    name: "second and third signer",
    keys: [signers[1], signers[2]],
    result: "success",
  },
] as const;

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

  describe(`Disabled-master 2-of-3 envelope P${protocol}`, () => {
    for (const item of cases) {
      it(item.name, async () => {
        const env = await Env.create({ profile });
        try {
          assertEquals(env.auth, { envelope: "enforce", contract: "enforce" });
          const owner = await env.accounts.create({
            balanceStroops: 1000_0000000n,
          });
          const original = await env.accounts.get(owner.address);
          assert(original?.data.type === "account");
          const object = original.toXdrObject();
          assert(object.data.type === 0);
          object.data.account.thresholds = new Uint8Array([0, 1, 2, 2]);
          object.data.account.numSubEntries = 3;
          object.data.account.signers = signers.map((key) =>
            new xdr.Signer({
              key: xdr.SignerKey.signerKeyTypeEd25519(key.rawPublicKey()),
              weight: 1,
            }).toXdrObject()
          );
          await env.accounts.import(xdr.LedgerEntry.fromXdrObject(object), {
            onExists: "replace",
          });
          const before = await env.accounts.get(owner.address);
          assert(before?.data.type === "account");
          assertEquals(
            before.data.value.thresholds.toBytes(),
            new Uint8Array([0, 1, 2, 2]),
          );
          assertEquals(before.data.value.signers.length, 3);
          const sequence = before.data.value.seqNum;
          const builder = () =>
            new TransactionBuilder(
              new Account(owner.address, sequence.toString()),
              { networkPassphrase: env.networkPassphrase, fee: "100" },
            ).addOperation(Operation.uploadContractWasm({ wasm: guest }))
              .setTimeout(0);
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
          if (item.keys.length) transaction.sign(...item.keys);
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
            assertEquals((await env.snapshots.capture()).bytes, snapshot.bytes);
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
            assertEquals(after.data.value.numSubEntries, 3);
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
  });
}
