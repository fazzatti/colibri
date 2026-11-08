import {
  assert,
  assertEquals,
  assertNotStrictEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { stub } from "@std/testing/mock";
import { Account, Keypair, Operation, TransactionBuilder } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { CoreEnv } from "@colibri/test-tooling/env/core";
import { CoreEnv as InternalCoreEnv } from "@/env/core/env.ts";
import { Env } from "@/env/env.ts";
import * as ERROR from "@/env/error.ts";
import { rpcOwnerAccess } from "@/env/world/port.ts";

const { describe, it } = recordColibriTests(import.meta.url);

describe("Env facade persistence and caller boundaries", () => {
  it("preserves the public optional Core class identity without starting a process", () => {
    assertStrictEquals(CoreEnv, InternalCoreEnv);
  });

  it("imports complete snapshots into an unbound world and restores host snapshots through an existing connection", async () => {
    const source = await Env.create({ seed: "composite-source" });
    const target = await Env.create({ seed: "unbound-target" });
    try {
      const account = await source.accounts.create({ balanceStroops: 17n });
      const host = await source.snapshots.capture();
      const server = source.rpc.server;
      await source.rpc.close();
      const complete = await source.snapshots.capture();
      const before = await target.snapshots.capture();
      const imported = await target.snapshots.import(complete.bytes);
      assertNotStrictEquals(imported.bytes, complete.bytes);
      assertEquals(imported.bytes, complete.bytes);
      assertEquals((await target.snapshots.capture()).bytes, before.bytes);
      await target.snapshots.restore(imported);
      assertEquals((await target.snapshots.capture()).bytes, complete.bytes);
      assertEquals(
        await target.accounts.get(account.address),
        await source.accounts.get(account.address),
      );
      assertEquals(await target.snapshots.export(imported), complete.bytes);
      await source.snapshots.restore(host);
      assertStrictEquals(source.rpc.server, server);
      assertEquals(
        (await server.getLatestLedger()).sequence,
        source.ledger.info().sequence,
      );
      assertEquals((await source.rpc.snapshots.capture()).ledgers, []);
      assertEquals(
        await source.accounts.get(account.address),
        await target.accounts.get(account.address),
      );
    } finally {
      await target.dispose();
      await source.dispose();
    }
  });

  it("rejects malformed snapshot routing without changing the current world", async () => {
    await Env.use({}, async (env) => {
      const before = await env.snapshots.capture();
      for (
        const bytes of [
          null,
          new Uint8Array([255]),
          new TextEncoder().encode("{}"),
        ]
      ) {
        await assertRejects(
          () => env.snapshots.import(bytes as Uint8Array),
          ERROR.SnapshotError,
        );
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
      }
    });
  });

  it("rejects reentry and both disposal routes during an active composite capture", async () => {
    const env = await Env.create();
    try {
      const model = env.rpc;
      const capture = env.snapshots.capture();
      assertThrows(() => env.inspect(), ERROR.Busy);
      const facadeDisposal = assertRejects(() => env.dispose(), ERROR.Busy);
      const modelDisposal = assertRejects(() => model.dispose(), ERROR.Busy);
      await Promise.all([capture, facadeDisposal, modelDisposal]);
      assertEquals((await model.server.getHealth()).status, "healthy");
    } finally {
      await env.dispose();
    }
  });

  it("disposes a complete fork if attaching its restored model fails", async () => {
    const parent = await Env.create();
    parent.rpc;
    const before = await parent.snapshots.capture();
    const original = Env.prototype[rpcOwnerAccess];
    const failure = new ERROR.SnapshotError(
      "Injected complete-model restore failure",
    );
    let child: Env | undefined;
    const hook = stub(Env.prototype, rpcOwnerAccess, function (this: Env) {
      const hooks = original.call(this);
      if (this === parent) return hooks;
      child = this;
      return {
        ...hooks,
        attach(owner) {
          hooks.attach(owner);
          owner.snapshots.restore = () => Promise.reject(failure);
        },
      };
    });
    try {
      const thrown = await assertRejects(
        () => parent.snapshots.fork(before),
        ERROR.SnapshotError,
      );
      assertStrictEquals(thrown, failure);
      assert(child);
      assertThrows(() => child!.inspect(), ERROR.Disposed);
      assertEquals((await parent.snapshots.capture()).bytes, before.bytes);
    } finally {
      hook.restore();
      await child?.dispose();
      await parent.dispose();
    }
  });

  it("rejects malformed storage/configuration inputs and simulation controls atomically", async () => {
    await Env.use({}, async (env) => {
      const source = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(31));
      const envelope = new TransactionBuilder(
        new Account(source.publicKey(), "0"),
        {
          fee: "100",
          networkPassphrase: env.networkPassphrase,
        },
      ).addOperation(Operation.restoreFootprint({})).setTimeout(0).build()
        .toEnvelope();
      const before = await env.snapshots.capture();
      for (
        const options of [{ unknown: true }, { authMode: "invalid" }, {
          useUpgradedAuth: 1,
        }]
      ) {
        await assertRejects(
          () => env.transactions.simulate(envelope, options as never),
          ERROR.InvalidArgument,
        );
      }
      await assertRejects(
        () => env.storage.entries({} as never),
        ERROR.InvalidArgument,
      );
      for (
        const action of [
          () => env.storage.inspect({} as never),
          () => env.storage.simulateRestore({ keys: null as never }),
          () => env.storage.restore({ keys: {} as never }),
          () =>
            env.storage.simulateExtendTtl({ keys: 1 as never, extendTo: 5 }),
          () =>
            env.storage.extendTtl({ keys: "invalid" as never, extendTo: 5 }),
          () => env.testing.storage.sweepExpired({ keys: {} as never }),
        ]
      ) {
        await assertRejects(
          action,
          ERROR.InvalidArgument,
          "Storage keys must be an array",
        );
        assertEquals((await env.snapshots.capture()).bytes, before.bytes);
      }
      await assertRejects(() =>
        env.testing.network.loadConfiguration({
          provenance: { label: "Malformed array" },
          configSettingEntries: {} as never,
        }), ERROR.InvalidArgument);
      assertEquals((await env.snapshots.capture()).bytes, before.bytes);
    });
  });
});
