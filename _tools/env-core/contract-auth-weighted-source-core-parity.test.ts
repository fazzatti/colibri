/** Compare weighted Soroban source admission and effects with pinned Core. */
import { assert, assertEquals } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import {
  createEngineProfile,
  type EngineManifest,
  Env,
} from "@colibri/test-tooling/env";
import { b64, hex } from "colibri-env-internal/engine/codec.ts";
import { envelopeThresholdCases } from "colibri-internal/tests/env/envelope-threshold-cases.ts";
import {
  Account,
  Address,
  Asset,
  authorizeEntry,
  Contract,
  hash,
  Keypair,
  nativeToScVal,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";

interface Config {
  synthetic: true;
  protocol: 28 | 29;
  options: CoreEnvOptions;
  profileManifest: string;
  profileWasm: string;
  outputPath: string;
  skipInitialProofCases?: boolean;
  signerCount?: 2 | 3;
  thresholdCase?: string;
}

const configPath = Deno.args[0];
assert(
  configPath,
  "Explicit local Core and private profile configuration required",
);
const config = JSON.parse(await Deno.readTextFile(configPath)) as Config;
assertEquals(config.synthetic, true);
assert(config.protocol === 28 || config.protocol === 29);
assert(!config.skipInitialProofCases || config.protocol === 28);
assert(
  config.signerCount === undefined || config.signerCount === 2 ||
    config.signerCount === 3,
);
const twoOfThree = config.signerCount === 3;
const thresholdCase = config.thresholdCase === undefined
  ? undefined
  : envelopeThresholdCases.find((item) => item.name === config.thresholdCase);
assert(config.thresholdCase === undefined || thresholdCase);
assert(!thresholdCase || !config.skipInitialProofCases);
assert(!twoOfThree || !config.skipInitialProofCases);
assertEquals(config.options.protocolVersion, config.protocol);
assertEquals(
  config.options.manifest.provenance?.revision,
  "a9d72b0cac3a89ebbcf926af449ac73089e0f8f7",
);
const manifest = JSON.parse(await Deno.readTextFile(config.profileManifest)) as
  & EngineManifest
  & { contractAuthPolicy?: string };
assertEquals(manifest.protocol, config.protocol);
assertEquals(manifest.contractAuthPolicy, "explicit-policy-v1");
const compressed = await Deno.readFile(config.profileWasm);
const profile = createEngineProfile(
  manifest,
  () => Promise.resolve(b64(compressed)),
);
const wasm = await Deno.readFile(
  new URL(
    import.meta.resolve("colibri-internal/env-engine/fixtures/contract.wasm"),
  ),
);
const payer = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(217));
const owner = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(218));
const seeds = thresholdCase
  ? Array.from(
    { length: thresholdCase.signerWeights.length },
    (_, index) => 219 + index,
  )
  : twoOfThree
  ? [219, 220, 221]
  : [219, 220];
const signers = seeds.map((seed) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(seed))
).sort((a, b) => hex(a.rawPublicKey()).localeCompare(hex(b.rawPublicKey())));
const authorizingSigners = signers.slice(0, 2);
const signingWeights = thresholdCase?.signerWeights ?? signers.map(() => 1);
const activeSigners = signers.map((key, index) => ({
  key,
  weight: signingWeights[index],
})).filter((item) => item.weight > 0);
const masterWeight = thresholdCase?.masterWeight ?? 0;
const thresholds = thresholdCase?.thresholds ?? [1, 2, 2];
const targetCases = thresholdCase?.proofs.length ??
  (config.skipInitialProofCases ? 3 : twoOfThree ? 10 : 6);
const network = "Colibri isolated weighted Soroban source reference";
const { describe, it, afterAll } = recordColibriTests(import.meta.url);
const rows: Record<string, unknown>[] = [];
const u = (value: number) => nativeToScVal(value, { type: "u32" });
const address = (value: string) => Address.fromString(value).toScVal();

