import { assert, assertEquals, assertRejects } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Address,
  Asset,
  nativeToScVal,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
} from "stellar-sdk";
import { host28Engine } from "@colibri/test-ledger-engines";
import { currentEngine } from "@/env/engine/profiles.ts";
import { HostEnv } from "@/env/world/host-env.ts";
import { encodeSnapshot, type SnapshotPayload } from "@/env/world/snapshot.ts";
import * as ERROR from "@/env/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
describe("Native account history at the host commit boundary", () => {
  for (const profile of [host28Engine, currentEngine]) {
    it(`P${profile.protocol} captures direct replacements and transaction commits across persistence and isolated forks`, async () => {
      const world = await HostEnv.create({
        profile,
        seed: "account-history-native",
      });
      try {
        const owner = await world.accounts.create({
          balanceStroops: 100_000_000n,
          sequence: 0n,
        });
        assertEquals(world.accountHistory.read(), null);
        world.accountHistory.enable();
        const original = await world.accounts.get(owner.address);
        assert(original);
        await world.accounts.register({
          address: owner.address,
          balanceStroops: 90_000_000n,
          onExists: "replace",
        });
        const replaced = await world.accounts.get(owner.address);
        assert(replaced?.data.type === "account");
        const journal = world.accountHistory.read();
        assert(journal);
        assertEquals(journal.head, 1);
        assertEquals(journal.commits[0].kind, "direct");
        assertEquals(journal.commits[0].changes, [{
          address: owner.address,
          before: original.toXDR("base64"),
          after: replaced.toXDR("base64"),
        }]);
        const beforeFailure = await world.snapshots.capture();
        await assertRejects(
          () =>
            world.accounts.register({
              address: owner.address,
              balanceStroops: 1n,
            }),
          ERROR.InvalidArgument,
        );
        assertEquals(
          (await world.snapshots.capture()).bytes,
          beforeFailure.bytes,
        );
        const tx = new TransactionBuilder(new Account(owner.address, "0"), {
          networkPassphrase: world.networkPassphrase,
          fee: "1100",
        })
          .addOperation(Operation.restoreFootprint({}))
          .setSorobanData(
            new SorobanDataBuilder().setResourceFee(1000n).build(),
          )
          .setTimeout(0).build();
        tx.sign(owner.keypair);
        const receipt = await world.transactions.apply(tx.toEnvelope());
        assert(receipt.phase === "applied" && receipt.success);
        const latest = world.accountHistory.read();
        assert(latest);
        assertEquals(latest.head, 2);
        assertEquals(latest.commits[1].kind, "soroban");
        assertEquals(
          latest.commits[1].changes[0].before,
          replaced.toXDR("base64"),
        );
        const snapshot = await world.snapshots.capture();
        const exported = await world.snapshots.export(snapshot);
        await world.snapshots.restore(await world.snapshots.import(exported));
        assertEquals((await world.snapshots.capture()).bytes, snapshot.bytes);
        const fork = await world.snapshots.fork(snapshot);
        try {
          assertEquals(fork.accountHistory.read(), latest);
          await fork.accounts.register({
            address: owner.address,
            balanceStroops: 80_000_000n,
            onExists: "replace",
          });
          assertEquals(fork.accountHistory.read()?.head, 3);
          assertEquals(world.accountHistory.read(), latest);
        } finally {
          await fork.dispose();
        }
        const envelope = JSON.parse(
          new TextDecoder().decode(snapshot.bytes),
        ) as { payload: SnapshotPayload };
        assert(envelope.payload.accountHistory);
        envelope.payload.accountHistory.commits[0].changes[0].after = original
          .toXDR("base64");
        await assertRejects(
          () => world.snapshots.restore(encodeSnapshot(envelope.payload)),
          ERROR.SnapshotError,
        );
        assertEquals((await world.snapshots.capture()).bytes, snapshot.bytes);
        world.accountHistory.trim(2);
        assertEquals(world.accountHistory.read()?.base, 1);
        await world.snapshots.export(await world.snapshots.capture());
      } finally {
        await world.dispose();
      }
    });

    it(`P${profile.protocol} captures real direct SAC account writes and rolls back scoped history atomically`, async () => {
      const world = await HostEnv.create({
        profile,
        seed: "account-history-host",
      });
      try {
        const alice = await world.accounts.create({
          balanceStroops: 100_000_000n,
        });
        const bob = await world.accounts.create({
          balanceStroops: 100_000_000n,
        });
        const sac = await world.assets.deploySAC(Asset.native());
        world.accountHistory.enable();
        const call = {
          contract: sac.address,
          method: "transfer",
          args: [
            Address.fromString(alice.address).toScVal(),
            Address.fromString(bob.address).toScVal(),
            nativeToScVal(100n, { type: "i128" }),
          ],
        };
        const options = {
          address: alice.address,
          expected: [{ invocation: call }],
        };
        const before = await world.snapshots.capture();
        await assertRejects(
          () =>
            world.testing.auth.withImpersonatedAccount(
              options,
              async (scope) => {
                await scope.contracts.invoke(call);
                throw new Error("deliberate scoped callback failure");
              },
            ),
          Error,
          "deliberate scoped callback failure",
        );
        assertEquals((await world.snapshots.capture()).bytes, before.bytes);
        await world.testing.auth.withImpersonatedAccount(
          options,
          (scope) => scope.contracts.invoke(call),
        );
        const history = world.accountHistory.read();
        assert(history);
        assertEquals(history.head, 1);
        assertEquals(history.commits[0].kind, "direct");
        assertEquals(
          history.commits[0].changes.map((c) => c.address),
          [alice.address, bob.address].sort(),
        );
        const first = await world.accounts.get(alice.address),
          second = await world.accounts.get(bob.address);
        assert(
          first?.data.type === "account" && second?.data.type === "account",
        );
        assertEquals(first.data.value.balance, 99_999_900n);
        assertEquals(second.data.value.balance, 100_000_100n);
        await world.snapshots.export(await world.snapshots.capture());
      } finally {
        await world.dispose();
      }
    });
  }
});
