/** Nonce and expiry remain scoped to the explicitly selected auth policy. */
import { assert, assertEquals } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Address,
  authorizeEntry,
  Contract,
  nativeToScVal,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  type xdr,
} from "stellar-sdk";
import { Env } from "@/env/env.ts";
import { b64 } from "@/env/engine/codec.ts";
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
const u = (value: number) => nativeToScVal(value, { type: "u32" });
const address = (value: string) => Address.fromString(value).toScVal();

async function account(env: Env, fixture: AccountFixture) {
  const entry = await env.accounts.get(fixture.address);
  assert(entry?.data.type === "account");
  return entry.data.value;
}

function nonceChange(change: xdr.LedgerEntryChange): boolean {
  if (change.type === "ledgerEntryRemoved") {
    return change.value.type === "contractData" &&
      change.value.value.key.type === "scvLedgerKeyNonce";
  }
  if (
    change.type === "ledgerEntryCreated" ||
    change.type === "ledgerEntryUpdated" ||
    change.type === "ledgerEntryState"
  ) {
    return change.value.data.type === "contractData" &&
      change.value.data.value.key.type === "scvLedgerKeyNonce";
  }
  return false;
}

async function preparedCall(
  env: Env,
  payer: AccountFixture,
  app: Contract,
  wallet: string,
  proof: number,
  expiry: number,
  signed: boolean,
) {
  const requested = app.call("admin_put", address(wallet), u(31));
  const builder = async (operation: xdr.Operation) =>
    new TransactionBuilder(
      new Account(payer.address, (await account(env, payer)).seqNum.toString()),
      { networkPassphrase: env.networkPassphrase, fee: "100" },
    ).addOperation(operation).setTimeout(30);
  const simulated = await env.transactions.simulate(
    (await builder(requested)).build().toEnvelope(),
  );
  assertEquals(simulated.auth.length, 1);
  const auth = await authorizeEntry(
    simulated.auth[0],
    () => Promise.resolve({ signatureScVal: u(proof) }),
    expiry,
    env.networkPassphrase,
  );
  const resources = simulated.transactionData.resources;
  const data = new SorobanDataBuilder(simulated.transactionData)
    .setResources(
      Math.max(resources.instructions, 25_000_000),
      resources.diskReadBytes,
      resources.writeBytes,
    )
    .setResourceFee((simulated.resourceFee + 1_000_000n).toString())
    .build();
  assert(requested.body.type === "invokeHostFunction");
  const operation = Operation.invokeHostFunction({
    func: requested.body.value.hostFunction,
    auth: [auth],
  });
  return {
    auth,
    async build() {
      const tx = (await builder(operation)).setSorobanData(data).build();
      if (signed) tx.sign(payer.keypair);
      assertEquals(tx.signatures.length, signed ? 1 : 0);
      return tx;
    },
  };
}

function checkFailure(receipt: AppliedTransactionReceipt, expected: string) {
  assertEquals(receipt.success, false);
  assertEquals(receipt.transactionResult.result.type, "txFailed");
  assertEquals(diagnostic(receipt.packet).split("\n")[0], expected);
  assertEquals(receipt.changes, []);
  assertEquals(receipt.events, []);
}

function hasDiagnostic(receipt: AppliedTransactionReceipt, message: string) {
  return receipt.diagnostics.some((event) => {
    const data = event.event.body.value.data;
    return data.type === "scvVec" && !!data.value &&
      data.value.some((item) =>
        item.type === "scvString" && item.value === message
      );
  });
}

async function checkFeeAndSequence(
  env: Env,
  payer: AccountFixture,
  before: Awaited<ReturnType<typeof account>>,
  receipt: AppliedTransactionReceipt,
) {
  const after = await account(env, payer);
  assertEquals(after.seqNum, before.seqNum + 1n);
  assertEquals(after.balance, before.balance - receipt.fees.charged);
}

