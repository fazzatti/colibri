/** Creation-time authorization policies through real Soroban application. */
import { assert, assertEquals, assertNotEquals } from "@std/assert";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Address,
  Contract,
  nativeToScVal,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { Env } from "@/env/env.ts";
import { b64 } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import type { AccountFixture } from "@/env/accounts/types.ts";
import type { EnvOptions } from "@/env/types.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const guest = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
const funding = 1000_0000000n;
const u = (value: number) => nativeToScVal(value, { type: "u32" });
const address = (value: string) => Address.fromString(value).toScVal();
const privateRoot = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const profiles = privateRoot
  ? await Promise.all(
    ([[28, "28.0.2"], [29, "29.0.1"]] as const).map(
      async ([protocol, version]) => {
        const stem = `${privateRoot}/artifacts-p${protocol}/host-${
          String(version).replaceAll(".", "-")
        }`;
        const manifest = JSON.parse(await Deno.readTextFile(`${stem}.json`)) as
          & EngineManifest
          & { contractAuthPolicy?: string };
        assertEquals(manifest.protocol, protocol);
        assertEquals(manifest.host, version);
        assertEquals(manifest.contractAuthPolicy, "explicit-policy-v1");
        const compressed = await Deno.readFile(`${stem}.wasm.gz`);
        return createEngineProfile(manifest, () =>
          Promise.resolve(b64(compressed)));
      },
    ),
  )
  : [host28Engine, currentEngine];

async function account(env: Env, fixture: AccountFixture) {
  const entry = await env.accounts.get(fixture.address);
  assert(entry?.data.type === "account");
  return entry.data.value;
}

/** Build an original envelope, without supplying a contract-auth proof. */
async function transaction(
  env: Env,
  payer: AccountFixture,
  contract: Contract,
  authorized: string,
  owner: string,
  value: number,
  signed: boolean,
  omitFootprint = false,
) {
  const before = await account(env, payer);
  const operation = (who: string) =>
    contract.call("admin_put", address(who), u(value));
  const builder = (op: xdr.Operation) =>
    new TransactionBuilder(
      new Account(payer.address, before.seqNum.toString()),
      {
        networkPassphrase: env.networkPassphrase,
        fee: "100",
      },
    ).addOperation(op).setTimeout(30);

  // Simulation uses the legitimate admin to obtain a real footprint and fee.
  // The actual operation below retains the requested owner and an empty auth
  // vector; its envelope is signed only when the case requests a signature.
  const simulated = await env.transactions.simulate(
    builder(operation(authorized)).build().toEnvelope(),
  );
  const requested = operation(owner);
  assert(requested.body.type === "invokeHostFunction");
  const authFree = Operation.invokeHostFunction({
    func: requested.body.value.hostFunction,
    auth: [],
  });
  const data = new SorobanDataBuilder(simulated.transactionData)
    .setResourceFee((simulated.resourceFee + 1000n).toString());
  if (omitFootprint) data.setReadOnly([]).setReadWrite([]);
  const tx = builder(authFree).setSorobanData(data.build()).build();
  if (signed) tx.sign(payer.keypair);
  return tx;
}

function isNonceChange(change: xdr.LedgerEntryChange): boolean {
  if (change.type === "ledgerEntryRemoved") {
    return change.value.type === "contractData" &&
      change.value.value.key.type === "scvLedgerKeyNonce";
  }
  if (
    change.type === "ledgerEntryCreated" ||
    change.type === "ledgerEntryUpdated" ||
    change.type === "ledgerEntryState"
  ) {
    return change.value.data.type === "contractData" &&
      change.value.data.value.key.type === "scvLedgerKeyNonce";
  }
  return false;
}

