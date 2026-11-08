/** Normal Core queue lifecycle on the pinned task ledger adapter; no forced inclusion. */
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
const network = "Colibri isolated canonical queue lifecycle";
const key = (n: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n));
const actors = [key(111), key(112)];
const destinations = [
  key(113),
  key(114),
  key(115),
  key(116),
  key(117),
  key(118),
];
const keys = [...actors, ...destinations].map((k) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: k.xdrAccountId() }),
  )
);
const names = [
  "ledger-expiry-revalidation",
  "pending-depth-and-ban-release",
] as const;
function transaction(
  source: Keypair,
  sequence: string | bigint,
  destination: Keypair,
  bid: number,
  maxLedger?: number,
) {
  const builder = new TransactionBuilder(
    new Account(source.publicKey(), String(sequence)),
    { fee: String(bid), networkPassphrase: network },
  )
    .addOperation(
      Operation.createAccount({
        destination: destination.publicKey(),
        startingBalance: "1",
      }),
    ).setTimeout(0);
  if (maxLedger !== undefined) builder.setLedgerbounds(0, maxLedger);
  const tx = builder.build();
  tx.sign(source);
  const envelope = tx.toEnvelope();
  assertEquals(
    xdr.TransactionEnvelope.fromXDR(envelope.toXDR()).toXDR(),
    envelope.toXDR(),
  );
  return envelope;
}
assert(
  Deno.args.length === 1 ||
    (Deno.args.length === 2 && Deno.args[1] === "preflight"),
);
if (Deno.args[1] === "preflight") {
  transaction(actors[0], "43", destinations[0], 100, 123);
  for (const d of destinations) transaction(actors[1], "43", d, 1000);
  console.log(
    JSON.stringify({
      status: "CONSTRUCTED_QUEUE_LIFECYCLE",
      protocol: config.protocol,
      coreStarted: false,
    }),
  );
  Deno.exit(0);
}
const rows: Record<string, unknown>[] = [];
const { describe, it, afterAll } = recordColibriTests(import.meta.url);
describe("Actual Core pending lifecycle", () => {
  afterAll(async () =>
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          status: rows.length === 2
            ? "CORE2_LIFECYCLE_REFERENCE_ONLY"
            : "INCOMPLETE",
          protocol: config.protocol,
          network,
          coreBinarySha256: config.options.manifest.sha256,
          referenceOnly: true,
          cases: rows,
        },
        null,
        2,
      ) + "\n",
    )
  );
  for (const name of names) {
    it(name, async () => {
      const core = await CoreEnv.create({
        ...config.options,
        networkPassphrase: network,
        testingHighLimits: false,
        emitClassicEvents: true,
      });
      try {
        await core.upgrade({ baseReserve: 5_000_000, maxTxSetSize: 1 });
        await core.close(BigInt(core.latest().closeTime) + 1n);
        for (const actor of actors) await core.createAccount(actor, "100");
        const initial = core.latest();
        const header = xdr.LedgerHeader.fromXDR(initial.headerXdr, "base64");
        assertEquals(header.maxTxSetSize, 1);
        assertEquals(header.baseReserve, 5_000_000);
        const entries = async () =>
          (await core.readLedgerEntries(keys)).entries.map((e) =>
            e?.toXDR("base64") ?? null
          );
        const before = await entries();
        const steps: Record<string, unknown>[] = [];
        const save = async (row: Record<string, unknown>) => {
          steps.push(row);
          await Deno.writeTextFile(
            config.outputPath + ".observations.jsonl",
            JSON.stringify({ name, ...row }) + "\n",
            { append: true },
          );
        };
        const submit = async (
          label: string,
          envelope: xdr.TransactionEnvelope,
          status: string,
        ) => {
          const prior = await entries(), ledger = core.latest();
          const result = await core.submit(envelope.toXDR("base64"));
          const after = await entries();
          await save({
            kind: "submit",
            label,
            envelopeXdr: envelope.toXDR("base64"),
            submitted: result,
            accountsAfter: after,
          });
          assertEquals(result.status, status, label);
          assertEquals(after, prior);
          assertEquals(core.latest(), ledger);
        };
        const close = async (label: string, expectedCount: number) => {
          const ledger = await core.close(BigInt(core.latest().closeTime) + 1n);
          const meta = xdr.LedgerCloseMeta.fromXDR(
            ledger.metadataXdr,
            "base64",
          );
          assert(meta.type === "v2");
          await save({
            kind: "close",
            label,
            ledger,
            accountsAfter: await entries(),
          });
          assertEquals(meta.value.txProcessing.length, expectedCount, label);
        };
        const original = transaction(
          actors[0],
          core.account(actors[0].publicKey()).seqNum,
          destinations[0],
          100,
          name === "ledger-expiry-revalidation"
            ? header.ledgerSeq + 2
            : undefined,
        );
        await submit("original", original, "PENDING");
        const count = name === "pending-depth-and-ban-release" ? 4 : 1;
        for (let index = 1; index <= count; index++) {
          const competitor = transaction(
            actors[1],
            core.account(actors[1].publicKey()).seqNum,
            destinations[index],
            1000,
          );
          await submit(
            "higher-rate-competitor-" + index,
            competitor,
            "PENDING",
          );
          await close("capacity-close-" + index, 1);
          await submit(
            "original-after-close-" + index,
            original,
            name === "ledger-expiry-revalidation" || index === 4
              ? "TRY_AGAIN_LATER"
              : "DUPLICATE",
          );
          assertEquals(
            core.transaction((steps[0].submitted as { hash: string }).hash)
              .status,
            "NOT_FOUND",
          );
          assertEquals(
            (await entries())[0],
            before[0],
            "pending work must not debit or consume its source",
          );
        }
        if (name === "pending-depth-and-ban-release") {
          for (let age = 1; age <= 10; age++) {
            await close("post-expiry-empty-close-" + age, 0);
            await submit(
              "original-after-ban-shift-" + age,
              original,
              age === 10 ? "PENDING" : "TRY_AGAIN_LATER",
            );
          }
        } else {
          await submit(
            "fresh-same-sequence-after-expiry",
            transaction(
              actors[0],
              core.account(actors[0].publicKey()).seqNum,
              destinations[5],
              100,
            ),
            "PENDING",
          );
        }
        rows.push({
          name,
          protocol: config.protocol,
          initialHeaderXdr: initial.headerXdr,
          profile: {
            kind: "classic-generic-v1",
            core_revision: config.options.manifest.provenance!.revision,
            protocol: config.protocol,
            network_id: Array.from(hash(network)),
            maximum_operations: 2,
            pending_depth: 4,
            ban_depth: 10,
          },
          ledgerKeys: keys.map((k) => k.toXDR("base64")),
          accountsBefore: before,
          steps,
        });
      } finally {
        await core.dispose();
      }
    });
  }
});
