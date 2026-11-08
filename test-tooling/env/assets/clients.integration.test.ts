import { assert, assertEquals, assertRejects } from "@std/assert";
import { currentEngine, Env } from "@colibri/test-tooling/env";
import { host28Engine } from "@colibri/test-ledger-engines";
import { StellarAsset, StellarAssetContract } from "@colibri/core/assets";
import type { ContractId, TransactionConfig } from "@colibri/core";
import { Asset, Keypair, StrKey } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

const { describe, it } = recordColibriTests(import.meta.url);
for (const profile of [currentEngine, host28Engine]) {
  describe(`Ordinary SAC clients on actual host ${profile.protocol}`, () => {
    it("enforces delegated native allowances with an independent transaction payer", async () => {
      await Env.use({ profile, seed: "sac-delegated-client" }, async (env) => {
        const payer = await env.accounts.create({
          name: "payer",
          balanceStroops: 1_000_000_000n,
        });
        const owner = await env.accounts.create({
          name: "owner",
          balanceStroops: 1_000_000_000n,
        });
        const spender = await env.accounts.create({
          name: "spender",
          balanceStroops: 1_000_000_000n,
        });
        const recipient = await env.accounts.create({
          name: "recipient",
          balanceStroops: 1_000_000_000n,
        });
        await env.assets.deploySAC(Asset.native());
        const sac = StellarAssetContract.NativeXLM(env.networkConfig);
        const asset = new StellarAsset({
          asset: Asset.native(),
          networkConfig: env.networkConfig,
        });
        const from = owner.account.address(), to = recipient.account.address();
        const spenderAddress = spender.account.address();
        const config: TransactionConfig = {
          source: payer.account.address(),
          fee: "100",
          timeout: 0,
          signers: [
            payer.account.signer(),
            owner.account.signer(),
            spender.account.signer(),
          ],
        };
        assertEquals(await asset.authorized({ id: from }), true);
        assertEquals(await sac.authorized({ id: from }), true);
        assertEquals(
          await sac.allowance({ from, spender: spenderAddress }),
          0n,
        );
        const approved = await sac.approve({
          from,
          spender: spenderAddress,
          amount: 50n,
          expirationLedger: env.ledger.info().sequence + 20,
          config,
        });
        assertEquals(approved.returnValue, undefined);
        assertEquals(
          await sac.allowance({ from, spender: spenderAddress }),
          50n,
        );
        const moved = await sac.transferFrom({
          spender: spenderAddress,
          from,
          to,
          amount: 17n,
          config,
        });
        assertEquals(moved.returnValue, undefined);
        assertEquals(
          await sac.allowance({ from, spender: spenderAddress }),
          33n,
        );
        assertEquals(await sac.balance({ id: from }), 999_999_983n);
        assertEquals(await asset.balance({ id: to }), 1_000_000_017n);
        const before = await env.snapshots.capture();
        await assertRejects(() =>
          sac.transferFrom({
            spender: spenderAddress,
            from,
            to,
            amount: 34n,
            config,
          })
        );
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
        await assertRejects(() => sac.burn({ from, amount: 1n, config }));
        await assertRejects(() =>
          sac.burnFrom({ spender: spenderAddress, from, amount: 1n, config })
        );
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
        const footprint = sac.getContractFootprint();
        const instance = await sac.getContractInstanceLedgerEntry();
        assertEquals(instance.key.toXdr("base64"), footprint.toXdr("base64"));
        assert(instance.liveUntilLedgerSeq !== undefined);
      });
    });

    it("deploys native and issued SACs through signed Colibri clients with deterministic fees and state", async () => {
      const issuer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(191))
        .publicKey();
      for (
        const asset of [
          Asset.native(),
          new Asset("DEP", issuer),
          new Asset("DEPLOY", issuer),
        ]
      ) {
        await Env.use(
          { profile, seed: "signed-sac-deployment" },
          async (env) => {
            const payer = await env.accounts.create({
              name: "payer",
              balanceStroops: 1_000_000_000n,
            });
            const config: TransactionConfig = {
              source: payer.account.address(),
              signers: [payer.account.signer()],
              fee: "100",
              timeout: 0,
            };
            const networkConfig = env.networkConfig;
            assertEquals(await env.accounts.get(issuer), undefined);
            const fork = await env.snapshots.fork(
              await env.snapshots.capture(),
            );
            try {
              const before = await env.accounts.get(payer.address);
              assert(before?.data.type === "account");
              const sac = await StellarAssetContract.deploy({
                asset,
                networkConfig,
                config,
              });
              assertEquals(
                sac.contractId,
                asset.contractId(networkConfig.networkPassphrase),
              );
              const after = await env.accounts.get(payer.address);
              assert(after?.data.type === "account");
              assertEquals(
                after.data.account.seqNum,
                before.data.account.seqNum + 1n,
              );
              assert(after.data.account.balance < before.data.account.balance);
              if (asset.isNative()) {
                assertEquals(
                  await sac.balance({ id: payer.account.address() }),
                  after.data.account.balance,
                );
              } else {
                assertEquals(await sac.admin(), issuer);
                assertEquals(await env.accounts.get(issuer), undefined);
              }
              const instance = await sac.getContractInstanceLedgerEntry();
              assert(instance.liveUntilLedgerSeq !== undefined);
              const replayed = await StellarAssetContract.deploy({
                asset,
                networkConfig: fork.networkConfig,
                config,
              });
              assertEquals(await fork.accounts.get(payer.address), after);
              assertEquals(
                await replayed.getContractInstanceLedgerEntry(),
                instance,
              );
              const repeated = await StellarAssetContract.deploy({
                asset,
                networkConfig,
                config,
              });
              assertEquals(repeated.contractId, sac.contractId);
              assertEquals(await env.accounts.get(payer.address), after);
              assertEquals(
                await sac.getContractInstanceLedgerEntry(),
                instance,
              );
            } finally {
              await fork.dispose();
            }
          },
        );
      }
    });

    it("moves issued SAC administration and mints contract holdings without Classic trustlines", async () => {
      await Env.use({ profile, seed: "sac-admin-client" }, async (env) => {
        const issuer = await env.accounts.create({
          name: "issuer",
          balanceStroops: 1_000_000_000n,
        });
        const next = await env.accounts.create({
          name: "next",
          balanceStroops: 1_000_000_000n,
        });
        const payer = await env.accounts.create({
          name: "payer",
          balanceStroops: 1_000_000_000n,
        });
        const asset = new Asset("USD", issuer.address);
        await env.assets.deploySAC(asset);
        const sac = new StellarAssetContract({
          asset,
          networkConfig: env.networkConfig,
        });
        const to = StrKey.encodeContract(
          new Uint8Array(32).fill(7),
        ) as ContractId;
        const config: TransactionConfig = {
          source: payer.account.address(),
          fee: "100",
          timeout: 0,
          signers: [
            payer.account.signer(),
            issuer.account.signer(),
            next.account.signer(),
          ],
        };
        assertEquals(await sac.admin(), issuer.address);
        assertEquals(await sac.authorized({ id: to }), true);
        await sac.mint({ to, amount: 123n, config });
        assertEquals(await sac.balance({ id: to }), 123n);
        const changed = await sac.setAdmin({
          newAdmin: next.account.address(),
          config,
        });
        assertEquals(changed.returnValue, undefined);
        assertEquals(await sac.admin(), next.address);
        const before = await env.snapshots.capture();
        await assertRejects(() =>
          sac.mint({
            to,
            amount: 1n,
            config: {
              ...config,
              signers: [payer.account.signer(), issuer.account.signer()],
            },
          })
        );
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
        await sac.mint({ to, amount: 2n, config });
        assertEquals(await sac.balance({ id: to }), 125n);
      });
    });
  });
}
