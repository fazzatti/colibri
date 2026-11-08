import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Address, Env, hostFunction, nativeToScVal, xdr } from "@/env/env.ts";
import * as ERROR from "@/env/error.ts";
import { currentEngine } from "@/env/engine/profiles.ts";
import type { EnvOptions, InvocationScope } from "@/env/types.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const wasm = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
const u = (value: number) => nativeToScVal(value, { type: "u32" });
async function deployed(options: EnvOptions = {}) {
  const env = await Env.create(options);
  try {
    const code = await env.contracts.install(wasm);
    const contract = await env.contracts.deploy({ code });
    return { env, code, contract };
  } catch (error) {
    await env.dispose();
    throw error;
  }
}

describe("Env lifecycle and test conveniences", () => {
  it("Env.use disposes on success and preserves a caller-owned failure on rejection", async () => {
    let retained: Env | undefined;
    const result = await Env.use({ seed: "managed" }, (env) => {
      retained = env;
      return env.ledger.info().sequence;
    });
    assertEquals(result, 100);
    assert(retained);
    assertThrows(() => retained!.inspect(), ERROR.Disposed);
    const cause = new TypeError("Caller callback failure");
    const failure = await assertRejects(() =>
      Env.use({}, (env) => {
        retained = env;
        throw cause;
      })
    );
    assertStrictEquals(failure, cause);
    assertThrows(() => retained!.inspect(), ERROR.Disposed);
  });

  it("reset restores the original empty world, ledger, counters, prices and deterministic deployment", async () => {
    const env = await Env.create({ seed: "reset-world" });

    try {
      const empty = await env.snapshots.capture();
      const firstAccount = await env.accounts.create({ balanceStroops: 99n });
      const code = await env.contracts.install(wasm);
      const firstContract = await env.contracts.deploy({ code });
      await env.contracts.invoke({
        contract: firstContract.address,
        method: "put",
        args: [u(19)],
      });
      await env.testing.ledger.set({ sequence: 155, timestamp: 77n });
      await env.testing.network.configure({ instruction_price: 999 });
      await env.reset();
      assertEquals((await env.snapshots.capture()).bytes, empty.bytes);
      assertEquals(await env.accounts.get(firstAccount.address), undefined);
      assertEquals(
        (await env.accounts.create({ balanceStroops: 99n })).address,
        firstAccount.address,
      );
      assertEquals(
        (
          await env.contracts.deploy({
            code: await env.contracts.install(wasm),
          })
        ).address,
        firstContract.address,
      );
    } finally {
      await env.dispose();
    }
  });

  it("retains a bounded detached history and permits history to be disabled", async () => {
    for (const maximum of [0, 2]) {
      const { env, contract } = await deployed({ maxHistoryEntries: maximum });
      try {
        for (let value = 1; value <= 4; value++) {
          await env.testing.ledger.set({ sequence: 100 + value });
          await env.contracts.invoke({
            contract: contract.address,
            method: "put",
            args: [u(value)],
          });
        }
        const inspection = env.inspect();
        assertEquals(inspection.history.length, maximum);
        if (maximum !== 0) {
          assertEquals(
            inspection.history.map((entry) => entry.sequence),
            [103, 104],
          );
          inspection.history[0].eventXdr.length = 0;
          assertEquals(env.inspect().history[0].eventXdr.length, 1);
        }
        inspection.config.sequence = 1;
        assertEquals(env.ledger.info().sequence, 104);
      } finally {
        await env.dispose();
      }
    }
  });

  it("keeps successful budget-scope writes even if the callback fails, while restoring the limit", async () => {
    const { env, contract } = await deployed();
    try {
      const before = env.inspect().config;
      const cause = new RangeError("Caller failure after successful write");
      const failure = await assertRejects(() =>
        env.testing.budget.withLimits(
          { cpuInstructions: 100000000 },
          async (scope) => {
            await scope.contracts.invoke({
              contract: contract.address,
              method: "put",
              args: [u(33)],
            });
            throw cause;
          },
        )
      );
      assertStrictEquals(failure, cause);
      assertEquals(env.inspect().config.cpu_limit, before.cpu_limit);
      assertEquals(env.inspect().config.memory_limit, before.memory_limit);
      assertEquals(
        (
          await env.contracts.invoke({
            contract: contract.address,
            method: "get",
          })
        ).value,
        33,
      );
    } finally {
      await env.dispose();
    }
  });

  it("expires scope handles after callback completion and rejects reentry from argument getters", async () => {
    const { env, contract } = await deployed();
    try {
      let stale: InvocationScope | undefined;
      await env.testing.budget.withLimits({}, (scope) => {
        stale = scope;
        return 7;
      });
      assert(stale);
      await assertRejects(
        () =>
          stale!.contracts.invoke({
            contract: contract.address,
            method: "get",
          }),
        ERROR.Busy,
      );
      await assertRejects(
        () =>
          env.accounts.create({
            get balanceStroops() {
              env.storage.digest();
              return 1n;
            },
          }),
        ERROR.Busy,
      );
      assertEquals(
        (
          await env.contracts.invoke({
            contract: contract.address,
            method: "get",
          })
        ).value,
        0,
      );
    } finally {
      await env.dispose();
    }
  });

  it("uses an explicit deployment salt without consuming the next generated identity", async () => {
    const { env, code } = await deployed({ seed: "explicit-salt" });
    let fork: Env | undefined;
    try {
      fork = await env.snapshots.fork(await env.snapshots.capture());
      await env.contracts.deploy({ code, salt: new Uint8Array(32).fill(19) });
      assertEquals(
        (await env.contracts.deploy({ code })).address,
        (await fork.contracts.deploy({ code })).address,
      );
    } finally {
      await fork?.dispose();
      await env.dispose();
    }
  });

  it("reads exact ledger XDR, including absent keys, without mutating the world", async () => {
    const env = await Env.create();
    try {
      const account = await env.accounts.create({
        balanceStroops: 9007199254740993n,
        sequence: 77n,
      });
      const accountId = Address.fromString(account.address).toScAddress()
        .value as xdr.AccountId;
      const key = xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({ accountId }),
      );
      const before = await env.snapshots.capture();
      const result = await env.storage.entries([key]);
      const entries = result.meta.entries as { value: number }[];
      assertEquals(entries.length, 1);
      const entry = xdr.LedgerEntry.fromXDR(result.blobs[entries[0].value]);
      assertEquals(
        (entry.data.value as xdr.AccountEntry).balance,
        9007199254740993n,
      );
      assertEquals((entry.data.value as xdr.AccountEntry).seqNum, 77n);
      assertEquals((await env.storage.entries([])).meta.entries, []);
      assertEquals((await env.snapshots.capture()).bytes, before.bytes);
    } finally {
      await env.dispose();
    }
  });

  it("verifies explicit engine bytes and running metadata against an exact profile", async () => {
    await assertRejects(
      () => Env.create({ wasm: new Uint8Array() }),
      ERROR.EngineError,
    );
    await assertRejects(
      () => Env.create({ profile: { ...currentEngine, protocol: 28 } }),
      ERROR.EngineError,
    );
    await assertRejects(
      () => Env.create({ backend: "core" } as unknown as EnvOptions),
      ERROR.Unsupported,
    );
    for (
      const options of [
        { seed: "" },
        { networkPassphrase: "" },
        {
          maxHistoryEntries: -1,
        },
        { maxHistoryEntries: 1000001 },
      ]
    ) {
      await assertRejects(() => Env.create(options), ERROR.InvalidArgument);
    }
  });

  it("rejects invalid scope controls without activating a scope", async () => {
    const { env, contract } = await deployed();
    try {
      await assertRejects(
        () => env.testing.budget.withLimits({ cpuInstructions: -1 }, () => 1),
        ERROR.InvalidArgument,
      );
      await assertRejects(
        () =>
          env.testing.budget.withLimits({ memoryBytes: 4294967296 }, () => 1),
        ERROR.InvalidArgument,
      );
      await assertRejects(
        () =>
          env.testing.auth.withRecordedMock(
            {
              match: "any" as "exact",
              expected: [],
            },
            () => 1,
          ),
        ERROR.Unsupported,
      );
      assertEquals(
        (
          await env.contracts.invoke({
            contract: contract.address,
            method: "get",
          })
        ).value,
        0,
      );
    } finally {
      await env.dispose();
    }
  });

  it("rejects extra recorded child authorizations and restores state", async () => {
    const { env, contract } = await deployed();
    try {
      const account = await env.accounts.create({
        balanceStroops: 1000000000n,
      });
      const call = {
        contract: contract.address,
        method: "auth_put",
        args: [Address.fromString(account.address).toScVal(), u(9)],
      };
      const before = await env.snapshots.capture();
      await assertRejects(() =>
        env.testing.auth.withRecordedMock(
          {
            match: "exact",
            expected: [
              {
                address: account.address,
                invocation: call,
                children: [{ address: account.address, invocation: call }],
              },
            ],
          },
          (scope) => scope.contracts.invoke(call),
        )
      );
      assertEquals((await env.snapshots.capture()).bytes, before.bytes);
    } finally {
      await env.dispose();
    }
  });

  it("makes malformed account and source values typed without state changes", async () => {
    const { env, contract } = await deployed();
    try {
      const before = await env.snapshots.capture();
      await assertRejects(
        () => env.accounts.get("invalid"),
        ERROR.InvalidArgument,
      );
      await assertRejects(
        () => env.accounts.get(contract.address),
        ERROR.InvalidArgument,
      );
      await assertRejects(
        () => env.accounts.create({ balanceStroops: 0n, name: "" }),
        ERROR.InvalidArgument,
      );
      assertThrows(
        () =>
          env.execute(
            hostFunction({ contract: contract.address, method: "get" }),
            { source: contract.address },
          ),
        ERROR.InvalidArgument,
      );
      assertEquals((await env.snapshots.capture()).bytes, before.bytes);
    } finally {
      await env.dispose();
    }
  });
});
