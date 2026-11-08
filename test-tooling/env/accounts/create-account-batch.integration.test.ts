import { assert, assertEquals, assertRejects } from "@std/assert";
import { Keypair, Operation, TransactionBuilder, xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  createAccountEnv,
  nativeAccount,
} from "colibri-internal/tests/env/account-world.ts";
import type { ClassicPlanningContext, Env } from "@colibri/test-tooling/env";
import type { RpcHostPort } from "@/env/world/port.ts";
import { pack, unpack } from "@/env/engine/wire.ts";
import { b64, unb64 } from "@/env/engine/codec.ts";

const { describe, it } = recordColibriTests(import.meta.url);
// These are explicit manual fixture inputs, not a captured Core header or a
// canonical ledger commitment. Exact Core comparisons supply their own header.
function context(env: Env, operations = 2): ClassicPlanningContext {
  return {
    ledger_sequence: env.ledger.info().sequence,
    maximum_operations: operations,
    maximum_bytes: 2 * 1024 * 1024,
    previous_hash: Array(32).fill(0),
    comparison_seed: Array(8).fill(7),
  };
}

describe("native creation batch through normal RPC close and complete snapshots", () => {
  for (const wrapped of [false, true]) {
    for (const bid of [100, 1000]) {
      it(`defers the original ${wrapped ? "wrapped" : "ordinary"} bid${bid} across a fee upgrade without recharging or resubmission`, async () => {
        const env = await createAccountEnv(`native batch ${wrapped}/${bid}`, {
          rpc: { autoClose: false, maxTransactions: 1 },
        });
        try {
          const payer = await env.accounts.create({
            name: "payer",
            balanceStroops: 1_000_000_000n,
          });
          const blocker = await env.accounts.create({
            name: "blocker",
            balanceStroops: 1_000_000_000n,
          });
          const destination = Keypair.fromRawEd25519Seed(
            new Uint8Array(32).fill(232),
          );
          await env.testing.network.configure({
            classic_planning_context: context(env),
          });
          const initial = env.ledger.info();
          const source = await nativeAccount(env, payer.address);
          const inner = new TransactionBuilder(
            await env.rpc.server.getAccount(payer.address),
            { fee: String(bid), networkPassphrase: env.networkPassphrase },
          )
            .addOperation(
              Operation.createAccount({
                destination: destination.publicKey(),
                startingBalance: "1",
              }),
            )
            .setTimeout(0).build();
          inner.sign(payer.keypair);
          const target = wrapped
            ? TransactionBuilder.buildFeeBumpTransaction(
              payer.keypair,
              String(bid),
              inner,
              env.networkPassphrase,
            )
            : inner;
          if (wrapped) target.sign(payer.keypair);
          const original = target.toXDR();
          const competitor = new TransactionBuilder(
            await env.rpc.server.getAccount(blocker.address),
            { fee: "20000", networkPassphrase: env.networkPassphrase },
          );
          for (const byte of [234, 235]) {
            competitor.addOperation(Operation.createAccount({
              destination: Keypair.fromRawEd25519Seed(
                new Uint8Array(32).fill(byte),
              ).publicKey(),
              startingBalance: "1",
            }));
          }
          const competing = competitor.setTimeout(0).build();
          competing.sign(blocker.keypair);
          const sent = await env.rpc.server.sendTransaction(target);
          const other = await env.rpc.server.sendTransaction(competing);
          assertEquals(sent.status, "PENDING");
          assertEquals(other.status, "PENDING");
          const first = await env.rpc.close();
          assertEquals(first.ledger, initial.sequence + 1);
          assertEquals(first.included, [other.hash]);
          assertEquals(first.remaining, [sent.hash]);
          assertEquals(first.nativeCreation?.componentBaseFee, "20000");
          assertEquals(first.modelClearingBid, null);
          const included = await env.rpc.server.getTransaction(other.hash);
          assert(included.status === "SUCCESS");
          assertEquals(included.resultXdr.feeCharged, 40_000n);
          assertEquals(
            (await nativeAccount(env, blocker.address)).balance,
            979_960_000n,
          );
          assertEquals(await nativeAccount(env, payer.address), source);
          assertEquals(
            await env.accounts.get(destination.publicKey()),
            undefined,
          );
          const pending = await env.snapshots.capture();
          const encoded = await env.snapshots.export(pending);
          const imported = await env.snapshots.import(encoded);
          const fork = await env.snapshots.fork(imported);
          try {
            assertEquals(
              (await fork.rpc.snapshots.capture()).pending[0].envelope,
              original,
            );
            await env.testing.network.configure({
              base_fee: 137n,
              classic_planning_context: context(env),
            });
            const second = await env.rpc.close();
            assertEquals(second.ledger, initial.sequence + 2);
            assertEquals(second.remaining, []);
            if (bid === 100) {
              assertEquals(second.included, []);
              assertEquals(second.nativeCreation?.rejected, [sent.hash]);
              assertEquals(await nativeAccount(env, payer.address), source);
              assertEquals(
                await env.accounts.get(destination.publicKey()),
                undefined,
              );
            } else {
              assertEquals(second.included, [sent.hash]);
              const result = await env.rpc.server.getTransaction(sent.hash);
              assert(result.status === "SUCCESS");
              assertEquals(result.envelopeXdr.toXDR("base64"), original);
              const fee = wrapped ? 274n : 137n;
              assertEquals(result.resultXdr.feeCharged, fee);
              assertEquals(
                (await nativeAccount(env, payer.address)).balance,
                source.balance - 10_000_000n - fee,
              );
              assertEquals(
                (await nativeAccount(env, payer.address)).seqNum,
                source.seqNum + 1n,
              );
              assertEquals(
                (await nativeAccount(env, destination.publicKey())).seqNum,
                BigInt(second.ledger) << 32n,
              );
            }
            assertEquals(
              (await fork.rpc.snapshots.capture()).pending[0].envelope,
              original,
            );
            assertEquals(await nativeAccount(fork, payer.address), source);
            const complete = await env.snapshots.capture();
            await env.snapshots.import(await env.snapshots.export(complete));
            await env.snapshots.restore(pending);
            assertEquals(
              (await env.rpc.snapshots.capture()).pending[0].envelope,
              original,
            );
            assertEquals(await nativeAccount(env, payer.address), source);
          } finally {
            await fork.dispose();
          }
        } finally {
          await env.dispose();
        }
      });
    }
  }

  it("uses operation capacity rather than the legacy count and preserves shared-payer fee/body phases on restore", async () => {
    for (const payerIndex of [0, 1]) {
      const env = await createAccountEnv(`shared native payer${payerIndex}`, {
        rpc: { autoClose: false, maxTransactions: 1 },
      });
      try {
        const accounts = await Promise.all(
          [0, 1].map((index) =>
            env.accounts.create({
              name: String(index),
              balanceStroops: 1_000_000_000n,
            })
          ),
        );
        const payer = accounts[payerIndex];
        await env.testing.network.configure({
          classic_planning_context: context(env, 4),
        });
        for (const [index, source] of accounts.entries()) {
          const inner = new TransactionBuilder(
            await env.rpc.server.getAccount(source.address),
            { fee: "1000", networkPassphrase: env.networkPassphrase },
          )
            .addOperation(
              Operation.createAccount({
                destination: Keypair.fromRawEd25519Seed(
                  new Uint8Array(32).fill(240 + index),
                ).publicKey(),
                startingBalance: "1",
              }),
            )
            .setTimeout(0).build();
          inner.sign(source.keypair);
          const outer = TransactionBuilder.buildFeeBumpTransaction(
            payer.keypair,
            "2000",
            inner,
            env.networkPassphrase,
          );
          outer.sign(payer.keypair);
          assertEquals(
            (await env.rpc.server.sendTransaction(outer)).status,
            "PENDING",
          );
        }
        const closed = await env.rpc.close();
        assertEquals(closed.included.length, 2);
        assertEquals(closed.nativeCreation?.usedOperations, 4);
        assertEquals(
          closed.nativeCreation?.componentBaseFee,
          "100",
          "exact fit without a nonfitting competitor is not surge",
        );
        assertEquals(
          (await nativeAccount(env, payer.address)).balance,
          989_999_600n,
        );
        const snapshot = await env.snapshots.capture();
        await env.snapshots.import(await env.snapshots.export(snapshot));
        await env.snapshots.restore(snapshot);
        const wire = await env.rpc.server.getTransaction(closed.included[0]);
        assertEquals(Object.hasOwn(wire, "classicBatch"), false);
        assertEquals(Object.hasOwn(wire, "classicReplay"), false);
      } finally {
        await env.dispose();
      }
    }
  });

  it("rolls back a post-commit infrastructure error and rejects consistently forged packet/row fees", async () => {
    const env = await createAccountEnv("native close rollback", {
      rpc: { autoClose: false },
    });
    try {
      const source = await env.accounts.create({
        balanceStroops: 1_000_000_000n,
      });
      await env.testing.network.configure({
        classic_planning_context: context(env),
      });
      const transaction = new TransactionBuilder(
        await env.rpc.server.getAccount(source.address),
        { fee: "1000", networkPassphrase: env.networkPassphrase },
      )
        .addOperation(
          Operation.createAccount({
            destination: Keypair.fromRawEd25519Seed(
              new Uint8Array(32).fill(245),
            ).publicKey(),
            startingBalance: "1",
          }),
        )
        .setTimeout(0).build();
      transaction.sign(source.keypair);
      assertEquals(
        (await env.rpc.server.sendTransaction(transaction)).status,
        "PENDING",
      );
      const before = await env.snapshots.capture();
      const world = (env.rpc as unknown as { world: RpcHostPort }).world;
      const native = world.creationBatches;
      assert(native);
      const commit = native.commit;
      native.commit = async (token) => {
        await commit(token);
        throw new Error("injected after native commit");
      };
      try {
        await assertRejects(() => env.rpc.close());
      } finally {
        native.commit = commit;
      }
      assertEquals(await env.snapshots.capture(), before);
      await env.rpc.close();
      assertEquals(
        (await nativeAccount(env, source.address)).balance,
        989_999_900n,
      );
      const snapshot = await env.rpc.snapshots.capture();
      const forged = structuredClone(snapshot);
      const ledger = forged.ledgers[0];
      assert(ledger.creationBatch);
      const packet = unpack(unb64(ledger.creationBatch));
      const row = (packet.meta.rows as Record<string, unknown>[])[0];
      const original = xdr.TransactionResult.fromXDR(
        packet.blobs[row.transactionResult as number],
      );
      const changed = new xdr.TransactionResult({
        feeCharged: 1n,
        result: original.result,
        ext: original.ext,
      });
      row.charged = "1";
      packet.blobs[row.transactionResult as number] = new Uint8Array(
        changed.toXDR(),
      );
      ledger.creationBatch = b64(pack(packet.meta, packet.blobs));
      ledger.transactions[0].resultXdr = changed.toXDR("base64");
      await assertRejects(() => env.rpc.snapshots.restore(forged));
      assertEquals(await env.rpc.snapshots.capture(), snapshot);
      const missing = structuredClone(snapshot);
      delete missing.ledgers[0].creationBatch;
      await assertRejects(() => env.rpc.snapshots.restore(missing));
      assertEquals(await env.rpc.snapshots.capture(), snapshot);
    } finally {
      await env.dispose();
    }
  });
});
