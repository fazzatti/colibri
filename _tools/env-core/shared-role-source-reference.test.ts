/** Actual Core: one decorated proof can satisfy distinct account requirements, never multiply weight. */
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
const network =
  "Colibri shared source-role proofs; isolated synthetic ledger only";
const key = (n: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n));
const shared = key(211), unrelated = key(212);
const definitions = [
  {
    name: "one-proof-two-accounts",
    sourceLow: 1,
    operationHigh: 1,
    proofs: 1,
    extra: false,
    code: "txSuccess",
  },
  {
    name: "source-low-insufficient",
    sourceLow: 2,
    operationHigh: 1,
    proofs: 1,
    extra: false,
    code: "txBadAuth",
  },
  {
    name: "operation-high-insufficient",
    sourceLow: 1,
    operationHigh: 2,
    proofs: 1,
    extra: false,
    code: "txFailed",
  },
  {
    name: "duplicate-cannot-reach-high",
    sourceLow: 1,
    operationHigh: 2,
    proofs: 2,
    extra: false,
    code: "txFailed",
  },
  {
    name: "unrelated-unused-proof",
    sourceLow: 1,
    operationHigh: 1,
    proofs: 1,
    extra: true,
    code: "txBadAuthExtra",
  },
] as const;
type Definition = typeof definitions[number];
function target(
  source: Keypair,
  actor: Keypair,
  sequence: bigint,
  definition: Definition,
) {
  const tx = new TransactionBuilder(
    new Account(source.publicKey(), sequence.toString()),
    { networkPassphrase: network, fee: "100" },
  ).addOperation(
    Operation.setOptions({ source: actor.publicKey(), highThreshold: 3 }),
  ).setTimeout(0).build();
  tx.sign(
    ...Array.from({ length: definition.proofs }, () => shared),
    ...(definition.extra ? [unrelated] : []),
  );
  return tx;
}
function configure(core: CoreEnv, owner: Keypair, low: number, high: number) {
  return core.build(owner, [
    Operation.setOptions({
      signer: { ed25519PublicKey: shared.publicKey(), weight: 1 },
    }),
    Operation.setOptions({
      masterWeight: 0,
      lowThreshold: low,
      medThreshold: 1,
      highThreshold: high,
    }),
  ]);
}
if (Deno.args[1] === "preflight") {
  for (const definition of definitions) {
    const tx = target(key(170), key(171), 42n, definition);
    assertEquals(
      xdr.TransactionEnvelope.fromXDR(tx.toEnvelope().toXDR()).toXDR(),
      tx.toEnvelope().toXDR(),
    );
    assertEquals(
      tx.signatures.length,
      definition.proofs + Number(definition.extra),
    );
  }
  console.log(
    "Prepared all5shared-key LOW/HIGH original signatures and duplicate/unused controls before Core.",
  );
  Deno.exit(0);
}
const { describe, it } = recordColibriTests(import.meta.url);
describe(`Shared account-role Core proofs P${config.protocol}`, () => {
  it("matches canonical source LOW and distinct operation HIGH without duplicating signer weight", async () => {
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
        const source = key(170 + 2 * index),
          actor = key(171 + 2 * index),
          owners = [source, actor];
        for (const owner of owners) await core.createAccount(owner, "1000");
        for (
          const [owner, low, high] of [[source, definition.sourceLow, 1], [
            actor,
            1,
            definition.operationHigh,
          ]] as const
        ) {
          const submitted = await core.submit(
            configure(core, owner, low, high),
          );
          assertEquals(submitted.status, "PENDING");
          await core.close(BigInt(core.latest().closeTime) + 1n);
          assertEquals(core.transaction(submitted.hash).status, "SUCCESS");
        }
        const keys = owners.map((owner) =>
          xdr.LedgerKey.account(
            new xdr.LedgerKeyAccount({ accountId: owner.xdrAccountId() }),
          )
        );
        const observed = await core.readLedgerEntries(keys),
          before = observed.entries[0];
        assert(before?.data.type === "account");
        const accounts = (entries: readonly (xdr.LedgerEntry | null)[]) =>
          entries.map((entry, i) => {
            assert(entry);
            return {
              address: owners[i].publicKey(),
              entry: entry.toXDR("base64"),
            };
          });
        const tx = target(source, actor, before.data.value.seqNum, definition),
          wire = tx.toEnvelope().toXDR("base64");
        const submitted = await core.submit(wire);
        assertEquals(await core.readLedgerEntries(keys), observed);
        let result: xdr.TransactionResult,
          metadata: string | null = null,
          closedHeader: string | null = null;
        const included = definition.code === "txSuccess";
        if (included) {
          assertEquals(submitted.status, "PENDING");
          const closed = await core.close(BigInt(core.latest().closeTime) + 1n);
          closedHeader = closed.headerXdr;
          const applied = core.transaction(submitted.hash);
          assert(applied.status === "SUCCESS");
          result = xdr.TransactionResult.fromXDR(applied.resultXdr, "base64");
          metadata = applied.resultMetaXdr;
        } else {
          assertEquals(submitted.status, "ERROR");
          assert(submitted.error);
          result = xdr.TransactionResult.fromXDR(submitted.error, "base64");
        }
        assertEquals(result.result.type, definition.code, definition.name);
        const after = await core.readLedgerEntries(keys);
        if (!included) assertEquals(after, observed);
        cases.push({
          name: definition.name,
          definition,
          admissionHeader: observed.ledger.headerXdr,
          closedHeader,
          accountsBefore: accounts(observed.entries),
          accountsAfter: accounts(after.entries),
          envelope: wire,
          result: result.toXDR("base64"),
          metadata,
          included,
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
    } finally {
      await core.dispose();
    }
  });
});
