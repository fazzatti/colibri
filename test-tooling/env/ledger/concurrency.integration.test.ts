/** Controlled overlap at the real native close boundary; no timing-only races. */
import { assert, assertEquals, assertInstanceOf } from "@std/assert";
import { stub } from "@std/testing/mock";
import { Keypair, Operation, TransactionBuilder } from "stellar-sdk";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { nativeAccount } from "colibri-internal/tests/env/account-world.ts";
import { Env } from "@/env/env.ts";
import { b64, hex } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import type { EngineProfile } from "@/env/types.ts";
import { RpcModel } from "@/env/rpc/index.ts";
import * as ERROR from "@/env/rpc/error.ts";
import { rpcOwnerAccess } from "@/env/world/port.ts";

const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const profiles = root
  ? await Promise.all(([[28, "28-0-2"], [29, "29-0-1"]] as const).map(
    async ([protocol, version]) => {
      const stem = `${root}/artifacts-p${protocol}/host-${version}`;
      const manifest = JSON.parse(
        await Deno.readTextFile(stem + ".json"),
      ) as EngineManifest;
      assertEquals(manifest.protocol, protocol);
      const compressed = await Deno.readFile(stem + ".wasm.gz");
      return createEngineProfile(
        manifest,
        () => Promise.resolve(b64(compressed)),
      );
    },
  ))
  : [host28Engine, currentEngine];

async function bounded<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("controlled concurrency boundary timed out")),
          10_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function fixture(profile: EngineProfile, maximumOperations?: number) {
  const env = await Env.create({ profile, seed: "planner-concurrency" });
  const model = new RpcModel(env);
  try {
    if (maximumOperations !== undefined) {
      const context = env.inspect().config.classic_planning_context;
      const parallel = env.inspect().config.parallel_planning_context;
      assert(context && parallel);
      await env.testing.network.configure({
        classic_planning_context: {
          ...context,
          maximum_operations: maximumOperations,
          comparison_seed: Array(8).fill(maximumOperations),
        },
        parallel_planning_context: {
          ...parallel,
          comparison_seed: Array(8).fill(maximumOperations),
          hash_key: Array(16).fill(maximumOperations),
        },
      });
    }
    const owners = [];
    for (const name of ["first", "late"]) {
      owners.push(
        await env.accounts.create({ name, balanceStroops: 1_000_000_000n }),
      );
    }
    const destinations = [193, 194].map((byte) =>
      Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(byte)).publicKey()
    );
    const transactions = [];
    for (const [index, owner] of owners.entries()) {
      const tx = new TransactionBuilder(
        await model.server.getAccount(owner.address),
        {
          fee: String((index + 1) * 1000),
          networkPassphrase: env.networkPassphrase,
        },
      ).addOperation(Operation.createAccount({
        destination: destinations[index],
        startingBalance: "1",
      })).setTimeout(0).build();
      tx.sign(owner.keypair);
      transactions.push(tx);
    }
    const before = await Promise.all(
      owners.map((a) => nativeAccount(env, a.address)),
    );
    const native = env[rpcOwnerAccess]().world.ledgerBatches;
    assert(native);
    return { env, model, owners, destinations, transactions, before, native };
  } catch (error) {
    await model.dispose();
    throw error;
  }
}

