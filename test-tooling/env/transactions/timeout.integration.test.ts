import { assert, assertEquals, assertRejects } from "@std/assert";
import { StellarAssetContract } from "@colibri/core";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Operation,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { Env } from "@/env/env.ts";
import { currentEngine } from "@/env/engine/profiles.ts";
import type { AccountFixture } from "@/env/accounts/types.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const now = 2_000_000_000;
async function clock<T>(seconds: number, action: () => Promise<T>): Promise<T> {
  const original = Date.now;
  Date.now = () => seconds * 1000;
  try {
    return await action();
  } finally {
    Date.now = original;
  }
}
async function envelope(
  env: Env,
  account: AccountFixture,
  min: bigint,
  max: bigint,
) {
  const source = await env.accounts.get(account.address);
  assert(source?.data.type === "account");
  const tx = new TransactionBuilder(
    new Account(account.address, source.data.value.seqNum.toString()),
    {
      networkPassphrase: env.networkPassphrase,
      fee: "3000",
    },
  ).addOperation(Operation.restoreFootprint({}))
    .setSorobanData(new SorobanDataBuilder().setResourceFee("1000").build())
    .setTimeout(0).build().toEnvelope().toXdrObject();
  assert(tx.type === 2);
  tx.v1.tx.cond = { type: 1, timeBounds: { minTime: min, maxTime: max } };
  const signed = new Transaction(
    xdr.TransactionEnvelope.fromXdrObject(tx),
    env.networkPassphrase,
  );
  signed.sign(account.keypair);
  return signed;
}
for (const profile of [currentEngine, host28Engine]) {
  describe(`Env timeout policy on protocol ${profile.protocol}`, () => {
    it("bypasses past, future and contradictory bounds by default, preserving signed XDR", async () => {
      const env = await Env.create({ profile });
      try {
        const owner = await env.accounts.create({ balanceStroops: 1_000_000n });
        const initial = await env.snapshots.capture();
        for (
          const [min, max] of [[0n, 1n], [0xffffffffffffffffn, 0n], [10n, 1n]]
        ) {
          const tx = await envelope(env, owner, min, max);
          const bytes = tx.toEnvelope().toXDR();
          const simulation = await env.transactions.simulate(tx.toEnvelope());
          assert(simulation.transactionData);
          assertEquals(
            (await env.transactions.validate(tx.toEnvelope())).accepted,
            true,
          );
          const applied = await env.transactions.apply(tx.toEnvelope());
          assert(applied.phase === "applied" && applied.success);
          assertEquals(tx.toEnvelope().toXDR(), bytes);
          await env.snapshots.restore(initial);
        }
      } finally {
        await env.dispose();
      }
    });
    it("uses local clock with inclusive bounds, zero infinity and no rejection mutations", async () => {
      const env = await Env.create({ profile, ...{ enforceTimeout: true } });
      try {
        await env.testing.ledger.set({ timestamp: 1n });
        const owner = await env.accounts.create({ balanceStroops: 1_000_000n });
        const initial = await env.snapshots.capture();
        await clock(now + 0.999, async () => {
          for (
            const [min, max, expected] of [
              [BigInt(now + 1), 0n, "txTooEarly"],
              [0n, BigInt(now - 1), "txTooLate"],
              [BigInt(now), BigInt(now), undefined],
              [0n, 0n, undefined],
            ] as const
          ) {
            const tx = await envelope(env, owner, min, max);
            const bytes = tx.toEnvelope().toXDR();
            // Simulation is execution-only; admission enforces the clock.
            await env.transactions.simulate(tx.toEnvelope());
            const validation = await env.transactions.validate(tx.toEnvelope());
            assertEquals(validation.accepted, expected === undefined);
            const applied = await env.transactions.apply(tx.toEnvelope());
            if (expected) {
              assert(!validation.accepted && applied.phase === "rejected");
              assertEquals(validation.transactionResult.result.type, expected);
              assertEquals(applied.transactionResult.result.type, expected);
              assertEquals(applied.transactionResult.feeCharged, 0n);
              assertEquals(
                (await env.snapshots.capture()).bytes,
                initial.bytes,
              );
            } else {
              assert(applied.phase === "applied" && applied.success);
              await env.snapshots.restore(initial);
            }
            assertEquals(tx.toEnvelope().toXDR(), bytes);
          }
        });
      } finally {
        await env.dispose();
      }
    });
    it("rechecks local time at apply and preserves the policy across fork, restore and reset", async () => {
      const env = await Env.create({ profile, ...{ enforceTimeout: true } });
      try {
        const owner = await env.accounts.create({ balanceStroops: 1_000_000n });
        const tx = await envelope(env, owner, 0n, BigInt(now));
        const snapshot = await env.snapshots.capture();
        await clock(
          now,
          async () =>
            assertEquals(
              (await env.transactions.validate(tx.toEnvelope())).accepted,
              true,
            ),
        );
        const fork = await env.snapshots.fork(snapshot);
        try {
          await clock(now + 1, async () => {
            for (const world of [env, fork]) {
              const result = await world.transactions.apply(tx.toEnvelope());
              assert(result.phase === "rejected");
              assertEquals(result.transactionResult.result.type, "txTooLate");
              assertEquals(
                (await world.snapshots.capture()).bytes,
                snapshot.bytes,
              );
            }
            await env.snapshots.restore(snapshot);
            assertEquals(
              (await env.transactions.validate(tx.toEnvelope())).accepted,
              false,
            );
            await env.reset();
            await env.accounts.create({ balanceStroops: 1_000_000n });
            assertEquals(
              (await env.transactions.validate(tx.toEnvelope())).accepted,
              false,
            );
          });
        } finally {
          await fork.dispose();
        }
      } finally {
        await env.dispose();
      }
    });
    it("keeps enforcement enabled when a fork resets to its initial world", async () => {
      const env = await Env.create({ profile, enforceTimeout: true });
      const fork = await env.snapshots.fork(await env.snapshots.capture());
      try {
        await fork.reset();
        assertEquals(fork.inspect().config.enforce_timeout, true);
        const owner = await fork.accounts.create({
          balanceStroops: 1_000_000n,
        });
        const tx = await envelope(fork, owner, 0n, 1n);
        assertEquals(
          (await fork.transactions.validate(tx.toEnvelope())).accepted,
          false,
        );
      } finally {
        await fork.dispose();
        await env.dispose();
      }
    });
    it("rechecks queued expiry and preserves both timeout rejections in RPC snapshots", async () => {
      const env = await Env.create({
        profile,
        enforceTimeout: true,
        rpc: { autoClose: false },
      });
      try {
        const owner = await env.accounts.create({ balanceStroops: 1_000_000n });
        const before = (await env.accounts.get(owner.address))!.toXDR();
        for (
          const [min, max, atApply, code] of [
            [0n, BigInt(now), now + 1, "txTooLate"],
            [BigInt(now), 0n, now - 1, "txTooEarly"],
          ] as const
        ) {
          const tx = await envelope(env, owner, min, max);
          const sent = await clock(
            now,
            () => env.rpc.server.sendTransaction(tx),
          );
          assertEquals(sent.status, "PENDING");
          await clock(atApply, () => env.rpc.close());
          const result = await env.rpc.server.getTransaction(sent.hash);
          assert(result.status === "FAILED");
          assertEquals(result.resultXdr.result.type, code);
          assertEquals(result.resultXdr.feeCharged, 0n);
          assertEquals(
            (await env.accounts.get(owner.address))!.toXDR(),
            before,
          );
          const saved = await env.snapshots.capture();
          await env.snapshots.restore(saved);
          assertEquals((await env.snapshots.capture()).bytes, saved.bytes);
        }
      } finally {
        await env.dispose();
      }
    });
    it("deploys an actual SAC through Colibri with an ordinary positive timeout", async () => {
      const env = await Env.create({ profile });
      try {
        const issuer = await env.accounts.create({
          balanceStroops: 1000_0000000n,
        });
        const sac = await StellarAssetContract.deploy({
          code: "CLOCK",
          issuer: issuer.address,
          networkConfig: env.networkConfig,
          config: {
            source: issuer.address,
            fee: "1000",
            signers: [issuer.signer],
            timeout: 30,
          },
        });
        assertEquals(await sac.admin(), issuer.address);
      } finally {
        await env.dispose();
      }
    });
  });
}
describe("Env timeout option validation", () => {
  it("rejects nonboolean policies before loading an engine", async () => {
    for (const value of [null, 1, "true"]) {
      await assertRejects(() =>
        Reflect.apply(Env.create, Env, [{ enforceTimeout: value }])
      );
    }
  });
});
