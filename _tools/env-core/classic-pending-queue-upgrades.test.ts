/** Normal Core queue behavior across real ledger upgrades, without forced inclusion. */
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
const network = "Colibri isolated canonical queue upgrades";
const key = (n: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n));
const actors = Array.from({ length: 7 }, (_, i) => key(181 + i));
const destinations = Array.from({ length: 16 }, (_, i) => key(201 + i));
const keys = [...actors, ...destinations].map((k) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: k.xdrAccountId() }),
  )
);
const names = [
  "classic-capacity-decrease-and-increase",
  "base-fee-revalidation",
] as const;
function transaction(
  source: Keypair,
  sequence: string | bigint,
  destination: Keypair,
  bid: number,
) {
  const tx = new TransactionBuilder(
    new Account(source.publicKey(), String(sequence)),
    { fee: String(bid), networkPassphrase: network },
  )
    .addOperation(
      Operation.createAccount({
        destination: destination.publicKey(),
        startingBalance: "1",
      }),
    ).setTimeout(0).build();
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
  for (const actor of actors) {
    for (const bid of [100, 200, 300, 400, 500, 600, 1000]) {
      transaction(actor, "43", destinations[0], bid);
    }
  }
  for (const destination of destinations) {
    transaction(actors[0], "43", destination, 100);
  }
  console.log(
    JSON.stringify({
      status: "CONSTRUCTED_QUEUE_UPGRADES",
      protocol: config.protocol,
      coreStarted: false,
    }),
  );
  Deno.exit(0);
}
const rows: Record<string, unknown>[] = [];
const { describe, it, afterAll } = recordColibriTests(import.meta.url);
describe("Actual Core queue upgrades", () => {
  afterAll(async () =>
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          status: rows.length === 2
            ? "CORE2_UPGRADE_REFERENCE_ONLY"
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
      const initialCapacity = name === "classic-capacity-decrease-and-increase"
        ? 3
        : 1;
      const core = await CoreEnv.create({
        ...config.options,
        networkPassphrase: network,
        testingHighLimits: false,
        emitClassicEvents: true,
      });
      try {
        await core.upgrade({
          baseReserve: 5_000_000,
          maxTxSetSize: initialCapacity,
        });
        await core.close(BigInt(core.latest().closeTime) + 1n);
        for (const actor of actors) await core.createAccount(actor, "100");
        const initial = core.latest();
        const header = xdr.LedgerHeader.fromXDR(initial.headerXdr, "base64");
        assertEquals(header.maxTxSetSize, initialCapacity);
        assertEquals(header.baseFee, 100);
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
          const submitted = await core.submit(envelope.toXDR("base64"));
          const after = await entries();
          await save({
            kind: "submit",
            label,
            envelopeXdr: envelope.toXDR("base64"),
            submitted,
            accountsAfter: after,
          });
          assertEquals(submitted.status, status, label);
          assertEquals(
            after,
            prior,
            "admission and eviction have no ledger effects",
          );
          assertEquals(core.latest(), ledger);
        };
        const upgradeClose = async (
          label: string,
          patch: { maxTxSetSize?: number; baseFee?: number },
          expectedCount: number,
        ) => {
          const previous = core.latest();
          await core.upgrade(patch);
          const ledger = await core.close(BigInt(previous.closeTime) + 1n);
          const meta = xdr.LedgerCloseMeta.fromXDR(
            ledger.metadataXdr,
            "base64",
          );
          assert(meta.type === "v2");
          const updated = xdr.LedgerHeader.fromXDR(ledger.headerXdr, "base64");
          await save({
            kind: "close",
            label,
            upgrade: patch,
            ledger,
            accountsAfter: await entries(),
          });
          assertEquals(meta.value.txProcessing.length, expectedCount, label);
          if (patch.maxTxSetSize !== undefined) {
            assertEquals(updated.maxTxSetSize, patch.maxTxSetSize);
          }
          if (patch.baseFee !== undefined) {
            assertEquals(updated.baseFee, patch.baseFee);
          }
        };
        const fresh = (actor: number, destination: number, bid: number) =>
          transaction(
            actors[actor],
            core.account(actors[actor].publicKey()).seqNum,
            destinations[destination],
            bid,
          );
        if (name === "classic-capacity-decrease-and-increase") {
          const original = actors.slice(0, 6).map((_, i) =>
            fresh(i, i, (i + 1) * 100)
          );
          for (let i = 0; i < original.length; i++) {
            await submit("initial-" + i, original[i], "PENDING");
          }
          await upgradeClose(
            "decrease-ledger-capacity",
            { maxTxSetSize: 1 },
            3,
          );
          // Classic retains three lower-rate records, even though the new pool
          // capacity is two. The next admission refreshes the limiter and evicts
          // two records. This is not Soroban resetAndRebuild behavior.
          for (let i = 0; i < 3; i++) {
            await submit(
              "retained-after-decrease-" + i,
              original[i],
              "DUPLICATE",
            );
          }
          await submit("new-limit-two-evictions", fresh(6, 6, 1000), "PENDING");
          for (let i = 0; i < 3; i++) {
            await submit(
              "after-two-evictions-" + i,
              original[i],
              i < 2 ? "TRY_AGAIN_LATER" : "DUPLICATE",
            );
          }
          await submit("remembered-floor", fresh(3, 7, 200), "ERROR");
          await upgradeClose(
            "increase-ledger-capacity",
            { maxTxSetSize: 3 },
            1,
          );
          for (
            const [actor, destination] of [[0, 8], [3, 9], [4, 10], [5, 11], [
              6,
              12,
            ]]
          ) {
            await submit(
              "expanded-pool-" + actor,
              fresh(actor, destination, 100),
              "PENDING",
            );
          }
          await submit("expanded-pool-full", fresh(1, 13, 100), "ERROR");
        } else {
          const original = fresh(0, 0, 100);
          await submit("old-base-fee", original, "PENDING");
          await submit("higher-bid", fresh(1, 1, 1000), "PENDING");
          await upgradeClose("raise-base-fee", { baseFee: 600 }, 1);
          await submit(
            "invalid-after-fee-upgrade",
            original,
            "TRY_AGAIN_LATER",
          );
          await submit(
            "fresh-same-sequence-new-fee",
            fresh(0, 2, 600),
            "PENDING",
          );
          await upgradeClose("lower-base-fee", { baseFee: 100 }, 1);
          await submit(
            "new-low-fee-after-upgrade",
            fresh(2, 3, 100),
            "PENDING",
          );
        }
        rows.push({
          name,
          protocol: config.protocol,
          initialHeaderXdr: initial.headerXdr,
          profile: {
            kind: "classic-generic-logical-v3",
            core_revision: config.options.manifest.provenance!.revision,
            protocol: config.protocol,
            network_id: Array.from(hash(network)),
            maximum_operations: initialCapacity * 2,
            pending_depth: 4,
            ban_depth: 10,
            tie_context: { pointer_bits: 64, seed: "0", allocations: [] },
          },
          nodePoolLedgerMultiplier: 2,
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
