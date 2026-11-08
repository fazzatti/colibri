import { assert, assertEquals, assertRejects } from "@std/assert";
import { type Call, currentEngine, Env } from "@colibri/test-tooling/env";
import { host28Engine } from "@colibri/test-ledger-engines";
import { StellarAsset, StellarAssetContract } from "@colibri/core/assets";
import { Address, Asset, type Keypair, nativeToScVal } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import * as ERROR from "@/env/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const address = (value: string) => Address.fromString(value).toScVal();
const amount = (value: bigint) => nativeToScVal(value, { type: "i128" });
async function signed(env: Env, call: Call, signer: Keypair) {
  const simulation = await env.contracts.simulate(call);
  const auth = await Promise.all(
    simulation.auth.map((entry) =>
      env.testing.auth.sign(entry, signer, env.ledger.info().sequence + 50)
    ),
  );
  return env.contracts.invoke({ ...call, auth });
}
async function atomicFailure(env: Env, action: () => Promise<unknown>) {
  const before = await env.snapshots.capture();
  await assertRejects(action, ERROR.EnvError);
  assertEquals((await env.snapshots.capture()).bytes, before.bytes);
}

for (const profile of [currentEngine, host28Engine]) {
  describe(`Actual SAC helper on protocol ${profile.protocol}`, () => {
    it("deploys native SAC by its real network identity and requires signed native transfers", async () => {
      await Env.use({ profile, seed: "sac-native" }, async (env) => {
        const alice = await env.accounts.create({
          balanceStroops: 100_0000000n,
        });
        const bob = await env.accounts.create({ balanceStroops: 100_0000000n });
        const native = await env.assets.deploySAC(Asset.native());
        assertEquals(
          native.address,
          Asset.native().contractId(env.networkPassphrase),
        );
        const call = {
          contract: native.address,
          method: "transfer",
          args: [
            address(alice.address),
            address(bob.address),
            amount(5_0000000n),
          ],
        };
        await atomicFailure(env, () => env.contracts.invoke(call));
        const result = await signed(env, call, alice.keypair);
        assertEquals(result.settlement, { kind: "none" });
        assert(result.events.length > 0);
        const first = await env.accounts.get(alice.address);
        const second = await env.accounts.get(bob.address);
        assert(
          first?.data.type === "account" && second?.data.type === "account",
        );
        assertEquals(first.data.account.balance, 95_0000000n);
        assertEquals(second.data.account.balance, 105_0000000n);
        const client = new StellarAssetContract({
          asset: Asset.native(),
          networkConfig: env.networkConfig,
        });
        assertEquals(
          await client.balance({ id: alice.account.address() }),
          95_0000000n,
        );
        assertEquals(
          await client.balance({ id: bob.account.address() }),
          105_0000000n,
        );
      });
    });

    it("uses upstream trust, issuer mint and holder authorization for real issued balances", async () => {
      await Env.use({ profile, seed: "sac-issued" }, async (env) => {
        const issuer = await env.accounts.create({
          balanceStroops: 100_0000000n,
        });
        const alice = await env.accounts.create({
          balanceStroops: 100_0000000n,
        });
        const bob = await env.accounts.create({ balanceStroops: 100_0000000n });
        const asset = new Asset("USD", issuer.address);
        const sac = await env.assets.deploySAC(asset);
        assertEquals(sac.address, asset.contractId(env.networkPassphrase));
        for (const holder of [alice, bob]) {
          await signed(env, {
            contract: sac.address,
            method: "trust",
            args: [address(holder.address)],
          }, holder.keypair);
          const entry = await env.accounts.get(holder.address);
          assert(entry?.data.type === "account");
          assertEquals(entry.data.account.numSubEntries, 1);
        }
        const mint = {
          contract: sac.address,
          method: "mint",
          args: [address(alice.address), amount(500n)],
        };
        await atomicFailure(env, () => env.contracts.invoke(mint));
        await atomicFailure(env, () => signed(env, mint, alice.keypair));
        await signed(env, mint, issuer.keypair);
        const transfer = await signed(env, {
          contract: sac.address,
          method: "transfer",
          args: [address(alice.address), address(bob.address), amount(123n)],
        }, alice.keypair);
        assert(transfer.events.length > 0);
        const assetClient = new StellarAsset({
          asset,
          networkConfig: env.networkConfig,
        });
        const sacClient = new StellarAssetContract({
          asset,
          networkConfig: env.networkConfig,
        });
        assertEquals(await sacClient.symbol(), "USD");
        assertEquals(await sacClient.decimals(), 7);
        for (
          const [holder, expected] of [[alice, 377n], [bob, 123n]] as const
        ) {
          assertEquals(
            await assetClient.balance({ id: holder.account.address() }),
            expected,
          );
          assertEquals(
            await sacClient.balance({ id: holder.account.address() }),
            expected,
          );
        }
      });
    });

    it("preserves real repeated-deployment failure and rejects malformed assets atomically", async () => {
      await Env.use({ profile }, async (env) => {
        const issuer = await env.accounts.create({
          balanceStroops: 100_0000000n,
        });
        for (
          const asset of [Asset.native(), new Asset("USD", issuer.address)]
        ) {
          await env.assets.deploySAC(asset);
          const before = await env.snapshots.capture();
          await assertRejects(
            () => env.assets.deploySAC(asset),
            ERROR.HostExecutionError,
          );
          assertEquals((await env.snapshots.capture()).bytes, before.bytes);
        }
        for (
          const invalid of [null, undefined, {}, "native", {
            getCode: () => "USD",
          }]
        ) {
          const before = await env.snapshots.capture();
          await assertRejects(
            () => env.assets.deploySAC(invalid as unknown as Asset),
            ERROR.InvalidArgument,
          );
          assertEquals((await env.snapshots.capture()).bytes, before.bytes);
        }
      });
    });

    it("retains both native and issued SAC state across reset, restore and independent bound forks", async () => {
      await Env.use({ profile, seed: "sac-snapshot" }, async (env) => {
        const issuer = await env.accounts.create({
          balanceStroops: 100_0000000n,
        });
        const holder = await env.accounts.create({
          balanceStroops: 100_0000000n,
        });
        const asset = new Asset("EUR", issuer.address);
        const native = await env.assets.deploySAC(Asset.native());
        const issued = await env.assets.deploySAC(asset);
        await signed(env, {
          contract: issued.address,
          method: "trust",
          args: [address(holder.address)],
        }, holder.keypair);
        await signed(env, {
          contract: issued.address,
          method: "mint",
          args: [address(holder.address), amount(71n)],
        }, issuer.keypair);
        const client = new StellarAssetContract({
          asset,
          networkConfig: env.networkConfig,
        });
        assertEquals(
          await client.balance({ id: holder.account.address() }),
          71n,
        );
        const snapshot = await env.snapshots.capture();
        const fork = await env.snapshots.fork(snapshot);
        try {
          assert(
            env.networkConfig.rpcConnection?.identity !==
              fork.networkConfig.rpcConnection?.identity,
          );
          const forkIssued = new StellarAsset({
            asset,
            networkConfig: fork.networkConfig,
          });
          const forkNative = new StellarAssetContract({
            asset: Asset.native(),
            networkConfig: fork.networkConfig,
          });
          assertEquals(
            await forkIssued.balance({ id: holder.account.address() }),
            71n,
          );
          assertEquals(
            await forkNative.balance({ id: holder.account.address() }),
            100_0000000n,
          );
          await env.reset();
          assertEquals(await env.accounts.get(holder.address), undefined);
          assertEquals(
            await forkIssued.balance({ id: holder.account.address() }),
            71n,
          );
          await env.snapshots.restore(snapshot);
          assertEquals(
            await client.balance({ id: holder.account.address() }),
            71n,
          );
          assertEquals(
            native.address,
            Asset.native().contractId(env.networkPassphrase),
          );
          assertEquals(issued.address, asset.contractId(env.networkPassphrase));
        } finally {
          await fork.dispose();
        }
      });
    });
  });
}
