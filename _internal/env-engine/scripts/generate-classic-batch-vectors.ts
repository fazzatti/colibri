/** Original Core canonical-order/all-fees-first/current-state phase witnesses. */
import { assert, assertEquals } from "@std/assert";
import { CoreEnv } from "@colibri/test-tooling/env/core";
import { hash, Keypair, Operation, xdr } from "stellar-sdk";

const output = Deno.args[0],
  binary = Deno.env.get("COLIBRI_CORE_BINARY"),
  manifestPath = Deno.env.get("COLIBRI_CORE_MANIFEST");
assert(output?.startsWith("/") && binary && manifestPath);
const manifest = JSON.parse(await Deno.readTextFile(manifestPath));
assertEquals(
  manifest.sha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
const identity = (byte: number) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(byte));
const a = identity(91),
  b = identity(92),
  payer = identity(93),
  sponsor = identity(94),
  extra = identity(95),
  destination = identity(96);
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (v) => v.toString(16).padStart(2, "0")).join("");
const mux = (key: Keypair) =>
  xdr.MuxedAccount.keyTypeEd25519(key.rawPublicKey());
const ordinaryScenarios = [
  "independent",
  "revoke-master",
  "raise-source-threshold",
  "raise-operation-threshold",
  "remove-ed25519-signer",
  "preauth-threshold",
  "sponsored-preauth-threshold",
  "remove-source",
  "replace-source",
  "merge-source-with-future-selected-sequence",
  "lower-threshold-unused-proof",
  "source-op-to-removed-account",
] as const;
type Scenario = typeof ordinaryScenarios[number];
const wrapperScenarios = [
  "independent-payer",
  "same-inner-payer",
  "shared-actor-payer",
  "revoke-outer-master",
  "revoke-outer-signer",
  "revoke-inner-master",
  "remove-inner-source",
  "replace-inner-source",
  "sponsored-inner-preauth",
  "sponsored-outer-preauth",
  "remove-outer-payer",
  "future-inner-merge-constraint",
] as const;
type WrapperScenario = typeof wrapperScenarios[number];
const mapped: Record<WrapperScenario, Scenario> = {
  "independent-payer": "independent",
  "same-inner-payer": "independent",
  "shared-actor-payer": "independent",
  "revoke-outer-master": "independent",
  "revoke-outer-signer": "independent",
  "revoke-inner-master": "revoke-master",
  "remove-inner-source": "remove-source",
  "replace-inner-source": "replace-source",
  "sponsored-inner-preauth": "sponsored-preauth-threshold",
  "sponsored-outer-preauth": "independent",
  "remove-outer-payer": "independent",
  "future-inner-merge-constraint": "merge-source-with-future-selected-sequence",
};
interface Case {
  scenario: Scenario;
  wrapperScenario?: WrapperScenario;
  seed: number;
  name: string;
}
const wrapperOnly = Deno.args[1] === "--fee-bump-only";
const legacyOnly = Deno.args[1] === "--legacy-v0-only";
const scenarios = wrapperOnly ? wrapperScenarios : ordinaryScenarios;
const cases: Case[] = wrapperOnly
  ? wrapperScenarios.flatMap((wrapperScenario) =>
    Array.from(
      { length: 16 },
      (_, seed) => ({
        scenario: mapped[wrapperScenario],
        wrapperScenario,
        seed,
        name: `${wrapperScenario}-seed-${seed}`,
      }),
    )
  )
  : ordinaryScenarios.flatMap((scenario) =>
    Array.from(
      { length: 16 },
      (_, seed) => ({ scenario, seed, name: `${scenario}-seed-${seed}` }),
    )
  );
