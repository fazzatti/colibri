/** Pinned Core Hash-X lengths, weights, real hint collision and mixed matching witnesses. */
import { assert, assertEquals } from "@std/assert";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import { Account, hash, Keypair, TransactionBuilder, xdr } from "stellar-sdk";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";

const config = JSON.parse(await Deno.readTextFile(Deno.args[0])) as {
  synthetic: true;
  protocol: 28 | 29;
  options: CoreEnvOptions;
  outputPath: string;
};
assertEquals(config.synthetic, true);
assertEquals(config.options.protocolVersion, config.protocol);
assertEquals(
  config.options.manifest.sha256,
  "1555378719cc9688a781fd40a749b027a6d3a0316a7bbd2cbe9aa74a80c91ab0",
);
const network = "Colibri Hash-X matching; isolated synthetic ledger only";
const identity = (n: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n));
const ed = identity(211);
const bytes = (hex: string) =>
  Uint8Array.from(hex.match(/../g)!, (byte) => parseInt(byte, 16));
// Deterministic birthday collision, not an assumed hint match. Distinct SHA256
// digests share only the final four hint bytes and remain separate signer keys.
const collisionA = bytes(
  "436f6c6962726920486173682d582068696e7420636f6c6c6973696f6e3a0000f07f",
);
const collisionB = bytes(
  "436f6c6962726920486173682d582068696e7420636f6c6c6973696f6e3a0001feb0",
);
assertEquals(hash(collisionA).slice(-4), hash(collisionB).slice(-4));
assert(
  hash(collisionA).some((byte, index) => byte !== hash(collisionB)[index]),
);
type Proof = "a" | "b" | "ed" | "wrong-preimage" | "wrong-hint";
interface Definition {
  name: string;
  image: Uint8Array;
  threshold: number;
  weight: number;
  collision: boolean;
  ed: boolean;
  preauth: number;
  proofs: Proof[];
  code: "txSuccess" | "txBadAuth" | "txBadAuthExtra";
}
const c = (
  name: string,
  edit: Partial<Omit<Definition, "name">> = {},
): Definition => ({
  name,
  image: new Uint8Array([7]),
  threshold: 1,
  weight: 1,
  collision: false,
  ed: false,
  preauth: 0,
  proofs: ["a"],
  code: "txSuccess",
  ...edit,
});
const definitions: Definition[] = [
  c("empty", { image: new Uint8Array() }),
  c("one-byte"),
  c("maximum64", { image: new Uint8Array(64).fill(91) }),
  c("ed-signature-is-hashx-preimage", {
    image: ed.sign(new Uint8Array(32).fill(91)),
    ed: true,
  }),
  c("wrong-preimage-correct-hint", {
    proofs: ["wrong-preimage"],
    code: "txBadAuth",
  }),
  c("wrong-hint-correct-preimage", {
    proofs: ["wrong-hint"],
    code: "txBadAuth",
  }),
  c("missing-proof", { proofs: [], code: "txBadAuth" }),
  c("zero-weight-removal", { weight: 0, code: "txBadAuth" }),
  c("insufficient-weight1", { threshold: 2, code: "txBadAuth" }),
  c("duplicate-cannot-multiply", {
    threshold: 2,
    proofs: ["a", "a"],
    code: "txBadAuth",
  }),
  c("duplicate-unused", { proofs: ["a", "a"], code: "txBadAuthExtra" }),
  c("sufficient-weight2", { threshold: 2, weight: 2 }),
  c("collision-first", { image: collisionA, collision: true }),
  c("collision-second", { image: collisionA, collision: true, proofs: ["b"] }),
  c("collision-one-proof-is-not-two", {
    image: collisionA,
    collision: true,
    threshold: 2,
    code: "txBadAuth",
  }),
  c("collision-both-proofs", {
    image: collisionA,
    collision: true,
    threshold: 2,
    proofs: ["a", "b"],
  }),
  c("mixed-hashx-ed", { threshold: 2, ed: true, proofs: ["a", "ed"] }),
  c("mixed-ed-hashx", { threshold: 2, ed: true, proofs: ["ed", "a"] }),
  c("mixed-preauth-hashx", { threshold: 2, preauth: 1 }),
  c("preauth-leaves-hashx-unused", { preauth: 1, code: "txBadAuthExtra" }),
];

function options(signer: xdr.Signer | null, threshold?: number) {
  return new xdr.Operation({
    sourceAccount: null,
    body: xdr.OperationBody.setOptions(
      new xdr.SetOptionsOp({
        inflationDest: null,
        clearFlags: null,
        setFlags: null,
        masterWeight: threshold === undefined ? null : 0,
        lowThreshold: threshold ?? null,
        medThreshold: threshold ?? null,
        highThreshold: threshold ?? null,
        homeDomain: signer || threshold !== undefined ? null : "hashx.matching",
        signer,
      }),
    ),
  });
}
function target(owner: Keypair, sequence: bigint, definition: Definition) {
  const tx = new TransactionBuilder(
    new Account(owner.publicKey(), sequence.toString()),
    {
      networkPassphrase: network,
      fee: "100",
    },
  ).addOperation(options(null)).setTimeout(0).build();
  const envelope = tx.toEnvelope();
  assert(envelope.type === "envelopeTypeTx");
  const signatures = definition.proofs.map((kind) => {
    if (kind === "ed") {
      return new xdr.DecoratedSignature({
        hint: ed.signatureHint(),
        signature: ed.sign(tx.hash()),
      });
    }
    const image = kind === "b" ? collisionB : definition.image;
    const hint = hash(image).slice(-4);
    if (kind === "wrong-hint") hint[0] ^= 1;
    return new xdr.DecoratedSignature({
      hint,
      signature: kind === "wrong-preimage" ? new Uint8Array([8]) : image,
    });
  });
  return {
    hash: tx.hash(),
    envelope: xdr.TransactionEnvelope.envelopeTypeTx(
      new xdr.TransactionV1Envelope({ tx: envelope.value.tx, signatures }),
    ),
  };
}

