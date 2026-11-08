/** Envelope proofs remain independently enforced under contract-auth bypass. */
import { assert, assertEquals } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Address,
  authorizeEntry,
  Contract,
  Keypair,
  nativeToScVal,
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
import type { AccountFixture } from "@/env/accounts/types.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const privateRoot = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
assert(privateRoot, "This regression requires the verified private engines");
const guest = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
const profiles = await Promise.all(
  ([[28, "28.0.2"], [29, "29.0.1"]] as const).map(
    async ([protocol, version]) => {
      const stem = `${privateRoot}/artifacts-p${protocol}/host-${
        version.replaceAll(".", "-")
      }`;
      const manifest = JSON.parse(await Deno.readTextFile(`${stem}.json`)) as
        & EngineManifest
        & { contractAuthPolicy?: string };
      assertEquals(manifest.protocol, protocol);
      assertEquals(manifest.host, version);
      assertEquals(manifest.contractAuthPolicy, "explicit-policy-v1");
      const compressed = await Deno.readFile(`${stem}.wasm.gz`);
      return createEngineProfile(
        manifest,
        () => Promise.resolve(b64(compressed)),
      );
    },
  ),
);
const keys = [201, 202].map((seed) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(seed))
).sort((a, b) => hex(a.rawPublicKey()).localeCompare(hex(b.rawPublicKey())));
const u = (value: number) => nativeToScVal(value, { type: "u32" });
const address = (value: string) => Address.fromString(value).toScVal();

async function account(env: Env, fixture: AccountFixture) {
  const entry = await env.accounts.get(fixture.address);
  assert(entry?.data.type === "account");
  return entry.data.value;
}

async function configureWeightedAccount(env: Env, owner: AccountFixture) {
  const entry = await env.accounts.get(owner.address);
  assert(entry?.data.type === "account");
  assertEquals(entry.data.value.signers, []);
  assertEquals(entry.data.value.numSubEntries, 0);
  const object = entry.toXdrObject();
  assert(object.data.type === 0);
  object.data.account.thresholds = new Uint8Array([0, 1, 2, 2]);
  object.data.account.numSubEntries = 2;
  object.data.account.signers = keys.map((key) =>
    new xdr.Signer({
      key: xdr.SignerKey.signerKeyTypeEd25519(key.rawPublicKey()),
      weight: 1,
    }).toXdrObject()
  );
  await env.accounts.import(xdr.LedgerEntry.fromXdrObject(object), {
    onExists: "replace",
  });
  const installed = await account(env, owner);
  assertEquals(installed.thresholds.toBytes(), new Uint8Array([0, 1, 2, 2]));
  assertEquals(
    installed.signers.map((signer) => signer.toXDR("base64")),
    keys.map((key) =>
      new xdr.Signer({
        key: xdr.SignerKey.signerKeyTypeEd25519(key.rawPublicKey()),
        weight: 1,
      }).toXDR("base64")
    ),
  );
  return (await env.accounts.get(owner.address))!.toXDR();
}

function nonceKey(auth: xdr.SorobanAuthorizationEntry) {
  assert(auth.credentials.type === "sorobanCredentialsAddress");
  const credentials = auth.credentials.value;
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: credentials.address,
      key: xdr.ScVal.scvLedgerKeyNonce(
        new xdr.ScNonceKey({ nonce: credentials.nonce }),
      ),
      durability: xdr.ContractDataDurability.temporary,
    }),
  );
}

async function preparedCall(
  env: Env,
  payer: AccountFixture,
  app: Contract,
  owner: string,
  signers: readonly Keypair[],
  expiry: number,
  signedEnvelope: boolean,
) {
  const requested = app.call("admin_put", address(owner), u(31));
  const builder = async (world: Env, operation: xdr.Operation) =>
    new TransactionBuilder(
      new Account(
        payer.address,
        (await account(world, payer)).seqNum.toString(),
      ),
      {
        networkPassphrase: world.networkPassphrase,
        fee: "100",
      },
    ).addOperation(operation).setTimeout(30);
  const simulated = await env.transactions.simulate(
    (await builder(env, requested)).build().toEnvelope(),
  );
  assertEquals(simulated.auth.length, 1);
  const ordered = [...signers].sort((a, b) =>
    hex(a.rawPublicKey()).localeCompare(hex(b.rawPublicKey()))
  );
  const auth = await authorizeEntry(
    simulated.auth[0],
    (_preimage, payload) =>
      Promise.resolve({
        signatureScVal: xdr.ScVal.scvVec(ordered.map((signer) =>
          nativeToScVal({
            public_key: signer.rawPublicKey(),
            signature: signer.sign(payload),
          }, {
            type: { public_key: ["symbol", null], signature: ["symbol", null] },
          })
        )),
      }),
    expiry,
    env.networkPassphrase,
  );
  assert(auth.credentials.type === "sorobanCredentialsAddress");
  assertEquals(
    Address.fromScAddress(auth.credentials.value.address).toString(),
    owner,
  );
  const resources = simulated.transactionData.resources;
  const data = new SorobanDataBuilder(simulated.transactionData)
    .setResources(
      Math.max(resources.instructions, 25_000_000),
      resources.diskReadBytes,
      resources.writeBytes,
    )
    .setResourceFee((simulated.resourceFee + 1_000_000n).toString()).build();
  assert(requested.body.type === "invokeHostFunction");
  const operation = Operation.invokeHostFunction({
    func: requested.body.value.hostFunction,
    auth: [auth],
  });
  return {
    auth,
    key: nonceKey(auth),
    async build(world: Env) {
      const tx = (await builder(world, operation)).setSorobanData(data).build();
      if (signedEnvelope) tx.sign(payer.keypair);
      assertEquals(tx.signatures.length, signedEnvelope ? 1 : 0);
      return tx;
    },
  };
}