if (Deno.args.includes("--list")) {
  console.log(JSON.stringify(cases.map((c) => c.name)));
  Deno.exit(0);
}
function digest(core: CoreEnv, tx: xdr.Transaction) {
  return hash(
    new xdr.TransactionSignaturePayload({
      networkId: xdr.Hash.fromXdrObject(hash(core.networkPassphrase)),
      taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction
        .envelopeTypeTx(tx),
    }).toXDR(),
  );
}
function signed(
  core: CoreEnv,
  source: Keypair,
  operations: xdr.Operation[],
  signers: Keypair[],
  fee = 100 * operations.length,
  future = false,
  muxedSource = false,
) {
  const tx = new xdr.Transaction({
    sourceAccount: muxedSource
      ? xdr.MuxedAccount.keyTypeMuxedEd25519(
        new xdr.MuxedAccountMed25519({
          id: 43n,
          ed25519: source.rawPublicKey(),
        }),
      )
      : mux(source),
    fee,
    seqNum: future
      ? BigInt(core.latest().sequence + 6) << 32n
      : core.account(source.publicKey()).seqNum + 1n,
    cond: future
      ? xdr.Preconditions.precondV2(
        new xdr.PreconditionsV2({
          timeBounds: null,
          ledgerBounds: null,
          minSeqNum: 0n,
          minSeqAge: 0n,
          minSeqLedgerGap: 0,
          extraSigners: [],
        }),
      )
      : xdr.Preconditions.precondNone(),
    memo: xdr.Memo.memoNone(),
    operations,
    ext: xdr.TransactionExt.v0(),
  });
  return xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({
      tx,
      signatures: [
        ...new Map(signers.map((key) => [key.publicKey(), key])).values(),
      ].map((key) =>
        new xdr.DecoratedSignature({
          hint: key.signatureHint(),
          signature: key.sign(digest(core, tx)),
        })
      ),
    }),
  );
}
async function apply(
  core: CoreEnv,
  source: Keypair,
  operations: xdr.Operation[],
  signers: Keypair[],
) {
  const envelope = signed(core, source, operations, signers),
    submitted = await core.submit(envelope.toXDR("base64"));
  assertEquals(submitted.status, "PENDING");
  await core.close(BigInt(core.latest().closeTime) + 1n);
  assertEquals(core.transaction(submitted.hash).status, "SUCCESS");
}
async function entries(core: CoreEnv) {
  const keys = [a, b, payer, sponsor, extra, destination].map((key) =>
      xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({ accountId: key.xdrAccountId() }),
      )
    ),
    result = await core.readLedgerEntries(keys);
  assertEquals(result.entries.length, keys.length);
  return result.entries.flatMap((entry, index) =>
    entry
      ? [{ keyHex: hex(keys[index].toXDR()), entryHex: hex(entry.toXDR()) }]
      : []
  ).sort((x, y) => x.keyHex.localeCompare(y.keyHex));
}
const isPreauth = (scenario: Scenario) =>
  scenario === "preauth-threshold" ||
  scenario === "sponsored-preauth-threshold";
