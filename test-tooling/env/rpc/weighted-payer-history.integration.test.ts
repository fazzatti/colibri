import { assert, assertEquals } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { host28Engine } from "@colibri/test-ledger-engines";
import { Env } from "@/env/env.ts";
import { b64, hex } from "@/env/engine/codec.ts";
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
const signers = [61, 62].map((seed) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(seed))
).sort((a, b) => hex(a.rawPublicKey()).localeCompare(hex(b.rawPublicKey())));

function extension(version: number): xdr.AccountEntryExt {
  if (version === 0) return xdr.AccountEntryExt.v0();
  return xdr.AccountEntryExt.fromXdrObject({
    v: 1,
    v1: {
      liabilities: { buying: 0n, selling: 0n },
      ext: version === 1 ? { v: 0 } : {
        v: 2,
        v2: {
          numSponsored: 0,
          numSponsoring: 0,
          signerSponsoringIDs: [null, null],
          ext: version === 2 ? { v: 0 } : {
            v: 3,
            v3: { ext: { v: 0 }, seqLedger: 0, seqTime: 1n },
          },
        },
      },
    },
  });
}

describe("Weighted payer RPC history retains native signing state", () => {
  for (const profile of profiles) {
    for (const version of [0, 1, 2, 3]) {
      it(`P${profile.protocol} round-trips a V${version} payer through native settlement and RPC snapshot/fork`, async () => {
        const env = await Env.create({
          profile,
          seed: "weighted-payer-history",
        });
        try {
          const owner = await env.accounts.create({
            balanceStroops: 100_000_000n,
            sequence: 0n,
          });
          const original = await env.accounts.get(owner.address);
          assert(original?.data.type === "account");
          const captured = original.toXdrObject();
          assert(captured.data.type === 0);
          captured.data.account.thresholds = new Uint8Array([0, 2, 2, 2]);
          captured.data.account.numSubEntries = 2;
          captured.data.account.signers = signers.map((signer) =>
            new xdr.Signer({
              key: xdr.SignerKey.signerKeyTypeEd25519(signer.rawPublicKey()),
              weight: 1,
            }).toXdrObject()
          );
          captured.data.account.ext = extension(version).toXdrObject();
          await env.accounts.import(xdr.LedgerEntry.fromXdrObject(captured), {
            onExists: "replace",
          });
          const model = new RpcModel(env);
          const tx = new TransactionBuilder(
            await model.server.getAccount(owner.address),
            { networkPassphrase: env.networkPassphrase, fee: "1100" },
          ).addOperation(Operation.restoreFootprint({}))
            .setSorobanData(
              new SorobanDataBuilder().setResourceFee(1000n).build(),
            )
            .setTimeout(0).build();
          tx.sign(...signers);
          assertEquals(
            (await model.server.sendTransaction(tx)).status,
            "PENDING",
          );
          await model.close();
          const snapshot = await model.snapshots.capture();
          const row = snapshot.ledgers[0].transactions[0];
          assertEquals(row.status, "SUCCESS");
          const result = xdr.TransactionResult.fromXDR(row.resultXdr, "base64");
          assertEquals(result.result.type, "txSuccess");
          const final = await env.accounts.get(owner.address);
          assert(final?.data.type === "account");
          const account = final.data.value;
          assertEquals(account.balance, 100_000_000n - result.feeCharged);
          assertEquals(account.seqNum, 1n);
          assertEquals(
            account.thresholds.toBytes(),
            new Uint8Array([0, 2, 2, 2]),
          );
          assertEquals(
            account.signers.map((s) => s.toXDR("base64")),
            captured.data.account.signers.map((s) =>
              xdr.Signer.fromXdrObject(s).toXDR("base64")
            ),
          );
          assert(
            account.ext.type === "v1" && account.ext.value.ext.type === "v2",
          );
          const v2 = account.ext.value.ext.value;
          assertEquals(v2.signerSponsoringIDs, [null, null]);
          assert(v2.ext.type === "v3");
          assertEquals(v2.ext.value.seqLedger, row.ledger);
          assertEquals(v2.ext.value.seqTime, BigInt(row.createdAt));
          const bytes = await model.snapshots.export(snapshot);
          const decoded = await model.snapshots.import(bytes);
          await model.snapshots.restore(decoded);
          assertEquals(await model.snapshots.capture(), snapshot);
          const fork = await model.snapshots.fork();
          try {
            assertEquals(await fork.snapshots.capture(), snapshot);
            assertEquals(
              (await fork.env.accounts.get(owner.address))?.toXDR("base64"),
              final.toXDR("base64"),
            );
          } finally {
            await fork.dispose();
          }
        } finally {
          await env.dispose();
        }
      });
    }
  }
});
