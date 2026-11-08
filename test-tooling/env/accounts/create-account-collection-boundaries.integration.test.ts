import { assert, assertEquals, assertRejects } from "@std/assert";
import { Keypair, Operation, TransactionBuilder } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  createAccountEnv,
  nativeAccount,
} from "colibri-internal/tests/env/account-world.ts";
import { b64, hex, sha } from "@/env/engine/codec.ts";
import * as RPC_ERROR from "@/env/rpc/error.ts";
import { rpcOwnerAccess } from "@/env/world/port.ts";

const { describe, it } = recordColibriTests(import.meta.url);
for (const planning of ["native-default", "legacy-scripted"] as const) {
  describe(`Classic queue admission is distinct from native candidate collection (${planning})`, () => {
    it("rejects an otherwise valid pending snapshot carrying another original envelope's native admission witness", async () => {
      const env = await createAccountEnv("original-native-admission-witness", {
        rpc: { autoClose: false },
      });
      try {
        if (planning === "legacy-scripted") {
          await env.testing.network.configure({
            classic_planning_context: null,
            parallel_planning_context: null,
          });
        }
        const source = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
          sequence: 0n,
        });
        const destination = Keypair.fromRawEd25519Seed(
          new Uint8Array(32).fill(118),
        );
        const build = async (fee: string) => {
          const tx = new TransactionBuilder(
            await env.rpc.server.getAccount(source.address),
            { networkPassphrase: env.networkPassphrase, fee },
          )
            .addOperation(
              Operation.createAccount({
                destination: destination.publicKey(),
                startingBalance: "1",
              }),
            ).setTimeout(0).build();
          tx.sign(source.keypair);
          return tx;
        };
        const original = await build("1000"), other = await build("1200");
        assertEquals(
          (await env.rpc.server.sendTransaction(original)).status,
          "PENDING",
        );
        const native = env[rpcOwnerAccess]().world.creationTransactions;
        assert(native);
        const proof = await native.validate(other.toEnvelope());
        assert(proof.accepted && proof.admissionWitness);
        const before = await env.rpc.snapshot(), bad = structuredClone(before);
        bad.pending[0].classicAdmission = b64(proof.admissionWitness);
        const payload = { ...bad, env: b64(bad.env.bytes) },
          encoder = new TextEncoder();
        const bytes = encoder.encode(
          JSON.stringify({
            payload,
            digest: hex(sha(encoder.encode(JSON.stringify(payload)))),
          }),
        );
        for (
          const attempt of [
            () => env.rpc.snapshots.restore(bad),
            () => env.rpc.snapshots.export(bad),
            () => env.rpc.snapshots.import(bytes),
          ]
        ) {
          await assertRejects(
            attempt,
            RPC_ERROR.INVALID_SNAPSHOT,
            "Invalid original Classic admission context",
          );
          assertEquals(await env.rpc.snapshot(), before);
        }
        const closed = await env.rpc.close();
        assertEquals(closed.included, [hex(original.hash())]);
        const result = await env.rpc.server.getTransaction(
          hex(original.hash()),
        );
        assert(result.status === "SUCCESS");
        assertEquals(result.envelopeXdr.toXDR("base64"), original.toXDR());
        assertEquals((await nativeAccount(env, source.address)).seqNum, 1n);
        assertEquals(
          await env.accounts.get(destination.publicKey()) !== undefined,
          true,
        );
      } finally {
        await env.dispose();
      }
    });

    it("retains the next-ledger starting sequence, drops it when live admission becomes invalid, and permits unchanged re-admission later without duplicate effects", async () => {
      const env = await createAccountEnv("queue-nomination-boundary", {
        rpc: { autoClose: false },
      });
      try {
        if (planning === "legacy-scripted") {
          await env.testing.network.configure({
            classic_planning_context: null,
            parallel_planning_context: null,
          });
        }
        const initial = env.ledger.info();
        const reserved = BigInt(initial.sequence + 1) << 32n;
        // Explicit fixture state matching the retained Core phase witness. This
        // does not claim that an intervening canonical ledger history occurred.
        const source = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
          sequence: reserved - 1n,
        });
        const destination = Keypair.fromRawEd25519Seed(
          new Uint8Array(32).fill(182),
        );
        const tx = new TransactionBuilder(
          await env.rpc.server.getAccount(source.address),
          {
            fee: "1000",
            networkPassphrase: env.networkPassphrase,
          },
        ).addOperation(
          Operation.createAccount({
            destination: destination.publicKey(),
            startingBalance: "1",
          }),
        ).setTimeout(0).build();
        tx.sign(source.keypair);
        assertEquals(BigInt(tx.sequence), reserved);
        const sent = await env.rpc.server.sendTransaction(tx);
        assertEquals(sent.status, "PENDING");
        const original = tx.toXDR(),
          before = await nativeAccount(env, source.address);
        const world = env[rpcOwnerAccess]().world;
        assert(world.creationTransactions);
        const collected = await world.creationTransactions.validate(
          tx.toEnvelope(),
          "collection",
        );
        assert(collected.accepted && !collected.collectable);
        assertEquals(await nativeAccount(env, source.address), before);
        const first = await env.rpc.close();
        assertEquals(first.ledger, initial.sequence + 1);
        assertEquals(first.included, []);
        assertEquals(first.remaining, [sent.hash]);
        assertEquals(await nativeAccount(env, source.address), before);
        assertEquals(
          await env.accounts.get(destination.publicKey()),
          undefined,
        );
        assertEquals(
          (await env.rpc.server.getTransaction(sent.hash)).status,
          "NOT_FOUND",
        );
        const pending = await env.snapshots.capture();
        const imported = await env.snapshots.import(
          await env.snapshots.export(pending),
        );
        const fork = await env.snapshots.fork(imported);
        try {
          assertEquals(
            (await fork.rpc.snapshot()).pending[0].envelope,
            original,
          );
          const forkWorld = fork[rpcOwnerAccess]().world;
          assert(forkWorld.creationTransactions);
          // Collection at 100 excludes sequence 101<<32. At header 101 the
          // ordinary native BAD_SEQ check rejects that same value; advancing
          // the collection context alone cannot promote it into an inclusion.
          const revalidated = await forkWorld.creationTransactions.validate(
            tx.toEnvelope(),
            "collection",
          );
          assert(!revalidated.accepted && !revalidated.collectable);
          assertEquals(revalidated.transactionResult.result.type, "txBadSeq");
          const second = await fork.rpc.close();
          assertEquals(second.ledger, initial.sequence + 2);
          assertEquals(second.included, []);
          assertEquals(second.remaining, []);
          assertEquals(await nativeAccount(fork, source.address), before);
          assertEquals(
            await fork.accounts.get(destination.publicKey()),
            undefined,
          );
          assertEquals(
            (await fork.rpc.server.getTransaction(sent.hash)).status,
            "NOT_FOUND",
          );
          // At header 102 the identical original envelope is admissible again.
          // Only this new submission may be charged and consume its sequence.
          assertEquals(
            (await fork.rpc.server.sendTransaction(tx)).status,
            "PENDING",
          );
          const applied = await fork.rpc.close();
          assertEquals(applied.ledger, initial.sequence + 3);
          assertEquals(applied.included, [sent.hash]);
          assertEquals(applied.remaining, []);
          const result = await fork.rpc.server.getTransaction(sent.hash);
          assert(result.status === "SUCCESS");
          assertEquals(result.envelopeXdr.toXDR("base64"), original);
          assertEquals(result.resultXdr.feeCharged, 100n);
          const final = await nativeAccount(fork, source.address);
          assertEquals(final.balance, before.balance - 10_000_100n);
          assertEquals(final.seqNum, reserved);
          assertEquals(
            (await nativeAccount(fork, destination.publicKey())).seqNum,
            BigInt(applied.ledger) << 32n,
          );
          assertEquals(await env.snapshots.capture(), pending);
          assertEquals(await nativeAccount(env, source.address), before);
        } finally {
          await fork.dispose();
        }
      } finally {
        await env.dispose();
      }
    });
  });
}
