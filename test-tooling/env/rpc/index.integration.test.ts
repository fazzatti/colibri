import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { stub } from "@std/testing/mock";
import {
  Account,
  Address,
  Contract,
  Keypair,
  nativeToScVal,
  Operation,
  rpc,
  scValToNative,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { Env } from "@/env/env.ts";
import { createEngineProfile, currentEngine } from "@/env/engine/profiles.ts";
import type { EngineProfile } from "@/env/types.ts";
import { b64, hex, sha } from "@/env/engine/codec.ts";
import * as ENV_ERROR from "@/env/error.ts";
import { rpcOwnerAccess } from "@/env/world/port.ts";
import { RpcModel } from "@/env/rpc/index.ts";
import * as ERROR from "@/env/rpc/error.ts";
import type { RpcOptions, RpcSnapshot } from "@/env/rpc/types.ts";
import { transactionReceipt } from "@/env/rpc/receipt.ts";
import { pendingTransaction } from "@/env/rpc/transaction.ts";
import type { TransactionApplyReceipt } from "@/env/transactions/types.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const wasm = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
const u = (value: number) => nativeToScVal(value, { type: "u32" });
function encodeSnapshotCandidate(snapshot: RpcSnapshot): Uint8Array {
  const payload = { ...snapshot, env: b64(snapshot.env.bytes) };
  const digest = hex(sha(new TextEncoder().encode(JSON.stringify(payload))));
  return new TextEncoder().encode(JSON.stringify({ payload, digest }));
}
async function fixture(
  options: RpcOptions = {},
  sourceSequence?: bigint,
  profile: EngineProfile = testedProfile,
  planning: "native-default" | "legacy-scripted" = "native-default",
) {
  const env = await Env.create({ seed: "rpc-product", profile });
  let model: RpcModel | undefined;
  try {
    if (planning === "legacy-scripted") {
      // Exercise the retained explicit legacy adapter on the same current engine.
      // This is not a canonical capacity, ordering or clearing-price witness.
      const policy = env.inspect().config.envelope_auth;
      await env.testing.network.configure({
        classic_planning_context: null,
        parallel_planning_context: null,
      });
      assertEquals(env.inspect().config.envelope_auth, policy);
      assertEquals(env.inspect().config.planning_origin, undefined);
    }
    model = new RpcModel(env, options);
    const alice = await env.accounts.create({
      name: "a",
      balanceStroops: 100_0000000n,
      ...(sourceSequence === undefined ? {} : { sequence: sourceSequence }),
    });
    const bob = await env.accounts.create({
      name: "b",
      balanceStroops: 100_0000000n,
    });
    const contract = new Contract(
      (await env.contracts.deploy({ code: await env.contracts.install(wasm) }))
        .address,
    );
    const initialSequence = BigInt(
      (await model.server.getAccount(alice.address)).sequenceNumber(),
    );
    return { env, model, alice, bob, contract, initialSequence };
  } catch (cause) {
    if (model) await model.dispose();
    else await env.dispose();
    throw cause;
  }
}
async function legacyFixture(options: RpcOptions = {}) {
  return await fixture(options, undefined, testedProfile, "legacy-scripted");
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function transaction(
  f: Fixture,
  method = "put",
  value = 7,
  who = f.alice,
  fee = "100",
) {
  const tx = new TransactionBuilder(
    await f.model.server.getAccount(who.address),
    { networkPassphrase: f.env.networkPassphrase, fee },
  )
    .addOperation(
      f.contract.call(method, ...(method === "get" ? [] : [u(value)])),
    ).setTimeout(0).build();
  // A failing guest cannot supply a successful simulation. Declare the same
  // storage footprint through its successful write sibling, then execute the
  // actual failing function under those declared resources.
  const simulated = method === "write_fail"
    ? TransactionBuilder.cloneFrom(tx).clearOperations()
      .addOperation(f.contract.call("put", u(value))).build()
    : tx;
  const simulation = await f.model.server.simulateTransaction(simulated);
  assert(rpc.Api.isSimulationSuccess(simulation));
  const assembled = rpc.assembleTransaction(tx, simulation).build();
  assembled.sign(who.keypair);
  return assembled;
}

async function worldWithSequence(
  f: Fixture,
  snapshot: RpcSnapshot,
  sequence: bigint,
): Promise<RpcSnapshot["env"]> {
  const child = await f.env[rpcOwnerAccess]().forkFacade(snapshot.env);
  try {
    const account = (await child.accounts.get(f.alice.address))!;
    await child.accounts.create({
      name: "a",
      balanceStroops: (account.data.value as xdr.AccountEntry).balance,
      sequence,
      onExists: "replace",
    });
    return await child[rpcOwnerAccess]().world.snapshots.capture();
  } finally {
    await child.dispose();
  }
}
async function error(
  model: RpcModel,
  method: string,
  params: Record<string, unknown>,
  code: number,
) {
  const response = await model.dispatch({ id: 1, method, params });
  assert(response?.error);
  assertEquals(response.error.code, code);
}

async function selectedProfile(): Promise<EngineProfile> {
  const directory = Deno.env.get("COLIBRI_ACCOUNT_CREATION_ARTIFACT_DIR");
  const protocol = Deno.env.get("COLIBRI_ACCOUNT_CREATION_PROTOCOL") ?? "29";
  assert(protocol === "28" || protocol === "29");
  const stem = directory + "/" +
    (protocol === "28" ? "host-28-0-2" : "host-29-0-1");
  const profile = directory
    ? createEngineProfile(
      JSON.parse(await Deno.readTextFile(stem + ".json")),
      async () => b64(await Deno.readFile(stem + ".wasm.gz")),
    )
    : currentEngine;
  assertEquals(profile.protocol, Number(protocol));
  return profile;
}

const testedProfile = await selectedProfile();

async function currentBoundaryFixture(sourceSequence?: bigint) {
  return await fixture({}, sourceSequence, testedProfile);
}

describe("RPC remaining nomination and marker boundaries", () => {
  it("restores fresh native-default state and queue after failures before and after a real batch commit", async () => {
    for (const autoClose of [false, true]) {
      for (const phase of ["before", "after"] as const) {
        const f = await fixture({ autoClose });
        try {
          assertEquals(
            f.env.inspect().config.planning_origin,
            "local-fixture-v1",
          );
          const tx = await transaction(f);
          if (!autoClose) await f.model.server.sendTransaction(tx);
          const before = await f.model.snapshot();
          const digest = f.env.storage.digest();
          const native = f.env[rpcOwnerAccess]().world.ledgerBatches;
          assert(native);
          const commit = native.commit.bind(native);
          let commits = 0;
          {
            using _commit = stub(native, "commit", async (token) => {
              if (phase === "after") {
                await commit(token);
                commits++;
              }
              throw new Error("controlled native batch transport failure");
            });
            await assertRejects(
              () =>
                autoClose
                  ? f.model.call("sendTransaction", { transaction: tx.toXDR() })
                  : f.model.close(),
              ERROR.INTERNAL_FAILURE,
            );
          }
          assertEquals(commits, phase === "after" ? 1 : 0);
          assertEquals(await f.model.snapshot(), before);
          assertEquals(f.env.storage.digest(), digest);
          if (autoClose) await f.model.server.sendTransaction(tx);
          else assertEquals((await f.model.close()).included, [hex(tx.hash())]);
          assertEquals(
            (await f.model.server.getTransaction(hex(tx.hash()))).status,
            "SUCCESS",
          );
          assertEquals((await f.model.snapshot()).pending, []);
        } finally {
          await f.model.dispose();
        }
      }
    }
  });

  it("fails closed on the fresh native batch proof boundary and preserves the parent and typed cause", async () => {
    const f = await fixture();
    try {
      await f.model.server.sendTransaction(await transaction(f));
      await f.model.close();
      const saved = await f.model.snapshot();
      assert(saved.ledgers[0].ledgerBatch);
      const bytes = await f.model.snapshots.export(saved);
      const world = f.env[rpcOwnerAccess]().world;
      const fork = world.snapshots.fork.bind(world.snapshots);
      const failure = new TypeError("native batch proof authority unavailable");
      for (const outcome of ["reject", "throw"] as const) {
        let proofs = 0, disposed = 0;
        {
          using _fork = stub(world.snapshots, "fork", async (snapshot) => {
            const child = await fork(snapshot);
            assert(child.ledgerBatches);
            child.ledgerBatches.verify = () => {
              proofs++;
              if (outcome === "throw") throw failure;
              return Promise.resolve(false);
            };
            const dispose = child.dispose.bind(child);
            child.dispose = async () => {
              disposed++;
              await dispose();
            };
            return child;
          });
          for (
            const operation of [
              () => f.model.restore(saved),
              () => f.model.snapshots.export(saved),
              () => f.model.snapshots.import(bytes),
            ]
          ) {
            // False proof rejects persisted state; a throwing verifier is an
            // unexpected host-boundary failure with its original diagnostic cause.
            const rejected = await assertRejects(
              operation,
              outcome === "throw"
                ? ERROR.INTERNAL_FAILURE
                : ERROR.INVALID_SNAPSHOT,
            );
            assertEquals(
              rejected.code,
              outcome === "throw"
                ? ERROR.Code.INTERNAL_FAILURE
                : ERROR.Code.INVALID_SNAPSHOT,
            );
            assertEquals(
              rejected.rpcCode,
              outcome === "throw" ? -32603 : -32602,
            );
            if (outcome === "throw") {
              assert(rejected.cause === failure);
              assert(rejected.meta.cause === failure);
              assertEquals(rejected.message, "RPC model operation failed");
            } else {
              assertEquals(
                rejected.message,
                "Native mixed ledger replay disagrees with retained history",
              );
            }
            assertEquals(await f.model.snapshot(), saved);
          }
        }
        assertEquals(proofs, 3);
        assertEquals(disposed, 3);
        await f.model.restore(saved);
        assertEquals(await f.model.snapshots.export(saved), bytes);
      }
    } finally {
      await f.model.dispose();
    }
  });

  it("legacy adapter: rejects native metadata outside an explicit mixed plan without advancing or losing pending work", async () => {
    const f = await legacyFixture();
    try {
      const tx = await transaction(f);
      assertEquals(
        (await f.model.server.sendTransaction(tx)).status,
        "PENDING",
      );
      const before = await f.model.snapshot();
      await assertRejects(
        () => f.model.close({ nativeMetadata: { feeEvents: true } }),
        ERROR.UNSUPPORTED_CAPABILITY,
        "Native metadata requires explicit mixed-ledger planning",
      );
      assertEquals(await f.model.snapshot(), before);
      assertEquals((await f.model.close()).included, [hex(tx.hash())]);
    } finally {
      await f.model.dispose();
    }
  });

  it("fails closed when native commitment checks lose capability, replacement identity or fee-error evidence", async () => {
    const f = await currentBoundaryFixture();
    try {
      const tx = await transaction(f);
      const port = f.env[rpcOwnerAccess]().world.pendingTransactions;
      assert(port);
      const check = port.check.bind(port);
      const before = await f.model.snapshot();
      for (
        const mode of ["absent", "replacement", "status", "result"] as const
      ) {
        using _fault = stub(port, "check", async (...args) => {
          const decision = await check(...args);
          assert(decision);
          if (args[2] === "slot") return decision;
          assertEquals(decision.status, "CONTINUE");
          if (mode === "absent") return undefined;
          if (mode === "replacement") return { ...decision, replacement: 0 };
          return {
            replacement: decision.replacement,
            status: mode === "status" ? "DUPLICATE" as const : "ERROR" as const,
          };
        });
        const failure = await assertRejects(
          () => f.model.call("sendTransaction", { transaction: tx.toXDR() }),
          ERROR.INTERNAL_FAILURE,
          "RPC model operation failed",
        );
        assertEquals(
          failure.cause,
          mode === "absent" || mode === "replacement"
            ? "Native pending capability changed during admission"
            : "Invalid native commitment decision",
        );
        assertEquals(await f.model.snapshot(), before);
      }
      assertEquals(
        (await f.model.server.sendTransaction(tx)).status,
        "PENDING",
      );
      assertEquals((await f.model.close()).included, [hex(tx.hash())]);
    } finally {
      await f.model.dispose();
    }
  });

  it("keeps legacy admission idempotent and rejects a second source slot when native pending capability is absent", async () => {
    const f = await currentBoundaryFixture();
    try {
      const first = await transaction(f);
      const other = await transaction(f, "put", 8);
      const port = f.env[rpcOwnerAccess]().world.pendingTransactions;
      assert(port);
      using _legacy = stub(port, "check", () => Promise.resolve(undefined));
      assertEquals(
        (await f.model.server.sendTransaction(first)).status,
        "PENDING",
      );
      const before = await f.model.snapshot();
      assertEquals(
        (await f.model.server.sendTransaction(first)).status,
        "DUPLICATE",
      );
      await assertRejects(
        () => f.model.call("sendTransaction", { transaction: other.toXDR() }),
        ERROR.UNSUPPORTED_CAPABILITY,
        "Multiple pending transactions per account",
      );
      assertEquals(await f.model.snapshot(), before);
      assertEquals((await f.model.close()).included, [hex(first.hash())]);
    } finally {
      await f.model.dispose();
    }
  });

  it("retains a nomination-excluded starting sequence without effects and drops it when later native validation rejects it", async () => {
    for (const planning of ["native-default", "legacy-scripted"] as const) {
      const f = await fixture({}, (101n << 32n) - 1n, testedProfile, planning);
      try {
        const beforeLedger = f.env.ledger.info();
        const candidate = BigInt(beforeLedger.sequence + 1) << 32n;
        assertEquals(beforeLedger.sequence, 100);
        const tx = await transaction(f);
        assertEquals(tx.sequence, String(candidate));
        const before = await f.env.accounts.get(f.alice.address);
        const sent = await f.model.server.sendTransaction(tx);
        assertEquals(sent.status, "PENDING");
        const deferred = await f.model.close();
        assertEquals(deferred.ledger, beforeLedger.sequence + 1);
        assertEquals((await f.model.snapshot()).pending.map((r) => r.hash), [
          sent.hash,
        ]);
        assertEquals(await f.env.accounts.get(f.alice.address), before);
        assertEquals(
          (await f.model.server.getTransaction(sent.hash)).status,
          "NOT_FOUND",
        );
        // Collection eligibility is not fresh admission. At LCL101 this exact
        // sequence equals that ledger's starting sequence: pinned Core-derived
        // preconditions::sequence rejects it before it can apply in102.
        const later = await f.env.transactions.validate(
          tx.toEnvelope(),
          "collection",
        );
        assert(!later.accepted);
        assertEquals(later.transactionResult.result.type, "txBadSeq");
        assertEquals(later.transactionResult.feeCharged, 0n);
        const dropped = await f.model.close();
        assertEquals(dropped.ledger, beforeLedger.sequence + 2);
        assertEquals((await f.model.snapshot()).pending, []);
        assertEquals(
          (await f.model.server.getTransaction(sent.hash)).status,
          "NOT_FOUND",
        );
        assertEquals(await f.env.accounts.get(f.alice.address), before);
        assertEquals(
          (await f.model.server.getAccount(f.alice.address)).sequenceNumber(),
          String(candidate - 1n),
        );
      } finally {
        await f.model.dispose();
      }
    }
  });

  it("projects real ordinary and wrapped native rejection quotes without treating them as account debits", async () => {
    const f = await currentBoundaryFixture();
    try {
      const signed = await transaction(f);
      const unsigned = TransactionBuilder.fromXDR(
        signed.toXDR(),
        f.env.networkPassphrase,
      );
      assert(unsigned instanceof Transaction);
      unsigned.signatures.length = 0;
      const wrapped = TransactionBuilder.buildFeeBumpTransaction(
        f.bob.keypair,
        "1000",
        signed,
        f.env.networkPassphrase,
      );
      const ext = signed.toEnvelope().value.tx.ext;
      assert(ext.type === "sorobanData");
      const before = await f.model.snapshot();
      for (const tx of [unsigned, wrapped]) {
        const admission = await f.env.transactions.validate(
          tx.toEnvelope(),
          "admission",
        );
        assert(!admission.accepted);
        assertEquals(admission.transactionResult.feeCharged, 0n);
        assertEquals(admission.transactionResult.result.type, "txBadAuth");
        if (tx === wrapped) assert(admission.admissionFeeQuote !== undefined);
        const sent = await f.model.server.sendTransaction(tx);
        assertEquals(sent.status, "ERROR");
        assert(sent.status === "ERROR" && sent.errorResult);
        assertEquals(
          sent.errorResult.result.toXDR(),
          admission.transactionResult.result.toXDR(),
        );
        assertEquals(
          sent.errorResult.feeCharged,
          admission.admissionFeeQuote ?? ext.value.resourceFee + 100n,
        );
        assertEquals(await f.model.snapshot(), before);
      }
    } finally {
      await f.model.dispose();
    }
  });

  it("rejects unknown cleanup versions on ordinary retained snapshots before native replay and preserves state", async () => {
    const f = await currentBoundaryFixture();
    try {
      await f.model.server.sendTransaction(await transaction(f));
      await f.model.close();
      const saved = await f.model.snapshot();
      const before = await f.model.snapshots.export(saved);
      for (const version of [0, 2]) {
        const bad = structuredClone(saved);
        bad.ledgers[0].transactions[0].signerCleanup = version as 1;
        const error = await assertRejects(
          () => f.model.restore(bad),
          ERROR.INVALID_SNAPSHOT,
        );
        assert(error.cause instanceof ERROR.INVALID_PARAMS);
        assertEquals(
          error.cause.message,
          "Invalid native signer cleanup layout version",
        );
        assertEquals(
          await f.model.snapshots.export(await f.model.snapshot()),
          before,
        );
      }
    } finally {
      await f.model.dispose();
    }
  });
});

describe("RPC model through actual Stellar SDK", () => {
  it("simulates, assembles, signs, sends, closes and reads real host results through one injected Server", async () => {
    const f = await fixture();
    try {
      const tx = await transaction(f), before = f.env.storage.digest();
      const configuration = await f.env.testing.network.getConfiguration();
      assertEquals(configuration.baseFee, 100n);
      assertEquals(f.env.storage.digest(), before);
      assertEquals(
        (await f.model.server.getNetwork()).protocolVersion,
        f.env.profile.protocol as unknown as string,
      );
      const simulation = await f.model.server.simulateTransaction(tx);
      assert(rpc.Api.isSimulationSuccess(simulation));
      assertEquals(scValToNative(simulation.result!.retval), 7);
      assertEquals(f.env.storage.digest(), before);
      const assembled = rpc.assembleTransaction(tx, simulation).build();
      assembled.sign(f.alice.keypair);
      const sent = await f.model.server.sendTransaction(assembled);
      assertEquals(sent.status, "PENDING");
      assertEquals(
        (await f.model.server.sendTransaction(assembled)).status,
        "DUPLICATE",
      );
      assertEquals(
        (await f.model.server.getTransaction(sent.hash)).status,
        "NOT_FOUND",
      );
      const closed = await f.model.close();
      assertEquals(closed.chargedFees, true);
      assertEquals(closed.modelClearingBid, null);
      const row = await f.model.server.getTransaction(sent.hash);
      assertEquals(row.status, "SUCCESS");
      assert(row.status === rpc.Api.GetTransactionStatus.SUCCESS);
      assertEquals(scValToNative(row.returnValue!), 7);
      assert(row.resultXdr.feeCharged >= 100n);
      assertEquals(
        (await f.model.server.getAccount(f.alice.address)).sequenceNumber(),
        String(f.initialSequence + 1n),
      );
      assertEquals(
        (await f.env.accounts.get(f.alice.address))!.data.value &&
          ((await f.env.accounts.get(f.alice.address))!.data
            .value as xdr.AccountEntry).seqNum,
        f.initialSequence + 1n,
      );
      const listed = await f.model.server.getTransactions({
        startLedger: 100,
        pagination: { limit: 1 },
      });
      assertEquals(listed.transactions[0].txHash, sent.hash);
      assertEquals(
        (await f.model.server.getTransactions({
          pagination: { cursor: listed.cursor },
        })).transactions,
        [],
      );
      const health = await f.model.server.getHealth();
      assertEquals(health.latestLedger, closed.ledger);
      assertEquals(
        f.model.getNetworkConfiguration("http://127.0.0.1:1234").rpcUrl,
        "http://127.0.0.1:1234",
      );
      assertEquals(
        f.model.getNetworkConfiguration().networkPassphrase,
        f.env.networkPassphrase,
      );
      assert(f.model.capabilities.has("sdk-injection"));
      f.model.capabilities.require(["host-execution"]);
      assertThrows(
        () => f.model.capabilities.require(["core-fees"]),
        ERROR.UNSUPPORTED_CAPABILITY,
      );
      assert(await f.model.call("getVersionInfo"));
      for (
        const data of [
          { id: 1, method: "getHealth" },
          JSON.stringify({ id: 1, method: "getHealth" }),
        ]
      ) {
        const raw = await f.model.server.httpClient.post("", data);
        assertEquals(raw.data.result.status, "healthy");
      }
      const instance = await f.model.server.getContractData(
        f.contract,
        xdr.ScVal.scvLedgerKeyContractInstance(),
      );
      assert(instance.liveUntilLedgerSeq! >= f.env.ledger.info().sequence);
    } finally {
      await f.model.dispose();
    }
  });

  it("rolls back failed contract effects while retaining the real modeled source sequence and fee charge", async () => {
    const f = await fixture();
    try {
      const tx = await transaction(f, "write_fail", 99);
      const before = (await f.env.accounts.get(f.alice.address))!.data
        .value as xdr.AccountEntry;
      const sim = await f.model.server.simulateTransaction(tx);
      assert(rpc.Api.isSimulationError(sim));
      await f.model.server.sendTransaction(tx);
      await f.model.close();
      const result = await f.model.server.getTransaction(hex(tx.hash()));
      assertEquals(result.status, "FAILED");
      assert(result.status === "FAILED");
      assert(result.resultXdr.feeCharged >= 100n);
      const after = (await f.env.accounts.get(f.alice.address))!.data
        .value as xdr.AccountEntry;
      assertEquals(after.balance, before.balance - result.resultXdr.feeCharged);
      assertEquals(
        (await f.env.contracts.invoke({
          contract: f.contract.contractId(),
          method: "get",
        })).value,
        0,
      );
      assertEquals(
        (await f.model.server.getAccount(f.alice.address)).sequenceNumber(),
        String(f.initialSequence + 1n),
      );
      assertEquals(
        (await f.model.server.getEvents({ startLedger: 100, filters: [] }))
          .events.length,
        0,
      );
    } finally {
      await f.model.dispose();
    }
  });

  it("automatically progresses explicitly configured clients and verifies source signatures and sequence", async () => {
    const f = await fixture({ autoClose: true });
    try {
      const tx = await transaction(f);
      const data = tx.toEnvelope().value.tx.ext;
      assert(data.type === "sorobanData");
      const unsigned = new TransactionBuilder(
        await f.model.server.getAccount(f.alice.address),
        { networkPassphrase: f.env.networkPassphrase, fee: "100" },
      ).addOperation(f.contract.call("get")).setSorobanData(data.value)
        .setTimeout(0).build();
      assertEquals(
        (await f.model.server.sendTransaction(unsigned)).errorResult?.result
          .type,
        "txBadAuth",
      );
      unsigned.sign(f.bob.keypair);
      assertEquals(
        (await f.model.server.sendTransaction(unsigned)).errorResult?.result
          .type,
        "txBadAuth",
      );
      const wrongHint = await transaction(f);
      wrongHint.signatures[0] = new xdr.DecoratedSignature({
        hint: new Uint8Array(4).fill(255),
        signature: wrongHint.signatures[0].signature,
      });
      const rejectedHint = await f.model.server.sendTransaction(wrongHint);
      assertEquals(rejectedHint.status, "ERROR");
      assertEquals(rejectedHint.errorResult?.result.type, "txBadAuth");
      assertEquals((await f.model.snapshot()).pending.length, 0);
      const sent = await f.model.server.sendTransaction(tx);
      assertEquals(
        (await f.model.server.getTransaction(sent.hash)).status,
        "SUCCESS",
      );
      assertEquals(
        (await f.model.server.sendTransaction(tx)).status,
        "DUPLICATE",
      );
      const badSequence = new TransactionBuilder(
        new Account(f.alice.address, "7"),
        { networkPassphrase: f.env.networkPassphrase, fee: "100" },
      ).addOperation(f.contract.call("get")).setSorobanData(data.value)
        .setTimeout(0).build();
      badSequence.sign(f.alice.keypair);
      assertEquals(
        (await f.model.server.sendTransaction(badSequence)).errorResult?.result
          .type,
        "txBadSeq",
      );
      const missing = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(17));
      const noAccount = new TransactionBuilder(
        new Account(missing.publicKey(), "0"),
        { networkPassphrase: f.env.networkPassphrase, fee: "100" },
      ).addOperation(f.contract.call("get")).setSorobanData(data.value)
        .setTimeout(0).build();
      noAccount.sign(missing);
      const admission = await f.model.server.sendTransaction(noAccount);
      assertEquals(admission.status, "ERROR");
      assertEquals(admission.errorResult?.result.type, "txNoAccount");
      const wrongNetwork = new TransactionBuilder(
        await f.model.server.getAccount(f.bob.address),
        { networkPassphrase: "wrong network", fee: "100" },
      ).addOperation(f.contract.call("get")).setSorobanData(data.value)
        .setTimeout(0).build();
      wrongNetwork.sign(f.bob.keypair);
      assertEquals(
        (await f.model.server.sendTransaction(wrongNetwork)).errorResult?.result
          .type,
        "txBadAuth",
      );
    } finally {
      await f.model.dispose();
    }
  });

  it("legacy adapter: supports deterministic fee competition, lost acknowledgements, temporary busy and finite fault counters", async () => {
    const f = await legacyFixture({ maxTransactions: 1 });
    try {
      const low = await transaction(f, "put", 1),
        high = await transaction(f, "put", 2, f.bob, "300");
      f.model.testing.faults.next("getNetwork", "transport");
      await assertRejects(
        () => f.model.server.getNetwork(),
        ERROR.TRANSPORT_FAILURE,
      );
      f.model.testing.faults.next("getNetwork", "rpc", 2);
      await error(f.model, "getNetwork", {}, -32000);
      await error(f.model, "getNetwork", {}, -32000);
      assertEquals(
        (await f.model.server.getNetwork()).passphrase,
        f.env.networkPassphrase,
      );
      f.model.testing.faults.next("sendTransaction", "busy");
      assertEquals(
        (await f.model.server.sendTransaction(low)).status,
        "TRY_AGAIN_LATER",
      );
      f.model.testing.faults.next("sendTransaction", "dropAfterAccept");
      await assertRejects(
        () => f.model.server.sendTransaction(low),
        ERROR.TRANSPORT_FAILURE,
        "lost acknowledgement",
      );
      assertEquals(
        (await f.model.server.sendTransaction(low)).status,
        "DUPLICATE",
      );
      await f.model.server.sendTransaction(high);
      const closed = await f.model.close();
      assertEquals(closed.included, [hex(high.hash())]);
      assertEquals(closed.modelClearingBid, "300");
      assertEquals(closed.remaining, [hex(low.hash())]);
      await f.model.close();
      assertEquals(
        (await f.model.server.getTransaction(hex(low.hash()))).status,
        "SUCCESS",
      );
      assertThrows(
        () => f.model.testing.faults.next("getHealth", "busy"),
        ERROR.INVALID_CONFIGURATION,
      );
      assertThrows(
        () => f.model.testing.faults.next("getHealth", "rpc", 0),
        ERROR.INVALID_PARAMS,
      );
    } finally {
      await f.model.dispose();
    }
  });

  it("pages real events and transactions with ingestion lag, exact filters, watermarks and physical retention", async () => {
    const f = await fixture({ retentionLedgers: 2 });
    try {
      await f.model.server.sendTransaction(await transaction(f, "put", 10));
      await f.model.server.sendTransaction(
        await transaction(f, "put", 20, f.bob),
      );
      f.model.testing.ingestion.pause();
      await f.model.close();
      assertEquals(
        (await f.model.server.getEvents({ startLedger: 100, filters: [] }))
          .events,
        [],
      );
      await error(f.model, "getLedgerEntries", { keys: [] }, -32004);
      f.model.testing.ingestion.resume();
      const first = await f.model.server.getEvents({
        startLedger: 100,
        limit: 1,
        filters: [{
          type: "contract",
          contractIds: [f.contract.contractId()],
          topics: [["*"]],
        }],
      });
      assertEquals(first.events.length, 1);
      const next = await f.model.server.getEvents({
        cursor: first.cursor,
        limit: 1,
        filters: [],
      });
      assertEquals(next.events.length, 1);
      assertNotEquals(next.events[0].id, first.events[0].id);
      const empty = await f.model.server.getEvents({
        cursor: next.cursor,
        filters: [],
      });
      assertEquals(empty.events, []);
      assert(empty.cursor > next.cursor);
      const exact = await f.model.server.getEvents({
        startLedger: 100,
        filters: [{ topics: [[b64(xdr.ScVal.scvSymbol("put").toXDR())]] }],
      });
      assertEquals(exact.events.length, 2);
      await f.model.close();
      await f.model.close();
      const snapshot = await f.model.snapshot();
      assertEquals(snapshot.ledgers.length, 2);
      assertEquals(snapshot.ledgers[0].sequence, 102);
      await error(f.model, "getEvents", { startLedger: 100 }, -32602);
      assertEquals(
        (await f.model.server.getTransactions({ startLedger: 102 }))
          .transactions,
        [],
      );
    } finally {
      await f.model.dispose();
    }
  });
});

describe("RPC isolation, persistence and lifecycle", () => {
  it("attaches only a validated sole owner and preserves the facade and native connection identities", async () => {
    const env = await Env.create({ profile: testedProfile });
    try {
      assertThrows(
        () => new RpcModel(env, { retentionLedgers: 0 }),
        ERROR.INVALID_CONFIGURATION,
      );
      const model = new RpcModel(env);
      assertEquals(model.env, env);
      assertEquals(env.rpc, model);
      assertEquals(model.options.autoClose, false);
      assertEquals(env.networkConfig.rpcConnection?.server, model.server);
      assertEquals(env.networkConfig, env.networkConfig);
      assertThrows(() => new RpcModel(env), ENV_ERROR.Busy);
      assertEquals((await model.server.getHealth()).status, "healthy");
      await env.dispose();
      assertThrows(() => model.assertDirectAccess(), ERROR.DISPOSED);
    } finally {
      await env.dispose();
    }
  });

  it("reanchors a detached host restore while clearing model history, pending work, faults and ingestion state", async () => {
    const f = await fixture({ retentionLedgers: 5 });
    try {
      const original = await f.env[rpcOwnerAccess]().world.snapshots.capture();
      const connection = f.env.networkConfig;
      const completed = await transaction(f, "put", 21);
      await f.model.server.sendTransaction(completed);
      await f.model.close();
      const pending = await transaction(f, "put", 22);
      f.model.testing.ingestion.pause();
      await f.model.server.sendTransaction(pending);
      f.model.testing.faults.next("getHealth", "rpc");
      const occupied = await f.model.snapshot();
      assertEquals(occupied.ledgers.length, 1);
      assertEquals(occupied.pending.length, 1);
      assertEquals(occupied.paused, true);
      assertEquals(Object.keys(occupied.faults), ["getHealth"]);

      const restoring = f.model.restoreHost(original);
      original.bytes.fill(0);
      await restoring;
      const restored = await f.model.snapshot();
      assertEquals(restored.pending, []);
      assertEquals(restored.ledgers, []);
      assertEquals(Object.keys(restored.faults), []);
      assertEquals(restored.paused, false);
      assertEquals(restored.initial, 100);
      assertEquals(restored.ingested, 100);
      assertEquals(restored.options.retentionLedgers, 5);
      assertEquals(f.env.networkConfig, connection);
      assertEquals(connection.rpcConnection?.server, f.model.server);
      assertEquals((await f.model.server.getHealth()).status, "healthy");
      assertEquals(
        (await f.model.server.getAccount(f.alice.address)).sequenceNumber(),
        String(f.initialSequence),
      );
      for (const tx of [completed, pending]) {
        assertEquals(
          (await f.model.server.getTransaction(hex(tx.hash()))).status,
          "NOT_FOUND",
        );
      }
      assertEquals(
        (await f.env.contracts.invoke({
          contract: f.contract.contractId(),
          method: "get",
        })).value,
        0,
      );

      const beforeInvalid = await f.model.snapshots.export(
        await f.model.snapshot(),
      );
      const invalid = await Env.use(
        { profile: testedProfile },
        async (isolated) => {
          await isolated.testing.ledger.set({ timestamp: 8_640_000_000_001n });
          return await isolated.snapshots.capture();
        },
      );
      await assertRejects(
        () => f.model.restoreHost(invalid),
        ERROR.INVALID_CONFIGURATION,
      );
      assertEquals(
        await f.model.snapshots.export(await f.model.snapshot()),
        beforeInvalid,
      );
    } finally {
      await f.env.dispose();
    }
  });

  it("rejects disposal during an active host scope without closing the model and guards queued direct access", async () => {
    const f = await fixture();
    try {
      await f.env.testing.budget.withLimits({}, async () => {
        await assertRejects(() => f.model.dispose(), ENV_ERROR.Busy);
      });
      assertEquals((await f.model.server.getHealth()).status, "healthy");
      const closing = f.model.close();
      assertThrows(() => f.model.assertDirectAccess(), ERROR.BUSY);
      assertThrows(() => f.env.ledger.info(), ERROR.BUSY);
      assertEquals((await closing).ledger, 101);
      assertEquals(f.env.ledger.info().sequence, 101);
    } finally {
      await f.env.dispose();
    }
  });

  it("disposes a rejected fork facade while leaving its parent usable", async () => {
    const parent = await Env.create({ profile: testedProfile });
    const child = await Env.create({ profile: testedProfile });
    try {
      await child.testing.ledger.set({ timestamp: 8_640_000_000_001n });
      const hooks = parent[rpcOwnerAccess]();
      parent[rpcOwnerAccess] = () => ({
        ...hooks,
        forkFacade: () => Promise.resolve(child),
      });
      const model = new RpcModel(parent);
      await assertRejects(() => model.fork(), ERROR.INVALID_CONFIGURATION);
      assertThrows(() => child.ledger.info(), ENV_ERROR.Disposed);
      assertEquals((await model.server.getHealth()).status, "healthy");
    } finally {
      await parent.dispose();
      await child.dispose();
    }
  });

  it("bounds paused ingestion without losing queued envelopes and resumes physical retention", async () => {
    for (const autoClose of [false, true]) {
      const f = await fixture({
        retentionLedgers: 1,
        maxBacklogLedgers: 2,
        autoClose,
      });
      try {
        const tx = await transaction(f);
        f.model.testing.ingestion.pause();
        await f.model.close();
        await f.model.close();
        if (!autoClose) await f.model.server.sendTransaction(tx);
        const snapshot = await f.model.snapshot();
        const baseline = await f.model.snapshots.export(snapshot);
        assertEquals(snapshot.ledgers.length, 2);
        assertEquals(snapshot.ingested, 100);
        await assertRejects(
          () => f.model.close(),
          ERROR.INGESTION_BACKLOG_LIMIT,
        );
        if (autoClose) {
          await assertRejects(
            () => f.model.call("sendTransaction", { transaction: tx.toXDR() }),
            ERROR.INGESTION_BACKLOG_LIMIT,
          );
        }
        assertEquals(
          await f.model.snapshots.export(await f.model.snapshot()),
          baseline,
        );
        const fork = await f.model.fork();
        try {
          await assertRejects(
            () => fork.close(),
            ERROR.INGESTION_BACKLOG_LIMIT,
          );
        } finally {
          await fork.dispose();
        }
        f.model.testing.ingestion.resume();
        assertEquals((await f.model.snapshot()).ledgers.length, 1);
        if (autoClose) await f.model.server.sendTransaction(tx);
        else await f.model.close();
        assertEquals(
          (await f.model.server.getTransaction(hex(tx.hash()))).status,
          "SUCCESS",
        );
        assertEquals((await f.model.snapshot()).ledgers.length, 1);
        const forged = await f.model.snapshot();
        forged.paused = true;
        forged.ingested = forged.initial;
        await assertRejects(
          () => f.model.restore(forged),
          ERROR.INVALID_SNAPSHOT,
        );
      } finally {
        await f.model.dispose();
      }
    }
  });

  it("legacy adapter: orders competing bids independently of arrival and breaks equal bids by hash", async () => {
    const f = await legacyFixture({ maxTransactions: 1 });
    try {
      const high = await transaction(f, "put", 1, f.alice, "300");
      const low = await transaction(f, "put", 2, f.bob, "100");
      await f.model.server.sendTransaction(high);
      await f.model.server.sendTransaction(low);
      assertEquals((await f.model.close()).included, [hex(high.hash())]);
      assertEquals((await f.model.close()).included, [hex(low.hash())]);
      const a = await transaction(f, "put", 3),
        b = await transaction(f, "put", 4, f.bob);
      await f.model.server.sendTransaction(a);
      await f.model.server.sendTransaction(b);
      const hashes = [hex(a.hash()), hex(b.hash())].sort();
      assertEquals((await f.model.close()).included, [hashes[0]]);
      assertEquals((await f.model.close()).included, [hashes[1]]);
    } finally {
      await f.model.dispose();
    }
  });

  it("applies every scripted fault through direct calls and retains accepted sends after lost acknowledgements", async () => {
    const f = await fixture();
    try {
      for (
        const [kind, type] of [
          ["rpc", ERROR.INJECTED_FAILURE],
          ["transport", ERROR.TRANSPORT_FAILURE],
        ] as const
      ) {
        f.model.testing.faults.next("getHealth", kind);
        await assertRejects(() => f.model.call("getHealth"), type);
        assertEquals((await f.model.snapshot()).faults, {});
        assertEquals((await f.model.server.getHealth()).status, "healthy");
      }
      const tx = await transaction(f);
      f.model.testing.faults.next("sendTransaction", "busy");
      assertEquals(
        (await f.model.call("sendTransaction", {
          transaction: tx.toXDR(),
        }) as rpc.Api.RawSendTransactionResponse).status,
        "TRY_AGAIN_LATER",
      );
      assertEquals((await f.model.snapshot()).pending.length, 0);
      f.model.testing.faults.next("sendTransaction", "dropAfterAccept");
      await assertRejects(
        () => f.model.call("sendTransaction", { transaction: tx.toXDR() }),
        ERROR.TRANSPORT_FAILURE,
      );
      assertEquals((await f.model.snapshot()).pending.length, 1);
      f.model.testing.faults.next("sendTransaction", "dropAfterAccept");
      assertEquals(
        (await f.model.call("sendTransaction", {
          transaction: tx.toXDR(),
        }) as rpc.Api.RawSendTransactionResponse).status,
        "DUPLICATE",
      );
      await f.model.close();
      assertEquals(
        (await f.model.server.getTransaction(hex(tx.hash()))).status,
        "SUCCESS",
      );
      await assertRejects(
        () => f.model.call("getHealth", { function: () => {} }),
        ERROR.INVALID_PARAMS,
      );
      assertThrows(
        () => f.model.testing.faults.next("getHealth", "busy"),
        ERROR.INVALID_CONFIGURATION,
      );
      const saved = await f.model.snapshot();
      await f.model.restore(saved);
      await assertRejects(
        () => f.model.call("constructor"),
        ERROR.METHOD_NOT_FOUND,
      );
      f.model.testing.faults.next("constructor", "rpc");
      const fork = await f.model.fork();
      try {
        await assertRejects(
          () => fork.call("constructor"),
          ERROR.INJECTED_FAILURE,
        );
        await assertRejects(
          () => fork.call("constructor"),
          ERROR.METHOD_NOT_FOUND,
        );
        await assertRejects(
          () => f.model.call("constructor"),
          ERROR.INJECTED_FAILURE,
        );
      } finally {
        await fork.dispose();
      }
    } finally {
      await f.model.dispose();
    }
  });

  it("detaches snapshots and persisted bytes before queued work and rejects unsupported model timestamps", async () => {
    const f = await fixture();
    try {
      const snapshot = await f.model.snapshot();
      const baseline = await f.model.snapshots.export(snapshot);
      const exporting = f.model.snapshots.export(snapshot);
      snapshot.initialTimestamp = "bad";
      snapshot.env.bytes.fill(0);
      assertEquals(await exporting, baseline);
      const encoded = baseline.slice();
      const importing = f.model.snapshots.import(encoded);
      encoded.fill(0);
      const restored = await importing;
      const restoring = f.model.restore(restored);
      restored.initialTimestamp = "bad";
      restored.env.bytes.fill(0);
      await restoring;
      assertEquals(
        await f.model.snapshots.export(await f.model.snapshot()),
        baseline,
      );
      await assertRejects(
        () => f.model.snapshots.import("bad" as never),
        ERROR.INVALID_SNAPSHOT,
      );
      await assertRejects(
        () => f.model.close({ timestamp: 8_640_000_000_001n }),
        ERROR.INVALID_PARAMS,
      );
    } finally {
      await f.model.dispose();
    }
    await Env.use({ profile: testedProfile }, async (env) => {
      await env.testing.ledger.set({ timestamp: 9_007_199_254_740_993n });
      assertThrows(() => new RpcModel(env), ERROR.INVALID_CONFIGURATION);
    });
  });

  it("P10 serializes concurrent closes and rejects synchronous controls while work is queued", async () => {
    const f = await fixture();
    try {
      const first = f.model.close(), second = f.model.close();
      assertThrows(() => f.model.testing.ingestion.pause(), ERROR.BUSY);
      const [a, b] = await Promise.all([first, second]);
      assertEquals(a.ledger + 1, b.ledger);
      await assertRejects(
        () => f.model.close({ timestamp: f.env.ledger.info().timestamp }),
        ERROR.INVALID_PARAMS,
      );
      const before = await f.model.snapshot();
      await f.model.close({ timestamp: f.env.ledger.info().timestamp + 17n });
      assertEquals(
        f.env.ledger.info().timestamp,
        BigInt(before.ledgers.at(-1)!.timestamp) + 17n,
      );
    } finally {
      await f.model.dispose();
    }
  });

  it("legacy adapter: P11/P12 detach caller, snapshot and parent/fork options and replay persisted queue/history/faults", async () => {
    const options = { maxTransactions: 2, retentionLedgers: 4 },
      f = await legacyFixture(options);
    let child: RpcModel | undefined;
    try {
      const tx = await transaction(f);
      await f.model.server.sendTransaction(tx);
      f.model.testing.faults.next("getNetwork", "rpc", 2);
      const snapshot = await f.model.snapshots.capture();
      options.maxTransactions = 99;
      assertEquals(snapshot.options.maxTransactions, 2);
      assertEquals(f.model.options.maxTransactions, 2);
      const encoded = await f.model.snapshots.export(snapshot);
      const restored = await f.model.snapshots.import(encoded);
      const first = await f.model.close();
      const events = await f.model.server.getEvents({
        startLedger: 100,
        filters: [],
      });
      await f.model.snapshots.restore(restored);
      assertEquals((await f.model.close()).included, first.included);
      assertEquals(
        (await f.model.server.getEvents({ startLedger: 100, filters: [] }))
          .events.map((event) => event.id),
        events.events.map((event) => event.id),
      );
      child = await f.model.snapshots.fork();
      (child.options as { maxTransactions: number }).maxTransactions = 7;
      assertEquals(f.model.options.maxTransactions, 2);
      assertEquals(child.options.maxTransactions, 2);
      await child.close();
      assertEquals(
        child.env.ledger.info().sequence,
        f.env.ledger.info().sequence + 1,
      );
      await error(child, "getNetwork", {}, -32000);
      await error(child, "getNetwork", {}, -32000);
      await error(f.model, "getNetwork", {}, -32000);
      snapshot.ledgers.length = 0;
      snapshot.options.maxTransactions = 8;
      assertEquals(f.model.options.maxTransactions, 2);
    } finally {
      await child?.dispose();
      await f.model.dispose();
    }
  });

  it("rejects forged Classic context in Soroban snapshots without changing retained state", async () => {
    for (const planning of ["native-default", "legacy-scripted"] as const) {
      const f = await fixture({}, undefined, testedProfile, planning);
      try {
        await f.model.server.sendTransaction(await transaction(f));
        await f.model.close();
        await f.model.server.sendTransaction(await transaction(f, "put", 9));
        const saved = await f.model.snapshot();
        const before = await f.model.snapshots.export(saved);
        const mutations: [string, (snapshot: RpcSnapshot) => void][] = [
          ["Receipt envelope container mismatch", (s) => {
            s.ledgers[0].transactions[0].feeBump = true;
          }],
          ["Soroban receipt contains Classic replay state", (s) => {
            s.ledgers[0].transactions[0].classicReplay = {
              witness: "AQ==",
              feeChanges: "AAAAAA==",
            };
          }],
          ["Soroban pending entry contains Classic admission context", (s) => {
            s.pending[0].classicAdmission = "AQ==";
          }],
        ];
        for (const [detail, mutate] of mutations) {
          const malformed = structuredClone(saved);
          mutate(malformed);
          const error = await assertRejects(
            () => f.model.restore(malformed),
            ERROR.INVALID_SNAPSHOT,
          );
          assert(error.cause instanceof ERROR.INVALID_PARAMS);
          assertEquals(
            error.cause.message,
            planning === "native-default" &&
              detail === "Soroban receipt contains Classic replay state"
              ? "RPC row disagrees with its native mixed batch result"
              : detail,
          );
          assertEquals(
            await f.model.snapshots.export(await f.model.snapshot()),
            before,
          );
        }
        await f.model.restore(saved);
        assertEquals(
          await f.model.snapshots.export(await f.model.snapshot()),
          before,
        );
      } finally {
        await f.model.dispose();
      }
    }
  });

  it("rejects malformed restores without changing Env bytes, model history or pending envelopes", async () => {
    const f = await fixture();
    try {
      await f.model.server.sendTransaction(await transaction(f));
      await f.model.close();
      await f.model.server.sendTransaction(await transaction(f, "put", 9));
      const saved = await f.model.snapshot();
      const before = await f.model.snapshots.export(saved);
      const wrongAccountSequence = await worldWithSequence(
        f,
        saved,
        9007199254740993n,
      );
      const mutations: ((snapshot: RpcSnapshot) => void)[] = [
        (s) => {
          s.schema = 1 as 4;
        },
        (s) => {
          s.schema = 2 as 4;
        },
        (s) => {
          s.schema = 0 as 4;
        },
        (s) => {
          s.options.maxTransactions++;
        },
        (s) => {
          s.ingested = 999;
        },
        (s) => {
          s.initialTimestamp = "bad";
        },
        (s) => {
          s.paused = 1 as unknown as boolean;
        },
        (s) => {
          s.pending[0].bid = "-1";
        },
        (s) => {
          s.pending[0].hash = "0".repeat(64);
        },
        (s) => {
          s.pending.push(s.pending[0]);
        },
        (s) => {
          s.env = wrongAccountSequence;
        },
        (s) => {
          s.faults.getNetwork = { kind: "busy", remaining: 1 };
        },
        (s) => {
          s.ledgers[0].events[0].value = "invalid";
        },
        (s) => {
          s.ledgers[0].transactions[0].resultMetaXdr = "invalid";
        },
        (s) => {
          s.ledgers[0].sequence++;
        },
        (s) => {
          s.env.bytes.fill(0);
        },
      ];
      for (const mutate of mutations) {
        const malformed = structuredClone(saved);
        mutate(malformed);
        await assertRejects(() => f.model.restore(malformed));
        assertEquals(
          await f.model.snapshots.export(await f.model.snapshot()),
          before,
        );
      }
      const corrupted = before.slice();
      corrupted[20] ^= 1;
      await assertRejects(
        () => f.model.snapshots.import(corrupted),
        ERROR.INVALID_SNAPSHOT,
      );
      await assertRejects(
        () => f.model.snapshots.import(new Uint8Array([255])),
        ERROR.INVALID_SNAPSHOT,
      );
      const payload = JSON.parse(new TextDecoder().decode(before));
      payload.payload.pending[0].source = "bad";
      payload.digest = hex(
        sha(new TextEncoder().encode(JSON.stringify(payload.payload))),
      );
      await assertRejects(
        () =>
          f.model.snapshots.import(
            new TextEncoder().encode(JSON.stringify(payload)),
          ),
        ERROR.INVALID_SNAPSHOT,
      );
    } finally {
      await f.model.dispose();
    }
  });

  it("rolls back native state, pending envelopes and the clock when account commit authority is missing or inconsistent", async () => {
    for (const mode of ["missing", "backwards", "multiple"] as const) {
      const f = await fixture();
      try {
        const tx = await transaction(f);
        await f.model.server.sendTransaction(tx);
        const before = await f.model.snapshot();
        const world = f.env[rpcOwnerAccess]().world;
        const port = world.accountHistory;
        assert(port);
        const original = port.read();
        assert(original);
        let reads = 0;
        {
          using _read = stub(port, "read", () => {
            if (mode === "missing") return null;
            if (reads++ === 0) return structuredClone(original);
            return {
              ...structuredClone(original),
              head: original.head +
                (mode === "backwards" ? -1 : 2),
            };
          });
          const error = await assertRejects(
            () => f.model.close(),
            mode === "missing"
              ? ERROR.UNSUPPORTED_CAPABILITY
              : ERROR.INTERNAL_FAILURE,
          );
          if (mode === "missing") {
            assert(
              error.message.includes("Native account history is required"),
            );
          } else {
            assertEquals(
              error.cause,
              "RPC application emitted an invalid account commit range",
            );
          }
        }
        assertEquals(await f.model.snapshot(), before);
        const closed = await f.model.close();
        assertEquals(closed.included, [hex(tx.hash())]);
        assertEquals(
          (await f.model.server.getTransaction(hex(tx.hash()))).status,
          "SUCCESS",
        );
      } finally {
        await f.model.dispose();
      }
    }
  });

  it("legacy adapter: rejects an unwitnessed Classic admission and a lost collection capability without losing queued work", async () => {
    const f = await legacyFixture();
    try {
      const world = f.env[rpcOwnerAccess]().world;
      const native = world.creationTransactions;
      assert(native);
      const tx = new TransactionBuilder(
        await f.model.server.getAccount(f.alice.address),
        {
          networkPassphrase: f.env.networkPassphrase,
          fee: "100",
        },
      ).addOperation(Operation.createAccount({
        destination: Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(108))
          .publicKey(),
        startingBalance: "2",
      })).setTimeout(0).build();
      tx.sign(f.alice.keypair);
      const empty = await f.model.snapshot();
      const descriptorBeforeAdmission = Object.getOwnPropertyDescriptor(
        world,
        "creationTransactions",
      );
      assert(descriptorBeforeAdmission);
      try {
        Object.defineProperty(world, "creationTransactions", {
          ...descriptorBeforeAdmission,
          value: undefined,
        });
        await assertRejects(
          () => f.model.call("sendTransaction", { transaction: tx.toXDR() }),
          ERROR.UNSUPPORTED_CAPABILITY,
          "Selected world lacks canonical Classic creation",
        );
      } finally {
        Object.defineProperty(
          world,
          "creationTransactions",
          descriptorBeforeAdmission,
        );
      }
      assertEquals(await f.model.snapshot(), empty);
      {
        const validate = native.validate;
        using _admission = stub(native, "validate", async (...args) => {
          const result = await validate(...args);
          assert(result.accepted);
          return { ...result, admissionWitness: undefined };
        });
        const failure = await assertRejects(
          () => f.model.call("sendTransaction", { transaction: tx.toXDR() }),
          ERROR.INTERNAL_FAILURE,
        );
        assertEquals(failure.cause, "Missing native Classic admission context");
      }
      assertEquals(await f.model.snapshot(), empty);
      assertEquals(
        (await f.model.server.sendTransaction(tx)).status,
        "PENDING",
      );
      const pending = await f.model.snapshot();
      const descriptor = Object.getOwnPropertyDescriptor(
        world,
        "creationTransactions",
      );
      assert(descriptor);
      try {
        Object.defineProperty(world, "creationTransactions", {
          ...descriptor,
          value: undefined,
        });
        await assertRejects(
          () => f.model.close(),
          ERROR.UNSUPPORTED_CAPABILITY,
          "Selected world lacks canonical Classic creation",
        );
      } finally {
        Object.defineProperty(world, "creationTransactions", descriptor);
      }
      assertEquals(await f.model.snapshot(), pending);
      assertEquals((await f.model.close()).included, [hex(tx.hash())]);
    } finally {
      await f.model.dispose();
    }
  });

  it("legacy adapter: preserves actual pre-inclusion rejection and atomic capability-loss behavior after collection", async () => {
    for (const mode of ["lost-application", "native-rejection"] as const) {
      const f = await legacyFixture();
      const world = f.env[rpcOwnerAccess]().world,
        native = world.creationTransactions;
      assert(native);
      const descriptor = Object.getOwnPropertyDescriptor(
        world,
        "creationTransactions",
      );
      assert(descriptor);
      try {
        const tx = new TransactionBuilder(
          await f.model.server.getAccount(f.alice.address),
          {
            networkPassphrase: f.env.networkPassphrase,
            fee: "100",
          },
        ).addOperation(Operation.createAccount({
          destination: Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(109))
            .publicKey(),
          startingBalance: "2",
        })).setTimeout(0).build();
        tx.sign(f.alice.keypair);
        const payer = (await f.env.accounts.get(f.alice.address))!.toXDR();
        const sent = await f.model.server.sendTransaction(tx);
        assertEquals(sent.status, "PENDING");
        const before = await f.model.snapshot();
        if (mode === "lost-application") {
          {
            const validate = native.validate;
            using _collection = stub(native, "validate", async (...args) => {
              const checked = await validate(...args);
              if (args[1] === "collection") {
                Object.defineProperty(world, "creationTransactions", {
                  ...descriptor,
                  value: undefined,
                });
              }
              return checked;
            });
            await assertRejects(
              () => f.model.close(),
              ERROR.UNSUPPORTED_CAPABILITY,
              "Selected world lacks canonical Classic creation",
            );
          }
          Object.defineProperty(world, "creationTransactions", descriptor);
          assertEquals(await f.model.snapshot(), before);
        } else {
          {
            const apply = native.apply;
            using _application = stub(native, "apply", async (envelope) => {
              // Controlled provider fault: ask actual native admission for an
              // unsigned copy. This proves adapter rejection handling only,
              // not parity for the original signed consumer envelope.
              const unsigned = TransactionBuilder.fromXDR(
                envelope.toXDR("base64"),
                f.env.networkPassphrase,
              );
              assert(unsigned instanceof Transaction);
              unsigned.signatures.length = 0;
              const rejected = await apply(unsigned.toEnvelope());
              assertEquals(rejected.phase, "rejected");
              return rejected;
            });
            const closed = await f.model.close();
            assertEquals(closed.included, []);
            assertEquals(closed.remaining, []);
          }
          assertEquals(
            (await f.env.accounts.get(f.alice.address))!.toXDR(),
            payer,
          );
          assertEquals(
            (await f.model.server.getTransaction(sent.hash)).status,
            "NOT_FOUND",
          );
          assertEquals(
            (await f.model.server.sendTransaction(tx)).status,
            "PENDING",
          );
        }
        assertEquals((await f.model.close()).included, [sent.hash]);
      } finally {
        Object.defineProperty(world, "creationTransactions", descriptor);
        await f.model.dispose();
      }
    }
  });

  it("preserves legacy native rejection quotes without charging or enqueueing rejected envelopes", async () => {
    const f = await fixture();
    try {
      const tx = await transaction(f);
      const world = f.env[rpcOwnerAccess]().world;
      const before = await f.model.snapshot();
      const envelope = tx.toEnvelope();
      assert(envelope.type === "envelopeTypeTx");
      assert(envelope.value.tx.ext.type === "sorobanData");
      const quote = envelope.value.tx.ext.value.resourceFee + 100n;
      // A controlled legacy provider response, not a Core parity claim. It
      // deliberately omits the newer explicit admissionFeeQuote field.
      for (
        const outcomes of [
          [xdr.OperationResult.opBadAuth()],
          [xdr.OperationResult.opNoAccount()],
          [xdr.OperationResult.opBadAuth(), xdr.OperationResult.opBadAuth()],
        ]
      ) {
        const result = new xdr.TransactionResult({
          feeCharged: 0n,
          result: xdr.TransactionResultResult.txFailed(outcomes),
          ext: xdr.TransactionResultExt.v0(),
        });
        {
          using _provider = stub(
            world.transactions,
            "validate",
            () =>
              Promise.resolve({
                accepted: false as const,
                transactionResult: result,
                diagnostics: [],
                packet: { meta: {}, blobs: [result.toXDR()] },
              }),
          );
          const sent = await f.model.server.sendTransaction(tx);
          assertEquals(sent.status, "ERROR");
          assert(sent.errorResult);
          assertEquals(sent.errorResult.result.toXDR(), result.result.toXDR());
          assertEquals(
            sent.errorResult.feeCharged,
            outcomes.length === 1 && outcomes[0].type === "opBadAuth"
              ? quote
              : 0n,
          );
          assertEquals(await f.model.snapshot(), before);
        }
      }
      const sent = await f.model.server.sendTransaction(tx);
      assertEquals(sent.status, "PENDING");
      assertEquals((await f.model.close()).included, [sent.hash]);
      assertEquals(
        (await f.model.server.getTransaction(sent.hash)).status,
        "SUCCESS",
      );
    } finally {
      await f.model.dispose();
    }
  });

  it("legacy adapter: drops a native Soroban rejection after collection without inventing inclusion or retaining effects", async () => {
    const f = await legacyFixture();
    try {
      const tx = await transaction(f);
      const before = (await f.env.accounts.get(f.alice.address))!.toXDR();
      const storage = f.env.storage.digest();
      const world = f.env[rpcOwnerAccess]().world;
      const sent = await f.model.server.sendTransaction(tx);
      assertEquals(sent.status, "PENDING");
      {
        const apply = world.transactions.apply;
        using _provider = stub(
          world.transactions,
          "apply",
          async (envelope) => {
            // Controlled provider fault, using a real native rejection. The
            // original queued envelope is untouched; this is not reference proof
            // for the deliberately unsigned provider request.
            const unsigned = TransactionBuilder.fromXDR(
              envelope.toXDR("base64"),
              f.env.networkPassphrase,
            );
            assert(unsigned instanceof Transaction);
            unsigned.signatures.length = 0;
            const rejected = await apply(unsigned.toEnvelope());
            assertEquals(rejected.phase, "rejected");
            return rejected;
          },
        );
        const closed = await f.model.close();
        assertEquals(closed.included, []);
        assertEquals(closed.remaining, []);
      }
      assertEquals(
        (await f.env.accounts.get(f.alice.address))!.toXDR(),
        before,
      );
      assertEquals(f.env.storage.digest(), storage);
      assertEquals((await f.model.snapshot()).ledgers.at(-1)!.transactions, []);
      assertEquals(
        (await f.model.server.getTransaction(sent.hash)).status,
        "NOT_FOUND",
      );
      assertEquals(
        (await f.model.server.sendTransaction(tx)).status,
        "PENDING",
      );
      assertEquals((await f.model.close()).included, [sent.hash]);
    } finally {
      await f.model.dispose();
    }
  });

  it("legacy adapter: rolls back a whole close after an unexpected bridge failure and does not retain an auto-close rejection", async () => {
    for (const autoClose of [false, true]) {
      const f = await legacyFixture({ autoClose });
      const world = f.env[rpcOwnerAccess]().world;
      const apply = world.transactions.apply;
      try {
        const tx = await transaction(f),
          digest = f.env.storage.digest(),
          sequence = f.env.ledger.info().sequence;
        if (!autoClose) await f.model.server.sendTransaction(tx);
        world.transactions.apply = () => {
          throw new Error("bridge failure");
        };
        if (autoClose) {
          await error(
            f.model,
            "sendTransaction",
            { transaction: tx.toXDR() },
            -32603,
          );
        } else {await assertRejects(() =>
            f.model.close(), ERROR.INTERNAL_FAILURE);}
        world.transactions.apply = apply;
        assertEquals(f.env.storage.digest(), digest);
        assertEquals(f.env.ledger.info().sequence, sequence);
        assertEquals(
          (await f.model.snapshot()).pending.length,
          autoClose ? 0 : 1,
        );
        if (!autoClose) {
          await f.model.close();
          assertEquals(
            (await f.model.server.getTransaction(hex(tx.hash()))).status,
            "SUCCESS",
          );
        }
      } finally {
        world.transactions.apply = apply;
        await f.model.dispose();
      }
    }
  });

  it("rejects bound ledger edits, guards raw ledger corruption and drains accepted work before disposal", async () => {
    const f = await fixture();
    await assertRejects(
      () => f.env.testing.ledger.set({ sequence: 200 }),
      ENV_ERROR.Unsupported,
    );
    const world = f.env[rpcOwnerAccess]().world;
    await world.testing.ledger.set({ sequence: 200 });
    await assertRejects(() => f.model.close(), ERROR.STATE_CONFLICT);
    assertThrows(
      () => f.model.testing.ingestion.resume(),
      ERROR.STATE_CONFLICT,
    );
    await world.testing.ledger.set({ sequence: 100 });
    const closing = f.model.close(), disposing = f.model.dispose();
    assertEquals((await closing).ledger, 101);
    await disposing;
    await f.model.dispose();
    await f.model[Symbol.asyncDispose]();
    await assertRejects(() => f.model.close(), ERROR.DISPOSED);
    await assertRejects(() => f.model.server.getNetwork(), ERROR.DISPOSED);
    assertThrows(() => f.model.testing.ingestion.pause(), ERROR.DISPOSED);
  });
});