for (const profile of profiles) {
  describe(`Creation-time contract authorization on protocol ${profile.protocol}`, () => {
    for (const envelope of ["enforce", "bypass"] as const) {
      for (const contract of ["enforce", "bypass"] as const) {
        it(`${envelope} envelope / ${contract} contract applies independently`, async () => {
          const auth: EnvOptions["auth"] = { envelope, contract };
          const env = await Env.create({ profile, auth });
          try {
            assertEquals(env.auth, { envelope, contract });
            const payer = await env.accounts.create({
              balanceStroops: funding,
            });
            const admin = await env.accounts.create({
              balanceStroops: funding,
            });
            const other = await env.accounts.create({
              balanceStroops: funding,
            });
            const deployed = await env.contracts.deploy({
              code: await env.contracts.install(guest),
            });
            const guestContract = new Contract(deployed.address);
            await env.contracts.invoke({
              contract: deployed.address,
              method: "init_admin",
              args: [address(admin.address)],
            });
            const value = async () =>
              (await env.contracts.simulate({
                contract: deployed.address,
                method: "get",
              })).value;

            for (const signed of [true, false]) {
              const before = await account(env, payer);
              const snapshot = await env.snapshots.capture();
              const tx = await transaction(
                env,
                payer,
                guestContract,
                admin.address,
                admin.address,
                signed ? 17 : 18,
                signed,
              );
              const receipt = await env.transactions.apply(tx.toEnvelope());
              if (!signed && envelope === "enforce") {
                assertEquals(receipt.phase, "rejected");
                assertEquals(
                  receipt.transactionResult.result.type,
                  "txBadAuth",
                );
                assertEquals(
                  (await env.snapshots.capture()).bytes,
                  snapshot.bytes,
                );
                continue;
              }
              assert(
                receipt.phase === "applied",
                JSON.stringify(receipt.packet.meta),
              );
              assertEquals(receipt.success, contract === "bypass");
              if (privateRoot) {
                assertEquals(receipt.packet.meta.envelopeAuth, envelope);
                assertEquals(receipt.packet.meta.contractAuth, contract);
              }
              if (contract === "bypass") {
                const mocked = receipt.packet.meta.mockedAuth;
                assert(Array.isArray(mocked));
                assertEquals(mocked.length, 1);
                const requirement: unknown = mocked[0];
                assert(requirement && typeof requirement === "object");
                const evidence = requirement as Record<string, unknown>;
                assertEquals(evidence.verified, false);
                assert(typeof evidence.address === "number");
                assert(typeof evidence.invocation === "number");
                assertEquals(
                  Address.fromScAddress(
                    xdr.ScAddress.fromXDR(
                      receipt.packet.blobs[evidence.address],
                    ),
                  ).toString(),
                  admin.address,
                );
                xdr.SorobanAuthorizedInvocation.fromXDR(
                  receipt.packet.blobs[evidence.invocation],
                );
                assertEquals(receipt.packet.meta.auth, []);
              }
              assertEquals(
                (await account(env, payer)).seqNum,
                before.seqNum + 1n,
              );
              assertEquals(
                (await account(env, payer)).balance,
                before.balance - receipt.fees.charged,
              );
              assertEquals(receipt.changes.some(isNonceChange), false);
              assertEquals(
                await value(),
                contract === "bypass" ? (signed ? 17 : 18) : 0,
              );
              if (contract === "enforce") {
                assertEquals(receipt.changes, []);
                assertEquals(receipt.events, []);
              }
            }

            if (contract === "bypass") {
              // Auth mocking never bypasses the guest's own admin check.
              const before = await account(env, payer);
              const priorValue = await value();
              const wrongAdmin = await transaction(
                env,
                payer,
                guestContract,
                admin.address,
                other.address,
                19,
                true,
              );
              const failed = await env.transactions.apply(
                wrongAdmin.toEnvelope(),
              );
              assert(failed.phase === "applied");
              assertEquals(failed.success, false);
              assertEquals(failed.changes, []);
              assertEquals(failed.events, []);
              assertEquals(
                (await account(env, payer)).seqNum,
                before.seqNum + 1n,
              );
              assertEquals(
                (await account(env, payer)).balance,
                before.balance - failed.fees.charged,
              );
              assertEquals(await value(), priorValue);

              // An auth exception must not authorize accesses outside the
              // transaction's declared storage footprint.
              const missingFootprint = await transaction(
                env,
                payer,
                guestContract,
                admin.address,
                admin.address,
                20,
                true,
                true,
              );
              const rejected = await env.transactions.apply(
                missingFootprint.toEnvelope(),
              );
              assertNotEquals(rejected.success, true);
              if (rejected.phase === "applied") {
                assertEquals(rejected.changes, []);
                assertEquals(rejected.events, []);
              }
              assertEquals(await value(), priorValue);
            }
          } finally {
            await env.dispose();
          }
        });
      }
    }
  });
}
