/** Original creation policies remain independent of resource, timeout and RPC controls. */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { ColibriError } from "@colibri/core";
import { stub } from "@std/testing/mock";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Address,
  Contract,
  Keypair,
  nativeToScVal,
  Operation,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { Env } from "@/env/env.ts";
import * as ERROR from "@/env/error.ts";
import * as RPC_ERROR from "@/env/rpc/error.ts";
import { b64 } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import type { InvocationScope } from "@/env/types.ts";
import type { AccountFixture } from "@/env/accounts/types.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
assert(root, "Explicit qualified private profiles are required");
const guest = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
const u = (value: number) => nativeToScVal(value, { type: "u32" });
async function account(env: Env, owner: AccountFixture) {
  const value = await env.accounts.get(owner.address);
  assert(value?.data.type === "account");
  return value.data.value;
}
async function deploy(env: Env) {
  return await env.contracts.deploy({
    code: await env.contracts.install(guest),
  });
}
async function timed(env: Env, owner: AccountFixture, maximum: number) {
  const source = await account(env, owner);
  const tx = new TransactionBuilder(
    new Account(owner.address, source.seqNum.toString()),
    {
      networkPassphrase: env.networkPassphrase,
      fee: "1100",
      timebounds: { minTime: 0, maxTime: maximum },
    },
  ).addOperation(Operation.restoreFootprint({}))
    .setSorobanData(new SorobanDataBuilder().setResourceFee(1000n).build())
    .build();
  tx.sign(owner.keypair);
  return tx;
}