describe("RPC adversarial state boundaries", () => {
  it("rejects forged snapshot history, disconnected host heads and nonexistent pending sources", async () => {
    const f = await fixture();
    try {
      await f.model.server.sendTransaction(await transaction(f));
      await f.model.close();
      await f.model.server.sendTransaction(
        await transaction(f, "write_fail", 8),
      );
      await f.model.close();
      const snapshot = await f.model.snapshot();
      const invalid: ((s: RpcSnapshot) => void)[] = [
        (s) => {
          s.pending = null as never;
        },
        (s) => {
          s.env = { bytes: "bad" as never };
        },
        (s) => {
          Object.assign(s, { sequences: { [f.contract.contractId()]: "1" } });
        },
        (s) => {
          s.ledgers[0].transactions[0].txHash = "bad";
        },
        (s) => {
          s.ledgers[0].transactions[0].txHash = "0".repeat(64);
        },
        (s) => {
          s.ledgers[0].transactions[0].events!.transactionEventsXdr = ["bad"];
        },
        (s) => {
          s.ledgers[0].events[0].type = "diagnostic" as never;
        },
        (s) => {
          s.ledgers[0].events[0].ledger++;
        },
        (s) => {
          s.ledgers[0].events.push(s.ledgers[0].events[0]);
        },
        (s) => {
          s.ledgers[1].sequence++;
        },
        (s) => {
          s.ledgers[1].timestamp = s.ledgers[0].timestamp;
        },
        (s) => {
          s.ledgers[0].transactions.push({
            ...s.ledgers[0].transactions[0],
            applicationOrder: 2,
          });
        },
        (s) => {
          s.ledgers[1].transactions = [{
            ...s.ledgers[0].transactions[0],
            ledger: s.ledgers[1].sequence,
            createdAt: Number(s.ledgers[1].timestamp),
          }];
        },
        (s) => {
          s.ledgers[0].transactions[0].status = "MISSING" as never;
        },
        (s) => {
          s.ledgers[0].transactions[0].diagnosticEventsXdr = undefined;
        },
      ];
      for (const mutate of invalid) {
        const candidate = structuredClone(snapshot);
        mutate(candidate);
        await assertRejects(
          () => f.model.restore(candidate),
          ERROR.INVALID_SNAPSHOT,
        );
      }
      const wrongHead = structuredClone(snapshot);
      wrongHead.env = await Env.use(
        { profile: testedProfile },
        (env) => env[rpcOwnerAccess]().world.snapshots.capture(),
      );
      await assertRejects(
        () => f.model.restore(wrongHead),
        ERROR.INVALID_SNAPSHOT,
        "disagrees",
      );
      const missing = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(57));
      const tx = new TransactionBuilder(new Account(missing.publicKey(), "0"), {
        fee: "100",
        networkPassphrase: f.env.networkPassphrase,
      }).addOperation(f.contract.call("get")).setTimeout(0).build();
      tx.sign(missing);
      const phantom = structuredClone(snapshot);
      phantom.pending = [{
        hash: hex(tx.hash()),
        envelope: tx.toXDR(),
        source: missing.publicKey(),
        sequence: "1",
        bid: "100",
      }];
      await assertRejects(
        () => f.model.restore(phantom),
        ERROR.INVALID_SNAPSHOT,
        "source/sequence",
      );
      await f.model.restore(snapshot);
      assertEquals(
        (await f.model.server.getTransactions({ startLedger: 100 }))
          .transactions.length,
        2,
      );
      f.model.testing.ingestion.pause();
      await f.model.close();
      const paused = await f.model.snapshot();
      await f.model.restore(paused);
      assertEquals((await f.model.server.getHealth()).latestLedger, 102);
      f.model.testing.ingestion.resume();
    } finally {
      await f.model.dispose();
    }
  });

  it("propagates real unsupported host capabilities through direct and JSON-RPC boundaries", async () => {
    const f = await fixture();
    const world = f.env[rpcOwnerAccess]().world;
    const original = world.transactions.simulate;
    try {
      const tx = await transaction(f);
      world.transactions.simulate = () => {
        throw new ENV_ERROR.Unsupported("unsupported host test case");
      };
      await assertRejects(
        () => f.model.call("simulateTransaction", { transaction: tx.toXDR() }),
        ERROR.UNSUPPORTED_CAPABILITY,
      );
      await error(
        f.model,
        "simulateTransaction",
        { transaction: tx.toXDR() },
        -32004,
      );
      world.transactions.simulate = () => {
        throw new ENV_ERROR.HostExecutionError({
          meta: { error: "host test failure" },
          blobs: [],
        });
      };
      assert(
        "error" in
          await f.model.call("simulateTransaction", {
            transaction: tx.toXDR(),
          }),
      );
      const response = await f.model.handle(
        new Request("http://model/", {
          method: "POST",
          body: JSON.stringify({ id: 1, method: "getNetwork" }),
        }),
      );
      assertEquals(
        (await response.json()).result.passphrase,
        f.env.networkPassphrase,
      );
    } finally {
      world.transactions.simulate = original;
      await f.model.dispose();
    }
  });
});

