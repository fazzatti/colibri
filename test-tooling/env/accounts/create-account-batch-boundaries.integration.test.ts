import { assert, assertEquals, assertRejects } from "@std/assert";
import { stub } from "@std/testing/mock";
import {
  Contract,
  Keypair,
  Operation,
  rpc,
  TransactionBuilder,
} from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  createAccountEnv,
  nativeAccount,
} from "colibri-internal/tests/env/account-world.ts";
import { rpcOwnerAccess } from "@/env/world/port.ts";
import { HostEnv } from "@/env/world/host-env.ts";
import * as ERROR from "@/env/rpc/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);

async function fixture(options: { guest?: boolean; existing?: boolean } = {}) {
  const env = await createAccountEnv("native-batch-provider-boundary", {
    rpc: { autoClose: false },
  });
  try {
    const source = await env.accounts.create({
      name: "source",
      balanceStroops: 1_000_000_000n,
    });
    const destination = options.existing
      ? (await env.accounts.create({
        name: "existing",
        balanceStroops: 100_000_000n,
      })).address
      : Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(173)).publicKey();
    const contract = options.guest
      ? new Contract(
        (await env.contracts.deploy({
          code: await env.contracts.install(
            await Deno.readFile(
              new URL(
                import.meta.resolve(
                  "colibri-internal/env-engine/fixtures/contract.wasm",
                ),
              ),
            ),
          ),
        })).address,
      )
      : undefined;
    await env.testing.network.configure({
      // This suite exercises the retained Classic-only planner boundary.
      parallel_planning_context: null,
      classic_planning_context: {
        ledger_sequence: env.ledger.info().sequence,
        maximum_operations: 2,
        maximum_bytes: 2 * 1024 * 1024,
        previous_hash: Array(32).fill(0),
        comparison_seed: Array(8).fill(7),
      },
    });
    const tx = new TransactionBuilder(
      await env.rpc.server.getAccount(source.address),
      {
        fee: "1000",
        networkPassphrase: env.networkPassphrase,
      },
    ).addOperation(
      Operation.createAccount({ destination, startingBalance: "1" }),
    ).setTimeout(0).build();
    tx.sign(source.keypair);
    const world = env[rpcOwnerAccess]().world;
    assert(world instanceof HostEnv && world.creationBatches);
    return {
      env,
      source,
      destination,
      tx,
      world,
      native: world.creationBatches,
      contract,
    };
  } catch (cause) {
    await env.dispose();
    throw cause;
  }
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function queued(f: Fixture) {
  assertEquals(
    (await f.env.rpc.server.sendTransaction(f.tx)).status,
    "PENDING",
  );
  return {
    snapshot: await f.env.snapshots.capture(),
    account: await nativeAccount(f.env, f.source.address),
    ledger: f.env.ledger.info(),
  };
}
async function unchangedAndRecover(
  f: Fixture,
  before: Awaited<ReturnType<typeof queued>>,
) {
  assertEquals(await f.env.snapshots.capture(), before.snapshot);
  assertEquals(await nativeAccount(f.env, f.source.address), before.account);
  assertEquals(f.env.ledger.info(), before.ledger);
  assertEquals(await f.env.accounts.get(f.destination), undefined);
  const recovered = await f.env.rpc.close();
  assertEquals(recovered.included.length, 1);
  assertEquals(
    (await nativeAccount(f.env, f.source.address)).balance,
    before.account.balance - 10_000_100n,
  );
  assertEquals(
    (await nativeAccount(f.env, f.source.address)).seqNum,
    before.account.seqNum + 1n,
  );
}

