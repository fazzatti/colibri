import { assert, assertEquals, assertNotEquals } from "@std/assert";
import {
  Account,
  Keypair,
  Operation,
  Transaction,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Env } from "@/env/env.ts";
import { RpcModel } from "@/env/rpc/index.ts";
import { b64, hex } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  type EngineManifest,
} from "@/env/engine/profiles.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const coreBinary = Deno.env.get("COLIBRI_STRUCTURE_CORE_BINARY");
const outputDirectory = Deno.env.get("COLIBRI_PREAUTH_CORE_OUTPUT");
assert(
  root && coreBinary && outputDirectory,
  "Qualified engines, pinned Core and output directory required",
);
const oracleKey = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(19));
const network = "Colibri preauth hash domains; isolated synthetic ledger only";
const results: {
  protocol: number;
  variant: string;
  sdkHash: string;
  nativeRejectedOldHash: boolean;
  nativeMatchingHashApplied: boolean;
}[] = [];

/** Core independently computes its signing payload; its added test signature is never submitted. */
async function coreHash(
  protocol: number,
  name: string,
  tx: Transaction,
  passphrase: string,
) {
  assert(
    coreBinary && outputDirectory,
    "Pinned Core oracle configuration required",
  );
  const stem = `${outputDirectory}/p${protocol}-${name}`;
  const original = tx.toEnvelope();
  assert(original.type === "envelopeTypeTx");
  assertEquals(original.value.signatures.length, 0);
  await Deno.writeTextFile(stem + ".b64", original.toXDR("base64") + "\n");
  const child = new Deno.Command(coreBinary, {
    args: [
      "sign-transaction",
      "--netid",
      passphrase,
      "--base64",
      stem + ".b64",
    ],
    cwd: outputDirectory,
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  // This is a fixed synthetic test key, generated in memory. No credentials,
  // key file, terminal, network or real account are used by this oracle.
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(oracleKey.secret() + "\n"));
  await writer.close();
  const output = await child.output();
  await Deno.writeFile(stem + ".stdout", output.stdout);
  await Deno.writeFile(stem + ".stderr", output.stderr);
  assertEquals(output.code, 0);
  // Like print-xdr, Core catches exceptions; validate its actual output as well.
  const signed = xdr.TransactionEnvelope.fromXDR(
    new TextDecoder().decode(output.stdout).trim(),
    "base64",
  );
  assert(signed.type === "envelopeTypeTx");
  assertEquals(signed.value.tx.toXDR(), original.value.tx.toXDR());
  assertEquals(signed.value.signatures.length, 1);
  assertEquals(
    signed.value.signatures[0].hint.toBytes(),
    oracleKey.rawPublicKey().slice(-4),
  );
  assertEquals(
    signed.value.signatures[0].signature.toBytes(),
    oracleKey.sign(tx.hash()),
  );
  return hex(tx.hash());
}
const signing = (hash: Uint8Array) => ({
  masterWeight: 0,
  thresholds: { low: 1, medium: 1, high: 1 },
  signers: [{ key: xdr.SignerKey.signerKeyTypePreAuthTx(hash), weight: 1 }],
});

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
  describe(`Preauth transaction hash binding P${protocol}`, () => {
    it("D02 binds network, valid sequence jumps and operation body to the exact original preauth key", async () => {
      await Env.use({
        profile,
        networkPassphrase: network,
        enforceTimeout: false,
      }, async (base) => {
        const owner = await base.accounts.create({
          balanceStroops: 1_000_000_000n,
        });
        const entry = await base.accounts.get(owner.address);
        assert(entry?.data.type === "account");
        const tx = new TransactionBuilder(
          new Account(owner.address, entry.data.value.seqNum.toString()),
          {
            networkPassphrase: network,
            fee: "100",
          },
        ).addOperation(Operation.setOptions({ homeDomain: "preauth.original" }))
          .setMinAccountSequence("0").setTimeout(0).build();
        const original = tx.toEnvelope();
        const originalHash = tx.hash();
        await base.accounts.configureSigning(
          owner.address,
          signing(originalHash),
        );
        const captured = await base.accounts.get(owner.address);
        assert(captured?.data.type === "account");
        const originalSnapshot = await base.snapshots.capture();
        assertEquals(
          await coreHash(protocol, "original", tx, network),
          hex(originalHash),
        );

        async function applyWith(
          key: Uint8Array,
          candidate: Transaction,
          passphrase: string,
          accepted: boolean,
        ) {
          await Env.use({
            profile,
            networkPassphrase: passphrase,
            enforceTimeout: false,
          }, async (env) => {
            await env.accounts.import(captured!);
            if (hex(key) !== hex(originalHash)) {
              await env.accounts.configureSigning(owner.address, signing(key));
            }
            const beforeAccount = await env.accounts.get(owner.address);
            assert(beforeAccount?.data.type === "account");
            const model = new RpcModel(env, { autoClose: false });
            const before = await model.snapshots.capture();
            const bytes = candidate.toEnvelope().toXDR("base64");
            const submitted = await model.server.sendTransaction(candidate);
            assertEquals(candidate.toEnvelope().toXDR("base64"), bytes);
            if (!accepted) {
              assert(submitted.status === "ERROR");
              assert(submitted.errorResult);
              assertEquals(submitted.errorResult.result.type, "txBadAuth");
              assertEquals(await model.snapshots.capture(), before);
              assertEquals(
                (await env.accounts.get(owner.address))?.toXDR(),
                beforeAccount.toXDR(),
              );
              return;
            }
            assertEquals(submitted.status, "PENDING");
            assertEquals(
              (await env.accounts.get(owner.address))?.toXDR(),
              beforeAccount.toXDR(),
            );
            await model.close();
            const included = await model.server.getTransaction(submitted.hash);
            assertEquals(included.status, "SUCCESS");
            const final = await env.accounts.get(owner.address);
            assert(final?.data.type === "account");
            assertEquals(final.data.value.seqNum, BigInt(candidate.sequence));
            assertEquals(
              final.data.value.balance,
              beforeAccount.data.value.balance - 100n,
            );
            assertEquals(final.data.value.signers, []);
            assertEquals(
              final.data.value.numSubEntries,
              beforeAccount.data.value.numSubEntries - 1,
            );
            const snapshot = await model.snapshots.capture();
            assertEquals(
              snapshot.ledgers[0].transactions[0].envelopeXdr,
              bytes,
            );
            await model.snapshots.restore(
              await model.snapshots.import(
                await model.snapshots.export(snapshot),
              ),
            );
            assertEquals(await model.snapshots.capture(), snapshot);
          });
        }
        await applyWith(originalHash, tx, network, true);
        for (const variant of ["network", "sequence", "body"] as const) {
          const wire = original.toXdrObject();
          assert(wire.type === 2);
          let passphrase = network;
          if (variant === "network") passphrase += " / different domain";
          if (variant === "sequence") wire.v1.tx.seqNum += 1n;
          if (variant === "body") {
            wire.v1.tx.operations = [
              Operation.setOptions({ homeDomain: "preauth.changed" })
                .toXdrObject(),
            ];
          }
          const changed = new Transaction(
            xdr.TransactionEnvelope.fromXdrObject(wire),
            passphrase,
          );
          const hash = await coreHash(protocol, variant, changed, passphrase);
          assertNotEquals(hash, hex(originalHash));
          await applyWith(originalHash, changed, passphrase, false);
          await applyWith(changed.hash(), changed, passphrase, true);
          results.push({
            protocol,
            variant,
            sdkHash: hash,
            nativeRejectedOldHash: true,
            nativeMatchingHashApplied: true,
          });
          await Deno.writeTextFile(
            `${outputDirectory}/comparisons.json`,
            JSON.stringify(
              {
                scope:
                  "Actual Core signing-payload oracle and public native preauth hash predicate; no new Core ledger application claimed",
                results,
              },
              null,
              2,
            ) + "\n",
          );
        }
        assertEquals(original.toXDR(), tx.toEnvelope().toXDR());
        assertEquals(
          (await base.snapshots.capture()).bytes,
          originalSnapshot.bytes,
        );
      });
    });
  });
}