async function loadConfiguration(core: CoreEnv, env: Env) {
  const ids = [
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
    ids.map((configSettingId) =>
      xdr.LedgerKey.configSetting(
        new xdr.LedgerKeyConfigSetting({ configSettingId }),
      )
    ),
  );
  const records = captured.entries.map((entry) => {
    assert(entry?.data.type === "configSetting");
    return entry;
  });
  await env.testing.network.loadConfiguration({
    configSettingEntries: records.map((entry) => {
      assert(entry.data.type === "configSetting");
      return entry.data.value;
    }),
    ledgerEntries: records,
    provenance: {
      label: "Pinned Core weighted Soroban source reference",
      ledger: captured.ledger.sequence,
    },
  });
}

function contractKeys(data: xdr.SorobanTransactionData) {
  const keys = [
    ...data.resources.footprint.readOnly,
    ...data.resources.footprint.readWrite,
  ]
    .filter((key) =>
      key.type === "contractCode" || key.type === "contractData"
    );
  return [...new Map(keys.map((key) => [key.toXDR("base64"), key])).values()];
}

async function compareStorage(
  core: CoreEnv,
  env: Env,
  keys: xdr.LedgerKey[],
  label: string,
) {
  const ttl = keys.map((key) =>
    xdr.LedgerKey.ttl(new xdr.LedgerKeyTtl({ keyHash: hash(key.toXDR()) }))
  );
  const actual = (await core.readLedgerEntries([...keys, ...ttl])).entries;
  const portable = await env.storage.inspect(keys);
  assertEquals(portable.length, keys.length);
  for (let i = 0; i < keys.length; i++) {
    const view = portable[i];
    const entry = view.state === "missing" ? null : view.entry;
    const ttlEntry = view.state === "missing" ? null : view.ttlEntry ?? null;
    assertEquals(
      entry?.toXDR("base64") ?? null,
      actual[i]?.toXDR("base64") ?? null,
      `${label}: entry ${i}`,
    );
    assertEquals(
      ttlEntry?.toXDR("base64") ?? null,
      actual[i + keys.length]?.toXDR("base64") ?? null,
      `${label}: TTL ${i}`,
    );
  }
}