for (const profile of profiles) {
  describe(`Contract nonce policy on protocol ${profile.protocol}`, () => {
    it("keeps bad proofs, expiry and nonce replay enforced with envelope bypass", async () => {
      const env = await Env.create({
        profile,
        auth: { envelope: "bypass", contract: "enforce" },
      });
      try {
        const payer = await env.accounts.create({
          balanceStroops: 1000_0000000n,
        });
        const code = await env.contracts.install(guest);
        const wallet = await env.contracts.deploy({ code });
        const app = await env.contracts.deploy({ code });
        await env.contracts.invoke({
          contract: app.address,
          method: "init_admin",
          args: [address(wallet.address)],
        });
        const contract = new Contract(app.address);
        const value = async () =>
          (await env.contracts.simulate({
            contract: app.address,
            method: "get",
          })).value;
        for (
          const [proof, expiry, expected, message] of [
            [
              41,
              env.ledger.info().sequence + 20,
              "HostError: Error(Auth, InvalidAction)",
              "failed account authentication with error",
            ],
            [
              42,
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
            wallet.address,
            proof,
            expiry,
            false,
          );
          const before = await account(env, payer);
          const result = await env.transactions.apply(
            (await call.build()).toEnvelope(),
          );
          assert(result.phase === "applied");
          checkFailure(result, expected);
          assert(hasDiagnostic(result, message), `missing ${message}`);
          assertEquals(result.auth.map((entry) => entry.toXDR()), [
            call.auth.toXDR(),
          ]);
          assertEquals(result.changes.some(nonceChange), false);
          await checkFeeAndSequence(env, payer, before, result);
          assertEquals(await value(), 0);
        }

        const valid = await preparedCall(
          env,
          payer,
          contract,
          wallet.address,
          42,
          env.ledger.info().sequence + 20,
          false,
        );
        let before = await account(env, payer);
        const accepted = await env.transactions.apply(
          (await valid.build()).toEnvelope(),
        );
        assert(
          accepted.phase === "applied" && accepted.success,
          JSON.stringify(accepted.packet.meta),
        );
        assertEquals(accepted.changes.some(nonceChange), true);
        assertEquals(accepted.auth.map((entry) => entry.toXDR()), [
          valid.auth.toXDR(),
        ]);
        await checkFeeAndSequence(env, payer, before, accepted);
        assertEquals(await value(), 31);

        before = await account(env, payer);
        const replay = await env.transactions.apply(
          (await valid.build()).toEnvelope(),
        );
        assert(replay.phase === "applied");
        checkFailure(replay, "HostError: Error(Auth, ExistingValue)");
        assert(hasDiagnostic(replay, "nonce already exists for address"));
        assertEquals(replay.auth.map((entry) => entry.toXDR()), [
          valid.auth.toXDR(),
        ]);
        assertEquals(replay.changes.some(nonceChange), false);
        await checkFeeAndSequence(env, payer, before, replay);
        assertEquals(await value(), 31);
      } finally {
        await env.dispose();
      }
    });

    it("records expired rejecting proof as unverified and consumes no nonce in contract bypass", async () => {
      const env = await Env.create({ profile, auth: { contract: "bypass" } });
      try {
        const payer = await env.accounts.create({
          balanceStroops: 1000_0000000n,
        });
        const code = await env.contracts.install(guest);
        const wallet = await env.contracts.deploy({ code });
        const app = await env.contracts.deploy({ code });
        await env.contracts.invoke({
          contract: app.address,
          method: "init_admin",
          args: [address(wallet.address)],
        });
        const call = await preparedCall(
          env,
          payer,
          new Contract(app.address),
          wallet.address,
          41,
          env.ledger.info().sequence - 1,
          true,
        );
        for (let i = 0; i < 2; i++) {
          const before = await account(env, payer);
          const result = await env.transactions.apply(
            (await call.build()).toEnvelope(),
          );
          assert(
            result.phase === "applied" && result.success,
            JSON.stringify(result.packet.meta),
          );
          assertEquals(result.auth.map((entry) => entry.toXDR()), [
            call.auth.toXDR(),
          ]);
          assertEquals(result.changes.some(nonceChange), false);
          assertEquals(result.packet.meta.contractAuth, "bypass");
          const mocked = result.packet.meta.mockedAuth;
          assert(Array.isArray(mocked));
          assertEquals(mocked.length, 1);
          assertEquals((mocked[0] as Record<string, unknown>).verified, false);
          await checkFeeAndSequence(env, payer, before, result);
          assertEquals(
            (await env.contracts.simulate({
              contract: app.address,
              method: "get",
            })).value,
            31,
          );
        }
      } finally {
        await env.dispose();
      }
    });
  });
}