describe("RPC capability and malformed envelope boundaries", () => {
  it("rejects TTL keys atomically while returning the fresh pinned configuration", async () => {
    const f = await fixture();
    try {
      const ordinary = xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: Address.fromString(f.contract.contractId()).toScAddress(),
          key: xdr.ScVal.scvLedgerKeyContractInstance(),
          durability: xdr.ContractDataDurability.persistent,
        }),
      );
      const ttl = xdr.LedgerKey.ttl(
        new xdr.LedgerKeyTtl({ keyHash: sha(ordinary.toXDR()) }),
      );
      const setting = xdr.LedgerKey.configSetting(
        new xdr.LedgerKeyConfigSetting({
          configSettingId:
            xdr.ConfigSettingId.configSettingContractMaxSizeBytes,
        }),
      );
      const before = await f.model.snapshot();
      for (
        const [keys, rpcCode, code] of [
          [[ttl], -32602, ERROR.Code.INVALID_PARAMS],
          [[ordinary, ttl, setting], -32602, ERROR.Code.INVALID_PARAMS],
        ] as const
      ) {
        let rejected: unknown;
        try {
          await f.model.server.getLedgerEntries(...keys);
        } catch (cause) {
          rejected = cause;
        }
        assert(rejected !== null && typeof rejected === "object");
        assert("code" in rejected && "data" in rejected);
        assertEquals(rejected.code, rpcCode);
        assertEquals(rejected.data, { code });
        assertEquals(await f.model.snapshot(), before);
      }
      const configuration = await f.env.testing.network.getConfiguration();
      assertEquals(configuration.kind, "captured");
      const expectedSetting = configuration.configSettingEntries.find((entry) =>
        entry.type === "configSettingContractMaxSizeBytes"
      );
      assert(expectedSetting);
      const configured = await f.model.server.getLedgerEntries(setting);
      assertEquals(configured.entries.length, 1);
      assertEquals(configured.entries[0].key.toXDR(), setting.toXDR());
      const configuredData = configured.entries[0].val;
      assert(configuredData.type === "configSetting");
      assertEquals(configuredData.value.toXDR(), expectedSetting.toXDR());
      assertEquals(await f.model.snapshot(), before);
      const live = await f.model.server.getLedgerEntries(ordinary);
      assertEquals(live.entries.length, 1);
      assert(
        live.entries[0].liveUntilLedgerSeq! >= f.env.ledger.info().sequence,
      );
    } finally {
      await f.model.dispose();
    }
  });

  it("rejects unsupported semantics, malformed requests and invalid method parameters explicitly", async () => {
    const f = await fixture();
    try {
      assertEquals(await f.model.dispatch({ method: "getHealth" }), null);
      assertEquals(await f.model.dispatch({ method: "missing" }), null);
      assert((await f.model.dispatch(null))?.error);
      assertEquals((await f.model.server.getLatestLedger()).sequence, 100);
      for (const method of ["getLedgers", "getFeeStats"]) {
        await error(f.model, method, {}, -32004);
      }
      await error(f.model, "missing", {}, -32601);
      await error(f.model, "getNetwork", { extra: true }, -32602);
      await error(f.model, "getHealth", { extra: true }, -32602);
      await error(f.model, "getTransaction", { hash: "bad" }, -32602);
      await error(f.model, "getEvents", { xdrFormat: "json" }, -32004);
      for (const keys of [null, Array(201).fill("AAAA"), ["bad"], ["AAAA"]]) {
        await error(f.model, "getLedgerEntries", { keys }, -32602);
      }
      assertEquals(
        (await f.model.call("getLedgerEntries", {
          keys: [],
        }) as rpc.Api.RawGetLedgerEntriesResponse).entries,
        [],
      );
      const tx = await transaction(f);
      const encoded = tx.toXDR();
      await error(
        f.model,
        "simulateTransaction",
        { transaction: "bad" },
        -32602,
      );
      await error(f.model, "simulateTransaction", {
        transaction: encoded,
        authMode: "bad",
      }, -32602);
      await error(f.model, "simulateTransaction", {
        transaction: encoded,
        useUpgradedAuth: "yes",
      }, -32602);
      await error(f.model, "simulateTransaction", {
        transaction: encoded,
        resourceConfig: { instructionLeeway: 1 },
      }, -32004);
      assert(
        await f.model.call("simulateTransaction", {
          transaction: encoded,
          resourceConfig: {},
          authMode: "record_allow_nonroot",
          useUpgradedAuth: true,
        }),
      );
      const classic = new TransactionBuilder(
        new Account(f.alice.address, "0"),
        { networkPassphrase: f.env.networkPassphrase, fee: "100" },
      ).addOperation(
        Operation.payment({
          destination: f.bob.address,
          amount: "1",
          asset: (await import("stellar-sdk")).Asset.native(),
        }),
      ).setTimeout(0).build();
      await error(
        f.model,
        "sendTransaction",
        { transaction: classic.toXDR() },
        -32004,
      );
      const bounded = new TransactionBuilder(
        new Account(f.alice.address, "0"),
        { networkPassphrase: f.env.networkPassphrase, fee: "100" },
      ).addOperation(f.contract.call("get")).setTimebounds(1, 2).build();
      assert(rpc.Api.isSimulationSuccess(
        await f.model.server.simulateTransaction(bounded),
      ));
      const feeBump = TransactionBuilder.buildFeeBumpTransaction(
        f.bob.keypair,
        "200",
        tx,
        f.env.networkPassphrase,
      );
      // Wrappers are supported. A missing outer proof is a pure admission
      // rejection, not the former unsupported-envelope transport error.
      const beforeWrapper = await f.model.snapshots.capture();
      const rejectedWrapper = await f.model.server.sendTransaction(feeBump);
      assert(rejectedWrapper.status === "ERROR");
      assert(rejectedWrapper.errorResult);
      assertEquals(rejectedWrapper.errorResult.result.type, "txBadAuth");
      assertEquals(await f.model.snapshots.capture(), beforeWrapper);
      const resources = new SorobanDataBuilder().setResourceFee("1000").build();
      const badFee = new TransactionBuilder(new Account(f.alice.address, "0"), {
        networkPassphrase: f.env.networkPassphrase,
        fee: "100",
      }).addOperation(f.contract.call("get")).setSorobanData(resources)
        .setTimeout(0).build();
      // Rebuild with a total fee below the declared resource amount: SDK normally adds it.
      const envelope = badFee.toEnvelope().toXdrObject();
      if (envelope.type === 2) envelope.v1.tx.fee = 1;
      const insufficient = TransactionBuilder.fromXDR(
        xdr.TransactionEnvelope.fromXdrObject(envelope),
        f.env.networkPassphrase,
      );
      insufficient.sign(f.alice.keypair);
      assertEquals(
        (await f.model.server.sendTransaction(insufficient)).status,
        "ERROR",
      );
      await f.model.server.sendTransaction(tx);
      const competing = await transaction(f, "put", 8);
      // Fresh Env now owns the complete pinned settings. The native source-slot
      // rule refuses a second ordinary envelope canonically; it is not a missing-
      // configuration infrastructure error and cannot replace or debit the first.
      const beforeCompeting = await f.model.snapshots.capture();
      const competingResult = await f.model.server.sendTransaction(competing);
      assertEquals(competingResult.status, "TRY_AGAIN_LATER");
      assertEquals(competingResult.hash, hex(competing.hash()));
      assertEquals(await f.model.snapshots.capture(), beforeCompeting);
      assertEquals(
        beforeCompeting.pending.map((item) => item.hash),
        [hex(tx.hash())],
      );
    } finally {
      await f.model.dispose();
    }
  });
});