const { describe, it } = recordColibriTests(import.meta.url);
for (const profile of profiles) {
  describe(`Native planner concurrency P${profile.protocol}`, () => {
    for (const failAfterCommit of [false, true]) {
      it(`retains an arrival during a populated close, post-commit failure=${failAfterCommit}`, async () => {
        const f = await fixture(profile);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const settled: Promise<unknown>[] = [];
        try {
          const [first, late] = f.transactions;
          const hashes = f.transactions.map((tx) => hex(tx.hash()));
          assertEquals(
            (await f.model.server.sendTransaction(first)).status,
            "PENDING",
          );
          const before = await f.model.snapshot();
          const preview = f.native.preview.bind(f.native);
          const commit = f.native.commit.bind(f.native);
          let previews = 0, commits = 0, arrivalSettled = false;
          using _preview = stub(f.native, "preview", async (...args) => {
            const plan = await preview(...args);
            if (++previews === 1) {
              assertEquals(args[0].map((value) => b64(value.toXDR())), [
                first.toXDR(),
              ]);
              entered.resolve();
              await release.promise;
            }
            return plan;
          });
          using _commit = stub(f.native, "commit", async (token) => {
            const receipt = await commit(token);
            if (++commits === 1 && failAfterCommit) {
              throw new Error(
                "controlled failure after the actual native commit",
              );
            }
            return receipt;
          });
          const closing = f.model.close().then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error }),
          );
          settled.push(closing);
          await bounded(entered.promise);
          // call() reaches the real serialized RPC boundary synchronously. The
          // original signed SDK envelope arrives after the close captured its set.
          const arrival = f.model.call("sendTransaction", {
            transaction: late.toXDR(),
          });
          settled.push(arrival);
          void arrival.then(() => {
            arrivalSettled = true;
          }, () => {
            arrivalSettled = true;
          });
          await Promise.resolve();
          await Promise.resolve();
          assertEquals(arrivalSettled, false);
          assertEquals(commits, 0);
          release.resolve();
          const closed = await bounded(closing);
          const accepted = await bounded(arrival);
          assert("status" in accepted);
          assertEquals(accepted.status, "PENDING");
          assertEquals(commits, 1);
          const intermediate = await f.model.snapshot();
          if (failAfterCommit) {
            assert(!closed.ok);
            assertInstanceOf(closed.error, ERROR.INTERNAL_FAILURE);
            assertEquals(intermediate.env, before.env);
            assertEquals(intermediate.ledgers, before.ledgers);
            assertEquals(intermediate.pending.map((row) => row.hash), hashes);
            for (const [index, owner] of f.owners.entries()) {
              assertEquals(
                await nativeAccount(f.env, owner.address),
                f.before[index],
              );
            }
          } else {
            assert(closed.ok);
            assertEquals(closed.value.included, [hashes[0]]);
            assertEquals(closed.value.nativeLedger?.feePoolDelta, "100");
            assertEquals(intermediate.pending.map((row) => row.hash), [
              hashes[1],
            ]);
            assertEquals(
              await nativeAccount(f.env, f.owners[1].address),
              f.before[1],
            );
          }
          const retry = await f.model.close();
          assertEquals(
            [...retry.included].sort(),
            (failAfterCommit ? [...hashes] : [hashes[1]]).sort(),
          );
          assertEquals(
            retry.nativeLedger?.feePoolDelta,
            failAfterCommit ? "200" : "100",
          );
          const after = await f.model.snapshot();
          assertEquals(after.pending, []);
          const recorded = after.ledgers.flatMap((ledger) =>
            ledger.transactions.map((tx) => tx.txHash)
          );
          assertEquals(recorded.length, 2);
          assertEquals([...recorded].sort(), [...hashes].sort());
          for (const [index, owner] of f.owners.entries()) {
            const result = await f.model.server.getTransaction(hashes[index]);
            assert(result.status === "SUCCESS");
            assertEquals(result.resultXdr.feeCharged, 100n);
            const account = await nativeAccount(f.env, owner.address);
            assertEquals(
              account.balance,
              f.before[index].balance - 10_000_100n,
            );
            assertEquals(account.seqNum, f.before[index].seqNum + 1n);
            assertEquals(
              (await nativeAccount(f.env, f.destinations[index])).balance,
              10_000_000n,
            );
          }
          await f.model.snapshots.restore(
            await f.model.snapshots.import(
              await f.model.snapshots.export(after),
            ),
          );
          assertEquals(await f.model.snapshot(), after);
          assertEquals((await f.model.close()).included, []);
          for (const [index, owner] of f.owners.entries()) {
            assertEquals(
              (await nativeAccount(f.env, owner.address)).balance,
              f.before[index].balance - 10_000_100n,
            );
          }
        } finally {
          release.resolve();
          await Promise.allSettled(settled);
          await f.model.dispose();
        }
      });
    }

    it("closes an independent differently priced world while another real preview is held", async () => {
      const a = await fixture(profile, 1);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let closing: Promise<unknown> | undefined;
      try {
        const b = await fixture(profile, 2);
        try {
          const configA = a.env.inspect().config;
          const configB = b.env.inspect().config;
          for (const f of [a, b]) {
            for (const tx of f.transactions) {
              assertEquals(
                (await f.model.server.sendTransaction(tx)).status,
                "PENDING",
              );
            }
          }
          const preview = a.native.preview.bind(a.native);
          let aSettled = false;
          using _hold = stub(a.native, "preview", async (...args) => {
            const plan = await preview(...args);
            entered.resolve();
            await release.promise;
            return plan;
          });
          const active = a.model.close();
          closing = active;
          void active.then(() => {
            aSettled = true;
          }, () => {
            aSettled = true;
          });
          await bounded(entered.promise);
          const closedB = await bounded(b.model.close());
          assertEquals(aSettled, false);
          assertEquals(closedB.included.length, 2);
          assertEquals(closedB.nativeLedger?.classicBaseFee, "100");
          assertEquals(closedB.nativeLedger?.feePoolDelta, "200");
          const retainedB = await b.model.snapshot();
          release.resolve();
          const closedA = await bounded(active);
          const hashes = a.transactions.map((tx) => hex(tx.hash()));
          assertEquals(closedA.included, [hashes[1]]);
          assertEquals(closedA.remaining, [hashes[0]]);
          assertEquals(closedA.nativeLedger?.classicBaseFee, "2000");
          assertEquals(closedA.nativeLedger?.feePoolDelta, "2000");
          assertEquals(await b.model.snapshot(), retainedB);
          for (const [f, original] of [[a, configA], [b, configB]] as const) {
            const config = f.env.inspect().config;
            assertEquals(config.envelope_auth, "enforce");
            assertEquals(config.contract_auth, "enforce");
            assertEquals(
              config.classic_planning_context?.comparison_seed,
              original.classic_planning_context?.comparison_seed,
            );
            assertEquals(
              config.classic_planning_context?.maximum_operations,
              original.classic_planning_context?.maximum_operations,
            );
            assertEquals(
              config.parallel_planning_context,
              original.parallel_planning_context,
            );
          }
          assertEquals(
            await nativeAccount(a.env, a.owners[0].address),
            a.before[0],
          );
          assertEquals(
            (await nativeAccount(a.env, a.owners[1].address)).balance,
            a.before[1].balance - 10_002_000n,
          );
          for (const [index, owner] of b.owners.entries()) {
            const result = await b.model.server.getTransaction(hashes[index]);
            assert(result.status === "SUCCESS");
            assertEquals(result.resultXdr.feeCharged, 100n);
            assertEquals(
              (await nativeAccount(b.env, owner.address)).balance,
              b.before[index].balance - 10_000_100n,
            );
          }
          const retainedA = await a.model.snapshot();
          await a.model.restore(retainedA);
          assertEquals(await b.model.snapshot(), retainedB);
        } finally {
          release.resolve();
          await b.model.dispose();
        }
      } finally {
        release.resolve();
        if (closing) await Promise.allSettled([closing]);
        await a.model.dispose();
      }
    });
  });
}
