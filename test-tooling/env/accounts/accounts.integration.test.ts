import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import {
  ColibriError,
  LocalSigner,
  StellarAssetContract,
  type TransactionConfig,
} from "@colibri/core";
import type { Ed25519PublicKey } from "@colibri/core/accounts";
import {
  currentEngine,
  Env,
  type RegisterAccountOptions,
} from "@colibri/test-tooling/env";
import { host28Engine } from "@colibri/test-ledger-engines";
import { Account, Address, Keypair, MuxedAccount } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import * as ERROR from "@/env/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const external = () => Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(91));
const balance = async (env: Env, address: string) => {
  const value = await env.accounts.get(address);
  assert(value?.data.type === "account");
  return {
    balance: value.data.account.balance,
    sequence: value.data.account.seqNum,
  };
};
async function atomicFailure(env: Env, action: () => Promise<unknown>) {
  const before = await env.snapshots.capture();
  await assertRejects(action, ERROR.EnvError);
  assertEquals((await env.snapshots.capture()).bytes, before.bytes);
}

for (const profile of [currentEngine, host28Engine]) {
  describe(`External account fixtures on protocol ${profile.protocol}`, () => {
    it("passes generated and registered addresses directly to Colibri asset APIs", async () => {
      await Env.use({ profile }, async (env) => {
        const generated = await env.accounts.create({ balanceStroops: 10n });
        const registered = await env.accounts.register({
          address: external().publicKey(),
          balanceStroops: 10n,
        });
        // Compile-time checks deliberately use the returned types without casts.
        const addresses: Ed25519PublicKey[] = [
          generated.address,
          registered.address,
        ];
        assertEquals(addresses, [
          generated.account.address(),
          registered.account.address(),
        ]);
        for (const fixture of [generated, registered]) {
          const asset = StellarAssetContract.fromAsset({
            networkConfig: env.networkConfig,
            code: "FIFO",
            issuer: fixture.address,
          });
          assertEquals(asset.issuer, fixture.address);
          assertEquals(asset.code, "FIFO");
        }
      });
    });

    it("provides an SDK keypair and one shared Colibri signer for actual client transactions", async () => {
      await Env.use({ profile, seed: "fixture-signer-client" }, async (env) => {
        const issuer = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
        });
        assert(issuer.keypair instanceof Keypair);
        assert(issuer.signer instanceof LocalSigner);
        assertStrictEquals(issuer.signer, issuer.account.signer());
        assertEquals(issuer.keypair.publicKey(), issuer.address);
        assertEquals(issuer.signer.publicKey(), issuer.address);
        const message = new TextEncoder().encode("fixture signer and keypair");
        const signature = issuer.signer.sign(message);
        assert(signature instanceof Uint8Array);
        assert(issuer.keypair.verify(message, signature));
        const config: TransactionConfig = {
          source: issuer.address,
          signers: [issuer.signer],
          fee: "1000",
          timeout: 0,
        };
        const sac = await StellarAssetContract.deploy({
          networkConfig: env.networkConfig,
          code: "FIFO",
          issuer: issuer.address,
          config,
        });
        assertEquals(await sac.admin(), issuer.address);
        const registered = await env.accounts.register({
          address: external().publicKey(),
          balanceStroops: 10n,
        });
        assertEquals("signer" in registered, false);
        assertEquals("keypair" in registered, false);
      });
    });

    it("preserves exact signed64 maxima and returns an unsigned real Colibri account", async () => {
      await Env.use({ profile }, async (env) => {
        const address = external().publicKey();
        const maximum = (1n << 63n) - 1n;
        const fixture = await env.accounts.register({
          address,
          balanceStroops: maximum,
          sequence: maximum,
        });
        assertEquals(fixture.address, address);
        assertEquals(fixture.account.address(), address);
        assertEquals("signer" in fixture, false);
        const error = assertThrows(() => fixture.account.signer());
        assert(error instanceof ColibriError);
        assertEquals(error.code, "ACC_NAT_004");
        assertEquals(await balance(env, address), {
          balance: maximum,
          sequence: maximum,
        });
        const generated = await env.accounts.create({ balanceStroops: 10n });
        assertEquals(generated.account.address(), generated.address);
        const message = new TextEncoder().encode("isolated fixture account");
        const signature = generated.account.signer().sign(message);
        assert(signature instanceof Uint8Array);
        assert(generated.keypair.verify(message, signature));
      });
    });

    it("rejects duplicate fixture replacement by default and makes explicit replacement atomic", async () => {
      await Env.use({ profile }, async (env) => {
        const address = external().publicKey();
        const options = { address, balanceStroops: 100n, sequence: 7n };
        await env.accounts.register(options);
        await atomicFailure(env, () => env.accounts.register(options));
        await atomicFailure(
          env,
          () => env.accounts.register({ ...options, onExists: "reject" }),
        );
        await atomicFailure(
          env,
          () =>
            env.accounts.register({
              ...options,
              balanceStroops: -1n,
              onExists: "replace",
            }),
        );
        await env.accounts.register({
          address,
          balanceStroops: 0n,
          sequence: 0n,
          onExists: "replace",
        });
        assertEquals(await balance(env, address), {
          balance: 0n,
          sequence: 0n,
        });
      });
    });

    it("rejects malformed public inputs without consuming generated account identities", async () => {
      const [env, control] = await Promise.all([
        Env.create({ profile, seed: "account-counter" }),
        Env.create({ profile, seed: "account-counter" }),
      ]);
      try {
        const address = external().publicKey();
        const muxed = new MuxedAccount(new Account(address, "0"), "1")
          .accountId();
        for (
          const candidate of [
            { address: "" },
            { address: address.toLowerCase() },
            { address: muxed },
            { address: Address.contract(new Uint8Array(32)).toString() },
            { balanceStroops: 1 },
            { balanceStroops: "1" },
            { balanceStroops: -1n },
            { balanceStroops: 1n << 63n },
            { sequence: -1n },
            { sequence: 1n << 63n },
            { sequence: Number.MAX_SAFE_INTEGER + 1 },
            { onExists: "merge" },
          ]
        ) {
          await atomicFailure(
            env,
            () =>
              env.accounts.register(
                {
                  address,
                  balanceStroops: 10n,
                  ...candidate,
                } as RegisterAccountOptions,
              ),
          );
        }
        await env.accounts.register({ address, balanceStroops: 10n });
        await env.accounts.register({
          address,
          balanceStroops: 11n,
          onExists: "replace",
        });
        assertEquals(
          (await env.accounts.create({ balanceStroops: 1n })).address,
          (await control.accounts.create({ balanceStroops: 1n })).address,
        );
      } finally {
        await Promise.all([env.dispose(), control.dispose()]);
      }
    });

    it("owns request scalars and returns detached native entries", async () => {
      await Env.use({ profile }, async (env) => {
        const address = external().publicKey();
        const options = {
          address,
          balanceStroops: 9007199254740993n,
          sequence: 33n,
        };
        const pending = env.accounts.register(options);
        options.address = Keypair.fromRawEd25519Seed(
          new Uint8Array(32).fill(92),
        ).publicKey();
        options.balanceStroops = 0n;
        options.sequence = 0n;
        await pending;
        assertEquals(await balance(env, address), {
          balance: 9007199254740993n,
          sequence: 33n,
        });
        assertEquals(await env.accounts.get(options.address), undefined);
        const first = await env.accounts.get(address);
        assert(first?.data.type === "account");
        const original = first.toXdr();
        first.data.account.thresholds.value.fill(0);
        assertEquals((await env.accounts.get(address))?.toXdr(), original);
      });
    });

    it("round-trips external identity through independent snapshots and resets without discovering a signer", async () => {
      await Env.use({ profile }, async (env) => {
        const address = external().publicKey();
        await env.accounts.register({
          address,
          balanceStroops: 80n,
          sequence: 4n,
        });
        const snapshot = await env.snapshots.capture();
        const fork = await env.snapshots.fork(
          await env.snapshots.import(await env.snapshots.export(snapshot)),
        );
        try {
          await fork.accounts.register({
            address,
            balanceStroops: 20n,
            sequence: 9n,
            onExists: "replace",
          });
          assertEquals(await balance(env, address), {
            balance: 80n,
            sequence: 4n,
          });
          assertEquals(await balance(fork, address), {
            balance: 20n,
            sequence: 9n,
          });
          await env.reset();
          assertEquals(await env.accounts.get(address), undefined);
          await env.snapshots.restore(snapshot);
          assertEquals(await balance(env, address), {
            balance: 80n,
            sequence: 4n,
          });
        } finally {
          await fork.dispose();
        }
      });
    });

    it("preserves scope exclusion and refuses registration after disposal", async () => {
      const env = await Env.create({ profile });
      const options = { address: external().publicKey(), balanceStroops: 10n };
      try {
        await env.testing.budget.withLimits({}, async () => {
          await assertRejects(() => env.accounts.register(options), ERROR.Busy);
        });
        await env.accounts.register(options);
      } finally {
        await env.dispose();
      }
      await assertRejects(() => env.accounts.register(options), ERROR.Disposed);
    });
  });
}
