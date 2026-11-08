/** Original muxed restore/extension envelopes on pinned Core, with explicit pre-fix reds or exact Env comparison. */
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import {
  createEngineProfile,
  type EngineManifest,
  Env,
} from "@colibri/test-tooling/env";
import { b64, hex } from "colibri-env-internal/engine/codec.ts";
import { WasmHost } from "colibri-env-internal/engine/wire.ts";
import { decodeSnapshot } from "colibri-env-internal/world/snapshot.ts";
import * as ENV_ERROR from "colibri-env-internal/error.ts";
import {
  Account,
  Keypair,
  MuxedAccount,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";

interface Config {
  synthetic: true;
  protocol: 28 | 29;
  mode: "reference-red" | "compare";
  options: CoreEnvOptions;
  profileManifest: string;
  profileWasm: string;
  outputPath: string;
}
const configPath = Deno.args[0];
assert(configPath, "Explicit local pinned Core/profile configuration required");
const config = JSON.parse(await Deno.readTextFile(configPath)) as Config;
assertEquals(config.synthetic, true);
assert(config.mode === "reference-red" || config.mode === "compare");
assert(config.protocol === 28 || config.protocol === 29);
assertEquals(config.options.protocolVersion, config.protocol);
assertEquals(
  config.options.manifest.provenance?.revision,
  "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7",
);
const manifest = JSON.parse(
  await Deno.readTextFile(config.profileManifest),
) as EngineManifest;
assertEquals(manifest.protocol, config.protocol);
const compressed = await Deno.readFile(config.profileWasm);
const profile = createEngineProfile(
  manifest,
  () => Promise.resolve(b64(compressed)),
);
const payer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(231));
const actor = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(232));
const network =
  "Colibri isolated muxed restore and extension source comparison";
const allowance = 1_000_000n;
const rows: Record<string, unknown>[] = [];
const { describe, it, afterAll } = recordColibriTests(import.meta.url);
const roles = [
  { name: "plain-control", muxedPayer: false, operation: "none" },
  { name: "muxed-payer", muxedPayer: true, operation: "none" },
  { name: "muxed-same-operation", muxedPayer: false, operation: "same-muxed" },
  { name: "both-muxed-same", muxedPayer: true, operation: "same-muxed" },
  {
    name: "muxed-distinct-operation",
    muxedPayer: false,
    operation: "distinct-muxed",
  },
  { name: "muxed-payer-distinct-G", muxedPayer: true, operation: "distinct-G" },
  {
    name: "both-muxed-distinct",
    muxedPayer: true,
    operation: "distinct-muxed",
  },
] as const;
type Role = typeof roles[number];
type Kind = "restoreFootprint" | "extendFootprintTtl";
function muxed(key: Keypair, id: string): string {
  return new MuxedAccount(new Account(key.publicKey(), "0"), id).accountId();
}
function envelope(
  kind: Kind,
  role: Role,
  sequence: string,
  signers: readonly Keypair[],
) {
  const operationSource = role.operation === "none"
    ? undefined
    : role.operation === "same-muxed"
    ? muxed(payer, "102")
    : role.operation === "distinct-muxed"
    ? muxed(actor, "103")
    : actor.publicKey();
  const source = new Account(payer.publicKey(), sequence);
  const tx = new TransactionBuilder(
    role.muxedPayer ? new MuxedAccount(source, "101") : source,
    {
      networkPassphrase: network,
      fee: String(allowance + 100n),
    },
  ).addOperation(
    kind === "restoreFootprint"
      ? Operation.restoreFootprint({ source: operationSource })
      : Operation.extendFootprintTtl({
        source: operationSource,
        extendTo: 100,
      }),
  )
    .setSorobanData(
      new SorobanDataBuilder().setResources(0, 0, 0).setResourceFee(allowance)
        .build(),
    )
    .setTimeout(0).build();
  if (signers.length) tx.sign(...signers);
  assertEquals(tx.operations.length, 1);
  assertEquals(tx.operations[0].type, kind);
  assertEquals(tx.signatures.length, signers.length);
  assertEquals(
    hex(tx.toEnvelope().toXDR()),
    hex(xdr.TransactionEnvelope.fromXDR(tx.toXDR(), "base64").toXDR()),
  );
  for (const key of signers) {
    const signature = tx.signatures.find((value) =>
      hex(value.hint.toBytes()) === hex(key.signatureHint())
    );
    assert(
      signature && key.verify(tx.hash(), signature.signature),
      "Original envelope signature must verify",
    );
  }
  return tx;
}
// Construct/sign every role before any native process starts. These are empty
// footprint role/fee controls, not storage-restoration/TTL lifecycle coverage.
for (const kind of ["restoreFootprint", "extendFootprintTtl"] as const) {
  for (const role of roles) {
    envelope(
      kind,
      role,
      "42",
      role.operation.startsWith("distinct") ? [payer, actor] : [payer],
    );
  }
}
if (Deno.args[1] === "preflight") {
  console.log(
    JSON.stringify({
      status: "PASS_SIGNED_INPUT_CONSTRUCTION",
      protocol: config.protocol,
      roles: 14,
      nativeProcessStarted: false,
      profile: profile.id,
    }),
  );
  Deno.exit(0);
}

