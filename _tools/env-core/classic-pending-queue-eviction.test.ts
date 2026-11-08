/** Actual production-pointer Core queue choices, captured without replacing decisions. */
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
  observerProof: string;
  caseNames?: string[];
  outputPath: string;
};
assertEquals(config.synthetic, true);
const proof = JSON.parse(await Deno.readTextFile(config.observerProof));
assertEquals(proof.status, "VERIFIED_PRODUCTION_TIE_OBSERVER_BUILD_ONLY");
assertEquals(proof.binarySha256, config.options.manifest.sha256);
assertEquals(proof.binary, config.options.binary);
const network = "Colibri isolated production queue eviction reference";
const key = (n: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n));
const actors = Array.from({ length: 5 }, (_, i) => key(141 + i));
const destinations = Array.from({ length: 7 }, (_, i) => key(151 + i));
const keys = [...actors, ...destinations].map((k) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: k.xdrAccountId() }),
  )
);
const hex = (value: Uint8Array) =>
  Array.from(value, (b) => b.toString(16).padStart(2, "0")).join("");
function input(
  source: Keypair,
  sequence: string | bigint,
  destination: Keypair,
  bid: number,
  unsigned = false,
) {
  const tx = new TransactionBuilder(
    new Account(source.publicKey(), String(sequence)),
    { fee: String(bid), networkPassphrase: network },
  ).addOperation(
    Operation.createAccount({
      destination: destination.publicKey(),
      startingBalance: "1",
    }),
  ).setTimeout(0).build();
  if (!unsigned) tx.sign(source);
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
    for (const bid of [100, 200, 300, 1000, 10000]) {
      input(actor, 43n, destinations[0], bid);
    }
  }
  input(actors[4], 43n, destinations[4], 10000, true);
  console.log(
    JSON.stringify({
      status: "CONSTRUCTED_PRODUCTION_EVICTION_CASES",
      protocol: config.protocol,
      coreStarted: false,
    }),
  );
  Deno.exit(0);
}
const rows: Record<string, unknown>[] = [];
const { describe, it, afterAll } = recordColibriTests(import.meta.url);
describe("Actual Core generic eviction and production ties", () => {
  afterAll(async () =>
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          status: rows.length === (config.caseNames?.length ?? 2)
            ? "CORE_EVICTION_REFERENCE_ONLY"
            : "INCOMPLETE",
          protocol: config.protocol,
          network,
          observerProof: config.observerProof,
          binarySha256: config.options.manifest.sha256,
          acceptedNativeQueueComparisons: 0,
          cases: rows,
        },
        null,
        2,
      ) + "\n",
    )
  );
  for (
    const name of ([
      "production-equal-rate-choice",
      "unique-rate-floor-and-invalid-candidate",
    ] as const).filter((name) =>
      config.caseNames === undefined || config.caseNames.includes(name)
    )
  ) {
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
        // Native CommandHandler::ll changes only this owned child's Tx logging.
        // The normal wrapper starts all categories at ERROR; no protocol or
        // sandbox settings are changed to observe the INFO-only probe.
        const cfg = await Deno.readTextFile(core.directory + "/core.cfg");
        assert(/^PUBLIC_HTTP_PORT=false$/m.test(cfg));
        const match = /^HTTP_PORT=(\d+)$/m.exec(cfg);
        assert(match);
        const port = Number(match[1]);
        assert(port > 0 && port < 65536);
        const logging = await fetch(
          `http://127.0.0.1:${port}/ll?level=INFO&partition=Tx`,
          { redirect: "error" },
        );
        assert(logging.ok);
        const acknowledged = await logging.json();
        assertEquals(String(acknowledged.Tx).toLowerCase(), "info");
        const initial = core.latest();
        const header = xdr.LedgerHeader.fromXDR(initial.headerXdr, "base64");
        assertEquals(header.maxTxSetSize, 1);
        await new Promise((resolve) => setTimeout(resolve, 1100));
        const logOffset =
          (await Deno.readTextFile(core.directory + "/core.log")).length;
        const entries = async () =>
          (await core.readLedgerEntries(keys)).entries.map((e) =>
            e?.toXDR("base64") ?? null
          );
        const before = await entries();
        const steps: Record<string, unknown>[] = [];
        const make = (
          index: number,
          bid: number,
          destination = index,
          unsigned = false,
        ) =>
          input(
            actors[index],
            core.account(actors[index].publicKey()).seqNum,
            destinations[destination],
            bid,
            unsigned,
          );
        const submit = async (
          label: string,
          envelope: xdr.TransactionEnvelope,
          status?: string,
        ) => {
          const previous = await entries(), ledger = core.latest();
          const submitted = await core.submit(envelope.toXDR("base64"));
          const after = await entries();
          const row = {
            kind: "submit",
            label,
            envelopeXdr: envelope.toXDR("base64"),
            fullSignedHash: hex(hash(envelope.toXDR())),
            submitted,
            accountsAfter: after,
          };
          steps.push(row);
          await Deno.writeTextFile(
            config.outputPath + ".observations.jsonl",
            JSON.stringify({ name, ...row }) + "\n",
            { append: true },
          );
          assertEquals(after, previous);
          assertEquals(core.latest(), ledger);
          if (status !== undefined) {
            assertEquals(submitted.status, status, label);
          }
          return submitted;
        };
        const a = make(0, 100),
          b = make(1, name === "production-equal-rate-choice" ? 100 : 200),
          c = make(2, 1000),
          d = make(3, name === "production-equal-rate-choice" ? 1000 : 300);
        await submit("first", a, "PENDING");
        await submit("second", b, "PENDING");
        await submit("higher-incoming", c, "PENDING");
        let removedHash: string | null = null;
        if (name === "production-equal-rate-choice") {
          const ar = await submit("first-after-tie", a),
            br = await submit("second-after-tie", b);
          assertEquals(
            [ar.status, br.status].sort(),
            ["DUPLICATE", "TRY_AGAIN_LATER"].sort(),
          );
          removedHash = hex(
            hash((ar.status === "TRY_AGAIN_LATER" ? a : b).toXDR()),
          );
          await submit("next-high-incoming", d, "PENDING");
          await submit("equal-high-refusal", make(4, 1000), "ERROR");
        } else {
          await submit("first-evicted-ban", a, "TRY_AGAIN_LATER");
          await submit("retained-second", b, "DUPLICATE");
          await submit("remembered-first-floor", make(0, 100, 5), "ERROR");
          await submit("next-higher-incoming", d, "PENDING");
          await submit("remembered-second-floor", make(4, 200), "ERROR");
          await submit(
            "invalid-high-candidate",
            make(4, 10000, 4, true),
            "ERROR",
          );
          await submit("valid-work-not-evicted", d, "DUPLICATE");
          const ledger = await core.close(BigInt(core.latest().closeTime) + 1n);
          const meta = xdr.LedgerCloseMeta.fromXDR(
            ledger.metadataXdr,
            "base64",
          );
          assert(meta.type === "v2");
          assertEquals(meta.value.txProcessing.length, 1);
          const row = {
            kind: "close",
            label: "actual-floor-reset",
            ledger,
            accountsAfter: await entries(),
          };
          steps.push(row);
          await Deno.writeTextFile(
            config.outputPath + ".observations.jsonl",
            JSON.stringify({ name, ...row }) + "\n",
            { append: true },
          );
          await submit("lower-bid-after-close-reset", make(4, 100), "PENDING");
        }
        await new Promise((resolve) => setTimeout(resolve, 1100));
        const trace = (await Deno.readTextFile(core.directory + "/core.log"))
          .slice(logOffset).split("\n").filter((l) =>
            l.includes("COLIBRI_QUEUE_TIE")
          );
        const parsed = trace.map((line) => {
          const match =
            /COLIBRI_QUEUE_TIE left=([0-9a-f]{64}) right=([0-9a-f]{64}) leftPointer=(\d+) rightPointer=(\d+) seed=(\d+) leftKey=(\d+) rightKey=(\d+) greater=(true|false) result=(true|false)/
              .exec(line);
          assert(match, line);
          const [, left, right, lp, rp, seed, lk, rk, greater, result] = match;
          assertEquals(BigInt(lp) ^ BigInt(seed), BigInt(lk));
          assertEquals(BigInt(rp) ^ BigInt(seed), BigInt(rk));
          assertEquals(
            greater === "true"
              ? BigInt(rk) < BigInt(lk)
              : BigInt(lk) < BigInt(rk),
            result === "true",
          );
          return {
            left,
            right,
            leftPointer: lp,
            rightPointer: rp,
            seed,
            leftKey: lk,
            rightKey: rk,
            greater: greater === "true",
            result: result === "true",
          };
        });
        if (removedHash !== null) {
          const ah = hex(hash(a.toXDR())), bh = hex(hash(b.toXDR()));
          const choices = parsed.filter((t) =>
            !t.greater &&
            ((t.left === ah && t.right === bh) ||
              (t.left === bh && t.right === ah))
          );
          assert(
            choices.length > 0,
            "actual production lowest-priority pointer trace required",
          );
          for (const t of choices) {
            assertEquals(
              BigInt(t.leftKey) < BigInt(t.rightKey) ? t.left : t.right,
              removedHash,
              "actual eviction must agree with production pointer/seed order",
            );
          }
        }
        await Deno.writeTextFile(
          config.outputPath + "." + name + ".tie-log.txt",
          trace.join("\n") + "\n",
        );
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
          productionTieTrace: parsed,
          removedHash,
          readOnlyObserver: true,
          nativeComparisonsAccepted: 0,
        });
      } finally {
        await core.dispose();
      }
    });
  }
});
