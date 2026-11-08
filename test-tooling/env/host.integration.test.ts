/** Real contract-host behavior with deterministic, process-local fixtures. */
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { authorizeEntry } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Address,
  Env,
  hex,
  hostFunction,
  Keypair,
  nativeToScVal,
  sha,
  xdr,
} from "@/env/env.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const wasm = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
const u = (value: number) => nativeToScVal(value, { type: "u32" });
const address = (value: string) => Address.fromString(value).toScVal();
async function fixture(seed = "host-behavior") {
  const env = await Env.create({ seed });
  try {
    const alice = await env.accounts.create({
      name: "alice",
      balanceStroops: 100_0000000n,
    });
    const bob = await env.accounts.create({
      name: "bob",
      balanceStroops: 100_0000000n,
    });
    const code = await env.contracts.install(wasm);
    const contract = await env.contracts.deploy({
      code,
      source: alice.address,
    });
    return { env, alice, bob, code, contract };
  } catch (error) {
    await env.dispose();
    throw error;
  }
}

describe("Env real contract host", () => {
  it("installs actual WASM, returns committed events and rolls back guest writes on failure", async () => {
    const { env, code, contract } = await fixture();
    try {
      assertEquals(hex(code), hex(sha(wasm)));
      const receipt = await env.contracts.invoke({
        contract: contract.address,
        method: "put",
        args: [u(7)],
      });
      assertEquals(receipt.value, 7);
      assertEquals(receipt.events.length, 1);
      assert(receipt.instructions > 0);
      assert(receipt.memory > 0);
      const before = await env.snapshots.capture();
      await assertRejects(() =>
        env.contracts.invoke({
          contract: contract.address,
          method: "write_fail",
          args: [u(99)],
        })
      );
      assertEquals((await env.snapshots.capture()).bytes, before.bytes);
      assertEquals(
        (await env.contracts.invoke({
          contract: contract.address,
          method: "get",
        }))
          .value,
        7,
      );
    } finally {
      await env.dispose();
    }
  });

  it("enforces real account signatures, expiration and nonce replay protection", async () => {
    const { env, alice, bob, contract } = await fixture();
    try {
      const call = {
        contract: contract.address,
        method: "auth_put",
        args: [address(alice.address), u(8)],
      };
      await assertRejects(() => env.contracts.invoke(call));
      const simulation = await env.contracts.simulate(call);
      assertEquals(simulation.auth.length, 1);
      const wrong = await env.testing.auth.sign(
        simulation.auth[0],
        bob.keypair,
        110,
      );
      await assertRejects(() =>
        env.contracts.invoke({ ...call, auth: [wrong] })
      );
      const signed = await env.testing.auth.sign(
        simulation.auth[0],
        alice.keypair,
        110,
      );
      assertEquals(
        (await env.contracts.invoke({ ...call, auth: [signed] })).value,
        8,
      );
      await assertRejects(() =>
        env.contracts.invoke({ ...call, auth: [signed] })
      );
      const nextCall = { ...call, args: [address(alice.address), u(9)] };
      const next = await env.contracts.simulate(nextCall);
      const expired = await env.testing.auth.sign(
        next.auth[0],
        alice.keypair,
        110,
      );
      await env.testing.ledger.set({ sequence: 111 });
      await assertRejects(() =>
        env.contracts.invoke({ ...nextCall, auth: [expired] })
      );
      assertEquals(
        (await env.contracts.invoke({
          contract: contract.address,
          method: "get",
        })).value,
        8,
      );
    } finally {
      await env.dispose();
    }
  });

  it("mocked authorization preserves contract role checks and requires the recorded invocation", async () => {
    const { env, alice, bob, contract } = await fixture();
    try {
      await env.contracts.invoke({
        contract: contract.address,
        method: "init_admin",
        args: [address(alice.address)],
      });
      const call = {
        contract: contract.address,
        method: "admin_put",
        args: [address(alice.address), u(12)],
      };
      assertEquals(
        (await env.testing.auth.withRecordedMock({
          expected: [{ address: alice.address, invocation: call }],
          match: "exact",
        }, (scope) => scope.contracts.invoke(call))).value,
        12,
      );
      await assertRejects(() => env.contracts.invoke(call));
      const bad = { ...call, args: [address(bob.address), u(15)] };
      await assertRejects(() =>
        env.testing.auth.withRecordedMock({
          expected: [{ address: bob.address, invocation: bad }],
          match: "exact",
        }, (scope) => scope.contracts.invoke(bad))
      );
      const before = await env.snapshots.capture();
      const unguarded = {
        contract: contract.address,
        method: "put",
        args: [u(42)],
      };
      await assertRejects(() =>
        env.testing.auth.withRecordedMock({
          expected: [{ address: alice.address, invocation: unguarded }],
          match: "exact",
        }, (scope) => scope.contracts.invoke(unguarded))
      );
      assertEquals((await env.snapshots.capture()).bytes, before.bytes);
    } finally {
      await env.dispose();
    }
  });

  it("rejects unused, repeated and concurrent scoped invocations without leaving authority active", async () => {
    const { env, contract } = await fixture();
    const call = { contract: contract.address, method: "put", args: [u(9)] };
    try {
      const before = await env.snapshots.capture();
      await assertRejects(() =>
        env.testing.auth.withRecordedMock(
          { match: "exact", expected: [] },
          () => Promise.resolve(),
        )
      );
      await assertRejects(() =>
        env.testing.auth.withRecordedMock(
          { match: "exact", expected: [] },
          async (scope) => {
            await scope.contracts.invoke(call);
            await scope.contracts.invoke(call);
          },
        )
      );
      assertEquals((await env.snapshots.capture()).bytes, before.bytes);
      await env.testing.auth.withRecordedMock(
        { match: "exact", expected: [] },
        async (scope) => {
          await assertRejects(() => env.contracts.invoke(call));
          await assertRejects(() =>
            env.accounts.create({ balanceStroops: 0n })
          );
          await assertRejects(() => env.dispose());
          await assertRejects(() =>
            env.testing.budget.withLimits({}, () => Promise.resolve())
          );
          await scope.contracts.invoke(call);
        },
      );
      assertEquals(
        (await env.contracts.invoke({
          contract: contract.address,
          method: "get",
        })).value,
        9,
      );
    } finally {
      await env.dispose();
    }
  });

  it("exposes requested ledger sequence and exact timestamp to contract code", async () => {
    const { env, contract } = await fixture();
    try {
      await env.testing.ledger.set({ sequence: 102, timestamp: 1700000033n });
      assertEquals(
        (await env.contracts.invoke({
          contract: contract.address,
          method: "seq",
        })).value,
        102,
      );
      assertEquals(
        (await env.contracts.invoke({
          contract: contract.address,
          method: "time",
        })).value,
        1700000033n,
      );
      const before = env.ledger.info();
      await assertRejects(() => env.testing.ledger.set({ sequence: -1 }));
      await assertRejects(() => env.testing.ledger.set({ timestamp: -1n }));
      assertEquals(env.ledger.info(), before);
      await assertRejects(() => env.ledger.close());
      await assertRejects(() => env.ledger.upgrade(30));
    } finally {
      await env.dispose();
    }
  });

  it("uses host resource accounting with explicit synthetic prices and does not mutate simulations", async () => {
    const { env, contract } = await fixture();
    try {
      const call = { contract: contract.address, method: "put", args: [u(20)] };
      const before = await env.snapshots.capture();
      const first = await env.contracts.simulate(call);
      assertEquals((await env.snapshots.capture()).bytes, before.bytes);
      assert(first.transactionData);
      assertEquals(
        first.resourceFee,
        (BigInt(first.transactionData.resources.instructions) * 100n + 9999n) /
          10000n,
      );
      assert(first.instructions > 0);
      assert(first.transactionData.resources.instructions > first.instructions);
      assertEquals(first.transactionData.resourceFee, first.resourceFee);
      await env.testing.network.configure({ instruction_price: 200 });
      const second = await env.contracts.simulate(call);
      assertEquals(second.instructions, first.instructions);
      assert(second.transactionData);
      assertEquals(
        second.transactionData.resources.instructions,
        first.transactionData.resources.instructions,
      );
      assertEquals(second.transactionData.resourceFee, second.resourceFee);
      assertEquals(
        second.resourceFee,
        (BigInt(second.transactionData.resources.instructions) * 200n + 9999n) /
          10000n,
      );
      for (
        const price of ["event_price", "write_price", "rent_price"] as const
      ) {
        await env.testing.network.configure({ [price]: 1000 });
        const changed = await env.contracts.simulate(call);
        assert(changed.resourceFee! > second.resourceFee!);
        await env.testing.network.configure({ [price]: 0 });
      }
      const config = env.inspect().config;
      await assertRejects(() =>
        env.testing.network.configure({ min_ttl: 1, max_ttl: 0 })
      );
      assertEquals(env.inspect().config, config);
    } finally {
      await env.dispose();
    }
  });

  it("enforces CPU and memory limits and restores configuration after each scope", async () => {
    const { env, contract } = await fixture();
    try {
      const call = { contract: contract.address, method: "put", args: [u(9)] };
      const before = await env.snapshots.capture();
      for (const limits of [{ cpuInstructions: 1 }, { memoryBytes: 1 }]) {
        await assertRejects(() =>
          env.testing.budget.withLimits(
            limits,
            (scope) => scope.contracts.invoke(call),
          )
        );
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
      }
      assertEquals(
        (await env.testing.budget.withLimits(
          {},
          (scope) => scope.contracts.invoke(call),
        )).value,
        9,
      );
      assertEquals(
        (await env.contracts.invoke({
          contract: contract.address,
          method: "get",
        })).value,
        9,
      );
    } finally {
      await env.dispose();
    }
  });

  it("round-trips a detached snapshot, restores PRNG and isolates fork writes", async () => {
    const { env, contract } = await fixture();
    let fork: Env | undefined;
    try {
      const base = await env.snapshots.capture();
      const bytes = await env.snapshots.export(base);
      const imported = await env.snapshots.import(bytes);
      bytes.fill(0);
      assertNotEquals(imported.bytes, bytes);
      const random = { contract: contract.address, method: "random" };
      const first = (await env.contracts.invoke(random)).value;
      await env.snapshots.restore(imported);
      assertEquals((await env.contracts.invoke(random)).value, first);
      fork = await env.snapshots.fork(base);
      await fork.contracts.invoke({
        contract: contract.address,
        method: "put",
        args: [u(99)],
      });
      assertEquals(
        (await env.contracts.invoke({
          contract: contract.address,
          method: "get",
        })).value,
        0,
      );
      assertEquals(
        (await fork.contracts.invoke({
          contract: contract.address,
          method: "get",
        })).value,
        99,
      );
    } finally {
      await fork?.dispose();
      await env.dispose();
    }
  });

  it("restores source identity and deterministic counters from a differently seeded world", async () => {
    const a = await Env.create({ seed: "a" });
    const b = await Env.create({ seed: "b" });
    try {
      const code = await a.contracts.install(wasm);
      await a.accounts.create({ balanceStroops: 1n });
      const saved = await a.snapshots.capture();
      await b.snapshots.restore(saved);
      assertEquals(
        (await a.contracts.deploy({ code })).address,
        (await b.contracts.deploy({ code })).address,
      );
      assertEquals(
        (await a.accounts.create({ balanceStroops: 1n })).address,
        (await b.accounts.create({ balanceStroops: 1n })).address,
      );
    } finally {
      await a.dispose();
      await b.dispose();
    }
  });

  it("isolates equal-seed worlds and lets temporary storage expire at ledger boundaries", async () => {
    const a = await fixture();
    const b = await fixture();
    try {
      assertEquals(a.contract.address, b.contract.address);
      await a.env.contracts.invoke({
        contract: a.contract.address,
        method: "put",
        args: [u(17)],
      });
      assertEquals(
        (await b.env.contracts.invoke({
          contract: b.contract.address,
          method: "get",
        })).value,
        0,
      );
      await a.env.contracts.invoke({
        contract: a.contract.address,
        method: "temp_put",
        args: [u(6)],
      });
      assertEquals(
        (await a.env.contracts.invoke({
          contract: a.contract.address,
          method: "temp_get",
        })).value,
        6,
      );
      await a.env.testing.ledger.set({ sequence: 120 });
      assertEquals(
        (await a.env.contracts.invoke({
          contract: a.contract.address,
          method: "temp_get",
        })).value,
        0,
      );
    } finally {
      await a.env.dispose();
      await b.env.dispose();
    }
  });

  it("executes contract wallet policy for actual __check_auth credentials", async () => {
    const env = await Env.create();
    try {
      const code = await env.contracts.install(wasm);
      const wallet = await env.contracts.deploy({ code });
      const app = await env.contracts.deploy({ code });
      await env.contracts.invoke({
        contract: app.address,
        method: "init_admin",
        args: [address(wallet.address)],
      });
      const call = {
        contract: app.address,
        method: "admin_put",
        args: [address(wallet.address), u(32)],
      };
      const simulation = await env.contracts.simulate(call);
      const proof = (value: number) =>
        authorizeEntry(
          simulation.auth[0],
          () => Promise.resolve({ signatureScVal: u(value) }),
          110,
          env.networkPassphrase,
        );
      await assertRejects(async () =>
        env.contracts.invoke({ ...call, auth: [await proof(41)] })
      );
      assertEquals(
        (await env.contracts.invoke({ ...call, auth: [await proof(42)] }))
          .value,
        32,
      );
    } finally {
      await env.dispose();
    }
  });

  it("runs the native Stellar Asset Contract and changes canonical account balances through signed auth", async () => {
    const env = await Env.create();
    try {
      const alice = await env.accounts.create({
        name: "a",
        balanceStroops: 100_0000000n,
      });
      const bob = await env.accounts.create({
        name: "b",
        balanceStroops: 100_0000000n,
      });
      const deployed = env.execute(
        xdr.HostFunction.hostFunctionTypeCreateContract(
          new xdr.CreateContractArgs({
            contractIdPreimage: xdr.ContractIdPreimage
              .contractIdPreimageFromAsset(xdr.Asset.assetTypeNative()),
            executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
          }),
        ),
      );
      assert(deployed.valueXdr);
      const contract = Address.fromScAddress(
        deployed.valueXdr.value as xdr.ScAddress,
      ).toString();
      const balance = async (owner: string) =>
        (await env.contracts.invoke({
          contract,
          method: "balance",
          args: [address(owner)],
        })).value;
      assertEquals(await balance(alice.address), 100_0000000n);
      const call = {
        contract,
        method: "transfer",
        args: [
          address(alice.address),
          address(bob.address),
          nativeToScVal(123n, { type: "i128" }),
        ],
      };
      const simulation = await env.contracts.simulate(call);
      const auth = await env.testing.auth.sign(
        simulation.auth[0],
        alice.keypair,
        110,
      );
      await env.contracts.invoke({ ...call, auth: [auth] });
      assertEquals(await balance(alice.address), 100_0000000n - 123n);
      assertEquals(await balance(bob.address), 100_0000000n + 123n);
      const aliceEntry = await env.accounts.get(alice.address);
      assert(aliceEntry);
      assertEquals(
        (aliceEntry.data.value as xdr.AccountEntry).balance,
        100_0000000n - 123n,
      );
    } finally {
      await env.dispose();
    }
  });

  it("rejects malformed contract bytes and keeps readonly execution state isolated", async () => {
    const { env, contract } = await fixture();
    try {
      const before = await env.snapshots.capture();
      await assertRejects(() =>
        env.contracts.install(new Uint8Array([0, 1, 2, 3]))
      );
      assertEquals((await env.snapshots.capture()).bytes, before.bytes);
      const receipt = env.execute(
        hostFunction({
          contract: contract.address,
          method: "put",
          args: [u(22)],
        }),
        { commit: false },
      );
      assertEquals(receipt.value, 22);
      assertEquals((await env.snapshots.capture()).bytes, before.bytes);
    } finally {
      await env.dispose();
    }
  });

  it("reports explicit capabilities and rejects disposed instances consistently", async () => {
    const { env, contract } = await fixture();
    assert(env.capabilities.has("host-wasm"));
    assert(!env.capabilities.has("consensus"));
    env.capabilities.require(["host-wasm", "logical-snapshot"]);
    assertThrows(() => env.capabilities.require(["consensus"]));
    const unknown = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(71))
      .publicKey();
    assertEquals(await env.accounts.get(unknown), undefined);
    await env.dispose();
    await env.dispose();
    assertThrows(() => env.ledger.info());
    assertThrows(() => env.inspect());
    assertThrows(() => env.storage.digest());
    await assertRejects(() => env.accounts.get(unknown));
    await assertRejects(() => env.snapshots.capture());
    await assertRejects(() =>
      env.contracts.invoke({ contract: contract.address, method: "get" })
    );
  });
});