async function setup(core: CoreEnv, scenario: Scenario) {
  await core.upgrade({ baseReserve: 5_000_000 });
  await core.close(BigInt(core.latest().closeTime) + 1n);
  for (const key of [a, b, payer, sponsor]) {
    await core.createAccount(key, "100");
  }
  if (
    scenario === "remove-ed25519-signer" ||
    scenario === "lower-threshold-unused-proof"
  ) {
    await apply(core, b, [Operation.setOptions({
      signer: { ed25519PublicKey: extra.publicKey(), weight: 1 },
      masterWeight: scenario === "remove-ed25519-signer" ? 0 : 1,
      lowThreshold: scenario === "remove-ed25519-signer" ? 1 : 2,
      medThreshold: scenario === "remove-ed25519-signer" ? 1 : 2,
      highThreshold: scenario === "remove-ed25519-signer" ? 1 : 2,
    })], [b]);
  }
}
function target(
  core: CoreEnv,
  scenario: Scenario,
  seed: number,
  muxedSource = false,
) {
  const signers = isPreauth(scenario)
    ? []
    : scenario === "remove-ed25519-signer"
    ? [extra]
    : scenario === "lower-threshold-unused-proof"
    ? [b, extra]
    : scenario === "source-op-to-removed-account"
    ? [b, a]
    : [b];
  return signed(
    core,
    b,
    [
      scenario === "source-op-to-removed-account"
        ? Operation.setOptions({
          source: a.publicKey(),
          homeDomain: "target-on-a",
        })
        : Operation.createAccount({
          destination: destination.publicKey(),
          startingBalance: "1",
        }),
    ],
    seed % 2 ? signers.toReversed() : signers,
    100 + (seed % 3) * 1000,
    scenario === "merge-source-with-future-selected-sequence",
    muxedSource,
  );
}
async function installPreauth(
  core: CoreEnv,
  envelope: xdr.TransactionEnvelope,
  scenario: Scenario,
) {
  assert(envelope.type === "envelopeTypeTx");
  const operations = [
    Operation.setOptions({
      source: b.publicKey(),
      signer: { preAuthTx: digest(core, envelope.value.tx), weight: 1 },
    }),
  ];
  if (scenario === "sponsored-preauth-threshold") {
    operations.unshift(
      Operation.beginSponsoringFutureReserves({
        source: sponsor.publicKey(),
        sponsoredId: b.publicKey(),
      }),
    );
    operations.push(
      Operation.endSponsoringFutureReserves({ source: b.publicKey() }),
    );
  }
  await apply(
    core,
    payer,
    operations,
    scenario === "sponsored-preauth-threshold"
      ? [payer, b, sponsor]
      : [payer, b],
  );
}
function actor(core: CoreEnv, scenario: Scenario, seed: number) {
  let operations: xdr.Operation[], signers = [a, b];
  switch (scenario) {
    case "independent":
      operations = [Operation.setOptions({ homeDomain: "independent-a" })];
      signers = [a];
      break;
    case "revoke-master":
      operations = [
        Operation.setOptions({ source: b.publicKey(), masterWeight: 0 }),
      ];
      break;
    case "raise-source-threshold":
    case "preauth-threshold":
    case "sponsored-preauth-threshold":
      operations = [
        Operation.setOptions({ source: b.publicKey(), lowThreshold: 2 }),
      ];
      break;
    case "raise-operation-threshold":
      operations = [
        Operation.setOptions({ source: b.publicKey(), medThreshold: 2 }),
      ];
      break;
    case "remove-ed25519-signer":
      operations = [
        Operation.setOptions({
          source: b.publicKey(),
          signer: { ed25519PublicKey: extra.publicKey(), weight: 0 },
        }),
      ];
      signers = [a, extra];
      break;
    case "lower-threshold-unused-proof":
      operations = [
        Operation.setOptions({
          source: b.publicKey(),
          lowThreshold: 1,
          medThreshold: 1,
          highThreshold: 1,
        }),
      ];
      signers = [a, b, extra];
      break;
    case "remove-source":
    case "merge-source-with-future-selected-sequence":
      operations = [
        Operation.accountMerge({
          source: b.publicKey(),
          destination: a.publicKey(),
        }),
      ];
      break;
    case "replace-source":
      operations = [
        Operation.accountMerge({
          source: b.publicKey(),
          destination: a.publicKey(),
        }),
        Operation.createAccount({
          destination: b.publicKey(),
          startingBalance: "10",
        }),
      ];
      break;
    case "source-op-to-removed-account":
      operations = [Operation.accountMerge({ destination: b.publicKey() })];
      signers = [a];
      break;
  }
  return signed(
    core,
    a,
    operations,
    seed % 2 ? signers.toReversed() : signers,
    100 * operations.length + (seed % 2) * 300,
  );
}
function wrapperDigest(core: CoreEnv, tx: xdr.FeeBumpTransaction) {
  return hash(
    new xdr.TransactionSignaturePayload({
      networkId: xdr.Hash.fromXdrObject(hash(core.networkPassphrase)),
      taggedTransaction: xdr.TransactionSignaturePayloadTaggedTransaction
        .envelopeTypeTxFeeBump(tx),
    }).toXDR(),
  );
}
function legacyActor(core: CoreEnv, c: Case) {
  const modern = actor(core, c.scenario, c.seed);
  assert(modern.type === "envelopeTypeTx");
  const original = modern.value;
  assert(original.tx.sourceAccount.type === "keyTypeEd25519");
  const timeBounds = c.seed % 3 === 0 ? null : new xdr.TimeBounds({
    minTime: c.seed % 3 === 1 ? 0n : BigInt(core.latest().closeTime) - 1n,
    maxTime: c.seed % 3 === 1 ? 0n : BigInt(core.latest().closeTime) + 100n,
  });
  const memo = [
    xdr.Memo.memoNone(),
    xdr.Memo.memoText("legacy input"),
    xdr.Memo.memoId(18_446_744_073_709_551_615n),
    xdr.Memo.memoHash(new Uint8Array(32).fill(23)),
    xdr.Memo.memoReturn(new Uint8Array(32).fill(24)),
  ][c.seed % 5];
  const native = new xdr.Transaction({
    sourceAccount: original.tx.sourceAccount,
    fee: original.tx.fee,
    seqNum: original.tx.seqNum,
    cond: timeBounds
      ? xdr.Preconditions.precondTime(timeBounds)
      : xdr.Preconditions.precondNone(),
    memo,
    operations: original.tx.operations,
    ext: original.tx.ext,
  });
  const signatures = original.signatures.map((proof) => {
    const key = [a, b, payer, sponsor, extra].find((key) =>
      hex(key.signatureHint()) === hex(proof.hint.toXdrObject())
    );
    assert(key, "same explicit actor identities and signature order");
    return new xdr.DecoratedSignature({
      hint: key.signatureHint(),
      signature: key.sign(digest(core, native)),
    });
  });
  return xdr.TransactionEnvelope.envelopeTypeTxV0(
    new xdr.TransactionV0Envelope({
      tx: new xdr.TransactionV0({
        sourceAccountEd25519: original.tx.sourceAccount.value,
        fee: original.tx.fee,
        seqNum: original.tx.seqNum,
        timeBounds,
        memo,
        operations: original.tx.operations,
        ext: xdr.TransactionV0Ext.v0(),
      }),
      signatures,
    }),
  );
}
function wrapTarget(core: CoreEnv, c: Case, target: xdr.TransactionEnvelope) {
  assert(target.type === "envelopeTypeTx");
  const feeOwner = c.wrapperScenario === "same-inner-payer"
    ? b
    : c.wrapperScenario === "shared-actor-payer"
    ? a
    : payer;
  const feeSource = c.seed % 3 === 0
    ? xdr.MuxedAccount.keyTypeMuxedEd25519(
      new xdr.MuxedAccountMed25519({
        id: 71n,
        ed25519: feeOwner.rawPublicKey(),
      }),
    )
    : mux(feeOwner);
  const tx = new xdr.FeeBumpTransaction({
    feeSource,
    fee: BigInt(target.value.tx.fee) * 2n + BigInt(c.seed % 2) * 300n,
    innerTx: xdr.FeeBumpTransactionInnerTx.envelopeTypeTx(target.value),
    ext: xdr.FeeBumpTransactionExt.v0(),
  });
  const key = c.wrapperScenario === "revoke-outer-signer" ? extra : feeOwner;
  return xdr.TransactionEnvelope.envelopeTypeTxFeeBump(
    new xdr.FeeBumpTransactionEnvelope({
      tx,
      signatures: c.wrapperScenario === "sponsored-outer-preauth" ? [] : [
        new xdr.DecoratedSignature({
          hint: key.signatureHint(),
          signature: key.sign(wrapperDigest(core, tx)),
        }),
      ],
    }),
  );
}
async function configureWrapper(
  core: CoreEnv,
  c: Case,
  wrapped: xdr.TransactionEnvelope,
) {
  if (c.wrapperScenario === "revoke-outer-signer") {
    await apply(core, payer, [
      Operation.setOptions({
        signer: { ed25519PublicKey: extra.publicKey(), weight: 1 },
        masterWeight: 0,
        lowThreshold: 1,
        medThreshold: 1,
        highThreshold: 1,
      }),
    ], [payer]);
  }
  if (c.wrapperScenario === "sponsored-outer-preauth") {
    assert(wrapped.type === "envelopeTypeTxFeeBump");
    await apply(core, payer, [
      Operation.beginSponsoringFutureReserves({
        source: sponsor.publicKey(),
        sponsoredId: payer.publicKey(),
      }),
      Operation.setOptions({
        source: payer.publicKey(),
        signer: { preAuthTx: wrapperDigest(core, wrapped.value.tx), weight: 1 },
        masterWeight: 1,
        lowThreshold: 1,
        medThreshold: 1,
        highThreshold: 1,
      }),
      Operation.endSponsoringFutureReserves({ source: payer.publicKey() }),
    ], [payer, sponsor]);
  }
}
function wrapperActor(core: CoreEnv, c: Case) {
  let operations: xdr.Operation[];
  let signers: Keypair[];
  switch (c.wrapperScenario) {
    case "revoke-outer-master":
      operations = [
        Operation.setOptions({ source: payer.publicKey(), masterWeight: 0 }),
      ];
      signers = [a, payer];
      break;
    case "revoke-outer-signer":
      operations = [
        Operation.setOptions({
          source: payer.publicKey(),
          signer: { ed25519PublicKey: extra.publicKey(), weight: 0 },
        }),
      ];
      signers = [a, extra];
      break;
    case "sponsored-outer-preauth":
      operations = [
        Operation.setOptions({ source: payer.publicKey(), lowThreshold: 2 }),
      ];
      signers = [a, payer];
      break;
    case "remove-outer-payer":
      operations = [
        Operation.accountMerge({
          source: payer.publicKey(),
          destination: a.publicKey(),
        }),
      ];
      signers = [a, payer];
      break;
    default:
      return actor(core, c.scenario, c.seed);
  }
  return signed(
    core,
    a,
    operations,
    c.seed % 2 ? signers.toReversed() : signers,
    100 * operations.length + (c.seed % 2) * 300,
  );
}
await Deno.writeTextFile(output + ".rows.jsonl", "", { createNew: true });
const rows: Record<string, unknown>[] = [];
for (const protocol of [28, 29]) {
  for (const c of cases) {
    const core = await CoreEnv.create({
      binary,
      manifest,
      protocolVersion: protocol,
      testingHighLimits: false,
      emitClassicEvents: true,
      networkPassphrase: `Colibri original ${
        legacyOnly ? "legacy v0" : "Classic"
      } batch ${c.name}; isolated synthetic ledger only`,
    });
    try {
      await setup(core, c.scenario);
      const muxedInner = wrapperOnly && c.seed % 3 === 0;
      let targetEnvelope: xdr.TransactionEnvelope = target(
        core,
        c.scenario,
        c.seed,
        muxedInner,
      );
      if (isPreauth(c.scenario)) {
        await installPreauth(core, targetEnvelope, c.scenario);
        assertEquals(
          hex(target(core, c.scenario, c.seed, muxedInner).toXDR()),
          hex(targetEnvelope.toXDR()),
          "same original preauthorized signed wire after setup",
        );
      }
      if (wrapperOnly) {
        const wrapped = wrapTarget(core, c, targetEnvelope);
        await configureWrapper(core, c, wrapped);
        assertEquals(
          hex(wrapTarget(core, c, targetEnvelope).toXDR()),
          hex(wrapped.toXDR()),
          "same original signed wrapper after setup",
        );
        targetEnvelope = wrapped;
      }
      const actorEnvelope = wrapperOnly
          ? wrapperActor(core, c)
          : legacyOnly
          ? legacyActor(core, c)
          : actor(core, c.scenario, c.seed),
        envelopes = c.seed % 2
          ? [targetEnvelope, actorEnvelope]
          : [actorEnvelope, targetEnvelope];
      const before = core.latest(),
        beforeTransaction = await entries(core),
        submitted: Awaited<ReturnType<CoreEnv["submit"]>>[] = [];
      for (const envelope of envelopes) {
        const value = await core.submit(envelope.toXDR("base64"));
        assertEquals(value.status, "PENDING", c.name);
        submitted.push(value);
      }
      assertEquals(
        core.latest(),
        before,
        "submission never applies a body or closes a ledger",
      );
      const closed = await core.close(BigInt(before.closeTime) + 1n),
        metadata =
          xdr.LedgerCloseMeta.fromXDR(closed.metadataXdr, "base64").value;
      const order = metadata.txProcessing.map((processed) => {
        const digest = hex(processed.result.transactionHash.toXdrObject()),
          index = submitted.findIndex((s) => s.hash === digest);
        assert(index >= 0, "every applied envelope was submitted");
        return index;
      });
      const row = {
        protocol,
        name: c.name,
        scenario: c.wrapperScenario ?? c.scenario,
        seed: c.seed,
        baseFee: 100,
        baseReserve: 5_000_000,
        networkIdHex: hex(hash(core.networkPassphrase)),
        admission: {
          ledger: before.sequence,
          timestamp: before.closeTime,
          hash: before.id,
          headerHex: hex(
            xdr.LedgerHeader.fromXDR(before.headerXdr, "base64").toXDR(),
          ),
        },
        closing: {
          ledger: closed.sequence,
          timestamp: closed.closeTime,
          headerHex: hex(
            xdr.LedgerHeader.fromXDR(closed.headerXdr, "base64").toXDR(),
          ),
        },
        beforeTransaction,
        after: await entries(core),
        envelopesHex: envelopes.map((envelope) => hex(envelope.toXDR())),
        transactionSetHex: hex(metadata.txSet.toXDR()),
        contentsHashHex: hex(
          metadata.ledgerHeader.header.scpValue.txSetHash.toXdrObject(),
        ),
        order,
        actorIndex: envelopes.indexOf(actorEnvelope),
        targetIndex: envelopes.indexOf(targetEnvelope),
        results: metadata.txProcessing.map((processed) => ({
          hashHex: hex(processed.result.transactionHash.toXdrObject()),
          resultHex: hex(processed.result.result.toXDR()),
          metadataHex: hex(processed.txApplyProcessing.toXDR()),
          feeProcessingHex: processed.feeProcessing.map((change) =>
            hex(change.toXDR())
          ),
        })),
        metadataHex: hex(
          xdr.LedgerCloseMeta.fromXDR(closed.metadataXdr, "base64").toXDR(),
        ),
      };
      await Deno.writeTextFile(
        output + ".rows.jsonl",
        JSON.stringify(row) + "\n",
        { append: true },
      );
      assertEquals(
        [...order].sort(),
        [0, 1],
        "both actual selected transactions exactly once",
      );
      assertEquals(
        hex(hash(metadata.txSet.toXDR())),
        row.contentsHashHex,
        "original set XDR determines application seed",
      );
      rows.push(row);
      console.log(
        `P${protocol} ${c.name}: actual order ${order.join(",")}, results ${
          metadata.txProcessing.map((p) => p.result.result.result.type).join(
            ",",
          )
        }`,
      );
    } catch (error) {
      await Deno.writeTextFile(
        output + ".failure.json",
        JSON.stringify(
          {
            protocol,
            name: c.name,
            error: String(error),
            latest: core.latest(),
          },
          null,
          2,
        ) + "\n",
        { createNew: true },
      );
      throw error;
    } finally {
      await core.dispose();
    }
  }
}
for (const protocol of [28, 29]) {
  for (const scenario of scenarios) {
    const witnesses = rows.filter((r) =>
      r.protocol === protocol && r.scenario === scenario
    );
    assertEquals(witnesses.length, 16);
    assertEquals(
      new Set(witnesses.map((r) => (r.order as number[])[0] === r.actorIndex))
        .size,
      2,
      `both genuine hash-derived orders required: P${protocol} ${scenario}`,
    );
  }
}
await Deno.writeTextFile(
  output,
  JSON.stringify(
    {
      schema: 1,
      coreRevision: "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7",
      coreSha256: manifest.sha256,
      testingHighLimits: false,
      classicEventsEnabled: true,
      casesPerProtocol: cases.length,
      caseNames: cases.map((c) => c.name),
      scenarios,
      seedsPerScenario: 16,
      ...(legacyOnly ? { inputMode: "legacy-v0" } : {}),
      scope: wrapperOnly
        ? "Original uncongested mixed ordinary/fee-bump selected sets: exact wire/hash/order, all-fees-first, shared actual payers, current inner proofs, outer admission-only auth, removal/replacement/preauth/merge constraints and complete state/fee/metadata. No forced order or full candidate auction/queue/parallel Soroban/public claim."
        : legacyOnly
        ? "Original legacy v0 ingress converted by actual Core to canonical v1: all five memo variants, absent/zero/finite time bounds, proof/order preservation and full selected set wire/hash/order, fee/state/metadata parity. Raw v0 remains invalid inside native generalized sets. No full public/auction/queue/host claim."
        : "Original uncongested ordinary selected sets and canonical wire/hash/order, all-fees-first and current-state application. No forced order, selected substitutes, full congestion auction/queue/parallel Soroban/public claim.",
      cases: rows,
    },
    null,
    2,
  ) + "\n",
  { createNew: true },
);
console.log(`Wrote ${rows.length} original Classic batch witnesses`);