if (Deno.args[1] === "preflight") {
  for (const definition of definitions) {
    const tx = target(identity(120), 42n, definition);
    assert(tx.envelope.type === "envelopeTypeTx");
    assertEquals(
      xdr.TransactionEnvelope.fromXDR(tx.envelope.toXDR()).toXDR(),
      tx.envelope.toXDR(),
    );
    assertEquals(tx.envelope.value.tx.seqNum, 43n);
  }
  console.log(
    `Constructed all${definitions.length} Hash-X boundary/matching groups before Core startup.`,
  );
  Deno.exit(0);
}
const { describe, it } = recordColibriTests(import.meta.url);
describe(`Actual Core Hash-X matching P${config.protocol}`, () => {
  it("matches exact traversal, threshold, duplicate and unused-signature outcomes", async () => {
    const core = await CoreEnv.create({
      ...config.options,
      networkPassphrase: network,
      emitClassicEvents: true,
    });
    const cases: Record<string, unknown>[] = [];
    try {
      await core.upgrade({ baseReserve: 5_000_000 });
      await core.close(BigInt(core.latest().closeTime) + 1n);
      for (const [index, definition] of definitions.entries()) {
        const owner = identity(160 + index);
        await core.createAccount(owner, "1000");
        const key = xdr.LedgerKey.account(
          new xdr.LedgerKeyAccount({ accountId: owner.xdrAccountId() }),
        );
        const initial = (await core.readLedgerEntries([key])).entries[0];
        assert(initial?.data.type === "account");
        const original = target(
          owner,
          initial.data.value.seqNum + 1n,
          definition,
        );
        const signer = new xdr.Signer({
          key: xdr.SignerKey.signerKeyTypeHashX(hash(definition.image)),
          weight: definition.weight,
        });
        // Zero is a real SetOptions add-then-remove, not an invented stored key.
        const signers = [
          ...(definition.weight === 0
            ? [new xdr.Signer({ key: signer.key, weight: 1 })]
            : []),
          signer,
          ...(definition.collision
            ? [
              new xdr.Signer({
                key: xdr.SignerKey.signerKeyTypeHashX(hash(collisionB)),
                weight: 1,
              }),
            ]
            : []),
          ...(definition.ed
            ? [
              new xdr.Signer({
                key: xdr.SignerKey.signerKeyTypeEd25519(ed.rawPublicKey()),
                weight: 1,
              }),
            ]
            : []),
          ...(definition.preauth
            ? [
              new xdr.Signer({
                key: xdr.SignerKey.signerKeyTypePreAuthTx(original.hash),
                weight: definition.preauth,
              }),
            ]
            : []),
        ];
        const setup = core.build(owner, [
          ...signers.map((signer) => options(signer)),
          options(null, definition.threshold),
        ]);
        const configured = await core.submit(setup);
        assertEquals(configured.status, "PENDING", definition.name);
        await core.close(BigInt(core.latest().closeTime) + 1n);
        assertEquals(
          core.transaction(configured.hash).status,
          "SUCCESS",
          definition.name,
        );
        const observed = await core.readLedgerEntries([key]),
          before = observed.entries[0];
        assert(before?.data.type === "account");
        const submitted = await core.submit(original.envelope.toXDR("base64"));
        assertEquals(await core.readLedgerEntries([key]), observed);
        let result: xdr.TransactionResult,
          metadata: string | null = null,
          closedHeader: string | null = null;
        if (definition.code === "txSuccess") {
          assertEquals(submitted.status, "PENDING", definition.name);
          const closed = await core.close(BigInt(core.latest().closeTime) + 1n);
          closedHeader = closed.headerXdr;
          const actual = core.transaction(submitted.hash);
          assert(actual.status !== "NOT_FOUND");
          result = xdr.TransactionResult.fromXDR(actual.resultXdr, "base64");
          metadata = actual.resultMetaXdr;
        } else {
          assertEquals(submitted.status, "ERROR", definition.name);
          assert(submitted.error);
          result = xdr.TransactionResult.fromXDR(submitted.error, "base64");
        }
        assertEquals(result.result.type, definition.code, definition.name);
        const after = (await core.readLedgerEntries([key])).entries[0];
        assert(after);
        if (definition.code !== "txSuccess") {
          assertEquals(after.toXDR(), before.toXDR());
        }
        cases.push({
          name: definition.name,
          definition,
          address: owner.publicKey(),
          admissionHeader: observed.ledger.headerXdr,
          closedHeader,
          before: before.toXDR("base64"),
          after: after.toXDR("base64"),
          envelope: original.envelope.toXDR("base64"),
          result: result.toXDR("base64"),
          metadata,
          included: definition.code === "txSuccess",
        });
        await Deno.writeTextFile(
          config.outputPath,
          JSON.stringify(
            {
              schema: 1,
              protocol: config.protocol,
              network,
              coreRevision: config.options.manifest.provenance?.revision,
              coreSha256: config.options.manifest.sha256,
              cases,
            },
            null,
            2,
          ) + "\n",
        );
      }
      assertEquals(cases.length, definitions.length);
    } finally {
      await core.dispose();
    }
  });
});
