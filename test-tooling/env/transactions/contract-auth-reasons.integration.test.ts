/** Exact failure causes for private contract-auth policies on submitted transactions. */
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

async function transaction(
  env: Env,
  payer: AccountFixture,
  app: Contract,
  simulatedOwner: string,
  actualOwner: string,
  value: number,
  proof?: number,
  omitWrites = false,
) {
  const before = await account(env, payer);
  const operation = (owner: string) =>
    app.call("admin_put", address(owner), u(value));
  const builder = (op: xdr.Operation) =>
    new TransactionBuilder(
      new Account(payer.address, before.seqNum.toString()),
      {
        networkPassphrase: env.networkPassphrase,
        fee: "100",
      },
    ).addOperation(op).setTimeout(30);
  const simulated = await env.transactions.simulate(
    builder(operation(simulatedOwner)).build().toEnvelope(),
  );
  let auth: xdr.SorobanAuthorizationEntry[] = [];
  if (proof !== undefined) {
    assertEquals(simulated.auth.length, 1);
    auth = [
      await authorizeEntry(
        simulated.auth[0],
        () => Promise.resolve({ signatureScVal: u(proof) }),
        env.ledger.info().sequence + 20,
        env.networkPassphrase,
      ),
    ];
  }
  const requested = operation(actualOwner);
  assert(requested.body.type === "invokeHostFunction");
  const invoke = Operation.invokeHostFunction({
    func: requested.body.value.hostFunction,
    auth,
  });
  const resources = simulated.transactionData.resources;
  const data = new SorobanDataBuilder(simulated.transactionData)
    .setResources(
      Math.max(resources.instructions, 25_000_000),
      resources.diskReadBytes,
      resources.writeBytes,
    )
    .setResourceFee((simulated.resourceFee + 1_000_000n).toString());
  if (omitWrites) data.setReadWrite([]);
  const tx = builder(invoke).setSorobanData(data.build()).build();
  tx.sign(payer.keypair);
  return { tx, auth };
}

function failure(receipt: AppliedTransactionReceipt, expected: string) {
  assertEquals(receipt.success, false);
  assertEquals(receipt.transactionResult.result.type, "txFailed");
  assertEquals(diagnostic(receipt.packet).split("\n")[0], expected);
  assertEquals(receipt.changes, []);
  assertEquals(receipt.events, []);
}

for (const profile of profiles) {
  describe(`Strict custom-account authorization on protocol ${profile.protocol}`, () => {
    it("rejects the custom account's bad proof and accepts the same proof context when valid", async () => {
      const env = await Env.create({ profile });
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
        const before = await account(env, payer);
        const invalid = await transaction(
          env,
          payer,
          contract,
          wallet.address,
          wallet.address,
          31,
          41,
        );
        const rejected = await env.transactions.apply(invalid.tx.toEnvelope());
        assert(rejected.phase === "applied");
        failure(rejected, "HostError: Error(Auth, InvalidAction)");
        // The host wraps a recoverable custom-account error as Auth/InvalidAction.
        // Its diagnostic event retains the account and original contract code.
        const nested = rejected.diagnostics.filter((event) => {
          const { topics, data } = event.event.body.value;
          const [topic, authError] = topics;
          if (
            event.inSuccessfulContractCall || topic?.type !== "scvSymbol" ||
            topic.value !== "error" || authError?.type !== "scvError" ||
            authError.value.type !== "sceAuth" ||
            authError.value.value.name !== "scecInvalidAction" ||
            data.type !== "scvVec" || !data.value || data.value.length !== 3
          ) return false;
          const [message, target, cause] = data.value;
          return message.type === "scvString" &&
            message.value === "failed account authentication with error" &&
            target.type === "scvAddress" &&
            Address.fromScAddress(target.value).toString() === wallet.address &&
            cause.type === "scvError" && cause.value.type === "sceContract" &&
            cause.value.value === 3;
        });
        assertEquals(nested.length, 1);
        assertEquals(
          rejected.auth.map((entry) => entry.toXDR()),
          invalid.auth.map((entry) => entry.toXDR()),
        );
        assertEquals(rejected.changes.some(nonceChange), false);
        assertEquals((await account(env, payer)).seqNum, before.seqNum + 1n);
        assertEquals(
          (await account(env, payer)).balance,
          before.balance - rejected.fees.charged,
        );
        assertEquals(
          (await env.contracts.simulate({
            contract: app.address,
            method: "get",
          })).value,
          0,
        );

        const valid = await transaction(
          env,
          payer,
          contract,
          wallet.address,
          wallet.address,
          32,
          42,
        );
        const accepted = await env.transactions.apply(valid.tx.toEnvelope());
        assert(
          accepted.phase === "applied" && accepted.success,
          JSON.stringify(accepted.packet.meta),
        );
        assertEquals(accepted.changes.some(nonceChange), true);
        assertEquals(
          (await env.contracts.simulate({
            contract: app.address,
            method: "get",
          })).value,
          32,
        );
      } finally {
        await env.dispose();
      }
    });
  });

  describe(`Bypass guest and footprint enforcement on protocol ${profile.protocol}`, () => {
    it("retains guest admin and declared-footprint enforcement when contract auth is bypassed", async () => {
      const env = await Env.create({ profile, auth: { contract: "bypass" } });
      try {
        const payer = await env.accounts.create({
          balanceStroops: 1000_0000000n,
        });
        const admin = await env.accounts.create({
          balanceStroops: 1000_0000000n,
        });
        const other = await env.accounts.create({
          balanceStroops: 1000_0000000n,
        });
        const app = await env.contracts.deploy({
          code: await env.contracts.install(guest),
        });
        await env.contracts.invoke({
          contract: app.address,
          method: "init_admin",
          args: [address(admin.address)],
        });
        const contract = new Contract(app.address);
        for (
          const [actualOwner, omitWrites, expected] of [
            [other.address, false, "HostError: Error(Contract, #2)"],
            [admin.address, true, "HostError: Error(Storage, ExceededLimit)"],
          ] as const
        ) {
          const before = await account(env, payer);
          const candidate = await transaction(
            env,
            payer,
            contract,
            admin.address,
            actualOwner,
            19,
            undefined,
            omitWrites,
          );
          const rejected = await env.transactions.apply(
            candidate.tx.toEnvelope(),
          );
          assert(
            rejected.phase === "applied",
            JSON.stringify(rejected.packet.meta),
          );
          failure(rejected, expected);
          assertEquals((await account(env, payer)).seqNum, before.seqNum + 1n);
          assertEquals(
            (await account(env, payer)).balance,
            before.balance - rejected.fees.charged,
          );
          assertEquals(
            (await env.contracts.simulate({
              contract: app.address,
              method: "get",
            })).value,
            0,
          );
        }
        const valid = await transaction(
          env,
          payer,
          contract,
          admin.address,
          admin.address,
          20,
        );
        const accepted = await env.transactions.apply(valid.tx.toEnvelope());
        assert(
          accepted.phase === "applied" && accepted.success,
          JSON.stringify(accepted.packet.meta),
        );
        assertEquals(
          (await env.contracts.simulate({
            contract: app.address,
            method: "get",
          })).value,
          20,
        );
      } finally {
        await env.dispose();
      }
    });
  });
}
