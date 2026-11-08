import { assert, assertEquals } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  MuxedAccount,
  Operation,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { host28Engine } from "@colibri/test-ledger-engines";
import { Env } from "@/env/env.ts";
import { b64 } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import { RpcModel } from "@/env/rpc/index.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const privateRoot = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const profiles = privateRoot
  ? await Promise.all(
    ([[28, "28.0.2"], [29, "29.0.1"]] as const).map(
      async ([protocol, version]) => {
        const stem = `${privateRoot}/artifacts-p${protocol}/host-${
          version.replaceAll(".", "-")
        }`;
        const manifest = JSON.parse(
          await Deno.readTextFile(`${stem}.json`),
        ) as EngineManifest;
        assertEquals(manifest.protocol, protocol);
        assertEquals(manifest.host, version);
        const compressed = await Deno.readFile(`${stem}.wasm.gz`);
        return createEngineProfile(manifest, () =>
          Promise.resolve(b64(compressed)));
      },
    ),
  )
  : [host28Engine, currentEngine];

const muxed = (address: string, id: string) =>
  new MuxedAccount(new Account(address, "0"), id).accountId();
async function account(env: Env, address: string) {
  const entry = await env.accounts.get(address);
  assert(entry?.data.type === "account");
  return entry;
}
async function persist(model: RpcModel) {
  const before = await model.snapshots.capture();
  await model.snapshots.restore(
    await model.snapshots.import(await model.snapshots.export(before)),
  );
  assertEquals(await model.snapshots.capture(), before);
  const fork = await model.snapshots.fork();
  try {
    assertEquals(await fork.snapshots.capture(), before);
  } finally {
    await fork.dispose();
  }
  return before;
}
async function transaction(
  model: RpcModel,
  payer: string,
  actor: string,
  extend: boolean,
) {
  const source = new MuxedAccount(await model.server.getAccount(payer), "101");
  return new TransactionBuilder(source, {
    networkPassphrase: model.env.networkPassphrase,
    fee: "1100",
  })
    .addOperation(
      extend
        ? Operation.extendFootprintTtl({
          source: muxed(actor, "102"),
          extendTo: 100,
        })
        : Operation.restoreFootprint({ source: muxed(actor, "102") }),
    )
    .setSorobanData(new SorobanDataBuilder().setResourceFee(1000n).build())
    .setTimeout(0).build();
}

describe("Muxed restore/extension RPC identity and signed history", () => {
  for (const profile of profiles) {
    it(`P${profile.protocol} retains original M-address envelopes through queue, fee settlement, replay and forks`, async () => {
      for (const distinct of [false, true]) {
        const env = await Env.create({ profile, seed: "muxed-storage-rpc" });
        try {
          const payer = await env.accounts.create({
            balanceStroops: 1_000_000_000n,
            sequence: 0n,
          });
          const actor = distinct
            ? await env.accounts.create({
              balanceStroops: 1_000_000_000n,
              sequence: 0n,
            })
            : payer;
          const model = new RpcModel(env, { autoClose: false });
          for (const extend of [false, true]) {
            const before = await account(env, payer.address),
              actorBefore = await account(env, actor.address);
            const tx = await transaction(
              model,
              payer.address,
              actor.address,
              extend,
            );
            tx.sign(payer.keypair, ...(distinct ? [actor.keypair] : []));
            const original = tx.toXDR();
            const sent = await model.server.sendTransaction(tx);
            assertEquals(sent.status, "PENDING");
            const pending = await persist(model);
            assertEquals(pending.pending.length, 1);
            assertEquals(pending.pending[0].source, payer.address);
            assertEquals(pending.pending[0].envelope, original);
            await model.close();
            const snapshot = await persist(model),
              row = snapshot.ledgers.at(-1)!.transactions[0];
            assertEquals(row.status, "SUCCESS");
            assertEquals(row.envelopeXdr, original);
            assertEquals(
              row.operationAuthorization,
              distinct
                ? { version: 1, prestate: actorBefore.toXDR("base64") }
                : undefined,
            );
            const result = xdr.TransactionResult.fromXDR(
                row.resultXdr,
                "base64",
              ),
              after = await account(env, payer.address);
            assert(
              before.data.type === "account" && after.data.type === "account",
            );
            assertEquals(
              after.data.value.seqNum,
              before.data.value.seqNum + 1n,
            );
            assertEquals(
              after.data.value.balance,
              before.data.value.balance - result.feeCharged,
            );
            if (distinct) {
              assertEquals(
                (await account(env, actor.address)).toXDR(),
                actorBefore.toXDR(),
              );
            }
            const wire = await model.server.getTransaction(sent.hash);
            assert(wire.status === "SUCCESS");
            assertEquals(wire.envelopeXdr.toXDR("base64"), original);
            assertEquals(wire.resultXdr.toXDR(), result.toXDR());
          }
        } finally {
          await env.dispose();
        }
      }
    });

    it(`P${profile.protocol} rejects missing role proofs and post-signing M-ID changes without queue or ledger mutations`, async () => {
      const env = await Env.create({
        profile,
        seed: "muxed-storage-rejections",
      });
      try {
        const payer = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
          sequence: 0n,
        });
        const actor = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
          sequence: 0n,
        });
        const model = new RpcModel(env, { autoClose: false }),
          before = await model.snapshots.capture();
        for (const extend of [false, true]) {
          for (const payerProof of [false, true]) {
            const tx = await transaction(
              model,
              payer.address,
              actor.address,
              extend,
            );
            tx.sign(payerProof ? payer.keypair : actor.keypair);
            const rejected = await model.server.sendTransaction(tx);
            assertEquals(rejected.status, "ERROR");
            assert(rejected.errorResult);
            if (!payerProof) {
              assertEquals(rejected.errorResult.result.type, "txBadAuth");
            } else {
              assert(rejected.errorResult.result.type === "txFailed");
              assertEquals(
                rejected.errorResult.result.value.map((r) => r.type),
                ["opBadAuth"],
              );
            }
            // Core's ingress result quotes declared resources plus base fee.
            // This is distinct from the actual, zero native rejection debit.
            assertEquals(rejected.errorResult.feeCharged, 1100n);
            const direct = await env.transactions.validate(tx.toEnvelope());
            assert(!direct.accepted);
            assertEquals(direct.transactionResult.feeCharged, 0n);
            assertEquals(await model.snapshots.capture(), before);
          }
          const tx = await transaction(
            model,
            payer.address,
            actor.address,
            extend,
          );
          tx.sign(payer.keypair, actor.keypair);
          for (const payerId of [false, true]) {
            const wire = tx.toEnvelope().toXdrObject();
            assert(wire.type === 2);
            const field = payerId
              ? wire.v1.tx.sourceAccount
              : wire.v1.tx.operations[0].sourceAccount;
            assert(field?.type === 256);
            field.med25519.id += 1n;
            const changed = new Transaction(
              xdr.TransactionEnvelope.fromXdrObject(wire),
              env.networkPassphrase,
            );
            const rejected = await model.server.sendTransaction(changed);
            assertEquals(rejected.status, "ERROR");
            assertEquals(rejected.errorResult?.result.type, "txBadAuth");
            assertEquals(rejected.errorResult?.feeCharged, 1100n);
            assertEquals(await model.snapshots.capture(), before);
          }
        }
      } finally {
        await env.dispose();
      }
    });
  }
});