// Faults exercise native response boundaries and rollback, not new Core parity.
describe("native creation close preserves queued work across provider faults", () => {
  it("refuses a missing native batch capability before consuming queued work", async () => {
    const f = await fixture();
    const descriptor = Object.getOwnPropertyDescriptor(
      f.world,
      "creationBatches",
    );
    assert(descriptor?.configurable);
    try {
      const before = await queued(f);
      Object.defineProperty(f.world, "creationBatches", {
        ...descriptor,
        value: undefined,
      });
      try {
        await assertRejects(
          () => f.env.rpc.close(),
          ERROR.UNSUPPORTED_CAPABILITY,
        );
      } finally {
        Object.defineProperty(f.world, "creationBatches", descriptor);
      }
      await unchangedAndRecover(f, before);
    } finally {
      Object.defineProperty(f.world, "creationBatches", descriptor);
      await f.env.dispose();
    }
  });

  it("refuses a mixed Soroban close and retains its original envelope until the explicit mode is cleared", async () => {
    const f = await fixture({ guest: true });
    try {
      assert(f.contract);
      const tx = new TransactionBuilder(
        await f.env.rpc.server.getAccount(f.source.address),
        { fee: "100", networkPassphrase: f.env.networkPassphrase },
      )
        .addOperation(f.contract.call("get")).setTimeout(0).build();
      const simulation = await f.env.rpc.server.simulateTransaction(tx);
      assert(rpc.Api.isSimulationSuccess(simulation));
      const ready = rpc.assembleTransaction(tx, simulation).build();
      ready.sign(f.source.keypair);
      const sent = await f.env.rpc.server.sendTransaction(ready);
      assertEquals(sent.status, "PENDING");
      const before = await f.env.snapshots.capture();
      await assertRejects(
        () => f.env.rpc.close(),
        ERROR.UNSUPPORTED_CAPABILITY,
        "mixed/Soroban",
      );
      assertEquals(await f.env.snapshots.capture(), before);
      await f.env.testing.network.configure({ classic_planning_context: null });
      assertEquals((await f.env.rpc.close()).included, [sent.hash]);
      assertEquals(
        (await f.env.rpc.server.getTransaction(sent.hash)).status,
        "SUCCESS",
      );
    } finally {
      await f.env.dispose();
    }
  });

  it("rejects a preview clock disagreement and leaves the exact pending snapshot recoverable", async () => {
    const f = await fixture();
    try {
      const before = await queued(f), preview = f.native.preview.bind(f.native);
      {
        using _fault = stub(
          f.native,
          "preview",
          async (...args) => ({
            ...await preview(...args),
            sequence: before.ledger.sequence + 2,
          }),
        );
        const error = await assertRejects(
          () => f.env.rpc.close(),
          ERROR.INTERNAL_FAILURE,
        );
        assertEquals(
          error.cause,
          "Native preview disagrees with the requested close clock",
        );
      }
      await unchangedAndRecover(f, before);
    } finally {
      await f.env.dispose();
    }
  });

  for (
    const fault of [
      "clock",
      "hash",
      "envelope",
      "rowCount",
      "rowIndex",
    ] as const
  ) {
    it(`rolls back a real native commit after a corrupted ${fault} response and subsequently applies once`, async () => {
      const f = await fixture();
      try {
        const before = await queued(f), commit = f.native.commit.bind(f.native);
        let committed = false;
        {
          using _fault = stub(f.native, "commit", async (token) => {
            const batch = await commit(token);
            assertEquals(
              f.world.ledger.info().sequence,
              before.ledger.sequence + 1,
            );
            committed = true;
            if (fault === "clock") batch.timestamp++;
            if (fault === "hash") batch.setHash = new Uint8Array(32).fill(19);
            if (fault === "envelope") batch.envelopes = [];
            if (fault === "rowCount") batch.rows = [];
            if (fault === "rowIndex") batch.rows[0].inputIndex = 1;
            return batch;
          });
          const error = await assertRejects(
            () => f.env.rpc.close(),
            ERROR.INTERNAL_FAILURE,
          );
          assertEquals(
            error.cause,
            "Native batch disagrees with its preview or original pending snapshot",
          );
        }
        assert(committed);
        await unchangedAndRecover(f, before);
      } finally {
        await f.env.dispose();
      }
    });
  }

  it("retains a real included operation failure with its fee and consumed sequence but no body transfer", async () => {
    const f = await fixture({ existing: true });
    try {
      const before = await queued(f),
        destination = await nativeAccount(f.env, f.destination);
      const closed = await f.env.rpc.close();
      assertEquals(closed.included.length, 1);
      const result = await f.env.rpc.server.getTransaction(closed.included[0]);
      assertEquals(result.status, "FAILED");
      assert(result.status === "FAILED");
      assertEquals(result.resultXdr.feeCharged, 100n);
      assertEquals(
        (await nativeAccount(f.env, f.source.address)).balance,
        before.account.balance - 100n,
      );
      assertEquals(
        (await nativeAccount(f.env, f.source.address)).seqNum,
        before.account.seqNum + 1n,
      );
      assertEquals(await nativeAccount(f.env, f.destination), destination);
      const snapshot = await f.env.snapshots.capture();
      const imported = await f.env.snapshots.import(
        await f.env.snapshots.export(snapshot),
      );
      assertEquals(imported, snapshot);
    } finally {
      await f.env.dispose();
    }
  });
  it("rejects missing or false native batch replay without changing the parent snapshot", async () => {
    const f = await fixture();
    try {
      await queued(f);
      await f.env.rpc.close();
      const before = await f.env.snapshots.capture();
      const snapshots = f.world.snapshots;
      const fork = snapshots.fork.bind(snapshots);
      for (const mode of ["missing", "false"] as const) {
        let disposed = 0;
        {
          using _proof = stub(snapshots, "fork", async (...args) => {
            const child = await fork(...args);
            const dispose = child.dispose.bind(child);
            Object.defineProperty(child, "dispose", {
              value: async () => {
                disposed++;
                await dispose();
              },
            });
            Object.defineProperty(child, "creationBatches", {
              value: mode === "missing" ? undefined : {
                ...child.creationBatches!,
                verify: () => Promise.resolve(false),
              },
            });
            return child;
          });
          await assertRejects(
            () => f.env.snapshots.restore(before),
            ERROR.INVALID_SNAPSHOT,
          );
        }
        assertEquals(disposed, 1);
        assertEquals(await f.env.snapshots.capture(), before);
      }
      await f.env.snapshots.restore(before);
      assertEquals(await f.env.snapshots.capture(), before);
    } finally {
      await f.env.dispose();
    }
  });
});
