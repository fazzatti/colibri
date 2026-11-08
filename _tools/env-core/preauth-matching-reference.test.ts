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
const network =
  "Colibri preauth matching and lifecycle; isolated synthetic ledger only";
const identity = (n: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n));
const ed = identity(211), payloadSigner = identity(212);
const payload = new Uint8Array([1, 3, 5, 7]);
const preimage = new Uint8Array([2, 4, 6, 8]);
const hashx = hash(preimage);
const payloadKey = xdr.SignerKey.signerKeyTypeEd25519SignedPayload(
  new xdr.SignerKeyEd25519SignedPayload({
    ed25519: payloadSigner.rawPublicKey(),
    payload,
  }),
);
interface Definition {
  name: string;
  threshold: number;
  preauth: number;
  wrongHash?: boolean;
  remove?: boolean;
  proof: "ed" | "hashx" | "payload" | null;
  code: "txSuccess" | "txBadAuth" | "txFailed";
  lowReserve?: boolean;
}
const definitions: Definition[] = [
  {
    name: "matching-weight2-unsigned",
    threshold: 2,
    preauth: 2,
    proof: null,
    code: "txSuccess",
  },
  {
    name: "wrong-hash-unsigned",
    threshold: 2,
    preauth: 2,
    proof: null,
    wrongHash: true,
    code: "txBadAuth",
  },
  {
    name: "insufficient-weight1",
    threshold: 2,
    preauth: 1,
    proof: null,
    code: "txBadAuth",
  },
  {
    name: "zero-weight-canonical-removal",
    threshold: 1,
    preauth: 1,
    proof: null,
    remove: true,
    code: "txBadAuth",
  },
  ...(["ed", "hashx", "payload"] as const).flatMap((proof) => [
    {
      name: "mixed-" + proof + "-sufficient",
      threshold: 2,
      preauth: 1,
      proof,
      code: "txSuccess" as const,
    },
    {
      name: "mixed-" + proof + "-insufficient",
      threshold: 3,
      preauth: 1,
      proof,
      code: "txBadAuth" as const,
    },
  ]),
  {
    name: "included-second-signer-low-reserve",
    threshold: 1,
    preauth: 1,
    proof: null,
    code: "txFailed",
    lowReserve: true,
  },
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
        homeDomain: signer || threshold !== undefined ? null : "payload.mixed",
        signer,
      }),
    ),
  });
}
function target(owner: Keypair, sequence: bigint, definition: Definition) {
  let builder = new TransactionBuilder(
    new Account(owner.publicKey(), sequence.toString()),
    { networkPassphrase: network, fee: "100" },
  );
  if (definition.lowReserve) {
    for (const n of [217, 218]) {
      builder = builder.addOperation(
        options(
          new xdr.Signer({
            key: xdr.SignerKey.signerKeyTypeEd25519(identity(n).rawPublicKey()),
            weight: 1,
          }),
        ),
      );
    }
  } else builder = builder.addOperation(options(null));
  const tx = builder.setTimeout(0).build(), envelope = tx.toEnvelope();
  assert(envelope.type === "envelopeTypeTx");
  const proof = definition.proof;
  const hint = payloadSigner.signatureHint();
  for (let i = 0; i < 4; i++) hint[i] ^= payload[i];
  const signatures = proof === null ? [] : [
    proof === "ed"
      ? new xdr.DecoratedSignature({
        hint: ed.signatureHint(),
        signature: ed.sign(tx.hash()),
      })
      : proof === "hashx"
      ? new xdr.DecoratedSignature({
        hint: hashx.slice(-4),
        signature: preimage,
      })
      : new xdr.DecoratedSignature({
        hint,
        signature: payloadSigner.sign(payload),
      }),
  ];
  return {
    hash: tx.hash(),
    envelope: xdr.TransactionEnvelope.envelopeTypeTx(
      new xdr.TransactionV1Envelope({ tx: envelope.value.tx, signatures }),
    ),
  };
}
function configuredSigners(
  original: ReturnType<typeof target>,
  definition: Definition,
) {
  const preauthKey = xdr.SignerKey.signerKeyTypePreAuthTx(
    definition.wrongHash ? hash(original.hash) : original.hash,
  );
  const signers = [
    new xdr.Signer({ key: preauthKey, weight: definition.preauth }),
  ];
  if (definition.remove) {
    signers.push(new xdr.Signer({ key: preauthKey, weight: 0 }));
  }
  if (definition.proof) {
    const key = definition.proof === "ed"
      ? xdr.SignerKey.signerKeyTypeEd25519(ed.rawPublicKey())
      : definition.proof === "hashx"
      ? xdr.SignerKey.signerKeyTypeHashX(hashx)
      : payloadKey;
    signers.push(new xdr.Signer({ key, weight: 1 }));
  }
  return [
    ...signers.map((s) => options(s)),
    options(null, definition.threshold),
  ];
}
if (Deno.args[1] === "preflight") {
  for (const definition of definitions) {
    const original = target(identity(120), 42n, definition);
    assertEquals(
      xdr.TransactionEnvelope.fromXDR(original.envelope.toXDR()).toXDR(),
      original.envelope.toXDR(),
    );
    for (const op of configuredSigners(original, definition)) {
      assertEquals(xdr.Operation.fromXDR(op.toXDR()).toXDR(), op.toXDR());
    }
  }
  console.log(
    "Constructed all11preauth target/setup bodies, signed mixed proofs and low-reserve rollback vector before Core startup.",
  );
  Deno.exit(0);
}
const { describe, it } = recordColibriTests(import.meta.url);
describe(`Actual Core preauth matching and lifecycle P${config.protocol}`, () => {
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
        await core.createAccount(
          owner,
          definition.lowReserve ? "1.50004" : "1000",
        );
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
        const setup = core.build(
          owner,
          configuredSigners(original, definition),
        );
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
        if (definition.code !== "txBadAuth") {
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
        if (definition.code === "txBadAuth") {
          assertEquals(after.toXDR(), before.toXDR());
        }
        if (definition.lowReserve) {
          assert(after.data.type === "account");
          assertEquals(after.data.value.signers.length, 0);
          assertEquals(after.data.value.numSubEntries, 0);
          assertEquals(after.data.value.seqNum, before.data.value.seqNum + 1n);
          assertEquals(
            before.data.value.balance - after.data.value.balance,
            200n,
          );
          assertEquals(result.feeCharged, 200n);
        } else if (definition.code === "txSuccess") {
          assert(after.data.type === "account");
          assert(
            after.data.value.signers.every((s) =>
              s.key.type !== "signerKeyTypePreAuthTx"
            ),
          );
          assertEquals(
            after.data.value.numSubEntries,
            before.data.value.numSubEntries - 1,
          );
        }
        cases.push({
          name: definition.name,
          definition: {
            ...definition,
            proofs: definition.proof ? [definition.proof] : [],
          },
          address: owner.publicKey(),
          admissionHeader: observed.ledger.headerXdr,
          closedHeader,
          before: before.toXDR("base64"),
          after: after.toXDR("base64"),
          envelope: original.envelope.toXDR("base64"),
          result: result.toXDR("base64"),
          metadata,
          included: definition.code !== "txBadAuth",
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
