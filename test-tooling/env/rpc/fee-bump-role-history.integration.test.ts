/** Actual private-host role proofs; these cases are not new Core captures. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { host28Engine } from "@colibri/test-ledger-engines";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Keypair, Operation, TransactionBuilder, xdr } from "stellar-sdk";
import { Env } from "@/env/env.ts";
import { b64, hex } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  currentEngine,
  type EngineManifest,
} from "@/env/engine/profiles.ts";
import { RpcModel } from "@/env/rpc/index.ts";
import * as ERROR from "@/env/rpc/error.ts";
import corpus from "colibri-internal/env-engine/fixtures/soroban-fee-bump-application-core-reference.json" with {
  type: "json",
};

const { describe, it } = recordColibriTests(import.meta.url);
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const profiles = root
  ? await Promise.all(
    ([[28, "28.0.2"], [29, "29.0.1"]] as const).map(
      async ([protocol, version]) => {
        const stem = `${root}/artifacts-p${protocol}/host-${
          version.replaceAll(".", "-")
        }`;
        const manifest = JSON.parse(
          await Deno.readTextFile(`${stem}.json`),
        ) as EngineManifest;
        assertEquals(manifest.protocol, protocol);
        const compressed = await Deno.readFile(`${stem}.wasm.gz`);
        return createEngineProfile(manifest, () =>
          Promise.resolve(b64(compressed)));
      },
    ),
  )
  : [host28Engine, currentEngine];

function signingPair(seed: number): Keypair[] {
  return [seed, seed + 1].map((value) =>
    Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(value))
  ).sort((a, b) => hex(a.rawPublicKey()).localeCompare(hex(b.rawPublicKey())));
}
const sourceSigners = signingPair(101);
const payerSigners = signingPair(103);
const actorSigners = signingPair(105);

async function account(env: Env, address: string) {
  const entry = await env.accounts.get(address);
  assert(entry?.data.type === "account");
  return entry;
}

async function weighted(env: Env, signers: Keypair[]) {
  const owner = await env.accounts.create({
    balanceStroops: 1_000_000_000n,
    sequence: 0n,
  });
  const mutable = (await account(env, owner.address)).toXdrObject();
  assert(mutable.data.type === 0);
  mutable.data.account.thresholds = new Uint8Array([0, 2, 2, 2]);
  mutable.data.account.numSubEntries = signers.length;
  mutable.data.account.signers = signers.map((signer) =>
    new xdr.Signer({
      key: xdr.SignerKey.signerKeyTypeEd25519(signer.rawPublicKey()),
      weight: 1,
    }).toXdrObject()
  );
  await env.accounts.import(xdr.LedgerEntry.fromXdrObject(mutable), {
    onExists: "replace",
  });
  return owner;
}

for (const profile of profiles) {
  describe(`Wrapped weighted-account role history P${profile.protocol}`, () => {
    for (const role of ["source", "payer", "third"] as const) {
      it(`${role} operation source keeps separate inner and outer proofs, settlement and historical authority`, async () => {
        const env = await Env.create({
          profile,
          seed: `wrapped-roles-${role}`,
          networkPassphrase: corpus.networkPassphrase,
          enforceTimeout: false,
        });
        try {
          const reference = corpus.cases.find((row) =>
            row.protocol === profile.protocol &&
            row.name === "distinct-payer-restore-refund"
          );
          assert(reference);
          const header = xdr.LedgerHeader.fromXDR(
            reference.admissionHeaderXdr,
            "base64",
          );
          const original = xdr.TransactionEnvelope.fromXDR(
            reference.envelopeXdr,
            "base64",
          );
          assert(original.type === "envelopeTypeTxFeeBump");
          const resource = original.value.tx.innerTx.value.tx.ext;
          assert(resource.type === "sorobanData");
          assertEquals(
            original.value.tx.innerTx.value.tx.operations[0].body.type,
            "restoreFootprint",
          );
          assertEquals(resource.value.resources.footprint.readOnly.length, 0);
          assertEquals(resource.value.resources.footprint.readWrite.length, 0);
          await env.testing.ledger.set({
            sequence: header.ledgerSeq,
            timestamp: header.scpValue.closeTime,
          });
          await env.testing.network.configure({
            base_fee: BigInt(header.baseFee),
            base_reserve: BigInt(header.baseReserve),
          });
          const configuration = reference.configurationLedgerEntries.map((
            value,
          ) => xdr.LedgerEntry.fromXDR(value, "base64"));
          assertEquals(configuration.length, 15);
          await env.testing.network.loadConfiguration({
            configSettingEntries: configuration.map((entry) => {
              assert(entry.data.type === "configSetting");
              return entry.data.value;
            }),
            ledgerEntries: configuration,
            provenance: {
              label:
                "Original Core fixture configuration; new weighted role variants",
              ledger: header.ledgerSeq,
            },
          });
          const source = await weighted(env, sourceSigners);
          const payer = await weighted(env, payerSigners);
          const third = await weighted(env, actorSigners);
          const actor = role === "source"
            ? source
            : role === "payer"
            ? payer
            : third;
          const actorProofs = role === "source"
            ? []
            : role === "payer"
            ? payerSigners
            : actorSigners;
          const beforeSource = await account(env, source.address);
          const beforePayer = await account(env, payer.address);
          const beforeThird = await account(env, third.address);
          const model = new RpcModel(env, { autoClose: false });
          const baseline = await model.snapshots.capture();
          const transaction = async (
            innerProofs: Keypair[],
            outerProofs: Keypair[],
          ) => {
            const inner = new TransactionBuilder(
              await model.server.getAccount(source.address),
              {
                networkPassphrase: env.networkPassphrase,
                fee: String(header.baseFee),
              },
            ).addOperation(
              Operation.restoreFootprint({ source: actor.address }),
            )
              .setSorobanData(resource.value)
              .setTimeout(0).build();
            inner.sign(...innerProofs);
            const wrapper = TransactionBuilder.buildFeeBumpTransaction(
              payer.address,
              String(header.baseFee),
              inner,
              env.networkPassphrase,
            );
            wrapper.sign(...outerProofs);
            return wrapper;
          };
          // Inner signatures cannot satisfy outer authorization, or vice versa.
          for (
            const [inner, outer] of [
              [[...sourceSigners, ...actorProofs], payerSigners.slice(0, 1)],
              [[...sourceSigners.slice(0, 1), ...actorProofs], payerSigners],
              [[...sourceSigners, ...actorProofs], sourceSigners],
              ...(role === "source" ? [] : [
                [[...sourceSigners, ...actorProofs.slice(0, 1)], payerSigners],
              ]),
            ]
          ) {
            const rejectedTx = await transaction(inner, outer);
            // Programmatic access shares the same serialized path and preserves
            // the original exception if transport would normalize it.
            const raw = await model.call("sendTransaction", {
              transaction: rejectedTx.toXDR(),
            });
            assert("status" in raw);
            assertEquals(raw.status, "ERROR");
            const rejected = await model.server.sendTransaction(rejectedTx);
            assertEquals(rejected.status, "ERROR");
            assert(rejected.errorResult);
            // RPC reports the nominal resource-plus-inclusion fee quote even
            // at admission rejection. Actual no-charge behavior is the exact
            // unchanged account/world snapshot, as in the captured Core cases.
            assertEquals(
              rejected.errorResult.feeCharged,
              resource.value.resourceFee + 2n * BigInt(header.baseFee),
            );
            assertEquals(await model.snapshots.capture(), baseline);
          }
          const tx = await transaction(
            [...sourceSigners, ...actorProofs],
            payerSigners,
          );
          const submitted = await model.call("sendTransaction", {
            transaction: tx.toXDR(),
          });
          assert("status" in submitted);
          assertEquals(submitted.status, "PENDING");
          assertEquals(
            (await model.server.sendTransaction(tx)).status,
            "DUPLICATE",
          );
          const pending = await model.snapshots.capture();
          await model.snapshots.restore(pending);
          await model.close();
          const applied = await model.snapshots.capture();
          const retained = applied.ledgers[0].transactions[0];
          assertEquals(retained.status, "SUCCESS");
          assertEquals(retained.feeBump, true);
          assertEquals(retained.envelopeXdr, tx.toXDR());
          const result = xdr.TransactionResult.fromXDR(
            retained.resultXdr,
            "base64",
          );
          assertEquals(result.result.type, "txFeeBumpInnerSuccess");
          assert(result.feeCharged > 0n && result.feeCharged < BigInt(tx.fee));
          const afterSource = await account(env, source.address);
          const afterPayer = await account(env, payer.address);
          assert(
            afterSource.data.type === "account" &&
              beforeSource.data.type === "account",
          );
          assert(
            afterPayer.data.type === "account" &&
              beforePayer.data.type === "account",
          );
          assertEquals(afterSource.data.value.seqNum, 1n);
          assertEquals(
            afterSource.data.value.balance,
            beforeSource.data.value.balance,
          );
          assertEquals(afterPayer.data.value.seqNum, 0n);
          assertEquals(
            afterPayer.data.value.balance,
            beforePayer.data.value.balance - result.feeCharged,
          );
          assertEquals(
            (await account(env, third.address)).toXDR(),
            beforeThird.toXDR(),
          );
          assertEquals(
            afterSource.data.value.signers,
            beforeSource.data.value.signers,
          );
          assertEquals(
            afterPayer.data.value.signers,
            beforePayer.data.value.signers,
          );
          if (role !== "source") {
            assert(retained.operationAuthorization?.prestate);
            const forged = structuredClone(applied);
            forged.ledgers[0].transactions[0].operationAuthorization!.prestate =
              beforeSource.toXDR("base64");
            await assertRejects(
              () => model.snapshots.restore(forged),
              ERROR.INVALID_SNAPSHOT,
            );
            assertEquals(await model.snapshots.capture(), applied);
          }
          // Later authority changes do not replace any role's signed prestate.
          for (const owner of [source, payer, third]) {
            const entry = (await account(env, owner.address)).toXdrObject();
            assert(entry.data.type === 0);
            entry.data.account.thresholds = new Uint8Array([0, 3, 3, 3]);
            await env.accounts.import(xdr.LedgerEntry.fromXdrObject(entry), {
              onExists: "replace",
            });
          }
          const historical = await model.snapshots.capture();
          await model.snapshots.restore(
            await model.snapshots.import(
              await model.snapshots.export(historical),
            ),
          );
          assertEquals(await model.snapshots.capture(), historical);
          const fork = await model.snapshots.fork();
          try {
            assertEquals(await fork.snapshots.capture(), historical);
          } finally {
            await fork.dispose();
          }
          await model.snapshots.restore(pending);
          await model.close({ timestamp: BigInt(retained.createdAt) });
          assertEquals(await model.snapshots.capture(), applied);
        } finally {
          await env.dispose();
        }
      });
    }
  });
}