async function loadConfiguration(core: CoreEnv, env: Env) {
  const names = [
    xdr.ConfigSettingId.configSettingContractMaxSizeBytes,
    xdr.ConfigSettingId.configSettingContractComputeV0,
    xdr.ConfigSettingId.configSettingContractLedgerCostV0,
    xdr.ConfigSettingId.configSettingContractLedgerCostExtV0,
    xdr.ConfigSettingId.configSettingContractHistoricalDataV0,
    xdr.ConfigSettingId.configSettingContractEventsV0,
    xdr.ConfigSettingId.configSettingContractBandwidthV0,
    xdr.ConfigSettingId.configSettingStateArchival,
    xdr.ConfigSettingId.configSettingContractCostParamsCpuInstructions,
    xdr.ConfigSettingId.configSettingContractCostParamsMemoryBytes,
    xdr.ConfigSettingId.configSettingLiveSorobanStateSizeWindow,
    xdr.ConfigSettingId.configSettingContractDataKeySizeBytes,
    xdr.ConfigSettingId.configSettingContractDataEntrySizeBytes,
  ];
  const captured = await core.readLedgerEntries(
    names.map((configSettingId) =>
      xdr.LedgerKey.configSetting(
        new xdr.LedgerKeyConfigSetting({ configSettingId }),
      )
    ),
  );
  const entries = captured.entries.map((entry) => {
    assert(entry?.data.type === "configSetting");
    return entry;
  });
  await env.testing.network.loadConfiguration({
    configSettingEntries: entries.map((entry) => {
      assert(entry.data.type === "configSetting");
      return entry.data.value;
    }),
    ledgerEntries: entries,
    provenance: {
      label: "Pinned Core muxed restore/extension reference",
      ledger: captured.ledger.sequence,
    },
  });
}
async function record(value: Record<string, unknown>) {
  rows.push(value);
  await Deno.writeTextFile(
    config.outputPath + ".jsonl",
    JSON.stringify(value) + "\n",
    { append: true, create: true },
  );
}
describe(`Muxed Soroban source reference P${config.protocol}`, () => {
  afterAll(async () => {
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          status: rows.length === 18
            ? config.mode === "compare"
              ? "PASS_BOUNDED_CORE_ENV_MUXED_PARITY"
              : "PASS_CORE_REFERENCE_WITH_ENV_GUARD_REDS"
            : "INCOMPLETE",
          protocol: config.protocol,
          mode: config.mode,
          coreRevision: config.options.manifest.provenance?.revision,
          coreBinarySha256: config.options.manifest.sha256,
          privateProfile: manifest,
          strictEnvelopeAndContractAuth: true,
          testingHighLimits: true,
          emptyFootprintRoleScope: true,
          cases: rows,
          fullR04Accepted: false,
          defaultAdopted: false,
          published: false,
        },
        null,
        2,
      ) + "\n",
    );
  });
  it("preserves each original signed envelope, account role, fee/sequence and rejection boundary", async () => {
    const env = await Env.create({ profile, networkPassphrase: network });
    const native = config.mode === "reference-red"
      ? await WasmHost.create(await profile.load())
      : undefined;
    let core: CoreEnv | undefined;
    try {
      if (native) native.request({ op: "init" });
      assertEquals(env.auth, { envelope: "enforce", contract: "enforce" });
      core = await CoreEnv.create({
        ...config.options,
        networkPassphrase: network,
        testingHighLimits: true,
      });
      await core.upgrade({ baseReserve: 5_000_000 });
      await core.close(BigInt(core.latest().closeTime) + 1n);
      await core.createAccount(payer, "1000");
      await core.createAccount(actor, "1000");
      await env.testing.ledger.set({
        sequence: core.latest().sequence,
        timestamp: BigInt(core.latest().closeTime),
      });
      await loadConfiguration(core, env);
      const synchronizeAccounts = async () => {
        assert(core);
        await env.testing.ledger.set({
          sequence: core.latest().sequence,
          timestamp: BigInt(core.latest().closeTime),
        });
        const keys = [payer, actor].map((key) =>
          xdr.LedgerKey.account(
            new xdr.LedgerKeyAccount({ accountId: key.xdrAccountId() }),
          )
        );
        for (const entry of (await core.readLedgerEntries(keys)).entries) {
          assert(entry?.data.type === "account");
          await env.accounts.import(entry, { onExists: "replace" });
        }
      };
      await synchronizeAccounts();
      for (const kind of ["restoreFootprint", "extendFootprintTtl"] as const) {
        const cases = [
          ...roles.map((role) => ({
            role,
            label: role.name,
            signers: role.operation.startsWith("distinct")
              ? [payer, actor]
              : [payer],
            failure: undefined,
          })),
          {
            role: roles[6],
            label: "missing-payer-proof",
            signers: [actor],
            failure: "txBadAuth",
          },
          {
            role: roles[6],
            label: "missing-operation-proof",
            signers: [payer],
            failure: "opBadAuth",
          },
        ];
        for (const item of cases) {
          const label = `${kind}:${item.label}`;
          // Only the pre-fix reference mode synchronizes diagnostic worlds.
          // The parity mode must carry every previous native account effect.
          if (config.mode === "reference-red") await synchronizeAccounts();
          const time = BigInt(core.latest().closeTime) + 1n;
          await env.testing.ledger.set({
            sequence: core.latest().sequence + 1,
            timestamp: time,
          });
          const before = await env.snapshots.capture();
          const payerBefore = core.account(payer.publicKey()),
            actorBefore = core.account(actor.publicKey());
          const tx = envelope(
              kind,
              item.role,
              String(payerBefore.seqNum),
              item.signers,
            ),
            original = tx.toXDR();
          const isRed = config.mode === "reference-red" &&
            item.role.name !== "plain-control";
          let publicGuard: string | undefined, nativeGuard: string | undefined;
          if (isRed) {
            publicGuard = (await assertRejects(
              () => env.transactions.validate(tx.toEnvelope()),
              ENV_ERROR.Unsupported,
              "Muxed",
            )).message;
            assert(native);
            const state = decodeSnapshot(before.bytes, network, profile).state;
            native.request({ ...state.meta, op: "import" }, state.blobs);
            nativeGuard = assertThrows(
              () =>
                native.request({ op: "validate_transaction", localTime: "0" }, [
                  tx.toEnvelope().toXDR(),
                ]),
              ENV_ERROR.Unsupported,
              "unmuxed transaction and operation sources",
            ).message;
            assertEquals((await env.snapshots.capture()).bytes, before.bytes);
          }
          const sent = await core.submit(tx);
          if (item.failure) {
            assertEquals(sent.status, "ERROR", label);
            assert(sent.error);
            const actual = xdr.TransactionResult.fromXDR(sent.error, "base64");
            if (item.failure === "txBadAuth") {
              assertEquals(actual.result.type, "txBadAuth", label);
            } else {
              assert(actual.result.type === "txFailed");
              assertEquals(actual.result.value.map((result) => result.type), [
                "opBadAuth",
              ], label);
            }
            const header = xdr.LedgerHeader.fromXDR(
              core.latest().headerXdr,
              "base64",
            );
            assertEquals(actual.feeCharged, allowance + BigInt(header.baseFee));
            let directResult: string | undefined;
            if (!isRed) {
              const portable = await env.transactions.apply(tx.toEnvelope());
              assert(portable.phase === "rejected");
              assertEquals(portable.transactionResult.feeCharged, 0n);
              const quote = actual.toXdrObject();
              quote.feeCharged = 0n;
              directResult = portable.transactionResult.toXDR("base64");
              assertEquals(
                directResult,
                xdr.TransactionResult.fromXdrObject(quote).toXDR("base64"),
              );
              assertEquals((await env.snapshots.capture()).bytes, before.bytes);
            }
            assertEquals(
              core.account(payer.publicKey()).toXDR(),
              payerBefore.toXDR(),
            );
            assertEquals(
              core.account(actor.publicKey()).toXDR(),
              actorBefore.toXDR(),
            );
            await record({
              label,
              envelopeXdr: original,
              phase: "admission",
              resultXdr: sent.error,
              directResultXdr: directResult,
              rejectionFeeQuote: String(actual.feeCharged),
              directRejectionDebit: isRed ? undefined : "0",
              publicGuard,
              nativeGuard,
            });
            continue;
          }
          assertEquals(sent.status, "PENDING", label);
          const portable = isRed
            ? undefined
            : await env.transactions.apply(tx.toEnvelope());
          const closed = await core.close(time),
            actual = core.transaction(sent.hash);
          assertEquals(closed.protocolVersion, config.protocol);
          assert(actual.status === "SUCCESS", label);
          assertEquals(actual.envelopeXdr, original);
          const result = xdr.TransactionResult.fromXDR(
            actual.resultXdr,
            "base64",
          );
          assert(result.result.type === "txSuccess");
          assertEquals(result.result.value.map((value) => value.type), [
            "opInner",
          ]);
          const payerAfter = core.account(payer.publicKey()),
            actorAfter = core.account(actor.publicKey());
          assertEquals(payerAfter.seqNum, payerBefore.seqNum + 1n);
          assertEquals(
            payerAfter.balance,
            payerBefore.balance - result.feeCharged,
          );
          assertEquals(actorAfter.toXDR(), actorBefore.toXDR());
          if (portable) {
            assert(portable.phase === "applied" && portable.success);
            assertEquals(
              portable.transactionResult.toXDR("base64"),
              actual.resultXdr,
              label,
            );
            const accountKeys = [payer, actor].map((key) =>
              xdr.LedgerKey.account(
                new xdr.LedgerKeyAccount({ accountId: key.xdrAccountId() }),
              )
            );
            const actualEntries =
              (await core.readLedgerEntries(accountKeys)).entries;
            for (const [index, key] of [payer, actor].entries()) {
              assert(actualEntries[index]?.data.type === "account");
              assertEquals(
                (await env.accounts.get(key.publicKey()))?.toXDR(),
                actualEntries[index]!.toXDR(),
                `${label}: full account entry ${index}`,
              );
            }
            assertEquals(portable.events, []);
            assertEquals(portable.effects, []);
            assertEquals(portable.changes, []);
          }
          await record({
            label,
            envelopeXdr: original,
            phase: "application",
            resultXdr: actual.resultXdr,
            resultMetaXdr: actual.resultMetaXdr,
            payerBefore: payerBefore.toXDR("base64"),
            payerAfter: payerAfter.toXDR("base64"),
            actorBefore: actorBefore.toXDR("base64"),
            actorAfter: actorAfter.toXDR("base64"),
            portableResultXdr: portable?.transactionResult.toXDR("base64"),
            publicGuard,
            nativeGuard,
            ledger: closed.sequence,
          });
        }
      }
    } finally {
      native?.dispose();
      await env.dispose();
      if (core) await core.dispose();
    }
  });
});
