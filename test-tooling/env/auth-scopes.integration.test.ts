import { assertEquals, assertRejects } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Address, Env, type ExpectedAuth, nativeToScVal } from "@/env/env.ts";
import * as ERROR from "@/env/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const wasm = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
type MockOptions = Parameters<Env["testing"]["auth"]["withRecordedMock"]>[0];
async function fixture() {
  const env = await Env.create();
  try {
    const account = await env.accounts.create({ balanceStroops: 1000000000n });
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
    return { env, account, call };
  } catch (cause) {
    await env.dispose();
    throw cause;
  }
}

describe("Env exact authorization scope input ownership", () => {
  it("rejects absent or malformed expected trees before invoking the callback", async () => {
    const { env, account, call } = await fixture();
    try {
      const before = await env.snapshots.capture();
      for (
        const expected of [undefined, null, true, {}, [null], [{}], [{
          address: account.address,
          invocation: null,
        }], [{ address: account.address, invocation: call(7), children: {} }]]
      ) {
        let callbackCalled = false;
        await assertRejects(
          () =>
            env.testing.auth.withRecordedMock(
              { match: "exact", expected } as unknown as MockOptions,
              async (scope) => {
                callbackCalled = true;
                return await scope.contracts.invoke(call(7));
              },
            ),
          ERROR.InvalidArgument,
        );
        assertEquals(callbackCalled, false);
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
      }
    } finally {
      await env.dispose();
    }
  });

  it("does not broaden an active mock when the caller replaces its expected array after await", async () => {
    const { env, account, call } = await fixture();
    try {
      const before = await env.snapshots.capture();
      const options: MockOptions = {
        match: "exact",
        expected: [{ address: account.address, invocation: call(7) }],
      };
      const ready = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const pending = env.testing.auth.withRecordedMock(
        options,
        async (scope) => {
          ready.resolve();
          await release.promise;
          return await scope.contracts.invoke(call(9));
        },
      );
      await ready.promise;
      options.expected = [{ address: account.address, invocation: call(9) }];
      release.resolve();
      await assertRejects(() => pending, ERROR.HostExecutionError);
      assertEquals((await env.snapshots.capture()).bytes, before.bytes);
    } finally {
      await env.dispose();
    }
  });

  it("detaches nested invocation arguments before the callback can yield", async () => {
    const { env, account, call } = await fixture();
    try {
      const before = await env.snapshots.capture();
      const expectedCall = call(7);
      const expected: ExpectedAuth[] = [{
        address: account.address,
        invocation: expectedCall,
      }];
      const ready = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const pending = env.testing.auth.withRecordedMock({
        match: "exact",
        expected,
      }, async (scope) => {
        ready.resolve();
        await release.promise;
        return await scope.contracts.invoke(call(9));
      });
      await ready.promise;
      expectedCall.args[1] = nativeToScVal(9, { type: "u32" });
      release.resolve();
      await assertRejects(() => pending, ERROR.HostExecutionError);
      assertEquals((await env.snapshots.capture()).bytes, before.bytes);
    } finally {
      await env.dispose();
    }
  });

  it("detaches mutable SDK ScVal objects rather than only copying their containing array", async () => {
    const { env, account, call } = await fixture();
    try {
      const before = await env.snapshots.capture();
      const expectedCall = call(7);
      const ready = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const pending = env.testing.auth.withRecordedMock({
        match: "exact",
        expected: [{ address: account.address, invocation: expectedCall }],
      }, async (scope) => {
        ready.resolve();
        await release.promise;
        return await scope.contracts.invoke(call(9));
      });
      await ready.promise;
      Object.assign(expectedCall.args[1], { u32: 9 });
      release.resolve();
      await assertRejects(() => pending, ERROR.HostExecutionError);
      assertEquals((await env.snapshots.capture()).bytes, before.bytes);
    } finally {
      await env.dispose();
    }
  });

  it("does not accept an auth expectation for a function that never requires auth", async () => {
    const { env, account, call } = await fixture();
    try {
      const before = await env.snapshots.capture();
      const unguarded = { contract: call(7).contract, method: "get" };
      await assertRejects(
        () =>
          env.testing.auth.withRecordedMock({
            match: "exact",
            expected: [{ address: account.address, invocation: unguarded }],
          }, (scope) => scope.contracts.invoke(unguarded)),
        ERROR.HostExecutionError,
      );
      assertEquals((await env.snapshots.capture()).bytes, before.bytes);
    } finally {
      await env.dispose();
    }
  });

  it("detaches child authorization arrays without rejecting a previously declared valid call", async () => {
    const { env, account, call } = await fixture();
    try {
      const children: ExpectedAuth[] = [];
      const expected: ExpectedAuth[] = [{
        address: account.address,
        invocation: call(7),
        children,
      }];
      const ready = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const pending = env.testing.auth.withRecordedMock({
        match: "exact",
        expected,
      }, async (scope) => {
        ready.resolve();
        await release.promise;
        return await scope.contracts.invoke(call(7));
      });
      await ready.promise;
      children.push({ address: account.address, invocation: call(9) });
      release.resolve();
      assertEquals((await pending).value, 7);
    } finally {
      await env.dispose();
    }
  });
});