describe(`Weighted Soroban source reference from actual Core P${config.protocol}`, () => {
  afterAll(async () => {
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          status: rows.length === 3 + targetCases
            ? "PASS_BOUNDED_STRICT_CASES"
            : "INCOMPLETE",
          protocol: config.protocol,
          coreRevision: config.options.manifest.provenance?.revision,
          coreBinarySha256: config.options.manifest.sha256,
          privateProfile: manifest,
          testingHighLimits: true,
          strictEnvelopeAndContractAuth: true,
          coreReferenceOnly: false,
          cases: rows,
          setupCases: 3,
          authorizationCases: targetCases,
          thresholdCase: thresholdCase?.name,
          configuredSignerCount: activeSigners.length,
          signingState: {
            masterWeight,
            thresholds,
            signerWeights: signingWeights,
          },
          signerCount: signers.length,
          retainedInitialP28Cases: config.skipInitialProofCases ? 3 : 0,
          envWeightedSourceCompared: true,
          fullR07Accepted: false,
          defaultAdopted: false,
          published: false,
        },
        null,
        2,
      ) + "\n",
    );
  });

  it("records weighted-source proof and reserve decisions from Core", async () => {
    const env = await Env.create({ profile, networkPassphrase: network });
    let core: CoreEnv | undefined;
    try {
      assertEquals(env.auth, { envelope: "enforce", contract: "enforce" });
      core = await CoreEnv.create({
        ...config.options,
        networkPassphrase: network,
        testingHighLimits: true,
      });
      assertEquals(core.latest().protocolVersion, config.protocol);
      await core.upgrade({ baseReserve: 5_000_000 });
      await core.close(BigInt(core.latest().closeTime) + 1n);
      const funded = await core.createAccount(payer, "1000");
      await core.createAccount(owner, "1000");
      const configure = core.build(owner, [
        ...activeSigners.map(({ key, weight }) =>
          Operation.setOptions({
            signer: { ed25519PublicKey: key.publicKey(), weight },
          })
        ),
        Operation.setOptions({
          masterWeight,
          lowThreshold: thresholds[0],
          medThreshold: thresholds[1],
          highThreshold: thresholds[2],
        }),
      ]);
      const configured = await core.submit(configure);
      assertEquals(configured.status, "PENDING");
      await core.close(BigInt(core.latest().closeTime) + 1n);
      assertEquals(core.transaction(configured.hash).status, "SUCCESS");
      const ownerKey = xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({
          accountId: owner.xdrAccountId(),
        }),
      );
      const nativeOwner = (await core.readLedgerEntries([ownerKey])).entries[0];
      assert(nativeOwner?.data.type === "account");
      assertEquals(
        nativeOwner.data.value.thresholds.toBytes(),
        new Uint8Array([masterWeight, ...thresholds]),
      );
      assertEquals(nativeOwner.data.value.signers.length, activeSigners.length);
      await env.testing.ledger.set({
        sequence: core.latest().sequence,
        timestamp: BigInt(core.latest().closeTime),
      });
      await env.accounts.register({
        address: payer.publicKey(),
        balanceStroops: funded.balance,
        sequence: funded.seqNum,
      });
      await env.accounts.import(nativeOwner);
      await loadConfiguration(core, env);

      const state = async () => {
        const entry = await env.accounts.get(payer.publicKey());
        assert(entry?.data.type === "account");
        return entry.data.value;
      };
      const align = async () => {
        assert(core);
        const time = BigInt(core.latest().closeTime) + 1n;
        await env.testing.ledger.set({
          sequence: core.latest().sequence + 1,
          timestamp: time,
        });
        assertEquals(
          (await state()).toXDR("base64"),
          core.account(payer.publicKey()).toXDR("base64"),
        );
        return time;
      };
      const builder = async (operation: xdr.Operation) =>
        new TransactionBuilder(
          new Account(payer.publicKey(), (await state()).seqNum.toString()),
          { networkPassphrase: network, fee: "100" },
        ).addOperation(operation).setTimeout(0);

      const prepare = async (
        operation: xdr.Operation,
        proofSigners?: readonly Keypair[],
        expiry?: number,
      ) => {
        const simulated = await env.transactions.simulate(
          (await builder(operation)).build().toEnvelope(),
        );
        assert(operation.body.type === "invokeHostFunction");
        let auth = [...simulated.auth];
        if (proofSigners !== undefined) {
          assertEquals(auth.length, 1);
          assert(expiry !== undefined);
          const ordered = [...proofSigners].sort((a, b) =>
            hex(a.rawPublicKey()).localeCompare(hex(b.rawPublicKey()))
          );
          auth = [
            await authorizeEntry(
              auth[0],
              (_preimage, payload) =>
                Promise.resolve({
                  signatureScVal: xdr.ScVal.scvVec(ordered.map((signer) =>
                    nativeToScVal({
                      public_key: signer.rawPublicKey(),
                      signature: signer.sign(payload),
                    }, {
                      type: {
                        public_key: ["symbol", null],
                        signature: ["symbol", null],
                      },
                    })
                  )),
                }),
              expiry,
              network,
            ),
          ];
        }
        const invoke = Operation.invokeHostFunction({
          func: operation.body.value.hostFunction,
          auth,
        });
        const resources = simulated.transactionData.resources;
        const data = new SorobanDataBuilder(simulated.transactionData)
          .setResources(
            Math.max(resources.instructions, 25_000_000),
            resources.diskReadBytes,
            resources.writeBytes,
          )
          .setResourceFee((simulated.resourceFee + 1_000_000n).toString())
          .build();
        return { invoke, data, auth };
      };

      const compare = async (
        label: string,
        prepared: Awaited<ReturnType<typeof prepare>>,
        time: bigint,
        success: boolean,
      ) => {
        assert(core);
        const keys = contractKeys(prepared.data);
        await compareStorage(core, env, keys, `${label}: before`);
        const tx = (await builder(prepared.invoke)).setSorobanData(
          prepared.data,
        ).build();
        tx.sign(payer);
        assertEquals(tx.signatures.length, 1);
        const original = tx.toXDR();
        const submitted = await core.submit(tx);
        assertEquals(submitted.status, "PENDING", label);
        const portable = await env.transactions.apply(tx.toEnvelope());
        assert(portable.phase === "applied", label);
        const closed = await core.close(time);
        assertEquals(closed.protocolVersion, config.protocol);
        const actual = core.transaction(submitted.hash);
        assert(actual.status !== "NOT_FOUND", label);
        assertEquals(
          actual.envelopeXdr,
          original,
          `${label}: original envelope`,
        );
        assertEquals(portable.success, success, label);
        assertEquals(actual.status, success ? "SUCCESS" : "FAILED", label);
        assertEquals(
          portable.transactionResult.toXDR("base64"),
          actual.resultXdr,
          `${label}: result and fee`,
        );
        assertEquals(
          portable.auth.map((entry) => entry.toXDR("base64")),
          prepared.auth.map((entry) => entry.toXDR("base64")),
          `${label}: original auth`,
        );
        assertEquals(
          (await state()).toXDR("base64"),
          core.account(payer.publicKey()).toXDR("base64"),
          `${label}: payer state`,
        );
        const actualOwner =
          (await core.readLedgerEntries([ownerKey])).entries[0];
        assert(actualOwner?.data.type === "account");
        assertEquals(
          (await env.accounts.get(owner.publicKey()))?.toXDR("base64"),
          actualOwner.toXDR("base64"),
          `${label}: full weighted owner entry`,
        );
        const meta = xdr.TransactionMeta.fromXDR(
          actual.resultMetaXdr,
          "base64",
        );
        assert(meta.type === "v4");
        assertEquals(
          portable.events.map((event) => event.toXDR("base64")),
          meta.value.operations.flatMap((operation) =>
            operation.events.map((event) => event.toXDR("base64"))
          ),
          `${label}: contract events`,
        );
        await compareStorage(core, env, keys, `${label}: after`);
        rows.push({
          label,
          envelopeXdr: original,
          resultXdr: actual.resultXdr,
          resultMetaXdr: actual.resultMetaXdr,
          ledger: closed.sequence,
          success,
          contractKeys: keys.map((key) => key.toXDR("base64")),
        });
        await Deno.writeTextFile(
          config.outputPath + ".jsonl",
          JSON.stringify(rows.at(-1)) + "\n",
          { append: true, create: true },
        );
        return portable;
      };

      let time = await align();
      const upload = await compare(
        "upload",
        await prepare(Operation.uploadContractWasm({ wasm })),
        time,
        true,
      );
      assert(upload.returnValue?.type === "scvBytes");
      assertEquals(upload.returnValue.value.toBytes(), hash(wasm));
      const deploy = (seed: number) =>
        Operation.createCustomContract({
          address: Address.fromString(payer.publicKey()),
          wasmHash: hash(wasm),
          salt: new Uint8Array(32).fill(seed),
        });
      time = await align();
      const appResult = await compare(
        "deploy-app",
        await prepare(deploy(2)),
        time,
        true,
      );
      assert(appResult.returnValue?.type === "scvAddress");
      const app = new Contract(
        Address.fromScAddress(appResult.returnValue.value).toString(),
      );
      time = await align();
      await compare(
        "initialize-admin",
        await prepare(app.call("init_admin", address(owner.publicKey()))),
        time,
        true,
      );

      const operation = thresholdCase?.operation === "restore"
        ? Operation.restoreFootprint({})
        : app.call("put", u(31));
      const ownerBuilder = () => {
        assert(core);
        const builder = new TransactionBuilder(
          new Account(
            owner.publicKey(),
            core.account(owner.publicKey()).seqNum.toString(),
          ),
          { networkPassphrase: network, fee: "100" },
        ).addOperation(operation).setTimeout(0);
        return thresholdCase?.operation === "restore"
          ? builder.setSorobanData(new SorobanDataBuilder().build())
          : builder;
      };
      const simulated = await env.transactions.simulate(
        ownerBuilder().build().toEnvelope(),
      );
      assertEquals(simulated.auth.length, 0);
      const resources = simulated.transactionData.resources;
      const data = new SorobanDataBuilder(simulated.transactionData)
        .setResources(
          Math.max(
            resources.instructions,
            thresholdCase?.operation === "restore" ? 0 : 25_000_000,
          ),
          resources.diskReadBytes,
          resources.writeBytes,
        )
        .setResourceFee((simulated.resourceFee + 1_000_000n).toString())
        .build();
      const transaction = () => ownerBuilder().setSorobanData(data).build();
      const recordReference = async (row: Record<string, unknown>) => {
        rows.push(row);
        await Deno.writeTextFile(
          config.outputPath + ".jsonl",
          JSON.stringify(row) + "\n",
          { append: true, create: true },
        );
      };
      const compareOwner = async (label: string) => {
        assert(core);
        const actual = (await core.readLedgerEntries([ownerKey])).entries[0];
        const portable = await env.accounts.get(owner.publicKey());
        assert(
          actual?.data.type === "account" && portable?.data.type === "account",
          label,
        );
        assertEquals(
          portable.toXDR("base64"),
          actual.toXDR("base64"),
          `${label}: full source entry`,
        );
        return portable.data.value;
      };
      const syncAccountsFromCore = async () => {
        assert(core);
        const payerKey = xdr.LedgerKey.account(
          new xdr.LedgerKeyAccount({ accountId: payer.xdrAccountId() }),
        );
        const captured = await core.readLedgerEntries([ownerKey, payerKey]);
        // Core's account entries may have been modified in the just-closed
        // ledger; advance the fixture ledger before importing those entries.
        await env.testing.ledger.set({
          sequence: core.latest().sequence,
          timestamp: BigInt(core.latest().closeTime),
        });
        for (const entry of captured.entries) {
          assert(entry?.data.type === "account");
          await env.accounts.import(entry, { onExists: "replace" });
        }
        await compareOwner("synchronized Core setup");
      };
      const recordRejected = async (
        label: string,
        keys: readonly Keypair[],
        expected:
          | "txBadAuth"
          | "opBadAuth"
          | "txBadAuthExtra"
          | "txInsufficientBalance",
      ) => {
        assert(core);
        const before = core.account(owner.publicKey()).toXDR("base64");
        const sourceBefore = await compareOwner(`${label}: before`);
        assertEquals(sourceBefore.toXDR("base64"), before);
        const checkpoint = await env.snapshots.capture();
        const storageKeys = contractKeys(data);
        await compareStorage(core, env, storageKeys, `${label}: before`);
        const ledger = core.latest().sequence;
        const tx = transaction();
        tx.sign(...keys);
        const sent = await core.submit(tx);
        assertEquals(sent.status, "ERROR", label);
        assert(sent.error, label);
        const native = xdr.TransactionResult.fromXDR(sent.error, "base64");
        const portable = await env.transactions.apply(tx.toEnvelope());
        assert(portable.phase === "rejected", label);
        if (expected === "opBadAuth") {
          assertEquals(native.result.type, "txFailed", label);
          assert(native.result.type === "txFailed");
          assertEquals(native.result.value.length, 1, label);
          assertEquals(native.result.value[0].type, "opBadAuth", label);
        } else {
          assertEquals(native.result.type, expected, label);
        }
        // Env's direct rejection receipt reports actual debit (zero). Core's
        // ingress wire result carries a fee quote even though nothing is debited.
        const header = xdr.LedgerHeader.fromXDR(
          core.latest().headerXdr,
          "base64",
        );
        assertEquals(
          native.feeCharged,
          data.resourceFee + BigInt(header.baseFee),
          `${label}: Core fee quote`,
        );
        assertEquals(
          portable.transactionResult.feeCharged,
          0n,
          `${label}: Env rejection debit`,
        );
        const normalized = native.toXdrObject();
        normalized.feeCharged = 0n;
        assertEquals(
          portable.transactionResult.toXDR("base64"),
          xdr.TransactionResult.fromXdrObject(normalized).toXDR("base64"),
          `${label}: result with documented fee projection`,
        );
        assertEquals(
          (await env.snapshots.capture()).bytes,
          checkpoint.bytes,
          `${label}: Env rollback`,
        );
        const after = core.account(owner.publicKey()).toXDR("base64");
        assertEquals(after, before, label);
        assertEquals(core.latest().sequence, ledger, label);
        await compareOwner(`${label}: after`);
        await compareStorage(core, env, storageKeys, `${label}: after`);
        await recordReference({
          label,
          envelopeXdr: tx.toXDR(),
          resultXdr: sent.error,
          portableResultXdr: portable.transactionResult.toXDR("base64"),
          coreFeeQuote: native.feeCharged.toString(),
          portableRejectionDebit: "0",
          resultComparedWithFeeProjection: true,
          ownerBefore: before,
          ownerAfter: after,
          ledger,
          observedLedger: core.latest().sequence,
          success: false,
        });
      };
      const compareAccepted = async (
        label: string,
        tx: ReturnType<typeof transaction>,
        time: bigint,
      ) => {
        assert(core);
        const before = await compareOwner(`${label}: before`);
        const beforeBalance = before.balance;
        const beforeSequence = before.seqNum;
        const keys = contractKeys(data);
        await compareStorage(core, env, keys, `${label}: before`);
        const original = tx.toXDR();
        const submitted = await core.submit(tx);
        assertEquals(submitted.status, "PENDING", label);
        const portable = await env.transactions.apply(tx.toEnvelope());
        assert(portable.phase === "applied" && portable.success, label);
        const closed = await core.close(time);
        const actual = core.transaction(submitted.hash);
        assert(actual.status === "SUCCESS", label);
        assertEquals(
          actual.envelopeXdr,
          original,
          `${label}: original envelope`,
        );
        assertEquals(
          portable.transactionResult.toXDR("base64"),
          actual.resultXdr,
          `${label}: exact result and fee`,
        );
        const nativeResult = xdr.TransactionResult.fromXDR(
          actual.resultXdr,
          "base64",
        );
        assertEquals(
          portable.fees.charged,
          nativeResult.feeCharged,
          `${label}: charged fee`,
        );
        const after = await compareOwner(`${label}: after`);
        assertEquals(after.seqNum, beforeSequence + 1n, `${label}: sequence`);
        assertEquals(
          after.balance,
          beforeBalance - nativeResult.feeCharged,
          `${label}: actual debit`,
        );
        assertEquals(
          after.signers.map((entry) => entry.toXDR("base64")),
          before.signers.map((entry) => entry.toXDR("base64")),
          `${label}: signers retained`,
        );
        const meta = xdr.TransactionMeta.fromXDR(
          actual.resultMetaXdr,
          "base64",
        );
        assert(meta.type === "v4");
        assertEquals(
          portable.events.map((event) => event.toXDR("base64")),
          meta.value.operations.flatMap((operation) =>
            operation.events.map((event) => event.toXDR("base64"))
          ),
          `${label}: events`,
        );
        await compareStorage(core, env, keys, `${label}: after`);
        await recordReference({
          label,
          envelopeXdr: original,
          resultXdr: actual.resultXdr,
          portableResultXdr: portable.transactionResult.toXDR("base64"),
          resultMetaXdr: actual.resultMetaXdr,
          ownerAfter: core.account(owner.publicKey()).toXDR("base64"),
          ledger: closed.sequence,
          success: true,
        });
      };
      if (thresholdCase) {
        for (const item of thresholdCase.proofs) {
          const keys = item.keys.map((key) =>
            typeof key === "number"
              ? signers[key]
              : key === "master"
              ? owner
              : payer
          );
          assert(keys.every(Boolean), item.name);
          if (item.result === "success") {
            const time = await align();
            const tx = transaction();
            if (keys.length) tx.sign(...keys);
            await compareAccepted(item.name, tx, time);
          } else {
            await recordRejected(item.name, keys, item.result);
          }
        }
        assertEquals(rows.map((row) => row.label), [
          "upload",
          "deploy-app",
          "initialize-admin",
          ...thresholdCase.proofs.map((item) => item.name),
        ]);
        return;
      }
      if (!config.skipInitialProofCases) {
        await recordRejected("missing-signatures", [], "txBadAuth");
        await recordRejected("wrong-signer", [payer], "txBadAuth");
        await recordRejected("insufficient-weight", [signers[0]], "opBadAuth");
      }
      if (twoOfThree) {
        await recordRejected(
          "duplicate-signature",
          [signers[0], signers[0]],
          "opBadAuth",
        );
        await recordRejected(
          "unused-third-signature",
          signers,
          "txBadAuthExtra",
        );
      }
      const acceptedTime = await align();
      const accepted = transaction();
      accepted.sign(...authorizingSigners);
      await compareAccepted("valid-two-signers", accepted, acceptedTime);
      if (twoOfThree) {
        for (const [first, second] of [[0, 2], [1, 2]] as const) {
          const pairTime = await align();
          const pair = transaction();
          pair.sign(signers[first], signers[second]);
          await compareAccepted(
            `valid-pair-${first}-${second}`,
            pair,
            pairTime,
          );
        }
      }

      const header = xdr.LedgerHeader.fromXDR(
        core.latest().headerXdr,
        "base64",
      );
      const ownerBeforeDrain = core.account(owner.publicKey());
      assertEquals(ownerBeforeDrain.numSubEntries, signers.length);
      const reserve = BigInt(header.baseReserve) * BigInt(2 + signers.length);
      const probe = transaction();
      const requiredFee = BigInt(probe.fee);
      const desiredBalance = reserve + requiredFee - 1n;
      const paymentFee = 100n;
      const paymentAmount = ownerBeforeDrain.balance - desiredBalance -
        paymentFee;
      assert(paymentAmount > 0n);
      const decimal = `${paymentAmount / 10_000_000n}.${
        (paymentAmount % 10_000_000n).toString().padStart(7, "0")
      }`;
      const drain = new TransactionBuilder(
        new Account(owner.publicKey(), ownerBeforeDrain.seqNum.toString()),
        { networkPassphrase: network, fee: paymentFee.toString() },
      ).addOperation(
        Operation.payment({
          destination: payer.publicKey(),
          asset: Asset.native(),
          amount: decimal,
        }),
      ).setTimeout(0).build();
      drain.sign(...authorizingSigners);
      const drained = await core.submit(drain);
      assertEquals(drained.status, "PENDING");
      await core.close(BigInt(core.latest().closeTime) + 1n);
      assertEquals(core.transaction(drained.hash).status, "SUCCESS");
      assertEquals(core.account(owner.publicKey()).balance, desiredBalance);
      await syncAccountsFromCore();
      assertEquals(BigInt(transaction().fee), requiredFee);
      await recordRejected(
        "reserve-one-stroop-short",
        authorizingSigners,
        "txInsufficientBalance",
      );
      const topUp = core.build(payer, [
        Operation.payment({
          destination: owner.publicKey(),
          asset: Asset.native(),
          amount: "0.0000001",
        }),
      ]);
      const topped = await core.submit(topUp);
      assertEquals(topped.status, "PENDING");
      await core.close(BigInt(core.latest().closeTime) + 1n);
      assertEquals(core.transaction(topped.hash).status, "SUCCESS");
      assertEquals(
        core.account(owner.publicKey()).balance,
        reserve + requiredFee,
      );
      await syncAccountsFromCore();
      const exactTime = await align();
      const exact = transaction();
      assertEquals(BigInt(exact.fee), requiredFee);
      exact.sign(...authorizingSigners);
      await compareAccepted("reserve-exact-fee", exact, exactTime);
      assertEquals(rows.map((row) => row.label), [
        "upload",
        "deploy-app",
        "initialize-admin",
        ...(config.skipInitialProofCases
          ? []
          : ["missing-signatures", "wrong-signer", "insufficient-weight"]),
        ...(twoOfThree
          ? ["duplicate-signature", "unused-third-signature"]
          : []),
        "valid-two-signers",
        ...(twoOfThree ? ["valid-pair-0-2", "valid-pair-1-2"] : []),
        "reserve-one-stroop-short",
        "reserve-exact-fee",
      ]);
    } finally {
      try {
        await core?.dispose();
      } finally {
        await env.dispose();
      }
    }
  });
});
