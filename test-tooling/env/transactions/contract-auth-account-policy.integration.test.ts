/** Native G-account contract authorization, policy isolation and nonce snapshots. */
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
import { diagnostic } from "@/env/engine/diagnostic.ts";
import {
  createEngineProfile,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import type { AccountFixture } from "@/env/accounts/types.ts";
import type { AppliedTransactionReceipt } from "@/env/transactions/types.ts";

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

function hasDiagnostic(receipt: AppliedTransactionReceipt, message: string) {
  return receipt.diagnostics.some((event) => {
    const data = event.event.body.value.data;
    return (data.type === "scvString" && data.value === message) ||
      (data.type === "scvVec" && !!data.value &&
        data.value.some((item) =>
          item.type === "scvString" && item.value === message
        ));
  });
}

async function apply(
  world: Env,
  payer: AccountFixture,
  call: Awaited<ReturnType<typeof preparedCall>>,
) {
  const before = await account(world, payer);
  const result = await world.transactions.apply(
    (await call.build(world)).toEnvelope(),
  );
  assert(result.phase === "applied");
  assertEquals(result.auth.map((entry) => entry.toXDR()), [call.auth.toXDR()]);
  assertEquals((await account(world, payer)).seqNum, before.seqNum + 1n);
  assertEquals(
    (await account(world, payer)).balance,
    before.balance - result.fees.charged,
  );
  return result;
}

function checkFailure(
  result: AppliedTransactionReceipt,
  expected: string,
  message: string,
) {
  assertEquals(result.success, false);
  assertEquals(result.transactionResult.result.type, "txFailed");
  assertEquals(diagnostic(result.packet).split("\n")[0], expected);
  assert(hasDiagnostic(result, message), `missing diagnostic: ${message}`);
  assertEquals(result.changes, []);
  assertEquals(result.events, []);
}

for (const profile of profiles) {
  describe(`G-account contract auth and snapshots on protocol ${profile.protocol}`, () => {
    it("enforces the native two-signer threshold, expiry and nonce across fork and restore with envelope bypass", async () => {
      const env = await Env.create({
        profile,
        auth: { envelope: "bypass", contract: "enforce" },
      });
      let fork: Env | undefined;
      try {
        const payer = await env.accounts.create({
          balanceStroops: 1000_0000000n,
        });
        const owner = await env.accounts.create({
          balanceStroops: 1000_0000000n,
        });
        const nativeOwner = await configureWeightedAccount(env, owner);
        const app = await env.contracts.deploy({
          code: await env.contracts.install(guest),
        });
        await env.contracts.invoke({
          contract: app.address,
          method: "init_admin",
          args: [address(owner.address)],
        });
        const contract = new Contract(app.address);
        const expiry = env.ledger.info().sequence + 20;
        for (
          const [signers, until, expected, message] of [
            [
              [],
              expiry,
              "HostError: Error(Auth, InvalidAction)",
              "no account signatures found",
            ],
            [
              [keys[0]],
              expiry,
              "HostError: Error(Auth, InvalidAction)",
              "signature weight is lower than threshold",
            ],
            [
              [owner.keypair],
              expiry,
              "HostError: Error(Auth, InvalidAction)",
              "signer does not belong to account",
            ],
            [
              keys,
              env.ledger.info().sequence - 1,
              "HostError: Error(Auth, InvalidInput)",
              "signature has expired",
            ],
          ] as const
        ) {
          const call = await preparedCall(
            env,
            payer,
            contract,
            owner.address,
            signers,
            until,
            false,
          );
          assertEquals(
            (await env.storage.inspect([call.key]))[0].state,
            "missing",
          );
          const result = await apply(env, payer, call);
          checkFailure(result, expected, message);
          assertEquals(
            (await env.storage.inspect([call.key]))[0].state,
            "missing",
          );
          assertEquals(
            (await env.contracts.simulate({
              contract: app.address,
              method: "get",
            })).value,
            0,
          );
          assertEquals(
            (await env.accounts.get(owner.address))!.toXDR(),
            nativeOwner,
          );
        }

        const valid = await preparedCall(
          env,
          payer,
          contract,
          owner.address,
          keys,
          expiry,
          false,
        );
        assertEquals(
          (await env.storage.inspect([valid.key]))[0].state,
          "missing",
        );
        const accepted = await apply(env, payer, valid);
        assertEquals(accepted.success, true);
        const nonce = (await env.storage.inspect([valid.key]))[0];
        assert(nonce.state === "live");
        const checkpoint = await env.snapshots.capture();
        const imported = await env.snapshots.import(
          await env.snapshots.export(checkpoint),
        );
        fork = await env.snapshots.fork(imported);
        assertEquals(fork.auth, { envelope: "bypass", contract: "enforce" });
        assertEquals((await fork.snapshots.capture()).bytes, checkpoint.bytes);
        const replayInFork = await apply(fork, payer, valid);
        checkFailure(
          replayInFork,
          "HostError: Error(Auth, ExistingValue)",
          "nonce already exists for address",
        );
        const forkNonce = (await fork.storage.inspect([valid.key]))[0];
        assert(forkNonce.state === "live");
        assertEquals(forkNonce.entry.toXDR(), nonce.entry.toXDR());
        assertEquals((await env.snapshots.capture()).bytes, checkpoint.bytes);
        await env.reset();
        await env.snapshots.restore(imported);
        assertEquals((await env.snapshots.capture()).bytes, checkpoint.bytes);
        const replayAfterRestore = await apply(env, payer, valid);
        checkFailure(
          replayAfterRestore,
          "HostError: Error(Auth, ExistingValue)",
          "nonce already exists for address",
        );
        const restoredNonce = (await env.storage.inspect([valid.key]))[0];
        assert(restoredNonce.state === "live");
        assertEquals(restoredNonce.entry.toXDR(), nonce.entry.toXDR());
        assertEquals(
          (await env.accounts.get(owner.address))!.toXDR(),
          nativeOwner,
        );
        assertEquals(
          (await env.contracts.simulate({
            contract: app.address,
            method: "get",
          })).value,
          31,
        );
      } finally {
        await fork?.dispose();
        await env.dispose();
      }
    });

    it("keeps a rejected expired G-account proof unverified and its nonce absent across a bypass fork", async () => {
      const env = await Env.create({ profile, auth: { contract: "bypass" } });
      let fork: Env | undefined;
      try {
        const payer = await env.accounts.create({
          balanceStroops: 1000_0000000n,
        });
        const owner = await env.accounts.create({
          balanceStroops: 1000_0000000n,
        });
        const nativeOwner = await configureWeightedAccount(env, owner);
        const app = await env.contracts.deploy({
          code: await env.contracts.install(guest),
        });
        await env.contracts.invoke({
          contract: app.address,
          method: "init_admin",
          args: [address(owner.address)],
        });
        const call = await preparedCall(
          env,
          payer,
          new Contract(app.address),
          owner.address,
          [owner.keypair],
          env.ledger.info().sequence - 1,
          true,
        );
        assertEquals(
          (await env.storage.inspect([call.key]))[0].state,
          "missing",
        );
        const accepted = await apply(env, payer, call);
        assertEquals(accepted.success, true);
        assertEquals(accepted.packet.meta.contractAuth, "bypass");
        const mocked = accepted.packet.meta.mockedAuth;
        assert(Array.isArray(mocked));
        assertEquals(mocked.length, 1);
        assertEquals((mocked[0] as Record<string, unknown>).verified, false);
        assertEquals(
          (await env.storage.inspect([call.key]))[0].state,
          "missing",
        );
        assertEquals(
          (await env.accounts.get(owner.address))!.toXDR(),
          nativeOwner,
        );
        const checkpoint = await env.snapshots.capture();
        fork = await env.snapshots.fork(checkpoint);
        assertEquals(fork.auth, { envelope: "enforce", contract: "bypass" });
        const repeated = await apply(fork, payer, call);
        assertEquals(repeated.success, true);
        assertEquals(
          (await fork.storage.inspect([call.key]))[0].state,
          "missing",
        );
        assertEquals((await env.snapshots.capture()).bytes, checkpoint.bytes);
        assertEquals(
          (await env.contracts.simulate({
            contract: app.address,
            method: "get",
          })).value,
          31,
        );
      } finally {
        await fork?.dispose();
        await env.dispose();
      }
    });
  });
}
