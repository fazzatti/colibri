/** Actual Core Hash-X persistence and later fresh-sequence reuse witnesses. */
import { assert, assertEquals } from "@std/assert";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import {
  Account,
  hash,
  Keypair,
  Operation,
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
const network = "Colibri Hash-X lifecycle; isolated synthetic ledger only";
const preimage = new Uint8Array([0, 1, 2, 3, 255, 0, 19]);
const digest = hash(preimage);
const key = (owner: Keypair) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({
      accountId: owner.xdrAccountId(),
    }),
  );

function transaction(owner: Keypair, sequence: bigint, failure: boolean) {
  const op = new xdr.Operation({
    sourceAccount: null,
    body: xdr.OperationBody.setOptions(
      new xdr.SetOptionsOp({
        inflationDest: null,
        clearFlags: null,
        setFlags: null,
        masterWeight: null,
        lowThreshold: null,
        medThreshold: null,
        highThreshold: null,
        homeDomain: failure ? "hashx.must-rollback" : "hashx.reused",
        signer: failure
          ? new xdr.Signer({
            key: xdr.SignerKey.signerKeyTypeEd25519(
              Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(119))
                .rawPublicKey(),
            ),
            weight: 1,
          })
          : null,
      }),
    ),
  });
  const tx = new TransactionBuilder(
    new Account(owner.publicKey(), sequence.toString()),
    { networkPassphrase: network, fee: "100" },
  ).addOperation(op).setTimeout(0).build().toEnvelope();
  assert(tx.type === "envelopeTypeTx");
  return xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({
      tx: tx.value.tx,
      signatures: [
        new xdr.DecoratedSignature({
          hint: digest.slice(-4),
          signature: preimage,
        }),
      ],
    }),
  );
}

if (Deno.args[1] === "preflight") {
  for (const failure of [false, true]) {
    const owner = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(117));
    const first = transaction(owner, 42n, failure);
    const next = transaction(owner, 43n, false);
    assert(first.type === "envelopeTypeTx" && next.type === "envelopeTypeTx");
    assertEquals(
      first.value.signatures[0].toXDR(),
      next.value.signatures[0].toXDR(),
    );
    assertEquals(first.value.tx.seqNum, 43n);
    assertEquals(next.value.tx.seqNum, 44n);
    assertEquals(
      xdr.TransactionEnvelope.fromXDR(first.toXDR()).toXDR(),
      first.toXDR(),
    );
    assertEquals(first.value.tx.operations[0].body.type, "setOptions");
  }
  console.log("Prepared two Hash-X lifecycle pairs; no Core process started.");
  Deno.exit(0);
}

