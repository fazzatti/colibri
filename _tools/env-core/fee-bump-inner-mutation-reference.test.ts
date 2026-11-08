/** Core before/after controls for the signed full inner envelope in an outer fee-bump domain. */
import { assert, assertEquals } from "@std/assert";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import {
  Account,
  FeeBumpTransaction,
  Keypair,
  Operation,
  Transaction,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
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
const network = "Colibri signed-inner mutation; isolated synthetic ledger only";
const key = (n: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n));
const definitions = [
  {
    name: "body-change-retains-both-stale-proofs",
    body: true,
    inner: false,
    outer: false,
    flip: false,
    code: "txBadAuth",
  },
  {
    name: "body-change-renews-inner-only",
    body: true,
    inner: true,
    outer: false,
    flip: false,
    code: "txBadAuth",
  },
  {
    name: "inner-proof-change-retains-outer",
    body: false,
    inner: false,
    outer: false,
    flip: true,
    code: "txBadAuth",
  },
  {
    name: "inner-proof-change-renews-outer",
    body: false,
    inner: false,
    outer: true,
    flip: true,
    code: "txFeeBumpInnerFailed",
  },
  {
    name: "body-change-renews-both-proofs",
    body: true,
    inner: true,
    outer: true,
    flip: false,
    code: "txFeeBumpInnerSuccess",
  },
] as const;
type Definition = typeof definitions[number];
function build(
  source: Keypair,
  payer: Keypair,
  sequence: bigint,
  definition: Definition,
) {
  const inner = new TransactionBuilder(
    new Account(source.publicKey(), sequence.toString()),
    { networkPassphrase: network, fee: "100" },
  ).addOperation(Operation.setOptions({ homeDomain: "original" })).setTimeout(0)
    .build();
  inner.sign(source);
  const original = TransactionBuilder.buildFeeBumpTransaction(
    payer,
    "100",
    inner,
    network,
  );
  original.sign(payer);
  const raw = original.toEnvelope();
  assert(raw.type === "envelopeTypeTxFeeBump");
  const object = raw.value.tx.innerTx.value.tx.toXdrObject();
  if (definition.body) {
    assert(object.operations[0].body.type === 5);
    const changedOperation = Operation.setOptions({ homeDomain: "changed" });
    assert(changedOperation.body.type === "setOptions");
    object.operations[0].body.setOptionsOp.homeDomain =
      changedOperation.body.value.homeDomain;
  }
  const body = xdr.Transaction.fromXdrObject(object);
  let proofs = raw.value.tx.innerTx.value.signatures.map((s) =>
    new xdr.DecoratedSignature({
      hint: s.hint.toBytes().slice(),
      signature: s.signature.toBytes().slice(),
    })
  );
  const bare = new Transaction(
    xdr.TransactionEnvelope.envelopeTypeTx(
      new xdr.TransactionV1Envelope({ tx: body, signatures: [] }),
    ),
    network,
  );
  if (definition.inner) {
    bare.sign(source);
    const signed = bare.toEnvelope();
    assert(signed.type === "envelopeTypeTx");
    proofs = signed.value.signatures;
  }
  if (definition.flip) {
    const changed = proofs[0].signature.toBytes().slice();
    changed[0] ^= 1;
    proofs[0] = new xdr.DecoratedSignature({
      hint: proofs[0].hint,
      signature: changed,
    });
  }
  const wrapped = xdr.FeeBumpTransaction.fromXdrObject({
    ...raw.value.tx.toXdrObject(),
    innerTx: {
      type: 2,
      v1: new xdr.TransactionV1Envelope({ tx: body, signatures: proofs })
        .toXdrObject(),
    },
  });
  const mutated = new FeeBumpTransaction(
    xdr.TransactionEnvelope.envelopeTypeTxFeeBump(
      new xdr.FeeBumpTransactionEnvelope({
        tx: wrapped,
        signatures: definition.outer ? [] : raw.value.signatures,
      }),
    ),
    network,
  );
  if (definition.outer) mutated.sign(payer);
  assertEquals(
    payer.verify(original.hash(), original.signatures[0].signature),
    true,
  );
  assertEquals(
    payer.verify(mutated.hash(), mutated.signatures[0].signature),
    definition.outer,
  );
  assertEquals(
    source.verify(bare.hash(), proofs[0].signature),
    !definition.flip && (!definition.body || definition.inner),
  );
  assert(original.toXDR() !== mutated.toXDR());
  if (!definition.outer) {
    assertEquals(
      mutated.toEnvelope().value.signatures.map((s) => s.toXDR()),
      raw.value.signatures.map((s) => s.toXDR()),
    );
  }
  return { original, mutated };
}
if (Deno.args[1] === "preflight") {
  for (const definition of definitions) {
    const pair = build(key(190), key(191), 42n, definition);
    assertEquals(
      xdr.TransactionEnvelope.fromXDR(pair.mutated.toEnvelope().toXDR())
        .toXDR(),
      pair.mutated.toEnvelope().toXDR(),
    );
  }
  console.log(
    "Prepared5full inner-body/proof mutations and independently verified renewed/retained signatures before Core.",
  );
  Deno.exit(0);
}
const { describe, it } = recordColibriTests(import.meta.url);
describe(`Actual Core full-inner mutation P${config.protocol}`, () => {
  it("checks original positive, stale outer rejection, valid-outer bad-inner and renewed positive on exact replay", async () => {
    const cases: Record<string, unknown>[] = [];
    for (const [index, definition] of definitions.entries()) {
      let core: CoreEnv | undefined;
      try {
        core = await CoreEnv.create({
          ...config.options,
          networkPassphrase: network,
          emitClassicEvents: true,
        });
        await core.upgrade({ baseReserve: 5_000_000 });
        await core.close(BigInt(core.latest().closeTime) + 1n);
        const source = key(190 + index * 2),
          payer = key(191 + index * 2),
          owners = [source, payer];
        for (const owner of owners) await core.createAccount(owner, "1000");
        const keys = owners.map((owner) =>
          xdr.LedgerKey.account(
            new xdr.LedgerKeyAccount({ accountId: owner.xdrAccountId() }),
          )
        );
        const before = await core.readLedgerEntries(keys);
        const sourceEntry = before.entries[0];
        assert(sourceEntry?.data.type === "account");
        const accounts = (entries: readonly (xdr.LedgerEntry | null)[]) =>
          entries.map((entry, i) => {
            assert(entry);
            return {
              address: owners[i].publicKey(),
              entry: entry.toXDR("base64"),
            };
          });
        const pair = build(
          source,
          payer,
          sourceEntry.data.value.seqNum,
          definition,
        );
        const checkpoint = await core.checkpoint();
        const positive = await core.submit(pair.original.toXDR());
        assertEquals(positive.status, "PENDING");
        assertEquals(await core.readLedgerEntries(keys), before);
        await core.close(BigInt(core.latest().closeTime) + 1n);
        const baseline = core.transaction(positive.hash);
        assert(baseline.status === "SUCCESS");
        await core.dispose();
        core = undefined;
        core = await CoreEnv.fromCheckpoint(checkpoint, config.options);
        assertEquals(core.latest().id, checkpoint.ledgerHash);
        assertEquals(await core.readLedgerEntries(keys), before);
        const wire = pair.mutated.toXDR();
        const submitted = await core.submit(wire);
        assertEquals(await core.readLedgerEntries(keys), before);
        let result: xdr.TransactionResult,
          metadata: string | null = null,
          closedHeader: string | null = null;
        const included = definition.code === "txFeeBumpInnerSuccess";
        if (included) {
          assertEquals(submitted.status, "PENDING");
          const closed = await core.close(BigInt(core.latest().closeTime) + 1n);
          closedHeader = closed.headerXdr;
          const actual = core.transaction(submitted.hash);
          assert(actual.status === "SUCCESS");
          result = xdr.TransactionResult.fromXDR(actual.resultXdr, "base64");
          metadata = actual.resultMetaXdr;
        } else {
          assertEquals(submitted.status, "ERROR");
          assert(submitted.error);
          result = xdr.TransactionResult.fromXDR(submitted.error, "base64");
        }
        assertEquals(result.result.type, definition.code);
        if (result.result.type === "txFeeBumpInnerFailed") {
          assertEquals(result.result.value.result.result.type, "txBadAuth");
        }
        const after = await core.readLedgerEntries(keys);
        if (!included) assertEquals(after, before);
        cases.push({
          name: definition.name,
          definition,
          accountsBefore: accounts(before.entries),
          accountsAfter: accounts(after.entries),
          admissionHeader: before.ledger.headerXdr,
          closedHeader,
          envelope: wire,
          result: result.toXDR("base64"),
          metadata,
          included,
          originalEnvelope: pair.original.toXDR(),
          baselineResult: baseline.resultXdr,
          baselineMetadata: baseline.resultMetaXdr,
          checkpointHash: checkpoint.ledgerHash,
          baselineCoreSuccess: true,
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
      } finally {
        await core?.dispose();
      }
    }
  });
});