describe("RPC snapshot representation consistency", () => {
  it("legacy adapter: retains the enforce policy for a legacy child inspection and rejects contradictory Classic policy through every snapshot boundary", async () => {
    const f = await legacyFixture();
    try {
      const settings = f.env.inspect().config;
      const amount = 2n * BigInt(String(settings.base_reserve));
      const startingBalance = `${amount / 10_000_000n}.${
        (amount % 10_000_000n).toString().padStart(7, "0")
      }`;
      const destination = Keypair.fromRawEd25519Seed(
        new Uint8Array(32).fill(248),
      );
      const tx = new TransactionBuilder(
        await f.model.server.getAccount(f.alice.address),
        {
          networkPassphrase: f.env.networkPassphrase,
          fee: String(settings.base_fee),
        },
      ).addOperation(Operation.createAccount({
        destination: destination.publicKey(),
        startingBalance,
      })).setTimeout(0).build();
      tx.sign(f.alice.keypair);
      assertEquals(
        (await f.model.server.sendTransaction(tx)).status,
        "PENDING",
      );
      await f.model.close();
      assertEquals(
        (await f.model.server.getTransaction(hex(tx.hash()))).status,
        "SUCCESS",
      );
      const saved = await f.model.snapshot();
      assertEquals(saved.ledgers[0].transactions[0].envelopeAuth, "enforce");
      const before = await f.model.snapshots.export(saved);
      const wrong = structuredClone(saved);
      wrong.ledgers[0].transactions[0].envelopeAuth = "bypass";
      const world = f.env[rpcOwnerAccess]().world;
      const fork = world.snapshots.fork.bind(world.snapshots);
      let disposed = 0;
      {
        using _fork = stub(world.snapshots, "fork", async (snapshot) => {
          const child = await fork(snapshot);
          const inspect = child.inspect.bind(child);
          const dispose = child.dispose.bind(child);
          child.inspect = () => {
            const config = { ...inspect().config };
            delete config.envelope_auth;
            return { config };
          };
          child.dispose = async () => {
            disposed++;
            await dispose();
          };
          return child;
        });
        await f.model.restore(saved);
        assertEquals(await f.model.snapshots.export(saved), before);
        assertEquals(
          (await f.model.snapshots.import(before)).ledgers,
          saved.ledgers,
        );
        for (
          const operation of [
            () => f.model.restore(wrong),
            () => f.model.snapshots.export(wrong),
            () => f.model.snapshots.import(encodeSnapshotCandidate(wrong)),
          ]
        ) {
          const error = await assertRejects(operation, ERROR.INVALID_SNAPSHOT);
          assertEquals(
            error.message,
            "Classic native replay disagrees with its retained receipt",
          );
        }
        assertEquals(disposed, 6);
      }
      assertEquals(
        await f.model.snapshots.export(await f.model.snapshot()),
        before,
      );
    } finally {
      await f.model.dispose();
    }
  });

  it("legacy adapter: preserves typed snapshot failures, native causes and all state when proof authority rejects or throws", async () => {
    const f = await legacyFixture();
    try {
      const sent = await f.model.server.sendTransaction(await transaction(f));
      await f.model.close();
      const saved = await f.model.snapshot();
      const originalBytes = await f.model.snapshots.export(saved);
      const world = f.env[rpcOwnerAccess]().world;
      const fork = world.snapshots.fork.bind(world.snapshots);
      const originalFailure = new TypeError(
        "native proof authority unavailable",
      );
      for (const outcome of ["reject", "throw"] as const) {
        let disposed = 0;
        {
          using _fork = stub(world.snapshots, "fork", async (snapshot) => {
            const child = await fork(snapshot);
            const dispose = child.dispose.bind(child);
            child.verifyAuthorizationProof = () => {
              if (outcome === "throw") throw originalFailure;
              return Promise.resolve(false);
            };
            child.dispose = async () => {
              disposed++;
              await dispose();
            };
            return child;
          });
          for (
            const operation of [
              () => f.model.restore(saved),
              () => f.model.snapshots.export(saved),
              () => f.model.snapshots.import(encodeSnapshotCandidate(saved)),
            ]
          ) {
            const error = await assertRejects(
              operation,
              ERROR.INVALID_SNAPSHOT,
            );
            assertEquals(error.code, ERROR.Code.INVALID_SNAPSHOT);
            assertEquals(error.rpcCode, -32602);
            assertEquals(
              error.message,
              "Invalid retained transaction authorization",
            );
            assert(error.meta.cause === error.cause);
            if (outcome === "reject") {
              assert(error.cause instanceof ERROR.INVALID_SNAPSHOT);
              assertEquals(
                error.cause.message,
                "Original envelope proof does not match its account context",
              );
            } else {
              assert(error.cause === originalFailure);
            }
            assertEquals(await f.model.snapshot(), saved);
          }
          assertEquals(disposed, 3);
        }
        await f.model.restore(saved);
        assertEquals(await f.model.snapshots.export(saved), originalBytes);
        assertEquals(
          (await f.model.server.getTransaction(sent.hash)).status,
          "SUCCESS",
        );
      }
    } finally {
      await f.model.dispose();
    }
  });

  it("legacy adapter: rejects an inconsistent post-validation metadata decode before asking native proof authority and preserves all snapshot state", async () => {
    const f = await legacyFixture();
    try {
      await f.model.server.sendTransaction(await transaction(f));
      await f.model.close();
      const saved = await f.model.snapshot();
      const before = await f.model.snapshots.export(saved);
      const encoded = saved.ledgers[0].transactions[0].resultMetaXdr;
      const original = xdr.TransactionMeta.fromXDR(encoded, "base64");
      assert(original.type === "v4" && original.value.sorobanMeta !== null);
      const state = original.value.txChangesBefore[0];
      assert(state.type === "ledgerEntryState");
      const world = f.env[rpcOwnerAccess]().world;
      const fork = world.snapshots.fork.bind(world.snapshots);
      for (const mode of ["missing", "updated"] as const) {
        const object = original.value.toXdrObject();
        object.txChangesBefore = mode === "missing" ? [] : [
          xdr.LedgerEntryChange.ledgerEntryUpdated(state.value).toXdrObject(),
        ];
        const inconsistent = xdr.TransactionMeta.v4(
          xdr.TransactionMetaV4.fromXdrObject(object),
        );
        for (
          const operation of [
            () => f.model.restore(saved),
            () => f.model.snapshots.export(saved),
            () => f.model.snapshots.import(before),
          ]
        ) {
          let armed = false, decodedFaults = 0, disposed = 0, proofRequests = 0;
          {
            const decode = xdr.TransactionMeta.fromXDR.bind(
              xdr.TransactionMeta,
            );
            using _decode = stub(
              xdr.TransactionMeta,
              "fromXDR",
              (input, format) => {
                // The stored bytes and structural validation stay real. Only the
                // later decoder reply is inconsistent: this is a boundary fault,
                // never evidence of canonical network acceptance.
                if (armed && input === encoded) {
                  decodedFaults++;
                  return inconsistent;
                }
                return decode(input, format);
              },
            );
            using _fork = stub(world.snapshots, "fork", async (snapshot) => {
              const child = await fork(snapshot);
              const dispose = child.dispose.bind(child);
              const proof = child.verifyAuthorizationProof.bind(child);
              child.dispose = async () => {
                disposed++;
                await dispose();
              };
              child.verifyAuthorizationProof = (envelope, prestate) => {
                proofRequests++;
                return proof(envelope, prestate);
              };
              armed = true;
              return child;
            });
            const error = await assertRejects(
              operation,
              ERROR.INVALID_SNAPSHOT,
            );
            assertEquals(
              error.message,
              "Missing retained authorization prestate",
            );
            assertEquals(decodedFaults, 1);
            assertEquals(proofRequests, 0);
            assertEquals(disposed, 1);
          }
          assertEquals(saved.ledgers[0].transactions[0].resultMetaXdr, encoded);
          assertEquals(
            await f.model.snapshots.export(await f.model.snapshot()),
            before,
          );
        }
      }
    } finally {
      await f.model.dispose();
    }
  });

  it("rejects stale successful events attached to an unapplied receipt without changing retained state", async () => {
    const f = await fixture();
    try {
      await f.model.server.sendTransaction(await transaction(f));
      await f.model.close();
      const saved = await f.model.snapshot();
      const before = await f.model.snapshots.export(saved);
      const forged = structuredClone(saved);
      const ledger = forged.ledgers[0];
      assert(ledger.events.length > 0);
      const original = ledger.transactions[0];
      const tx = new Transaction(original.envelopeXdr, f.env.networkPassphrase);
      // Corrupt retained model data only. No rejected envelope is submitted or
      // accepted as a canonical network inclusion by this negative test.
      const rejection: TransactionApplyReceipt = {
        phase: "rejected",
        success: false,
        transactionResult: new xdr.TransactionResult({
          feeCharged: 0n,
          result: xdr.TransactionResultResult.txBadAuth(),
          ext: xdr.TransactionResultExt.v0(),
        }),
        diagnostics: [],
        packet: { meta: {}, blobs: [] },
      };
      const projected = transactionReceipt(
        pendingTransaction(tx),
        ledger.sequence,
        BigInt(ledger.timestamp),
        original.applicationOrder,
        rejection,
      );
      assertEquals(projected.events, []);
      assertEquals(projected.transaction.envelopeXdr, original.envelopeXdr);
      ledger.transactions[0] = projected.transaction;
      for (
        const operation of [
          () => f.model.restore(forged),
          () => f.model.snapshots.export(forged),
          () => f.model.snapshots.import(encodeSnapshotCandidate(forged)),
        ]
      ) {
        const error = await assertRejects(operation, ERROR.INVALID_SNAPSHOT);
        assert(error.cause instanceof ERROR.INVALID_PARAMS);
        assertEquals(error.cause.message, "Inconsistent event receipt");
        assertEquals(
          await f.model.snapshots.export(await f.model.snapshot()),
          before,
        );
      }
    } finally {
      await f.model.dispose();
    }
  });

  it("rejects contradictory retained sequences, statuses and event projections atomically through every public snapshot boundary", async () => {
    const f = await fixture();
    try {
      await f.model.server.sendTransaction(await transaction(f, "put", 7));
      await f.model.close();
      await f.model.server.sendTransaction(
        await transaction(f, "write_fail", 8),
      );
      await f.model.close();
      const baseline = await f.model.snapshot();
      const bytes = await f.model.snapshots.export(baseline);
      const wrongSequences = await Promise.all(
        [0n, 1n, 3n].map((sequence) =>
          worldWithSequence(f, baseline, f.initialSequence + sequence)
        ),
      );
      const recordedFailure = new Transaction(
        baseline.ledgers[1].transactions[0].envelopeXdr,
        f.env.networkPassphrase,
      );
      const declared = recordedFailure.toEnvelope().value.tx.ext;
      assert(declared.type === "sorobanData");
      const skippedSequence = new TransactionBuilder(
        new Account(f.alice.address, String(f.initialSequence + 3n)),
        {
          networkPassphrase: f.env.networkPassphrase,
          fee: recordedFailure.fee,
        },
      ).addOperation(f.contract.call("write_fail", u(8)))
        .setSorobanData(declared.value).setTimeout(0).build();
      skippedSequence.sign(f.alice.keypair);
      const modifyMeta = (
        s: RpcSnapshot,
        mutate: (
          meta: ReturnType<xdr.TransactionMetaV4["toXdrObject"]>,
        ) => void,
      ) => {
        const row = s.ledgers[0].transactions[0];
        const meta = xdr.TransactionMeta.fromXDR(row.resultMetaXdr, "base64");
        assert(meta.type === "v4");
        const object = meta.value.toXdrObject();
        mutate(object);
        row.resultMetaXdr = b64(
          xdr.TransactionMeta.v4(xdr.TransactionMetaV4.fromXdrObject(object))
            .toXDR(),
        );
      };
      const mutations: ((snapshot: RpcSnapshot) => void)[] = [
        (s) => {
          const row = s.ledgers[0].transactions[0];
          const tx = new Transaction(row.envelopeXdr, f.env.networkPassphrase);
          tx.signatures[0] = new xdr.DecoratedSignature({
            hint: new Uint8Array(4).fill(255),
            signature: tx.signatures[0].signature,
          });
          row.envelopeXdr = tx.toXDR();
        },
        (s) => {
          const row = structuredClone(s.ledgers[0].transactions[0]);
          row.applicationOrder = 2;
          s.ledgers[0].transactions.push(row);
        },
        (s) => {
          s.env = wrongSequences[0];
        },
        (s) => {
          s.env = wrongSequences[1];
        },
        (s) => {
          s.env = wrongSequences[2];
        },
        (s) => {
          s.ledgers[1].transactions[0].status =
            rpc.Api.GetTransactionStatus.SUCCESS;
        },
        (s) => {
          s.ledgers[0].transactions[0].status =
            rpc.Api.GetTransactionStatus.FAILED;
        },
        (s) => {
          s.ledgers[0].events[0].value = b64(u(999).toXDR());
        },
        (s) => {
          s.ledgers[0].events[0].topic = [b64(u(999).toXDR())];
        },
        (s) => {
          s.ledgers[0].events = [];
        },
        (s) => {
          const row = s.ledgers[1].transactions[0];
          row.envelopeXdr = skippedSequence.toXDR();
          row.txHash = hex(skippedSequence.hash());
          const meta = xdr.TransactionMeta.fromXDR(row.resultMetaXdr, "base64");
          assert(meta.type === "v4");
          const object = meta.value.toXdrObject();
          // Keep each receipt's own envelope/fee/sequence copies consistent so
          // rejection specifically tests the gap between retained receipts.
          const advance = (
            change: ReturnType<xdr.LedgerEntryChange["toXdrObject"]>,
          ) => {
            const native = xdr.LedgerEntryChange.fromXdrObject(change);
            assert(
              native.type === "ledgerEntryState" ||
                native.type === "ledgerEntryUpdated",
            );
            const entry = native.value.toXdrObject();
            assert(entry.data.type === 0);
            entry.data.account.seqNum += 2n;
            const value = xdr.LedgerEntry.fromXdrObject(entry);
            return (native.type === "ledgerEntryState"
              ? xdr.LedgerEntryChange.ledgerEntryState(value)
              : xdr.LedgerEntryChange.ledgerEntryUpdated(value)).toXdrObject();
          };
          object.txChangesBefore = object.txChangesBefore.map(advance);
          object.txChangesAfter = object.txChangesAfter.map(advance);
          row.resultMetaXdr = b64(
            xdr.TransactionMeta.v4(xdr.TransactionMetaV4.fromXdrObject(object))
              .toXDR(),
          );
        },
        (s) =>
          modifyMeta(s, (meta) => {
            meta.sorobanMeta!.returnValue = u(999).toXdrObject();
          }),
        (s) =>
          modifyMeta(s, (meta) => {
            meta.operations[0].events = [];
          }),
        (s) =>
          modifyMeta(s, (meta) => {
            meta.operations = [];
          }),
        (s) =>
          modifyMeta(s, (meta) => {
            meta.sorobanMeta = null;
          }),
        (s) => {
          s.ledgers[0].transactions[0].resultMetaXdr = b64(
            xdr.TransactionMeta.operations([]).toXDR(),
          );
        },
        (s) => {
          s.ledgers[0].transactions[0].diagnosticEventsXdr = ["bad"];
        },
        (s) => {
          s.ledgers[0].transactions[0].events!.contractEventsXdr = [];
        },
        (s) => {
          s.ledgers[0].transactions[0].events!.contractEventsXdr = [["bad"]];
        },
        (s) =>
          modifyMeta(s, (meta) => {
            meta.events = [{ stage: 1, event: meta.operations[0].events[0] }];
          }),
      ];
      for (const mutate of mutations) {
        const candidate = structuredClone(baseline);
        mutate(candidate);
        for (
          const operation of [
            () => f.model.restore(candidate),
            () => f.model.snapshots.export(candidate),
            () => f.model.snapshots.import(encodeSnapshotCandidate(candidate)),
          ]
        ) {
          await assertRejects(operation, ERROR.INVALID_SNAPSHOT);
          assertEquals(
            await f.model.snapshots.export(await f.model.snapshot()),
            bytes,
          );
        }
      }
      assertEquals(
        (await f.model.server.getAccount(f.alice.address)).sequenceNumber(),
        String(f.initialSequence + 2n),
      );
      assertEquals(
        (await f.env.contracts.invoke({
          contract: f.contract.contractId(),
          method: "get",
        })).value,
        7,
      );
    } finally {
      await f.model.dispose();
    }
  });

  it("round-trips retained tails, fully pruned source histories and paused backlogs without inventing missing receipts", async () => {
    for (const retentionLedgers of [1, 2, 16]) {
      const f = await fixture({ retentionLedgers, maxBacklogLedgers: 4 });
      try {
        await f.model.server.sendTransaction(await transaction(f, "put", 7));
        await f.model.close();
        await f.model.server.sendTransaction(await transaction(f, "put", 8));
        await f.model.close();
        for (let phase = 0; phase < 3; phase++) {
          if (phase === 1) {
            for (let i = 0; i < retentionLedgers; i++) await f.model.close();
            assertEquals(
              (await f.model.snapshot()).ledgers.flatMap((ledger) =>
                ledger.transactions
              ).length,
              0,
            );
          }
          if (phase === 2) {
            const next = await transaction(f, "put", 9);
            f.model.testing.ingestion.pause();
            await f.model.server.sendTransaction(next);
            await f.model.close();
            await f.model.close();
          }
          const captured = await f.model.snapshot();
          const encoded = await f.model.snapshots.export(captured);
          const imported = await f.model.snapshots.import(encoded);
          await f.model.restore(imported);
          const fork = await f.model.fork();
          try {
            assertEquals(
              await fork.snapshots.export(await fork.snapshot()),
              encoded,
            );
            fork.testing.ingestion.resume();
            assertEquals(
              (await fork.server.getAccount(f.alice.address)).sequenceNumber(),
              String(f.initialSequence + (phase === 2 ? 3n : 2n)),
            );
          } finally {
            await fork.dispose();
          }
        }
      } finally {
        await f.model.dispose();
      }
    }
  });
});