for (const profile of profiles) {
  describe(`Envelope proof isolation on protocol ${profile.protocol}`, () => {
    for (const envelope of ["enforce", "bypass"] as const) {
      it(`${envelope} envelope policy handles wrong and insufficient signatures independently of contract bypass`, async () => {
        const env = await Env.create({
          profile,
          auth: { envelope, contract: "bypass" },
        });
        try {
          const payer = await env.accounts.create({
            balanceStroops: 1000_0000000n,
          });
          const admin = await env.accounts.create({
            balanceStroops: 1000_0000000n,
          });
          const outsider = await env.accounts.create({
            balanceStroops: 1000_0000000n,
          });
          await configureWeightedAccount(env, payer);
          const app = await env.contracts.deploy({
            code: await env.contracts.install(guest),
          });
          await env.contracts.invoke({
            contract: app.address,
            method: "init_admin",
            args: [address(admin.address)],
          });
          const call = await preparedCall(
            env,
            payer,
            new Contract(app.address),
            admin.address,
            [admin.keypair],
            env.ledger.info().sequence + 20,
            false,
          );
          const apply = async (
            signers: readonly Keypair[],
            mustApply: boolean,
            expectedFailure?: "txBadAuth" | "opBadAuth",
          ) => {
            const before = await account(env, payer);
            const checkpoint = await env.snapshots.capture();
            const transaction = await call.build(env);
            transaction.sign(...signers);
            const receipt = await env.transactions.apply(
              transaction.toEnvelope(),
            );
            if (!mustApply) {
              assertEquals(receipt.phase, "rejected");
              const result = receipt.transactionResult.result;
              if (expectedFailure === "opBadAuth") {
                assertEquals(result.type, "txFailed");
                assert(result.type === "txFailed");
                assertEquals(result.value.length, 1);
                assertEquals(result.value[0].type, "opBadAuth");
              } else {
                assertEquals(expectedFailure, "txBadAuth");
                assertEquals(result.type, "txBadAuth");
              }
              assertEquals(
                (await env.snapshots.capture()).bytes,
                checkpoint.bytes,
              );
              assertEquals(
                (await env.storage.inspect([call.key]))[0].state,
                "missing",
              );
              return;
            }
            assert(receipt.phase === "applied");
            assertEquals(receipt.success, true);
            assertEquals(receipt.packet.meta.envelopeAuth, envelope);
            assertEquals(receipt.packet.meta.contractAuth, "bypass");
            assertEquals(receipt.auth.map((entry) => entry.toXDR()), [
              call.auth.toXDR(),
            ]);
            const mocked = receipt.packet.meta.mockedAuth;
            assert(Array.isArray(mocked));
            assertEquals(mocked.length, 1);
            assertEquals(
              (mocked[0] as Record<string, unknown>).verified,
              false,
            );
            assertEquals(
              (await account(env, payer)).seqNum,
              before.seqNum + 1n,
            );
            assertEquals(
              (await account(env, payer)).balance,
              before.balance - receipt.fees.charged,
            );
            assertEquals(
              (await env.storage.inspect([call.key]))[0].state,
              "missing",
            );
            assertEquals(
              (await env.contracts.simulate({
                contract: app.address,
                method: "get",
              })).value,
              31,
            );
          };
          for (
            const [signers, expectedFailure] of [
              [[outsider.keypair], "txBadAuth"],
              [[keys[0]], "opBadAuth"],
              [[payer.keypair], "txBadAuth"],
            ] as const
          ) {
            await apply(signers, envelope === "bypass", expectedFailure);
          }
          await apply(keys, true);
        } finally {
          await env.dispose();
        }
      });
    }
  });
}