for (const [protocol, version] of [[28, "28-0-2"], [29, "29-0-1"]] as const) {
  const stem = `${root}/artifacts-p${protocol}/host-${version}`;
  const manifest = JSON.parse(
    await Deno.readTextFile(stem + ".json"),
  ) as EngineManifest;
  assertEquals(manifest.protocol, protocol);
  const compressed = await Deno.readFile(stem + ".wasm.gz");
  const profile = createEngineProfile(
    manifest,
    () => Promise.resolve(b64(compressed)),
  );
  for (const envelope of ["enforce", "bypass"] as const) {
    for (const contract of ["enforce", "bypass"] as const) {
      const auth = { envelope, contract };
      describe(`Independent scopes P${protocol} ${envelope} envelope/${contract} contract`, () => {
        it("restores budget limits and expires handles while retaining successful writes after caller failure", async () => {
          const env = await Env.create({ profile, auth });
          try {
            const app = await deploy(env);
            const before = env.inspect().config;
            const cause = new RangeError(
              "controlled failure after a completed scoped write",
            );
            let stale: InvocationScope | undefined;
            const failure = await assertRejects(() =>
              env.testing.budget.withLimits(
                { cpuInstructions: 100_000_000 },
                async (scope) => {
                  stale = scope;
                  await scope.contracts.invoke({
                    contract: app.address,
                    method: "put",
                    args: [u(33)],
                  });
                  throw cause;
                },
              )
            );
            assertStrictEquals(failure, cause);
            assertEquals(env.inspect().config.cpu_limit, before.cpu_limit);
            assertEquals(
              env.inspect().config.memory_limit,
              before.memory_limit,
            );
            assertEquals(env.auth, auth);
            const externalKey = Keypair.fromRawEd25519Seed(
              new Uint8Array(32).fill(77),
            );
            const external = await env.accounts.register({
              address: externalKey.publicKey(),
              balanceStroops: 100_000_000n,
            });
            const signingState = await env.snapshots.capture();
            const signingFailure = assertThrows(() =>
              external.account.signer()
            );
            assert(signingFailure instanceof ColibriError);
            assertEquals(signingFailure.code, "ACC_NAT_004");
            assertEquals(await env.snapshots.capture(), signingState);
            assertEquals(env.auth, auth);
            const externalEntry = await env.accounts.get(external.address);
            assert(externalEntry?.data.type === "account");
            const noProof = new TransactionBuilder(
              new Account(
                external.address,
                externalEntry.data.value.seqNum.toString(),
              ),
              { networkPassphrase: env.networkPassphrase, fee: "1100" },
            ).addOperation(Operation.restoreFootprint({}))
              .setSorobanData(
                new SorobanDataBuilder().setResourceFee(1000n).build(),
              )
              .setTimeout(0).build();
            const unsignedDecision = await env.transactions.validate(
              noProof.toEnvelope(),
            );
            assertEquals(unsignedDecision.accepted, envelope === "bypass");
            if (envelope === "enforce") {
              assert(!unsignedDecision.accepted);
              assertEquals(
                unsignedDecision.transactionResult.result.type,
                "txBadAuth",
              );
            }
            assertEquals(await env.snapshots.capture(), signingState);
            noProof.sign(externalKey);
            assertEquals(
              (await env.transactions.validate(noProof.toEnvelope())).accepted,
              true,
            );
            assertEquals(await env.snapshots.capture(), signingState);
            assertEquals(env.auth, auth);
            const owner = await env.accounts.create({
              balanceStroops: 100_000_000n,
            });
            await env.contracts.invoke({
              contract: app.address,
              method: "init_admin",
              args: [Address.fromString(owner.address).toScVal()],
            });
            const call = {
              contract: app.address,
              method: "admin_put",
              args: [Address.fromString(owner.address).toScVal(), u(34)],
            };
            const beforeMock = await env.snapshots.capture();
            const mockCause = new TypeError(
              "controlled failure after exact auth mock",
            );
            let staleMock: InvocationScope | undefined;
            const mockedFailure = await assertRejects(() =>
              env.testing.auth.withRecordedMock({
                match: "exact",
                expected: [{ address: owner.address, invocation: call }],
              }, async (scope) => {
                staleMock = scope;
                assertEquals((await scope.contracts.invoke(call)).value, 34);
                throw mockCause;
              })
            );
            assertStrictEquals(mockedFailure, mockCause);
            assertEquals(await env.snapshots.capture(), beforeMock);
            assert(staleMock);
            await assertRejects(
              () => staleMock!.contracts.invoke(call),
              ERROR.AuthMockError,
            );
            assertEquals(await env.snapshots.capture(), beforeMock);
            assertEquals(env.auth, auth);
            assert(stale);
            await assertRejects(
              () =>
                stale!.contracts.invoke({
                  contract: app.address,
                  method: "get",
                }),
              ERROR.Busy,
            );
            await assertRejects(() =>
              env.testing.budget.withLimits(
                { cpuInstructions: 1 },
                (scope) =>
                  scope.contracts.invoke({
                    contract: app.address,
                    method: "get",
                  }),
              )
            );
            assertEquals(env.inspect().config.cpu_limit, before.cpu_limit);
            assertEquals(
              env.inspect().config.memory_limit,
              before.memory_limit,
            );
            assertEquals(
              (await env.contracts.invoke({
                contract: app.address,
                method: "get",
              })).value,
              33,
            );
            assertEquals(env.auth, auth);
          } finally {
            await env.dispose();
          }
        });

        it("enforces declared instructions and footprint with exact failure settlement under every auth combination", async () => {
          const env = await Env.create({ profile, auth });
          try {
            const owner = await env.accounts.create({
              balanceStroops: 1_000_000_000n,
            });
            const app = await deploy(env);
            await env.contracts.invoke({
              contract: app.address,
              method: "put",
              args: [u(7)],
            });
            for (const limit of ["instructions", "footprint"] as const) {
              const before = await account(env, owner);
              const unsigned = new TransactionBuilder(
                new Account(owner.address, before.seqNum.toString()),
                { networkPassphrase: env.networkPassphrase, fee: "100" },
              ).addOperation(new Contract(app.address).call("put", u(41)))
                .setTimeout(0).build();
              const simulation = await env.transactions.simulate(
                unsigned.toEnvelope(),
              );
              const data = new SorobanDataBuilder(simulation.transactionData)
                .setResourceFee(
                  (simulation.resourceFee + 1_000_000n).toString(),
                ).build();
              const tx = TransactionBuilder.cloneFrom(unsigned).setSorobanData(
                data,
              ).build();
              const wire = tx.toEnvelope().toXdrObject();
              assert(wire.type === 2 && wire.v1.tx.ext.v === 1);
              if (limit === "instructions") {
                wire.v1.tx.ext.sorobanData.resources.instructions = 1;
              } else {wire.v1.tx.ext.sorobanData.resources.footprint.readWrite =
                  [];}
              const candidate = new Transaction(
                xdr.TransactionEnvelope.fromXdrObject(wire),
                env.networkPassphrase,
              );
              candidate.sign(owner.keypair);
              const original = candidate.toXDR();
              const result = await env.transactions.apply(
                candidate.toEnvelope(),
              );
              assert(result.phase === "applied" && !result.success);
              assertEquals(result.changes, []);
              assertEquals(result.effects, []);
              assertEquals(result.events, []);
              assertEquals(
                (await account(env, owner)).seqNum,
                before.seqNum + 1n,
              );
              assertEquals(
                (await account(env, owner)).balance,
                before.balance - result.fees.charged,
              );
              assertEquals(
                (await env.contracts.invoke({
                  contract: app.address,
                  method: "get",
                })).value,
                7,
              );
              assertEquals(candidate.toXDR(), original);
              assertEquals(env.auth, auth);
            }
          } finally {
            await env.dispose();
          }
        });

        it("keeps timeout decisions, finite RPC faults and rejected policy-input overrides within their own scopes", async () => {
          const now = 2_000_000_000;
          using _clock = stub(Date, "now", () => now * 1000);
          for (const enforceTimeout of [false, true]) {
            const env = await Env.create({
              profile,
              auth,
              enforceTimeout,
              rpc: { autoClose: false },
            });
            try {
              const owner = await env.accounts.create({
                balanceStroops: 100_000_000n,
              });
              const expired = await timed(env, owner, now - 1);
              const original = expired.toXDR();
              const before = await env.snapshots.capture();
              const decision = await env.transactions.validate(
                expired.toEnvelope(),
              );
              assertEquals(decision.accepted, !enforceTimeout);
              if (enforceTimeout) {
                assert(!decision.accepted);
                assertEquals(
                  decision.transactionResult.result.type,
                  "txTooLate",
                );
              }
              assertEquals(await env.snapshots.capture(), before);
              const model = env.rpc;
              model.testing.faults.next("getNetwork", "transport");
              const withFault = await model.snapshots.capture();
              await assertRejects(
                () => model.server.getNetwork(),
                RPC_ERROR.TRANSPORT_FAILURE,
              );
              assertEquals(
                (await model.server.getNetwork()).passphrase,
                env.networkPassphrase,
              );
              await model.snapshots.restore(withFault);
              await assertRejects(
                () => model.server.getNetwork(),
                RPC_ERROR.TRANSPORT_FAILURE,
              );
              assertEquals(
                (await model.server.getNetwork()).passphrase,
                env.networkPassphrase,
              );
              const beforeInput = await model.snapshots.capture();
              const response = await model.dispatch({
                jsonrpc: "2.0",
                id: 7,
                method: "sendTransaction",
                params: {
                  transaction: original,
                  auth: { envelope: "bypass", contract: "bypass" },
                  enforceTimeout: false,
                },
              });
              assert(response && "error" in response);
              assert(response.error);
              assertEquals(response.error.code, -32602);
              assertEquals(await model.snapshots.capture(), beforeInput);
              assertEquals(env.auth, auth);
              assertEquals(
                env.inspect().config.enforce_timeout,
                enforceTimeout,
              );
              assertEquals(expired.toXDR(), original);
            } finally {
              await env.dispose();
            }
          }
        });
      });
    }
  }
}
