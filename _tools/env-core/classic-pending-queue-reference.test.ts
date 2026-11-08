/** Pinned Core task-adapter admissions; history dedup is a separate API. */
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
interface Config {
  synthetic: true;
  protocol: 28 | 29;
  options: CoreEnvOptions;
  outputPath: string;
}
const config = JSON.parse(await Deno.readTextFile(Deno.args[0])) as Config;
assertEquals(config.synthetic, true);
assert(config.protocol === 28 || config.protocol === 29);
assertEquals(config.options.protocolVersion, config.protocol);
assertEquals(
  config.options.manifest.sha256,
  "1555378719cc9688a781fd40a749b027a6d3a0316a7bbd2cbe9aa74a80c91ab0",
);
assertEquals(
  config.options.manifest.provenance?.revision,
  "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7",
);
const network = "Colibri isolated canonical Classic queue reference";
const key = (n: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(n));
const actors = [key(71), key(72), key(73)];
const destinations = [key(90), key(91), key(92)];
const observedKeys = [...actors, ...destinations].map((k) =>
  xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: k.xdrAccountId() }),
  )
);
const domain = (tx: xdr.FeeBumpTransaction) =>
  hash(new xdr.TransactionSignaturePayload({
    networkId: hash(network),
    taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction
      .envelopeTypeTxFeeBump(tx),
  }).toXDR());
