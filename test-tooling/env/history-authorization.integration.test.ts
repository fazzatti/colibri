import { assert, assertEquals, assertRejects } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Account,
  Address,
  Contract,
  Keypair,
  Operation,
  SorobanDataBuilder,
  type Transaction,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { host28Engine } from "@colibri/test-ledger-engines";
import { Env } from "@/env/index.ts";
import { currentEngine } from "@/env/engine/profiles.ts";
import { HostEnv } from "@/env/world/host-env.ts";
import { RpcModel } from "@/env/rpc/index.ts";
import * as ERROR from "@/env/rpc/error.ts";

const { describe, it } = recordColibriTests(import.meta.url);

describe("Env native authorization contexts and persistence", () => {
  for (const profile of [host28Engine, currentEngine]) {
    it(`P${profile.protocol} preserves all former SDK proof variants through actual Rust current/prestate checks`, async () => {
      // Preserve the exact synthetic identities/domains of both former JS-only
      // signature tests; exercise the real verifier instead of a parallel helper.
      for (
        const [seed, network] of [[51, "isolated Env transaction validation"], [
          21,
          "bounded transaction tests",
        ]] as const
      ) {
        const signer = Keypair.fromRawEd25519Seed(
          new Uint8Array(32).fill(seed),
        );
        const other = Keypair.fromRawEd25519Seed(
          new Uint8Array(32).fill(seed + 1),
        );
        const env = await HostEnv.create({
          profile,
          networkPassphrase: network,
        });
        const wrongWorld = await HostEnv.create({
          profile,
          networkPassphrase: network + " other",
        });
        try {
          for (const world of [env, wrongWorld]) {
            await world.accounts.register({
              address: signer.publicKey(),
              balanceStroops: 100_000n,
            });
          }
          const prestate = await env.accounts.get(signer.publicKey());
          assert(prestate);
          const before = (await env.snapshots.capture()).bytes;
          const contract = new Contract(
            Address.contract(new Uint8Array(32).fill(seed === 51 ? 53 : 3))
              .toString(),
          );
          const build = () =>
            new TransactionBuilder(new Account(signer.publicKey(), "0"), {
              networkPassphrase: network,
              fee: "100",
            })
              .addOperation(contract.call("get")).setTimeout(0).build();
          const check = async (tx: Transaction, expected: boolean) => {
            assertEquals(
              await env.verifyAuthorizationProof(tx.toEnvelope()),
              expected,
            );
            assertEquals(
              await env.verifyAuthorizationProof(tx.toEnvelope(), prestate),
              expected,
            );
            assertEquals((await env.snapshots.capture()).bytes, before);
          };
          const tx = build();
          await check(tx, false);
          tx.sign(signer);
          await check(tx, true);
          const proof = tx.signatures[0];
          tx.signatures[0] = new xdr.DecoratedSignature({
            hint: new Uint8Array(4).fill(255),
            signature: proof.signature,
          });
          await check(tx, false);
          const corrupt = proof.signature.toBytes().slice();
          corrupt[0] ^= 1;
          for (
            const signature of [corrupt, new Uint8Array(0), new Uint8Array(63)]
          ) {
            tx.signatures[0] = new xdr.DecoratedSignature({
              hint: proof.hint,
              signature,
            });
            await check(tx, false);
          }
          tx.signatures[0] = proof;
          assertEquals(
            await wrongWorld.verifyAuthorizationProof(tx.toEnvelope()),
            false,
          );
          assertEquals(
            await wrongWorld.verifyAuthorizationProof(
              tx.toEnvelope(),
              prestate,
            ),
            false,
          );
          tx.signatures.push(proof);
          await check(tx, false);
          const wrongKey = build();
          wrongKey.sign(other);
          await check(wrongKey, false);
          tx.signatures.pop();
          await check(tx, true);
        } finally {
          await wrongWorld.dispose();
          await env.dispose();
        }
      }
    });

    it(`P${profile.protocol} rejects corrupted pending and retained proofs before snapshot adoption`, async () => {
      const env = await Env.create({ profile, seed: "native-proof-history" });
      try {
        const owner = await env.accounts.create({
          balanceStroops: 100_000_000n,
        });
        const model = new RpcModel(env);
        const build = await model.server.getAccount(owner.address);
        const tx = new TransactionBuilder(build, {
          networkPassphrase: env.networkPassphrase,
          fee: "1100",
        })
          .addOperation(Operation.restoreFootprint({}))
          .setSorobanData(
            new SorobanDataBuilder().setResourceFee(1000n).build(),
          )
          .setTimeout(0).build();
        tx.sign(owner.keypair);
        assertEquals(
          (await model.server.sendTransaction(tx)).status,
          "PENDING",
        );
        const queued = await model.snapshots.capture();
        const corrupt = (encoded: string) => {
          const wire = xdr.TransactionEnvelope.fromXDR(encoded, "base64")
            .toXdrObject();
          assert(wire.type === 2);
          wire.v1.signatures[0].signature[0] ^= 1;
          return xdr.TransactionEnvelope.fromXdrObject(wire).toXDR("base64");
        };
        const badPending = structuredClone(queued);
        badPending.pending[0].envelope = corrupt(
          badPending.pending[0].envelope,
        );
        await assertRejects(
          () => model.snapshots.restore(badPending),
          ERROR.INVALID_SNAPSHOT,
        );
        assertEquals(await model.snapshots.capture(), queued);
        const exported = await model.snapshots.export(queued);
        await model.snapshots.restore(await model.snapshots.import(exported));
        assertEquals(await model.snapshots.capture(), queued);
        await model.close();
        const settled = await model.snapshots.capture();
        assertEquals(settled.ledgers[0].transactions[0].status, "SUCCESS");
        const badHistory = structuredClone(settled);
        badHistory.ledgers[0].transactions[0].envelopeXdr = corrupt(
          badHistory.ledgers[0].transactions[0].envelopeXdr,
        );
        await assertRejects(
          () => model.snapshots.restore(badHistory),
          ERROR.INVALID_SNAPSHOT,
        );
        assertEquals(await model.snapshots.capture(), settled);
        const saved = await model.snapshots.export(settled);
        await model.snapshots.restore(await model.snapshots.import(saved));
        assertEquals(await model.snapshots.capture(), settled);
      } finally {
        await env.dispose();
      }
    });
  }
});
