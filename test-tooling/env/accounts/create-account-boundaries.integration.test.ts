import { assert, assertEquals, assertRejects } from "@std/assert";
import { stub } from "@std/testing/mock";
import { Keypair, Operation, TransactionBuilder } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  createAccountEnv,
  nativeAccount,
} from "colibri-internal/tests/env/account-world.ts";
import { rpcOwnerAccess } from "@/env/world/port.ts";
import { HostEnv } from "@/env/world/host-env.ts";
import { hex } from "@/env/engine/codec.ts";
import * as RPC_ERROR from "@/env/rpc/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
async function fixture() {
  const env = await createAccountEnv("creation-boundary-guards", {
    rpc: { autoClose: false },
  });
  try {
    const source = await env.accounts.create({
      balanceStroops: 1_000_000_000n,
    });
    const destination = Keypair.fromRawEd25519Seed(
      new Uint8Array(32).fill(173),
    );
    const tx = new TransactionBuilder(
      await env.rpc.server.getAccount(source.address),
      {
        fee: "100",
        networkPassphrase: env.networkPassphrase,
      },
    ).addOperation(
      Operation.createAccount({
        destination: destination.publicKey(),
        startingBalance: "1",
      }),
    )
      .setTimeout(0).build();
    tx.sign(source.keypair);
    const world = env[rpcOwnerAccess]().world;
    assert(world instanceof HostEnv);
    const native = world.creationTransactions;
    const descriptor = Object.getOwnPropertyDescriptor(
      world,
      "creationTransactions",
    );
    assert(descriptor?.configurable);
    return { env, source, destination, tx, world, native, descriptor };
  } catch (cause) {
    await env.dispose();
    throw cause;
  }
}

// Deliberately corrupted provider/capability boundaries. These tests require
// rejection/rollback; they do not claim Core parity for the injected faults.
describe("Classic creation rejects inconsistent provider boundaries", () => {
  for (const phase of ["admission", "collection", "application"] as const) {
    it(`rejects a missing Classic capability at ${phase} without fees, fabricated inclusion or lost queued work`, async () => {
      const f = await fixture();
      const disable = () =>
        Object.defineProperty(f.world, "creationTransactions", {
          ...f.descriptor,
          value: undefined,
        });
      const restore = () =>
        Object.defineProperty(f.world, "creationTransactions", f.descriptor);
      try {
        if (phase !== "admission") {
          assertEquals(
            (await f.env.rpc.server.sendTransaction(f.tx)).status,
            "PENDING",
          );
        }
        const before = await f.env.snapshots.capture();
        if (phase === "application") {
          const validate = f.native.validate.bind(f.native);
          {
            using _fault = stub(f.native, "validate", async (...args) => {
              const receipt = await validate(...args);
              if (args[1] === "collection") disable();
              return receipt;
            });
            await assertRejects(
              () => f.env.rpc.close(),
              RPC_ERROR.UNSUPPORTED_CAPABILITY,
            );
          }
        } else {
          disable();
          await assertRejects(
            () =>
              phase === "admission"
                ? f.env.rpc.call("sendTransaction", {
                  transaction: f.tx.toXDR(),
                })
                : f.env.rpc.close(),
            RPC_ERROR.UNSUPPORTED_CAPABILITY,
          );
        }
        restore();
        assertEquals(await f.env.snapshots.capture(), before);
        assertEquals(
          await f.env.accounts.get(f.destination.publicKey()),
          undefined,
        );
        assertEquals(
          (await f.env.rpc.server.getTransaction(hex(f.tx.hash()))).status,
          "NOT_FOUND",
        );
        if (phase === "admission") {
          assertEquals(
            (await f.env.rpc.server.sendTransaction(f.tx)).status,
            "PENDING",
          );
        }
        await f.env.rpc.close();
        assertEquals(
          (await f.env.rpc.server.getTransaction(hex(f.tx.hash()))).status,
          "SUCCESS",
        );
        assertEquals(
          (await nativeAccount(f.env, f.source.address)).balance,
          989_999_900n,
        );
      } finally {
        restore();
        await f.env.dispose();
      }
    });
  }
  it("rejects an accepted native response whose original admission context was lost before enqueueing", async () => {
    const f = await fixture();
    try {
      const before = await f.env.snapshots.capture();
      const validate = f.native.validate.bind(f.native);
      {
        using _fault = stub(f.native, "validate", async (...args) => {
          const receipt = await validate(...args);
          assert(receipt.accepted && receipt.admissionWitness);
          return { ...receipt, admissionWitness: undefined };
        });
        await assertRejects(
          () =>
            f.env.rpc.call("sendTransaction", { transaction: f.tx.toXDR() }),
          RPC_ERROR.INTERNAL_FAILURE,
        );
      }
      assertEquals(await f.env.snapshots.capture(), before);
      assertEquals(
        (await f.env.rpc.server.getTransaction(hex(f.tx.hash()))).status,
        "NOT_FOUND",
      );
      assertEquals(
        (await f.env.rpc.server.sendTransaction(f.tx)).status,
        "PENDING",
      );
      await f.env.rpc.close();
      assertEquals(
        (await f.env.rpc.server.getTransaction(hex(f.tx.hash()))).status,
        "SUCCESS",
      );
    } finally {
      await f.env.dispose();
    }
  });
  it("does not fabricate a FAILED inclusion when real Rust rejects the original transaction before applying", async () => {
    const f = await fixture();
    try {
      const initial = await nativeAccount(f.env, f.source.address);
      const ledger = f.env.ledger.info();
      assertEquals(
        (await f.env.rpc.server.sendTransaction(f.tx)).status,
        "PENDING",
      );
      const validate = f.native.validate.bind(f.native);
      const apply = f.native.apply.bind(f.native);
      let sawRejection = false;
      {
        // A controlled fixture edit between collection and application exercises
        // the guard. It is not evidence of Core transaction-set scheduling.
        using _invalidation = stub(f.native, "validate", async (...args) => {
          const receipt = await validate(...args);
          if (args[1] === "collection") {
            await f.world.accounts.register({
              address: f.source.address,
              balanceStroops: 0n,
              onExists: "replace",
            });
          }
          return receipt;
        });
        using _observe = stub(f.native, "apply", async (envelope) => {
          assertEquals(envelope.toXDR("base64"), f.tx.toXDR());
          const receipt = await apply(envelope);
          assertEquals(receipt.phase, "rejected");
          assertEquals(
            receipt.transactionResult.result.type,
            "txInsufficientBalance",
          );
          assertEquals(receipt.charged, 0n);
          assertEquals(receipt.transactionMeta, undefined);
          sawRejection = true;
          return receipt;
        });
        assertEquals((await f.env.rpc.close()).included, []);
      }
      assert(sawRejection);
      const final = await nativeAccount(f.env, f.source.address);
      assertEquals(final.seqNum, initial.seqNum);
      assertEquals(final.balance, 0n);
      assertEquals(
        await f.env.accounts.get(f.destination.publicKey()),
        undefined,
      );
      assertEquals(
        (await f.env.rpc.server.getTransaction(hex(f.tx.hash()))).status,
        "NOT_FOUND",
      );
      assertEquals(f.env.ledger.info().sequence, ledger.sequence + 1);
      const saved = await f.env.rpc.snapshot();
      assertEquals(saved.pending, []);
      assertEquals(saved.ledgers.at(-1)?.transactions, []);
      assertEquals(saved.ledgers.at(-1)?.events, []);
    } finally {
      await f.env.dispose();
    }
  });
});