interface Context {
  sequence(key: Keypair): bigint;
}
function ordinary(
  context: Context,
  source: Keypair,
  bid: number,
  destination = destinations[0],
  offset = 0n,
) {
  const tx = new TransactionBuilder(
    new Account(source.publicKey(), String(context.sequence(source) + offset)),
    { fee: String(bid), networkPassphrase: network },
  )
    .addOperation(
      Operation.createAccount({
        destination: destination.publicKey(),
        startingBalance: "1",
      }),
    ).setTimeout(0).build();
  tx.sign(source);
  return tx.toEnvelope();
}
function options(context: Context, source: Keypair) {
  const tx = new TransactionBuilder(
    new Account(source.publicKey(), String(context.sequence(source))),
    { fee: "100", networkPassphrase: network },
  )
    .addOperation(Operation.setOptions({ masterWeight: 1 })).setTimeout(0)
    .build();
  tx.sign(source);
  return tx.toEnvelope();
}
function wrapper(
  inner: xdr.TransactionEnvelope,
  payer: Keypair,
  bid: bigint,
  unsigned = false,
) {
  assert(inner.type === "envelopeTypeTx");
  const tx = new xdr.FeeBumpTransaction({
    feeSource: xdr.MuxedAccount.keyTypeEd25519(payer.rawPublicKey()),
    fee: bid,
    innerTx: xdr.FeeBumpTransactionInnerTx.envelopeTypeTx(inner.value),
    ext: xdr.FeeBumpTransactionExt.v0(),
  });
  return xdr.TransactionEnvelope.envelopeTypeTxFeeBump(
    new xdr.FeeBumpTransactionEnvelope({
      tx,
      signatures: unsigned ? [] : [
        new xdr.DecoratedSignature({
          hint: payer.signatureHint(),
          signature: payer.sign(domain(tx)),
        }),
      ],
    }),
  );
}
type Action = {
  kind: "submit";
  label: string;
  envelope: xdr.TransactionEnvelope;
  status: string;
} | { kind: "close"; label: string };
const submit = (
  label: string,
  envelope: xdr.TransactionEnvelope,
  status: string,
): Action => ({ kind: "submit", label, envelope, status });
const names = [
  "ordinary-occupancy-and-signed-identity",
  "ordinary-to-feebump-and-payer-replacement",
  "same-payer-replacement",
  "shared-payer-fullbid-budget",
  "included-ban-and-valid-next-sequence",
] as const;
function actions(name: typeof names[number], context: Context): Action[] {
  const [a, b, c] = actors;
  const original = ordinary(
    context,
    a,
    name === "ordinary-occupancy-and-signed-identity" ||
      name === "included-ban-and-valid-next-sequence"
      ? 1000
      : 100,
  );
  assert(original.type === "envelopeTypeTx");
  if (name === "ordinary-occupancy-and-signed-identity") {
    return [
      submit("original", original, "PENDING"),
      submit("exact-duplicate", original, "DUPLICATE"),
      submit(
        "same-body-without-signature",
        xdr.TransactionEnvelope.envelopeTypeTx(
          new xdr.TransactionV1Envelope({
            tx: original.value.tx,
            signatures: [],
          }),
        ),
        "TRY_AGAIN_LATER",
      ),
      submit(
        "future-sequence",
        ordinary(context, a, 1000, destinations[0], 1n),
        "TRY_AGAIN_LATER",
      ),
      submit(
        "older-sequence",
        ordinary(context, a, 1000, destinations[0], -1n),
        "ERROR",
      ),
      submit(
        "same-sequence-distinct-body",
        ordinary(context, a, 1000, destinations[1]),
        "TRY_AGAIN_LATER",
      ),
    ];
  }
  if (name === "ordinary-to-feebump-and-payer-replacement") {
    const first = wrapper(original, b, 2000n),
      next = wrapper(original, c, 20000n);
    return [
      submit("original", original, "PENDING"),
      submit("below-10x-rate", wrapper(original, b, 1999n), "ERROR"),
      submit(
        "replacement-bad-outer-proof",
        wrapper(original, b, 2000n, true),
        "ERROR",
      ),
      submit("replacement-new-payer", first, "PENDING"),
      submit("signed-inner-duplicate", original, "DUPLICATE"),
      submit("exact-wrapper-duplicate", first, "DUPLICATE"),
      submit(
        "wrapper-future-sequence",
        wrapper(ordinary(context, a, 100, destinations[0], 1n), c, 20000n),
        "TRY_AGAIN_LATER",
      ),
      submit("wrapper-replacement-second-payer", next, "PENDING"),
      submit("replaced-old-wrapper", first, "ERROR"),
    ];
  }
  if (name === "same-payer-replacement") {
    return [
      submit("original", original, "PENDING"),
      submit("same-payer-wrapper", wrapper(original, a, 2000n), "PENDING"),
      submit(
        "same-payer-next-wrapper",
        wrapper(original, a, 20000n),
        "PENDING",
      ),
    ];
  }
  if (name === "shared-payer-fullbid-budget") {
    return [
      submit("first-payer-commitment", wrapper(original, c, 2001n), "PENDING"),
      submit(
        "second-payer-overcommitment",
        wrapper(ordinary(context, b, 100, destinations[1]), c, 2001n),
        "ERROR",
      ),
      submit("payer-as-distinct-source", options(context, c), "PENDING"),
      submit(
        "affordable-second-source",
        wrapper(ordinary(context, b, 100, destinations[1]), c, 1000n),
        "PENDING",
      ),
    ];
  }
  return [submit("original", original, "PENDING"), {
    kind: "close",
    label: "real-inclusion",
  }, submit("included-envelope-ban", original, "TRY_AGAIN_LATER")];
}
function roundtrip(envelope: xdr.TransactionEnvelope) {
  assertEquals(
    xdr.TransactionEnvelope.fromXDR(envelope.toXDR()).toXDR(),
    envelope.toXDR(),
  );
  if (envelope.type === "envelopeTypeTxFeeBump") {
    assertEquals(envelope.value.signatures.length <= 1, true);
    if (envelope.value.signatures.length) {
      assert(actors.some((k) =>
        k.verify(
          domain(envelope.value.tx),
          envelope.value.signatures[0].signature,
        )
      ));
    }
  }
}
assert(
  Deno.args.length === 1 ||
    (Deno.args.length === 2 &&
      ["preflight", "--preflight"].includes(Deno.args[1])),
  "Unknown producer mode",
);
if (Deno.args[1] === "preflight" || Deno.args[1] === "--preflight") {
  const context: Context = { sequence: () => 43n };
  for (const name of names) {
    for (
      const action of actions(name, context)
    ) if (action.kind === "submit") roundtrip(action.envelope);
  }
  roundtrip(ordinary({ sequence: () => 44n }, actors[0], 1000));
  console.log(
    JSON.stringify({
      status: "CONSTRUCTED_ALL_FIVE_QUEUE_SEQUENCES",
      protocol: config.protocol,
      network,
      coreStarted: false,
    }),
  );
  Deno.exit(0);
}
const rows: Record<string, unknown>[] = [];
const { describe, it, afterAll } = recordColibriTests(import.meta.url);
describe("Actual Core canonical Classic queue admission", () => {
  afterAll(async () =>
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          status: rows.length === 5
            ? "CORE5_QUEUE_SEQUENCES_REFERENCE_ONLY"
            : "INCOMPLETE",
          protocol: config.protocol,
          network,
          coreBinarySha256: config.options.manifest.sha256,
          referenceOnly: true,
          acceptedNativeQueueComparisons: 0,
          cases: rows,
        },
        null,
        2,
      ) + "\n",
    )
  );
  for (const name of names) {
    it(name, async () => {
      let core: CoreEnv | undefined;
      try {
        core = await CoreEnv.create({
          ...config.options,
          networkPassphrase: network,
          testingHighLimits: false,
          emitClassicEvents: true,
        });
        await core.upgrade({ baseReserve: 5_000_000 });
        await core.close(BigInt(core.latest().closeTime) + 1n);
        for (
          const [k, index] of actors.map((k, index) => [k, index] as const)
        ) {
          await core.createAccount(
            k,
            name === "shared-payer-fullbid-budget" && index === 2
              ? "1.0004"
              : "100",
          );
        }
        const cfg = await Deno.readTextFile(core.directory + "/core.cfg");
        for (
          const field of [
            "TRANSACTION_QUEUE_SIZE_MULTIPLIER",
            "MAX_DEX_TX_OPERATIONS_IN_TX_SET",
            "FILTERED_OPERATION_TYPES",
            "FILTERED_ACCOUNTS",
          ]
        ) assert(!new RegExp("^" + field + "\\s*=", "m").test(cfg), field);
        const initial = core.latest(),
          header = xdr.LedgerHeader.fromXDR(initial.headerXdr, "base64");
        assertEquals(header.ledgerVersion, config.protocol);
        assertEquals(header.baseReserve, 5_000_000);
        const before = (await core.readLedgerEntries(observedKeys)).entries.map(
          (e) => e?.toXDR("base64") ?? null,
        );
        const context: Context = {
          sequence: (k) => BigInt(core!.account(k.publicKey()).seqNum),
        };
        const steps: Record<string, unknown>[] = [];
        const input = actions(name, context);
        if (name === "included-ban-and-valid-next-sequence") {
          input.push(
            // Construct only after the real close, using the newly observed sequence.
            { kind: "close", label: "construct-next-marker" },
          );
          const original = input[0];
          assert(original.kind === "submit");
          input.push(
            submit(
              "banned-older-with-new-pending",
              original.envelope,
              "TRY_AGAIN_LATER",
            ),
          );
        }
        for (const action of input) {
          if (
            action.kind === "close" && action.label === "construct-next-marker"
          ) {
            const envelope = ordinary(
              context,
              actors[0],
              1000,
              destinations[1],
            );
            roundtrip(envelope);
            const prior = (await core.readLedgerEntries(observedKeys)).entries
              .map((e) => e?.toXDR("base64") ?? null);
            const priorLedger = core.latest();
            const result = await core.submit(envelope.toXDR("base64"));
            const after = (await core.readLedgerEntries(observedKeys)).entries
              .map((e) => e?.toXDR("base64") ?? null);
            const observation = {
              kind: "submit",
              label: "valid-next-sequence",
              envelopeXdr: envelope.toXDR("base64"),
              submitted: result,
              accountsAfter: after,
            };
            await Deno.writeTextFile(
              config.outputPath + ".observations.jsonl",
              JSON.stringify({ name, ...observation }) + "\n",
              { append: true },
            );
            assertEquals(result.status, "PENDING");
            assertEquals(after, prior);
            assertEquals(core.latest(), priorLedger);
            steps.push(observation);
            continue;
          }
          if (action.kind === "submit") {
            roundtrip(action.envelope);
            const ledger = core.latest();
            const prior = (await core.readLedgerEntries(observedKeys)).entries
              .map((e) => e?.toXDR("base64") ?? null);
            const result = await core.submit(action.envelope.toXDR("base64"));
            const after = (await core.readLedgerEntries(observedKeys)).entries
              .map((e) => e?.toXDR("base64") ?? null);
            const observation = {
              kind: "submit",
              label: action.label,
              envelopeXdr: action.envelope.toXDR("base64"),
              submitted: result,
              accountsAfter: after,
            };
            await Deno.writeTextFile(
              config.outputPath + ".observations.jsonl",
              JSON.stringify({ name, ...observation }) + "\n",
              { append: true },
            );
            assertEquals(result.status, action.status, action.label);
            assertEquals(
              after,
              prior,
              "queue admission must not mutate ledger accounts",
            );
            assertEquals(core.latest(), ledger);
            if (result.status === "ERROR") {
              assert(result.error);
              xdr.TransactionResult.fromXDR(result.error, "base64");
            }
            steps.push(observation);
          } else {
            const closed = await core.close(
              BigInt(core.latest().closeTime) + 1n,
            );
            const meta = xdr.LedgerCloseMeta.fromXDR(
              closed.metadataXdr,
              "base64",
            );
            assert(meta.type === "v2");
            assertEquals(meta.value.txProcessing.length, 1);
            const last = steps.find((s) =>
              s.kind === "submit" && s.label === "original"
            );
            assert(last);
            const submitted = last.submitted as { hash: string };
            const included = core.transaction(submitted.hash);
            assert(included.status !== "NOT_FOUND");
            assertEquals(included.status, "SUCCESS");
            const after = (await core.readLedgerEntries(observedKeys)).entries
              .map((e) => e?.toXDR("base64") ?? null);
            const observation = {
              kind: "close",
              label: action.label,
              ledger: closed,
              accountsAfter: after,
              included,
            };
            await Deno.writeTextFile(
              config.outputPath + ".observations.jsonl",
              JSON.stringify({ name, ...observation }) + "\n",
              { append: true },
            );
            steps.push(observation);
          }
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
            maximum_operations: header.maxTxSetSize * 2,
            pending_depth: 4,
            ban_depth: 10,
          },
          profileEvidence: {
            multiplier: 2,
            sourceDefaults: "Config.cpp:212,332;HerderImpl.cpp:62-63",
            nodeOverridesPresent: false,
            DEXlimitedLane: null,
            noForcedAdmission: true,
            noLoadgen: true,
            noEvictionTieExercised: true,
          },
          ledgerKeys: observedKeys.map((k) => k.toXDR("base64")),
          accountsBefore: before,
          steps,
        });
      } finally {
        await core?.dispose();
      }
    });
  }
});
