import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { ColibriError, StrKey } from "@colibri/core";
import {
  currentEngine,
  type EngineProfile,
  Env,
  type ImpersonateAccountOptions,
  type InvocationScope,
} from "@colibri/test-tooling/env";
import { host28Engine } from "@colibri/test-ledger-engines";
import {
  Account,
  Address,
  Keypair,
  MuxedAccount,
  nativeToScVal,
} from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import * as ERROR from "@/env/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const wasm = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
const fixtureAddress = (byte: number) => {
  const address = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(byte))
    .publicKey();
  assert(StrKey.isValidEd25519PublicKey(address));
  return address;
};

async function fixture(profile: EngineProfile) {
  const env = await Env.create({ profile });
  try {
    const account = await env.accounts.register({
      address: fixtureAddress(71),
      balanceStroops: 100_0000000n,
    });
    const contract = await env.contracts.deploy({
      code: await env.contracts.install(wasm),
    });
    const call = (value: number) => ({
      contract: contract.address,
      method: "auth_put",
      args: [
        Address.fromString(account.address).toScVal(),
        nativeToScVal(value, { type: "u32" }),
      ],
    });
    const options = (value: number) => ({
      address: account.address,
      expected: [{ invocation: call(value) }],
    });
    const value = async () =>
      (await env.contracts.simulate({
        contract: contract.address,
        method: "get",
      }))
        .value;
    return { env, account, contract, call, options, value };
  } catch (cause) {
    await env.dispose();
    throw cause;
  }
}

