/** Supported-state TTL ownership checks, not a new Core comparison or native coverage waiver. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Address,
  Contract,
  nativeToScVal,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { host28Engine } from "@colibri/test-ledger-engines";
import { currentEngine, type EngineProfile, Env } from "@/env/index.ts";
import type { StorageEntryView } from "@/env/storage/types.ts";
import * as ERROR from "@/env/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const guest = await Deno.readFile(
  new URL(import.meta.resolve(
    "colibri-internal/env-engine/fixtures/lifecycle/contract.wasm",
  )),
);
const u32 = (n: number) => nativeToScVal(n, { type: "u32" });
const dataKey = (contract: string, temporary: boolean) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contract).toScAddress(),
      key: xdr.ScVal.scvSymbol("value"),
      durability: temporary
        ? xdr.ContractDataDurability.temporary
        : xdr.ContractDataDurability.persistent,
    }),
  );
const lifetime = (view: StorageEntryView) => {
  assert(view.state !== "missing" && view.liveUntilLedger !== undefined);
  return view.liveUntilLedger;
};

async function fixture(profile: EngineProfile, temporary: boolean) {
  const env = await Env.create({ profile, seed: "ttl-writeback-ownership" });
  try {
    const settings = await env.testing.network.getConfiguration();
    assertEquals(settings.kind, "captured");
    assertEquals(settings.configSettingEntries.length, 19);
    assertEquals(settings.executionBudgetOverride, null);
    assertEquals(env.inspect().config.envelope_auth, "enforce");
    assertEquals(env.inspect().config.contract_auth, "enforce");
    const payer = await env.accounts.create({
      name: "payer",
      balanceStroops: 1_000_000_000_000n,
    });
    const code = await env.contracts.install(guest);
    const deployed = await env.contracts.deploy({
      code,
      source: payer.address,
    });
    const contract = deployed.address;
    await env.contracts.invoke({
      contract,
      method: "put",
      args: [u32(7), xdr.ScVal.scvBool(temporary)],
    });
    // Keep executable state live while advancing past only the data lifetime.
    const maximum = settings.parameters.maxEntryTtl - 1;
    await env.contracts.invoke({
      contract,
      method: "instance_ttl",
      args: [u32(maximum), u32(maximum)],
    });
    const key = dataKey(contract, temporary);
    const extendTo = settings.parameters.minPersistentEntryTtl + 32;
    assert(extendTo < maximum);
    const call = {
      contract,
      method: "extend",
      args: [xdr.ScVal.scvBool(temporary), u32(extendTo), u32(extendTo)],
    };
    return { env, payer, contract, key, call, extendTo, settings };
  } catch (error) {
    await env.dispose();
    throw error;
  }
}

for (const profile of [host28Engine, currentEngine]) {
  describe(`TTL writeback entry ownership P${profile.protocol}`, () => {
    for (const temporary of [false, true]) {
      for (
        const state of ["live", "expired-resident", "swept", "missing"] as const
      ) {
        it(`${temporary ? "temporary" : "persistent"} ${state}: exact footprint lane, rollback and payer settlement`, async () => {
          const f = await fixture(profile, temporary);
          const { env, payer, key, call } = f;
          try {
            const source = await env.accounts.get(payer.address);
            assert(source?.data.type === "account");
            const sourceAccount = source.data.value;
            const operation = new Contract(f.contract).call(
              "extend",
              ...call.args,
            );
            const builder = (fee = "100") =>
              new TransactionBuilder(
                new Account(payer.address, sourceAccount.seqNum.toString()),
                { fee, networkPassphrase: env.networkPassphrase },
              ).addOperation(operation).setTimeout(0);
            const draft = builder().build();
            draft.sign(payer.keypair);
            const liveBefore = await env.snapshots.capture();
            // Retain a genuine live quote for failure cases; do not fabricate resources.
            const liveQuote = await env.transactions.simulate(
              draft.toEnvelope(),
            );
            assertEquals(
              (await env.snapshots.capture()).bytes,
              liveBefore.bytes,
            );
            const original = (await env.storage.inspect([key]))[0];
            assertEquals(original.state, "live");
            if (state === "missing") {
              await env.contracts.invoke({
                contract: f.contract,
                method: "remove",
                args: [xdr.ScVal.scvBool(temporary)],
              });
            } else if (state !== "live") {
              await env.testing.ledger.set({
                sequence: lifetime(original) + 1,
              });
              if (state === "swept") {
                await env.testing.storage.sweepExpired({
                  keys: [key],
                  maxEntries: 1,
                });
              }
            }
            const restored = !temporary &&
              (state === "expired-resident" || state === "swept");
            const succeeds = state === "live" || restored;
            const viewBefore = (await env.storage.inspect([key]))[0];
            const before = await env.snapshots.capture();
            const sequence = env.ledger.info().sequence;
            let quote = liveQuote;
            if (succeeds) {
              quote = await env.transactions.simulate(draft.toEnvelope());
              const lane = restored ? "readWrite" : "readOnly";
              assert(
                quote.transactionData.resources.footprint[lane].some((k) =>
                  k.toXDR("base64") === key.toXDR("base64")
                ),
              );
              const opposite = restored ? "readOnly" : "readWrite";
              assert(
                !quote.transactionData.resources.footprint[opposite].some((k) =>
                  k.toXDR("base64") === key.toXDR("base64")
                ),
              );
              assertEquals(quote.restorePreamble, undefined);
            } else {
              await assertRejects(
                () => env.transactions.simulate(draft.toEnvelope()),
                ERROR.HostExecutionError,
              );
            }
            assertEquals((await env.snapshots.capture()).bytes, before.bytes);
            // Direct helper effects have no envelope fee or sequence effects.
            if (succeeds) {
              const direct = await env.contracts.invoke(call);
              assertEquals(direct.settlement, { kind: "none" });
              assert(
                direct.effects.some((e) =>
                  e.kind === (restored ? "restored" : "extended")
                ),
              );
              const after = (await env.storage.inspect([key]))[0];
              assertEquals(after.state, "live");
              assertEquals(lifetime(after), sequence + f.extendTo);
              assertEquals(
                (await env.accounts.get(payer.address))?.toXDR(),
                source.toXDR(),
              );
            } else {
              await assertRejects(
                () => env.contracts.invoke(call),
                ERROR.HostExecutionError,
              );
              assertEquals((await env.snapshots.capture()).bytes, before.bytes);
            }
            await env.snapshots.restore(before);
            const transaction = builder((quote.resourceFee + 100n).toString())
              .setSorobanData(quote.transactionData)
              .build();
            transaction.sign(payer.keypair);
            const result = await env.transactions.apply(
              transaction.toEnvelope(),
            );
            assert(result.phase === "applied", "Expected included execution");
            assertEquals(result.success, succeeds);
            assert(result.fees.charged >= 100n);
            assertEquals(sourceAccount.ext.type, "v0");
            const expectedPayer = xdr.LedgerEntry.fromXdrObject({
              ...source.toXdrObject(),
              lastModifiedLedgerSeq: sequence,
              data: {
                type: 0,
                account: {
                  ...sourceAccount.toXdrObject(),
                  seqNum: sourceAccount.seqNum + 1n,
                  balance: sourceAccount.balance - result.fees.charged,
                  ext: {
                    v: 1,
                    v1: {
                      liabilities: { buying: 0n, selling: 0n },
                      ext: {
                        v: 2,
                        v2: {
                          numSponsored: 0,
                          numSponsoring: 0,
                          signerSponsoringIDs: [],
                          ext: {
                            v: 3,
                            v3: {
                              ext: { v: 0 },
                              seqLedger: sequence,
                              seqTime: env.ledger.info().timestamp,
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            });
            assertEquals(
              (await env.accounts.get(payer.address))?.toXDR(),
              expectedPayer.toXDR(),
            );
            if (succeeds) {
              const after = (await env.storage.inspect([key]))[0];
              assertEquals(after.state, "live");
              assertEquals(lifetime(after), sequence + f.extendTo);
            } else {
              assertEquals((await env.storage.inspect([key]))[0], viewBefore);
              assertEquals(result.effects, []);
              assertEquals(result.changes, []);
              assert(result.transactionResult.toXDR().length > 0);
            }
            assertEquals(
              await env.testing.network.getConfiguration(),
              f.settings,
            );
            assertEquals(env.inspect().config.envelope_auth, "enforce");
            assertEquals(env.inspect().config.contract_auth, "enforce");
          } finally {
            await env.dispose();
          }
        });
      }
    }
  });
}
