/** Bounded, correctness-checked planner workloads against installed packages. */
import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { performance } from "node:perf_hooks";
import { resourceUsage } from "node:process";
import { type EngineProfile, Env } from "@colibri/test-tooling/env";
import { RpcModel } from "@colibri/test-tooling/env/rpc";
import {
  assertFreshDistinctBidReplay,
  rejectReplayMutations,
} from "colibri-tools/env-consumers/planner-replay.ts";
import {
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";

/**
 * Measure signed restoration transactions with disjoint or fully overlapping
 * footprints. Keys are deliberately absent: storage skips are valid application
 * semantics, while native selection still handles every declared dependency.
 * This measures graph/packing and settlement, not contract CPU or archive I/O.
 */
export async function runPlannerStress(options: {
  profile?: EngineProfile;
  density: "sparse" | "dense";
  candidates: number;
  footprintWidth: number;
}) {
  const started = performance.now();
  const env = await Env.create({
    profile: options.profile,
    seed: "planner-stress",
  });
  const model = new RpcModel(env);
  try {
    strictEqual(env.inspect().config.envelope_auth, "enforce");
    strictEqual(env.inspect().config.contract_auth, "enforce");
    const owners = [];
    const transactions = [];
    const footprints = new Map<string, string[]>();
    const allKeys = new Map<string, xdr.LedgerKey>();
    const before = [];
    for (let i = 0; i < options.candidates; i++) {
      const owner = await env.accounts.create({
        balanceStroops: 1_000_000_000n,
      });
      owners.push(owner);
      const entry = await env.accounts.get(owner.address);
      ok(entry?.data.type === "account");
      before.push(entry.data.value);
      const keys = Array.from({ length: options.footprintWidth }, (_, j) => {
        const hash = new Uint8Array(32);
        new DataView(hash.buffer).setUint32(
          0,
          (options.density === "sparse" ? i * options.footprintWidth : 0) + j +
            1,
        );
        const key = xdr.LedgerKey.contractCode(
          new xdr.LedgerKeyContractCode({ hash }),
        );
        allKeys.set(key.toXDR("base64"), key);
        return key;
      });
      // Each SDK source is independent; sequence changes occur only at close.
      const account = await model.server.getAccount(owner.address);
      const tx = new TransactionBuilder(account, {
        fee: String(1000 + i),
        networkPassphrase: env.networkPassphrase,
      }).addOperation(Operation.restoreFootprint({})).setSorobanData(
        new SorobanDataBuilder().setReadWrite(keys).setResourceFee(100000n)
          .build(),
      ).setTimeout(0).build();
      if (i === 0) {
        const pristine = await model.snapshot();
        strictEqual((await model.server.sendTransaction(tx)).status, "ERROR");
        deepStrictEqual(
          await model.snapshot(),
          pristine,
          "unsigned rejection is atomic",
        );
      }
      tx.sign(owner.keypair);
      strictEqual((await model.server.sendTransaction(tx)).status, "PENDING");
      const hash = Buffer.from(tx.hash()).toString("hex");
      footprints.set(hash, keys.map((key) => key.toXDR("base64")));
      transactions.push(tx);
    }
    const keys = [...allKeys.values()];
    ok(
      (await env.storage.inspect(keys)).every((entry) =>
        entry.state === "missing"
      ),
    );
    const pending = await model.snapshot();
    const memoryBeforeClose = process.memoryUsage();
    const closeStarted = performance.now();
    const closed = await model.close();
    const closeMilliseconds = performance.now() - closeStarted;
    const memoryAfterClose = process.memoryUsage();
    ok(closed.nativeLedger);
    strictEqual(closed.included.length, options.candidates);
    deepStrictEqual([...closed.included].sort(), [...footprints.keys()].sort());
    deepStrictEqual(closed.remaining, []);
    deepStrictEqual(closed.nativeLedger.rejected, []);
    const set = xdr.GeneralizedTransactionSet.fromXDR(
      closed.nativeLedger.transactionSetXdr,
      "base64",
    );
    const parallel = set.value.phases[1];
    ok(parallel.type === "parallelTxsComponent");
    const stages = parallel.value.executionStages;
    const clusterSizes: number[][] = [];
    for (const stage of stages) {
      clusterSizes.push(stage.map((cluster) => cluster.length));
      const seen = new Set<string>();
      for (const cluster of stage) {
        const local = new Set<string>();
        for (const envelope of cluster) {
          const tx = TransactionBuilder.fromXDR(
            envelope,
            env.networkPassphrase,
          );
          const footprint = footprints.get(
            Buffer.from(tx.hash()).toString("hex"),
          );
          ok(footprint);
          footprint.forEach((key) => local.add(key));
        }
        for (const key of local) {
          ok(
            !seen.has(key),
            "dependent candidates cannot enter parallel clusters",
          );
          seen.add(key);
        }
      }
    }
    if (options.density === "dense") {
      deepStrictEqual(clusterSizes, [[options.candidates]]);
    }
    // Core Stage::in_place uses first-fit bins. With zero declared instructions,
    // independent candidates can legitimately share one bin. Assert the actual
    // input dependency workload without requiring unnecessary parallel groups.
    const declared = [...footprints.values()].map((keys) => new Set(keys));
    let conflictingPairs = 0;
    for (let i = 0; i < declared.length; i++) {
      for (let j = i + 1; j < declared.length; j++) {
        if ([...declared[i]].some((key) => declared[j].has(key))) {
          conflictingPairs++;
        }
      }
    }
    strictEqual(
      conflictingPairs,
      options.density === "dense"
        ? options.candidates * (options.candidates - 1) / 2
        : 0,
    );
    let fees = 0n;
    for (const [index, tx] of transactions.entries()) {
      const hash = Buffer.from(tx.hash()).toString("hex");
      const result = await model.server.getTransaction(hash);
      ok(result.status === "SUCCESS");
      strictEqual(result.envelopeXdr.toXDR("base64"), tx.toXDR());
      const fee = result.resultXdr.feeCharged;
      ok(fee >= 100n && fee < BigInt(tx.fee));
      fees += fee;
      const entry = await env.accounts.get(owners[index].address);
      ok(entry?.data.type === "account");
      strictEqual(entry.data.value.balance, before[index].balance - fee);
      strictEqual(entry.data.value.seqNum, before[index].seqNum + 1n);
    }
    strictEqual(closed.nativeLedger.feePoolDelta, fees.toString());
    ok(
      (await env.storage.inspect(keys)).every((entry) =>
        entry.state === "missing"
      ),
    );
    const completed = await model.snapshot();
    await model.restore(pending);
    const replayStarted = performance.now();
    deepStrictEqual(
      await model.close(),
      closed,
      "identical selection and settlement after restore",
    );
    const replayMilliseconds = performance.now() - replayStarted;
    const replayed = await model.snapshot();
    await assertFreshDistinctBidReplay(model, completed, replayed);
    const mutationControls =
      options.candidates === 8 && options.density === "sparse"
        ? await rejectReplayMutations(model, completed, replayed)
        : [];
    return {
      protocol: env.profile.protocol,
      engineSha256: env.profile.sha256,
      density: options.density,
      candidates: options.candidates,
      footprintWidth: options.footprintWidth,
      uniqueKeys: keys.length,
      conflictingPairs,
      clusterSizes,
      mutationControls,
      closeMilliseconds,
      replayMilliseconds,
      totalMilliseconds: performance.now() - started,
      memoryBeforeClose,
      memoryAfterClose,
      processPeakRssKiB: resourceUsage().maxRSS,
      feePoolDelta: fees.toString(),
      setHash: closed.nativeLedger.setHash,
      checks: [
        "strict signed admission",
        "unsigned atomic rejection",
        "footprint dependency isolation",
        "all original envelopes execute once",
        "exact fee pool and payer/sequence settlement",
        "no missing storage materialized",
        "fresh distinct-bid replay exact state and receipts with independently validated proofs",
      ],
      limits:
        "Fresh Node process peak includes runtime/setup/replay; before/after memory is not an isolated native peak. Missing-key restoration exercises declared graph edges and settlement, not contract execution or archived storage I/O. One run per workload, no throughput or asymptotic claim.",
    };
  } finally {
    await model.dispose();
  }
}
