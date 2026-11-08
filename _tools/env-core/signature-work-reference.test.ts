/** Actual Core verification-work edges, with collision lookup paths from pinned source. */
import { assert, assertEquals } from "@std/assert";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import {
  Account,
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
const network = "Colibri signature work edges; isolated synthetic ledger only";
const identity = (n: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n));
const shared = Array.from({ length: 10 }, (_, n) => identity(230 + n)).find((
  key,
) => key.rawPublicKey()[0] > 0 && key.rawPublicKey()[0] < 255)!;
assert(shared);
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const definitions = [
  {
    name: "below999",
    rank: 5,
    clean: false,
    requiredLookups: 999,
    code: "txBadAuthExtra",
  },
  {
    name: "at1000",
    rank: 6,
    clean: false,
    requiredLookups: 1000,
    code: "txBadAuthExtra",
  },
  {
    name: "above1001",
    rank: 7,
    clean: false,
    requiredLookups: 1001,
    code: "txFailed",
  },
  {
    name: "clean-shared-key",
    rank: 7,
    clean: true,
    requiredLookups: 47,
    code: "txSuccess",
  },
] as const;
function keys(count: number, rank: number): Uint8Array[] {
  const publicKey = shared.rawPublicKey();
  const other = (before: boolean, index: number) => {
    const bytes = publicKey.slice();
    bytes.fill(before ? 0 : 255, 0, 28);
    bytes[27] = index + 1;
    return bytes;
  };
  const result = [
    ...Array.from({ length: rank - 1 }, (_, i) => other(true, i)),
    publicKey,
    ...Array.from({ length: count - rank }, (_, i) => other(false, i)),
  ].sort((a, b) => hex(a) < hex(b) ? -1 : hex(a) > hex(b) ? 1 : 0);
  assertEquals(new Set(result.map(hex)).size, count);
  assertEquals(hex(result[rank - 1]), hex(publicKey));
  return result;
}
function target(
  source: Keypair,
  actor: Keypair,
  sequence: bigint,
  clean: boolean,
) {
  const tx = new TransactionBuilder(
    new Account(source.publicKey(), sequence.toString()),
    { fee: "100", networkPassphrase: network },
  )
    .addOperation(Operation.setOptions({ homeDomain: "budget.source" }))
    .addOperation(
      Operation.setOptions({
        source: actor.publicKey(),
        homeDomain: "budget.actor",
      }),
    )
    .setTimeout(0).build();
  const original = tx.toEnvelope();
  assert(original.type === "envelopeTypeTx");
  const hint = shared.signatureHint(), wrongHint = hint.slice();
  wrongHint[0] ^= 0x80;
  const signatures = clean ? [] : [
    ...Array.from({ length: 18 }, (_, index) => {
      const bad = new Uint8Array(64);
      bad[0] = index + 1;
      assertEquals(shared.verify(tx.hash(), bad), false);
      return new xdr.DecoratedSignature({ hint, signature: bad });
    }),
    new xdr.DecoratedSignature({
      hint: wrongHint,
      signature: new Uint8Array(64),
    }),
  ];
  signatures.push(
    new xdr.DecoratedSignature({ hint, signature: shared.sign(tx.hash()) }),
  );
  return xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({ tx: original.value.tx, signatures }),
  );
}
if (Deno.args[1] === "preflight") {
  keys(20, 20);
  for (const definition of definitions) {
    keys(13, definition.rank);
    const envelope = target(
      identity(140),
      identity(141),
      42n,
      definition.clean,
    );
    assert(envelope.type === "envelopeTypeTx");
    assertEquals(envelope.value.signatures.length, definition.clean ? 1 : 20);
    assertEquals(envelope.value.tx.operations.length, 2);
    assertEquals(envelope.value.tx.fee, 200);
    assertEquals(
      definition.requiredLookups,
      definition.clean
        ? 40 + definition.rank
        : 2 * (18 * 20 + 20) + 18 * 13 + definition.rank,
    );
    assertEquals(
      xdr.TransactionEnvelope.fromXDR(envelope.toXDR()).toXDR(),
      envelope.toXDR(),
    );
  }
  console.log(
    "Constructed999/1000/1001 calculated lookup paths and clean shared-key control. No Core process.",
  );
  Deno.exit(0);
}
const { describe, it } = recordColibriTests(import.meta.url);
describe(`Actual Core signature work P${config.protocol}`, () => {
  it("matches calculated limit edges under shared-account checks and colliding hints", async () => {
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
        const source = identity(140 + index * 2),
          actor = identity(141 + index * 2);
        const owners = [source, actor];
        for (const [position, owner] of owners.entries()) {
          await core.createAccount(owner, "1000");
          const members = keys(
            position === 0 ? 20 : 13,
            position === 0 ? 20 : definition.rank,
          );
          // Store the exact colliding dummy keys; no signing authority is
          // assumed for them. Only the shared real key has a private key.
          const operations = members.map((raw) =>
            new xdr.Operation({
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
                  homeDomain: null,
                  signer: new xdr.Signer({
                    key: xdr.SignerKey.signerKeyTypeEd25519(raw),
                    weight: 1,
                  }),
                }),
              ),
            })
          );
          operations.push(
            Operation.setOptions({
              masterWeight: 0,
              lowThreshold: 1,
              medThreshold: 1,
              highThreshold: 1,
            }),
          );
          const setup = await core.submit(core.build(owner, operations));
          assertEquals(setup.status, "PENDING");
          await core.close(BigInt(core.latest().closeTime) + 1n);
          assertEquals(core.transaction(setup.hash).status, "SUCCESS");
        }
        const ledgerKeys = owners.map((owner) =>
          xdr.LedgerKey.account(
            new xdr.LedgerKeyAccount({ accountId: owner.xdrAccountId() }),
          )
        );
        const before = await core.readLedgerEntries(ledgerKeys);
        const sourceBefore = before.entries[0];
        assert(sourceBefore?.data.type === "account");
        for (const [position, entry] of before.entries.entries()) {
          assert(entry?.data.type === "account");
          const signers = entry.data.value.signers;
          assertEquals(signers.length, position === 0 ? 20 : 13);
          assertEquals(
            signers.findIndex((signer) =>
              signer.key.type === "signerKeyTypeEd25519" &&
              hex(signer.key.value.toBytes()) === hex(shared.rawPublicKey())
            ),
            position === 0 ? 19 : definition.rank - 1,
          );
        }
        const envelope = target(
          source,
          actor,
          sourceBefore.data.value.seqNum,
          definition.clean,
        );
        const submitted = await core.submit(envelope.toXDR("base64"));
        assertEquals(await core.readLedgerEntries(ledgerKeys), before);
        let result: xdr.TransactionResult,
          metadata: string | null = null,
          closedHeader: string | null = null;
        if (definition.clean) {
          assertEquals(submitted.status, "PENDING");
          const closed = await core.close(BigInt(core.latest().closeTime) + 1n);
          closedHeader = closed.headerXdr;
          const actual = core.transaction(submitted.hash);
          assert(actual.status === "SUCCESS");
          result = xdr.TransactionResult.fromXDR(actual.resultXdr, "base64");
          metadata = actual.resultMetaXdr;
        } else {
          assertEquals(submitted.status, "ERROR", definition.name);
          assert(submitted.error);
          result = xdr.TransactionResult.fromXDR(submitted.error, "base64");
        }
        assertEquals(result.result.type, definition.code, definition.name);
        const after = await core.readLedgerEntries(ledgerKeys);
        if (!definition.clean) assertEquals(after, before);
        const accountsBefore = before.entries.map((entry, index) => ({
          address: owners[index].publicKey(),
          entry: entry!.toXDR("base64"),
        }));
        const accountsAfter = after.entries.map((entry, index) => ({
          address: owners[index].publicKey(),
          entry: entry!.toXDR("base64"),
        }));
        cases.push({
          name: definition.name,
          definition,
          address: source.publicKey(),
          before: accountsBefore[0].entry,
          after: accountsAfter[0].entry,
          accountsBefore,
          accountsAfter,
          admissionHeader: before.ledger.headerXdr,
          closedHeader,
          envelope: envelope.toXDR("base64"),
          result: result.toXDR("base64"),
          metadata,
          included: definition.clean,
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
              counterAttribution:
                "Required lookup paths calculated from pinned SignatureChecker traversal; no instrumented Core per-transaction counter is claimed",
              cases,
            },
            null,
            2,
          ) + "\n",
        );
      }
    } finally {
      await core.dispose();
    }
  });
});