for (const profile of [currentEngine, host28Engine]) {
  describe(`Scoped fixture impersonation on protocol ${profile.protocol}`, () => {
    it("keeps authorization enforcing before and after one exact direct-host call without creating a signer", async () => {
      const f = await fixture(profile);
      try {
        const before = await f.env.snapshots.capture();
        await assertRejects(
          () => f.env.contracts.invoke(f.call(7)),
          ERROR.HostExecutionError,
        );
        assertEquals((await f.env.snapshots.capture()).bytes, before.bytes);
        const receipt = await f.env.testing.auth.withImpersonatedAccount(
          f.options(7),
          (scope) => scope.contracts.invoke(f.call(7)),
        );
        assertEquals(receipt.value, 7);
        assertEquals(receipt.settlement, { kind: "none" });
        assertEquals(receipt.auth.length, 1);
        const after = await f.env.snapshots.capture();
        await assertRejects(
          () => f.env.contracts.invoke(f.call(8)),
          ERROR.HostExecutionError,
        );
        assertEquals((await f.env.snapshots.capture()).bytes, after.bytes);
        assertEquals(await f.value(), 7);
        assertEquals("signer" in f.account, false);
        const error = assertThrows(() => f.account.account.signer());
        assert(error instanceof ColibriError);
        assertEquals(error.code, "ACC_NAT_004");
      } finally {
        await f.env.dispose();
      }
    });

    it("rejects a different impersonated address and rolls back the actual guest write", async () => {
      const f = await fixture(profile);
      try {
        const before = await f.env.snapshots.capture();
        await assertRejects(
          () =>
            f.env.testing.auth.withImpersonatedAccount({
              ...f.options(7),
              address: fixtureAddress(72),
            }, (scope) => scope.contracts.invoke(f.call(7))),
          ERROR.HostExecutionError,
        );
        assertEquals((await f.env.snapshots.capture()).bytes, before.bytes);
        assertEquals(await f.value(), 0);
      } finally {
        await f.env.dispose();
      }
    });

    it("rejects unused and repeated scopes and undoes the first write when a second invocation fails", async () => {
      const f = await fixture(profile);
      try {
        const before = await f.env.snapshots.capture();
        await assertRejects(
          () =>
            f.env.testing.auth.withImpersonatedAccount(
              f.options(7),
              () => undefined,
            ),
          ERROR.AuthMockError,
        );
        assertEquals((await f.env.snapshots.capture()).bytes, before.bytes);
        await assertRejects(
          () =>
            f.env.testing.auth.withImpersonatedAccount(
              f.options(7),
              async (scope) => {
                assertEquals(
                  (await scope.contracts.invoke(f.call(7))).value,
                  7,
                );
                await scope.contracts.invoke(f.call(7));
              },
            ),
          ERROR.AuthMockError,
        );
        assertEquals((await f.env.snapshots.capture()).bytes, before.bytes);
      } finally {
        await f.env.dispose();
      }
    });

    it("rolls back a successful guest write when the owner callback throws and clears the override", async () => {
      const f = await fixture(profile);
      try {
        const before = await f.env.snapshots.capture();
        const cause = new Error("intentional fixture callback failure");
        const thrown = await assertRejects(() =>
          f.env.testing.auth.withImpersonatedAccount(
            f.options(7),
            async (scope) => {
              await scope.contracts.invoke(f.call(7));
              throw cause;
            },
          )
        );
        assertEquals(thrown, cause);
        assertEquals((await f.env.snapshots.capture()).bytes, before.bytes);
        await assertRejects(
          () => f.env.contracts.invoke(f.call(7)),
          ERROR.HostExecutionError,
        );
      } finally {
        await f.env.dispose();
      }
    });

    it("isolates a yielded scope from unrelated calls and worlds and rejects its escaped handle", async () => {
      const [f, other] = await Promise.all([
        fixture(profile),
        fixture(profile),
      ]);
      const ready = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let escaped: InvocationScope | undefined;
      const pending = f.env.testing.auth.withImpersonatedAccount(
        f.options(7),
        async (scope) => {
          escaped = scope;
          ready.resolve();
          await release.promise;
          return await scope.contracts.invoke(f.call(7));
        },
      );
      try {
        await ready.promise;
        await assertRejects(
          () => f.env.contracts.invoke(f.call(7)),
          ERROR.Busy,
        );
        await assertRejects(() => f.env.dispose(), ERROR.Busy);
        await assertRejects(
          () => other.env.contracts.invoke(other.call(7)),
          ERROR.HostExecutionError,
        );
        release.resolve();
        assertEquals((await pending).value, 7);
        const before = await f.env.snapshots.capture();
        assert(escaped);
        await assertRejects(
          () => escaped!.contracts.invoke(f.call(9)),
          ERROR.AuthMockError,
        );
        assertEquals((await f.env.snapshots.capture()).bytes, before.bytes);
        assertEquals(await other.value(), 0);
        assertEquals(await f.value(), 7);
      } finally {
        release.resolve();
        await pending.catch(() => undefined);
        await Promise.all([f.env.dispose(), other.env.dispose()]);
      }
    });

    it("rejects malformed addresses and expectation shapes before running user code", async () => {
      const f = await fixture(profile);
      try {
        const before = await f.env.snapshots.capture();
        const muxed = new MuxedAccount(new Account(f.account.address, "0"), "1")
          .accountId();
        const candidates: unknown[] = [
          null,
          { ...f.options(7), address: "" },
          { ...f.options(7), address: f.account.address.toLowerCase() },
          { ...f.options(7), address: muxed },
          { ...f.options(7), address: f.contract.address },
          { ...f.options(7), address: null },
          { address: f.account.address },
          { ...f.options(7), expected: null },
          { ...f.options(7), expected: {} },
          { ...f.options(7), expected: [null] },
          {
            ...f.options(7),
            expected: [{ invocation: f.call(7), children: {} }],
          },
        ];
        for (const candidate of candidates) {
          let called = false;
          await assertRejects(() =>
            f.env.testing.auth.withImpersonatedAccount(
              candidate as ImpersonateAccountOptions,
              (scope) => {
                called = true;
                return scope.contracts.invoke(f.call(7));
              },
            ), ERROR.InvalidArgument);
          assertEquals(called, false);
          assertEquals((await f.env.snapshots.capture()).bytes, before.bytes);
        }
      } finally {
        await f.env.dispose();
      }
    });

    it("detaches the account, invocation array and native ScVals before the callback yields", async () => {
      const f = await fixture(profile);
      const ready = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const options = f.options(7);
      const pending = f.env.testing.auth.withImpersonatedAccount(
        options,
        async (scope) => {
          ready.resolve();
          await release.promise;
          return scope.contracts.invoke(f.call(7));
        },
      );
      try {
        await ready.promise;
        options.address = fixtureAddress(72);
        Object.assign(options.expected[0].invocation.args[1], { u32: 9 });
        options.expected.splice(0, 1, { invocation: f.call(9) });
        release.resolve();
        assertEquals((await pending).value, 7);
        assertEquals(await f.value(), 7);
      } finally {
        release.resolve();
        await pending.catch(() => undefined);
        await f.env.dispose();
      }
    });

    it("retains exact child expectations when a caller removes them during await", async () => {
      const f = await fixture(profile);
      const ready = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const children = [{ invocation: f.call(8) }];
      const before = await f.env.snapshots.capture();
      const pending = f.env.testing.auth.withImpersonatedAccount({
        address: f.account.address,
        expected: [{ invocation: f.call(7), children }],
      }, async (scope) => {
        ready.resolve();
        await release.promise;
        return scope.contracts.invoke(f.call(7));
      });
      try {
        await ready.promise;
        children.length = 0;
        release.resolve();
        await assertRejects(() => pending, ERROR.HostExecutionError);
        assertEquals((await f.env.snapshots.capture()).bytes, before.bytes);
      } finally {
        release.resolve();
        await pending.catch(() => undefined);
        await f.env.dispose();
      }
    });
  });
}
