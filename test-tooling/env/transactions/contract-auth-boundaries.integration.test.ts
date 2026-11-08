/** Contract policy isolation and custom-account credentials through real hosts. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { host28Engine } from "@colibri/test-ledger-engines";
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
  xdr,
} from "stellar-sdk";
import { Env } from "@/env/env.ts";
import * as ERROR from "@/env/error.ts";
import { b64 } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import type { AccountFixture } from "@/env/accounts/types.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const guest = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
const privateRoot = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const profiles = privateRoot
  ? await Promise.all(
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
        return createEngineProfile(manifest, () =>
          Promise.resolve(b64(compressed)));
      },
    ),
  )
  : [host28Engine, currentEngine];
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

async function walletTransaction(
  env: Env,
  payer: AccountFixture,
  app: Contract,
  wallet: string,
  proof: number,
  value: number,
) {
  const before = await account(env, payer);
  const requested = app.call("admin_put", address(wallet), u(value));
  const builder = (operation: xdr.Operation) =>
    new TransactionBuilder(
      new Account(payer.address, before.seqNum.toString()),
      { networkPassphrase: env.networkPassphrase, fee: "100" },
    ).addOperation(operation).setTimeout(30);
  const simulated = await env.transactions.simulate(
    builder(requested).build().toEnvelope(),
  );
  assertEquals(simulated.auth.length, 1);
  const auth = await authorizeEntry(
    simulated.auth[0],
    () => Promise.resolve({ signatureScVal: u(proof) }),
    env.ledger.info().sequence + 20,
    env.networkPassphrase,
  );
  assert(requested.body.type === "invokeHostFunction");
  const operation = Operation.invokeHostFunction({
    func: requested.body.value.hostFunction,
    auth: [auth],
  });
  const resources = simulated.transactionData.resources;
  const data = new SorobanDataBuilder(simulated.transactionData)
    .setResources(
      Math.max(resources.instructions, 25_000_000),
      resources.diskReadBytes,
      resources.writeBytes,
    )
    .setResourceFee((simulated.resourceFee + 1_000_000n).toString());
  const tx = builder(operation).setSorobanData(data.build()).build();
  tx.sign(payer.keypair);
  return { tx, auth };
}

for (const profile of profiles) {
  describe(`Contract authorization boundaries on protocol ${profile.protocol}`, () => {
    it("keeps bypass authority isolated across snapshot, fork and reset", async () => {
      const bypass = await Env.create({
        profile,
        seed: "contract-policy-isolation",
        auth: { contract: "bypass" },
      });
      const strict = await Env.create({
        profile,
        seed: "contract-policy-isolation",
      });
      let fork: Env | undefined;
      try {
        const created = await bypass.accounts.create({
          balanceStroops: 50_000_000n,
        });
        const bypassSnapshot = await bypass.snapshots.capture();
        const exported = await bypass.snapshots.export(bypassSnapshot);
        const imported = await bypass.snapshots.import(exported);
        assertEquals(imported.bytes, bypassSnapshot.bytes);
        fork = await bypass.snapshots.fork(imported);
        assertEquals(fork.auth, { envelope: "enforce", contract: "bypass" });
        assertEquals(fork.inspect().config.contract_auth, "bypass");
        const forkOnly = await fork.accounts.create({
          balanceStroops: 50_000_000n,
        });
        assertEquals(await bypass.accounts.get(forkOnly.address), undefined);
        const strictSnapshot = await strict.snapshots.capture();
        for (
          const perform of [
            () => strict.snapshots.import(exported),
            () => strict.snapshots.restore(bypassSnapshot),
            () => strict.snapshots.fork(bypassSnapshot),
          ]
        ) {
          await assertRejects(perform, ERROR.SnapshotError);
          assertEquals(
            (await strict.snapshots.capture()).bytes,
            strictSnapshot.bytes,
          );
        }
        for (
          const perform of [
            () => bypass.snapshots.import(strictSnapshot.bytes),
            () => bypass.snapshots.restore(strictSnapshot),
            () => bypass.snapshots.fork(strictSnapshot),
          ]
        ) {
          await assertRejects(perform, ERROR.SnapshotError);
          assertEquals(
            (await bypass.snapshots.capture()).bytes,
            bypassSnapshot.bytes,
          );
        }
        await bypass.reset();
        assertEquals(bypass.auth, { envelope: "enforce", contract: "bypass" });
        assertEquals(bypass.inspect().config.contract_auth, "bypass");
        assertEquals(await bypass.accounts.get(created.address), undefined);
        await bypass.snapshots.restore(imported);
        assertEquals(
          (await bypass.snapshots.capture()).bytes,
          bypassSnapshot.bytes,
        );
        assertEquals(strict.auth, { envelope: "enforce", contract: "enforce" });
        assertEquals(strict.inspect().config.contract_auth, "enforce");
      } finally {
        await fork?.dispose();
        await strict.dispose();
        await bypass.dispose();
      }
    });

    for (const contract of ["enforce", "bypass"] as const) {
      it(`${contract} contract policy handles a rejecting custom-account proof`, async () => {
        const env = await Env.create({ profile, auth: { contract } });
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
          const before = await account(env, payer);
          const { tx, auth } = await walletTransaction(
            env,
            payer,
            new Contract(app.address),
            wallet.address,
            41,
            31,
          );
          const originalAuth = auth.toXDR();
          const originalEnvelope = tx.toXDR();
          const result = await env.transactions.apply(tx.toEnvelope());
          assert(
            result.phase === "applied",
            JSON.stringify(result.packet.meta),
          );
          assertEquals(result.success, contract === "bypass");
          assertEquals(result.auth.map((entry) => entry.toXDR()), [
            originalAuth,
          ]);
          assertEquals(tx.toXDR(), originalEnvelope);
          assertEquals((await account(env, payer)).seqNum, before.seqNum + 1n);
          assertEquals(
            (await account(env, payer)).balance,
            before.balance - result.fees.charged,
          );
          assertEquals(result.changes.some(nonceChange), false);
          if (contract === "enforce") {
            assertEquals(result.transactionResult.result.type, "txFailed");
            assertEquals(result.changes, []);
            assertEquals(result.events, []);
            const valid = await walletTransaction(
              env,
              payer,
              new Contract(app.address),
              wallet.address,
              42,
              32,
            );
            const accepted = await env.transactions.apply(
              valid.tx.toEnvelope(),
            );
            assert(
              accepted.phase === "applied" && accepted.success,
              JSON.stringify(accepted.packet.meta),
            );
            assertEquals(accepted.changes.some(nonceChange), true);
          } else {
            assertEquals(result.packet.meta.contractAuth, "bypass");
            const mocked = result.packet.meta.mockedAuth;
            assert(Array.isArray(mocked));
            assertEquals(mocked.length, 1);
            const item = mocked[0] as Record<string, unknown>;
            assertEquals(item.verified, false);
            assert(typeof item.address === "number");
            assertEquals(
              Address.fromScAddress(
                xdr.ScAddress.fromXDR(result.packet.blobs[item.address]),
              ).toString(),
              wallet.address,
            );
          }
          assertEquals(
            (await env.contracts.simulate({
              contract: app.address,
              method: "get",
            })).value,
            contract === "enforce" ? 32 : 31,
          );
        } finally {
          await env.dispose();
        }
      });
    }
  });
}
