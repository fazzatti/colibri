/** Pinned Core signer traversal/weight and duplicate/unused payload witnesses. */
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
const network = "Colibri mixed payload signers; isolated synthetic ledger only";
const identity = (n: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n));
const ed = identity(211),
  payloadSigner = identity(212),
  unrelated = identity(213);
const payload = new Uint8Array([1, 3, 5, 7]);
const preimage = new Uint8Array([2, 4, 6, 8]);
const hashx = hash(preimage);
const payloadKey = xdr.SignerKey.signerKeyTypeEd25519SignedPayload(
  new xdr.SignerKeyEd25519SignedPayload({
    ed25519: payloadSigner.rawPublicKey(),
    payload,
  }),
);
const definitions = [
  {
    name: "all-three",
    threshold: 3,
    preauth: 0,
    proofs: ["hashx", "ed", "payload"],
    code: "txSuccess",
  },
  {
    name: "reversed-three",
    threshold: 3,
    preauth: 0,
    proofs: ["payload", "ed", "hashx"],
    code: "txSuccess",
  },
  {
    name: "missing-payload",
    threshold: 3,
    preauth: 0,
    proofs: ["hashx", "ed"],
    code: "txBadAuth",
  },
  {
    name: "duplicate-payload-unused",
    threshold: 3,
    preauth: 0,
    proofs: ["hashx", "ed", "payload", "payload"],
    code: "txBadAuthExtra",
  },
  {
    name: "duplicate-cannot-multiply",
    threshold: 3,
    preauth: 0,
    proofs: ["payload", "payload", "payload"],
    code: "txBadAuth",
  },
  {
    name: "threshold-leaves-unused",
    threshold: 2,
    preauth: 0,
    proofs: ["hashx", "ed", "payload"],
    code: "txBadAuthExtra",
  },
  {
    name: "preauth-leaves-unused",
    threshold: 3,
    preauth: 3,
    proofs: ["hashx", "ed", "payload"],
    code: "txBadAuthExtra",
  },
  {
    name: "preauth-without-proof",
    threshold: 3,
    preauth: 3,
    proofs: [],
    code: "txSuccess",
  },
  {
    name: "preauth-and-three",
    threshold: 4,
    preauth: 1,
    proofs: ["hashx", "ed", "payload"],
    code: "txSuccess",
  },
  {
    name: "missing-ed",
    threshold: 3,
    preauth: 0,
    proofs: ["hashx", "payload"],
    code: "txBadAuth",
  },
  {
    name: "unrelated-unused",
    threshold: 3,
    preauth: 0,
    proofs: ["hashx", "ed", "payload", "unrelated"],
    code: "txBadAuthExtra",
  },
  {
    name: "payload-signs-wrong-domain",
    threshold: 3,
    preauth: 0,
    proofs: ["hashx", "ed", "wrong-domain"],
    code: "txBadAuth",
  },
  {
    name: "payload-wrong-key",
    threshold: 3,
    preauth: 0,
    proofs: ["hashx", "ed", "wrong-key"],
    code: "txBadAuth",
  },
  {
    name: "payload-wrong-bytes",
    threshold: 3,
    preauth: 0,
    proofs: ["hashx", "ed", "wrong-bytes"],
    code: "txBadAuth",
  },
  {
    name: "payload-wrong-hint",
    threshold: 3,
    preauth: 0,
    proofs: ["hashx", "ed", "wrong-hint"],
    code: "txBadAuth",
  },
  {
    name: "payload-wrong-signature",
    threshold: 3,
    preauth: 0,
    proofs: ["hashx", "ed", "wrong-signature"],
    code: "txBadAuth",
  },
] as const;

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
        homeDomain: signer || threshold !== undefined ? null : "payload.mixed",
        signer,
      }),
    ),
  });
}
function target(
  owner: Keypair,
  sequence: bigint,
  definition: typeof definitions[number],
) {
  const tx = new TransactionBuilder(
    new Account(owner.publicKey(), sequence.toString()),
    {
      networkPassphrase: network,
      fee: "100",
    },
  ).addOperation(options(null)).setTimeout(0).build();
  const envelope = tx.toEnvelope();
  assert(envelope.type === "envelopeTypeTx");
  const hint = payloadSigner.signatureHint();
  for (let i = 0; i < 4; i++) hint[i] ^= payload[i];
  const signatures = definition.proofs.map((kind) => {
    if (kind === "hashx") {
      return new xdr.DecoratedSignature({
        hint: hashx.slice(-4),
        signature: preimage,
      });
    }
    if (kind === "ed" || kind === "unrelated") {
      const key = kind === "ed" ? ed : unrelated;
      return new xdr.DecoratedSignature({
        hint: key.signatureHint(),
        signature: key.sign(tx.hash()),
      });
    }
    const actualHint = hint.slice();
    if (kind === "wrong-hint") actualHint[0] ^= 1;
    const message = kind === "wrong-domain"
      ? tx.hash()
      : kind === "wrong-bytes"
      ? new Uint8Array([8, 6, 4, 2])
      : payload;
    const signer = kind === "wrong-key" ? unrelated : payloadSigner;
    return new xdr.DecoratedSignature({
      hint: actualHint,
      signature: kind === "wrong-signature"
        ? new Uint8Array(64)
        : signer.sign(message),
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
    `Constructed all${definitions.length} mixed-mechanism groups before Core startup.`,
  );
  Deno.exit(0);
}
const { describe, it } = recordColibriTests(import.meta.url);
describe(`Actual Core mixed payload signers P${config.protocol}`, () => {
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
        const owner = identity(120 + index);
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
        const signers = [
          new xdr.Signer({
            key: xdr.SignerKey.signerKeyTypeEd25519(ed.rawPublicKey()),
            weight: 1,
          }),
          new xdr.Signer({
            key: xdr.SignerKey.signerKeyTypeHashX(hashx),
            weight: 1,
          }),
          new xdr.Signer({ key: payloadKey, weight: 1 }),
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
