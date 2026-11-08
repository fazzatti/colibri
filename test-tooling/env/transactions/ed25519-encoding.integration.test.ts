import { assert, assertEquals } from "@std/assert";
import {
  Account,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { Env } from "@/env/env.ts";
import { b64, hex, sha } from "@/env/engine/codec.ts";
import {
  createEngineProfile,
  type EngineManifest,
} from "@/env/engine/profiles.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const root = Deno.env.get("COLIBRI_CONTRACT_AUTH_ARTIFACT_ROOT");
const verifier = Deno.env.get("COLIBRI_ED25519_VERIFIER");
const outputDirectory = Deno.env.get("COLIBRI_ED25519_OUTPUT");
assert(
  root && verifier && outputDirectory,
  "Qualified private engines and pinned libsodium oracle required",
);
const guest = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
// Factual point encodings from Core's pinned libsodium ge25519_has_small_order.
// Source/archive hashes and ISC attribution are retained with the oracle proof.
const smallOrder = [
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
].map((value) =>
  Uint8Array.from(value.match(/../g)!, (byte) => parseInt(byte, 16))
);
const key = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(71));
const other = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(72));
interface Vector {
  name: string;
  publicKey: Uint8Array;
  signature: Uint8Array;
}
function changed(
  input: Uint8Array,
  start: number,
  bytes: Uint8Array,
): Uint8Array {
  const out = input.slice();
  out.set(bytes, start);
  return out;
}
function little(value: bigint): Uint8Array {
  return Uint8Array.from({ length: 32 }, () => {
    const byte = Number(value & 255n);
    value >>= 8n;
    return byte;
  });
}
function number(bytes: Uint8Array): bigint {
  return [...bytes].reverse().reduce((n, byte) => (n << 8n) | BigInt(byte), 0n);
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
  describe(`Core-linked libsodium encoding parity P${protocol}`, () => {
    it("B07 agrees on canonical controls, malformed scalars/points and all pinned small-order encodings", async () => {
      await Env.use({ profile, enforceTimeout: false }, async (env) => {
        const owner = await env.accounts.create({
          balanceStroops: 1_000_000_000n,
        });
        const beforeAccount = await env.accounts.get(owner.address);
        assert(beforeAccount?.data.type === "account");
        const sequence = beforeAccount.data.value.seqNum;
        const build = () =>
          new TransactionBuilder(
            new Account(
              owner.address,
              sequence.toString(),
            ),
            {
              networkPassphrase: env.networkPassphrase,
              fee: "100",
            },
          ).addOperation(Operation.uploadContractWasm({ wasm: guest }))
            .setTimeout(0);
        const quote = await env.transactions.simulate(
          build().build().toEnvelope(),
        );
        const tx = build().setSorobanData(
          new SorobanDataBuilder(quote.transactionData)
            .setResourceFee((quote.resourceFee + 1_000_000n).toString())
            .build(),
        ).build();
        const message = tx.hash();
        const signature = key.sign(message);
        const publicKey = key.rawPublicKey();
        const groupOrder = (1n << 252n) +
          27742317777372353535851937790883648493n;
        const vectors: Vector[] = [
          { name: "canonical valid", publicKey, signature },
          {
            name: "independent valid key",
            publicKey: other.rawPublicKey(),
            signature: other.sign(message),
          },
          {
            name: "wrong message",
            publicKey,
            signature: key.sign(new Uint8Array(32).fill(5)),
          },
          {
            name: "wrong valid key",
            publicKey: other.rawPublicKey(),
            signature,
          },
          {
            name: "noncanonical scalar S plus L",
            publicKey,
            signature: changed(
              signature,
              32,
              little(number(signature.slice(32)) + groupOrder),
            ),
          },
          {
            name: "scalar equals L",
            publicKey,
            signature: changed(signature, 32, little(groupOrder)),
          },
          {
            name: "scalar all ff",
            publicKey,
            signature: changed(signature, 32, new Uint8Array(32).fill(255)),
          },
          {
            name: "invalid point R all ff",
            publicKey,
            signature: changed(signature, 0, new Uint8Array(32).fill(255)),
          },
          {
            name: "invalid public point all ff",
            publicKey: new Uint8Array(32).fill(255),
            signature,
          },
        ];
        for (const [index, point] of smallOrder.entries()) {
          for (const sign of [0, 128]) {
            const encoded = point.slice();
            encoded[31] ^= sign;
            vectors.push({
              name: `small-order public point${index}/sign${sign}`,
              publicKey: encoded,
              signature,
            });
            vectors.push({
              name: `small-order R point${index}/sign${sign}`,
              publicKey,
              signature: changed(signature, 0, encoded),
            });
          }
        }
        // Identity-key equations would accept R=identity,S=0 without strict
        // weak-key/canonical-encoding checks; these are not mere wrong-key tests.
        const identity = smallOrder[1];
        const forged = new Uint8Array(64);
        forged.set(identity);
        for (const [index, point] of [identity, smallOrder[6]].entries()) {
          for (const sign of [0, 128]) {
            const publicPoint = point.slice();
            publicPoint[31] ^= sign;
            vectors.push({
              name: `equation-valid weak-key forgery${index}/sign${sign}`,
              publicKey: publicPoint,
              signature: forged,
            });
          }
        }
        for (
          const [index, point] of [
            smallOrder[6],
            changed(identity, 31, new Uint8Array([128])),
          ].entries()
        ) {
          const signature = new Uint8Array(64);
          signature.set(point);
          vectors.push({
            name: `equation-valid noncanonical R forgery${index}`,
            publicKey: identity,
            signature,
          });
        }
        const input = new Uint8Array(vectors.length * 128);
        for (const [index, vector] of vectors.entries()) {
          input.set(vector.publicKey, index * 128);
          input.set(vector.signature, index * 128 + 32);
          input.set(message, index * 128 + 96);
        }
        const child = new Deno.Command(verifier, {
          stdin: "piped",
          stdout: "piped",
          stderr: "piped",
        }).spawn();
        const writer = child.stdin.getWriter();
        await writer.write(input);
        await writer.close();
        const output = await child.output();
        await Deno.writeFile(
          `${outputDirectory}/p${protocol}-input.bin`,
          input,
        );
        await Deno.writeFile(
          `${outputDirectory}/p${protocol}-stdout.jsonl`,
          output.stdout,
        );
        await Deno.writeFile(
          `${outputDirectory}/p${protocol}-stderr.log`,
          output.stderr,
        );
        assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
        const rows = new TextDecoder().decode(output.stdout).trim().split("\n")
          .map((line) => JSON.parse(line));
        assert(typeof rows[0].sodiumVersion === "string");
        assertEquals(rows.length, vectors.length + 1);
        assertEquals(
          rows.slice(1).map((row) => row.accepted),
          vectors.map((_, index) => index < 2),
        );
        const comparisons: {
          name: string;
          oracle: boolean;
          native: boolean;
        }[] = [];
        for (const [index, vector] of vectors.entries()) {
          assertEquals(rows[index + 1].index, index);
          await env.accounts.configureSigning(owner.address, {
            masterWeight: 0,
            thresholds: { low: 1, medium: 1, high: 1 },
            signers: [{
              key: xdr.SignerKey.signerKeyTypeEd25519(vector.publicKey),
              weight: 1,
            }],
          });
          const wire = tx.toEnvelope().toXdrObject();
          assert(wire.type === 2);
          wire.v1.signatures = [
            new xdr.DecoratedSignature({
              hint: vector.publicKey.slice(-4),
              signature: vector.signature,
            }).toXdrObject(),
          ];
          const envelope = xdr.TransactionEnvelope.fromXdrObject(wire);
          const before = await env.snapshots.capture();
          const actual = await env.transactions.validate(envelope);
          assertEquals(actual.accepted, rows[index + 1].accepted, vector.name);
          comparisons.push({
            name: vector.name,
            oracle: rows[index + 1].accepted,
            native: actual.accepted,
          });
          assertEquals(
            (await env.snapshots.capture()).bytes,
            before.bytes,
            vector.name,
          );
          if (!actual.accepted) {
            const rejected = await env.transactions.apply(envelope);
            assert(rejected.phase === "rejected");
            assertEquals(
              rejected.transactionResult.result.type,
              "txBadAuth",
              vector.name,
            );
            assertEquals(
              (await env.snapshots.capture()).bytes,
              before.bytes,
              vector.name,
            );
          }
        }
        await env.accounts.configureSigning(owner.address, {
          masterWeight: 0,
          thresholds: { low: 1, medium: 1, high: 1 },
          signers: [{
            key: xdr.SignerKey.signerKeyTypeEd25519(publicKey),
            weight: 1,
          }],
        });
        const wire = tx.toEnvelope().toXdrObject();
        assert(wire.type === 2);
        wire.v1.signatures = [
          new xdr.DecoratedSignature({ hint: publicKey.slice(-4), signature })
            .toXdrObject(),
        ];
        const recovered = await env.transactions.apply(
          xdr.TransactionEnvelope.fromXdrObject(wire),
        );
        assert(recovered.phase === "applied" && recovered.success);
        await Deno.writeTextFile(
          `${outputDirectory}/p${protocol}-comparisons.json`,
          JSON.stringify(
            {
              protocol,
              sodiumVersion: rows[0].sodiumVersion,
              inputSha256: hex(sha(input)),
              comparisons,
              signedRecoveryApplied: true,
              coreLedgerCompared: false,
            },
            null,
            2,
          ) + "\n",
        );
      });
    });
  });
}