const { describe, it } = recordColibriTests(import.meta.url);
describe(`Actual Core Hash-X reuse P${config.protocol}`, () => {
  it("retains the signer after success/failure and reuses the same preimage at a new sequence", async () => {
    const core = await CoreEnv.create({
      ...config.options,
      networkPassphrase: network,
      emitClassicEvents: true,
    });
    const cases: Record<string, unknown>[] = [];
    const save = () =>
      Deno.writeTextFile(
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
    try {
      await core.upgrade({ baseReserve: 5_000_000 });
      await core.close(BigInt(core.latest().closeTime) + 1n);
      for (const failure of [false, true]) {
        const owner = Keypair.fromRawEd25519Seed(
          new Uint8Array(32).fill(failure ? 118 : 117),
        );
        // Three base reserves plus enough for setup and both target fees.
        // A fourth reserve for the attempted extra signer is unaffordable.
        await core.createAccount(owner, "1.50004");
        const setup = core.build(owner, [Operation.setOptions({
          masterWeight: 0,
          lowThreshold: 1,
          medThreshold: 1,
          highThreshold: 1,
          signer: { sha256Hash: digest, weight: 1 },
        })]);
        const configured = await core.submit(setup);
        assertEquals(configured.status, "PENDING");
        await core.close(BigInt(core.latest().closeTime) + 1n);
        assertEquals(core.transaction(configured.hash).status, "SUCCESS");
        const steps: Record<string, unknown>[] = [];
        const idleCloses: string[] = [];
        const expiredReplays: Record<string, unknown>[] = [];
        cases.push({
          name: failure ? "included-failure" : "success",
          steps,
          idleCloses,
          expiredReplays,
        });
        for (const index of [0, 1]) {
          const admission = await core.readLedgerEntries([key(owner)]);
          const before = admission.entries[0];
          assert(before?.data.type === "account");
          const firstSigners = before.data.value.signers.map((signer) =>
            signer.toXDR("base64")
          );
          const envelope = transaction(
            owner,
            before.data.value.seqNum,
            index === 0 && failure,
          );
          const submitted = await core.submit(envelope.toXDR("base64"));
          assertEquals(submitted.status, "PENDING");
          assertEquals(await core.readLedgerEntries([key(owner)]), admission);
          const closed = await core.close(BigInt(core.latest().closeTime) + 1n);
          const actual = core.transaction(submitted.hash);
          assert(actual.status !== "NOT_FOUND");
          assertEquals(
            actual.status,
            index === 0 && failure ? "FAILED" : "SUCCESS",
          );
          const after = (await core.readLedgerEntries([key(owner)])).entries[0];
          assert(after?.data.type === "account");
          assertEquals(
            after.data.value.signers.map((signer) => signer.toXDR("base64")),
            firstSigners,
          );
          assertEquals(
            after.data.value.numSubEntries,
            before.data.value.numSubEntries,
          );
          assertEquals(after.data.value.seqNum, before.data.value.seqNum + 1n);
          assertEquals(
            before.data.value.balance - after.data.value.balance,
            100n,
          );
          const replay = await core.submit(envelope.toXDR("base64"));
          assert(replay.status !== "PENDING");
          assertEquals(
            (await core.readLedgerEntries([key(owner)])).entries[0]?.toXDR(),
            after.toXDR(),
          );
          steps.push({
            index,
            address: owner.publicKey(),
            admissionHeader: admission.ledger.headerXdr,
            closedHeader: closed.headerXdr,
            before: before.toXDR("base64"),
            after: after.toXDR("base64"),
            envelope: envelope.toXDR("base64"),
            result: actual.resultXdr,
            metadata: actual.resultMetaXdr,
            status: actual.status,
            replay,
          });
          await save();
        }
        const settled = (await core.readLedgerEntries([key(owner)])).entries[0];
        assert(settled);
        // Pinned HerderImpl.cpp uses a ten-ledger ban for applied hashes.
        // Preserve those TRY_AGAIN_LATER observations above; do not count them
        // as protocol rejection. Close eleven empty ledgers for the boundary.
        for (let index = 0; index < 11; index++) {
          const closed = await core.close(BigInt(core.latest().closeTime) + 1n);
          assertEquals(
            xdr.LedgerCloseMeta.fromXDR(closed.metadataXdr, "base64").value
              .txProcessing.length,
            0,
          );
          idleCloses.push(closed.headerXdr);
        }
        assertEquals(
          (await core.readLedgerEntries([key(owner)])).entries[0]?.toXDR(),
          settled.toXDR(),
        );
        for (const step of steps) {
          assert(typeof step.envelope === "string");
          const replay = await core.submit(step.envelope);
          assertEquals(replay.status, "ERROR");
          assert(replay.error);
          const result = xdr.TransactionResult.fromXDR(replay.error, "base64");
          assertEquals(result.result.type, "txBadSeq");
          assertEquals(
            (await core.readLedgerEntries([key(owner)])).entries[0]?.toXDR(),
            settled.toXDR(),
          );
          expiredReplays.push({ index: step.index, ...replay });
        }
        await save();
      }
      assertEquals(cases.length, 2);
    } finally {
      await core.dispose();
    }
  });
});