describe("RPC bound mutation atomicity", () => {
  it("preserves retained RPC history when direct account or transaction mutations would bypass its source sequence", async () => {
    const f = await fixture();
    try {
      const first = await transaction(f, "put", 7);
      await f.model.server.sendTransaction(first);
      await f.model.close();
      const next = await transaction(f, "put", 8);
      const before = await f.env.snapshots.capture();
      for (
        const operation of [
          () =>
            f.env.accounts.create({
              name: "a",
              balanceStroops: 100_0000000n,
              sequence: 0n,
              onExists: "replace",
            }),
          () =>
            f.env.accounts.register({
              address: f.alice.address,
              balanceStroops: 100_0000000n,
              sequence: 7n,
              onExists: "replace",
            }),
          () => f.env.transactions.apply(next.toEnvelope()),
          () =>
            f.env.testing.ledger.set({
              sequence: f.env.ledger.info().sequence + 1,
            }),
        ]
      ) {
        await assertRejects(operation, ENV_ERROR.Unsupported);
        assertEquals((await f.env.snapshots.capture()).bytes, before.bytes);
      }
      await f.env.transactions.simulate(next.toEnvelope());
      assertEquals(
        (await f.env.transactions.validate(next.toEnvelope())).accepted,
        true,
      );
      assertEquals((await f.env.snapshots.capture()).bytes, before.bytes);

      await f.env.accounts.register({
        address: f.alice.address,
        balanceStroops: 100_0000000n,
        sequence: f.initialSequence + 1n,
        onExists: "replace",
      });
      const added = await f.env.accounts.create({
        name: "new-source",
        balanceStroops: 100_0000000n,
        sequence: 700n,
      });
      assertEquals(
        (await f.model.server.getAccount(added.address)).sequenceNumber(),
        "700",
      );
      await f.env.snapshots.capture();
      assertEquals(
        (await f.model.server.getTransaction(hex(first.hash()))).status,
        "SUCCESS",
      );
      await f.model.server.sendTransaction(next);
      await f.model.close();
      assertEquals(
        (await f.model.server.getTransaction(hex(next.hash()))).status,
        "SUCCESS",
      );
      assertEquals(
        (await f.model.server.getAccount(f.alice.address)).sequenceNumber(),
        String(f.initialSequence + 2n),
      );
      const snapshot = await f.env.snapshots.capture();
      const fork = await f.env.snapshots.fork(snapshot);
      try {
        assertEquals((await fork.snapshots.capture()).bytes, snapshot.bytes);
      } finally {
        await fork.dispose();
      }
    } finally {
      await f.env.dispose();
    }
  });
});
