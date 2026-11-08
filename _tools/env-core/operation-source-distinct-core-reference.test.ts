/** Establish distinct Soroban source behavior on pinned Core and optionally compare the identical portable envelope. */
import { assert, assertEquals } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import {
  createEngineProfile,
  type EngineManifest,
  Env,
} from "@colibri/test-tooling/env";
import { b64, hex } from "colibri-env-internal/engine/codec.ts";
import {
  Account,
  Address,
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
  comparePortable?: boolean;
}

const configPath = Deno.args[0];
assert(
  configPath,
  "Explicit local Core and private profile configuration required",
);
const config = JSON.parse(await Deno.readTextFile(configPath)) as Config;
assertEquals(config.synthetic, true);
assert(
  config.comparePortable === undefined ||
    typeof config.comparePortable === "boolean",
);
assert(config.protocol === 28 || config.protocol === 29);
assert(!config.skipInitialProofCases || config.protocol === 28);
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
const signers = [219, 220].map((seed) =>
  Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(seed))
).sort((a, b) => hex(a.rawPublicKey()).localeCompare(hex(b.rawPublicKey())));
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

describe(`Distinct Soroban operation source Core reference P${config.protocol}`, () => {
  afterAll(async () => {
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          status: rows.length === (config.skipInitialProofCases ? 6 : 9)
            ? "PASS_BOUNDED_STRICT_CASES"
            : "INCOMPLETE",
          protocol: config.protocol,
          coreRevision: config.options.manifest.provenance?.revision,
          coreBinarySha256: config.options.manifest.sha256,
          privateProfile: manifest,
          testingHighLimits: true,
          strictEnvelopeAndContractAuth: true,
          coreReferenceOnly: !config.comparePortable,
          envDistinctSourceCompared: config.comparePortable === true,
          rejectionWireFeeProjectionExplicit: config.comparePortable === true,
          cases: rows,
          setupCases: 3,
          authorizationCases: config.skipInitialProofCases ? 3 : 6,
          retainedInitialP28Cases: config.skipInitialProofCases ? 3 : 0,
          envWeightedSourceCompared: config.comparePortable === true,
          fullR07Accepted: false,
          defaultAdopted: false,
          published: false,
        },
        null,
        2,
      ) + "\n",
    );
  });

  it("records distinct payer and operation-source decisions and optional exact portable comparisons", async () => {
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
        ...signers.map((signer) =>
          Operation.setOptions({
            signer: { ed25519PublicKey: signer.publicKey(), weight: 1 },
          })
        ),
        Operation.setOptions({
          masterWeight: 0,
          lowThreshold: 1,
          medThreshold: 2,
          highThreshold: 2,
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
        new Uint8Array([0, 1, 2, 2]),
      );
      assertEquals(nativeOwner.data.value.signers.length, 2);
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

      const requested = app.call(
        "admin_put",
        address(owner.publicKey()),
        u(31),
      );
      assert(requested.body.type === "invokeHostFunction");
      const hostFunction = requested.body.value.hostFunction;
      let operation = Operation.invokeHostFunction({
        func: hostFunction,
        auth: [],
        source: owner.publicKey(),
      });
      const ownerBuilder = () => {
        assert(core);
        return new TransactionBuilder(
          new Account(
            owner.publicKey(),
            core.account(owner.publicKey()).seqNum.toString(),
          ),
          { networkPassphrase: network, fee: "100" },
        ).addOperation(operation).setTimeout(0);
      };
      const simulated = await env.transactions.simulate(
        ownerBuilder().build().toEnvelope(),
      );
      assertEquals(simulated.auth.length, 1);
      assertEquals(
        simulated.auth[0].credentials.type,
        "sorobanCredentialsSourceAccount",
      );
      operation = Operation.invokeHostFunction({
        func: hostFunction,
        auth: [...simulated.auth],
        source: owner.publicKey(),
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
      const ghost = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(221));
      const ghostOperation = Operation.invokeHostFunction({
        func: hostFunction,
        auth: [...simulated.auth],
        source: ghost.publicKey(),
      });
      const payerTransaction = async (op: xdr.Operation) =>
        (await builder(op)).setSorobanData(data).build();
      const storageKeys = contractKeys(data);
      const recordRejected = async (
        label: string,
        op: xdr.Operation,
        keys: readonly Keypair[],
        expected: "txBadAuth" | "opBadAuth",
      ) => {
        assert(core);
        const payerBefore = core.account(payer.publicKey()).toXDR("base64");
        const ownerBefore = core.account(owner.publicKey()).toXDR("base64");
        const ledger = core.latest().sequence;
        await compareStorage(core, env, storageKeys, `${label}: before`);
        const tx = await payerTransaction(op);
        tx.sign(...keys);
        const checkpoint = config.comparePortable
          ? await env.snapshots.capture()
          : undefined;
        const sent = await core.submit(tx);
        assertEquals(sent.status, "ERROR", label);
        assert(sent.error, label);
        const result = xdr.TransactionResult.fromXDR(sent.error, "base64");
        if (expected === "opBadAuth") {
          assertEquals(result.result.type, "txFailed", label);
          assert(result.result.type === "txFailed");
          assertEquals(result.result.value.length, 1, label);
          assertEquals(result.result.value[0].type, "opBadAuth", label);
        } else {
          assertEquals(result.result.type, expected, label);
        }
        const header = xdr.LedgerHeader.fromXDR(
          core.latest().headerXdr,
          "base64",
        );
        assertEquals(
          result.feeCharged,
          data.resourceFee + BigInt(header.baseFee),
        );
        let portableResultXdr: string | undefined;
        if (config.comparePortable) {
          const portable = await env.transactions.apply(tx.toEnvelope());
          assertEquals(portable.phase, "rejected", label);
          assertEquals(
            portable.transactionResult.feeCharged,
            0n,
            `${label}: no direct rejection debit`,
          );
          const projected = result.toXdrObject();
          projected.feeCharged = 0n;
          portableResultXdr = portable.transactionResult.toXDR("base64");
          assertEquals(
            portableResultXdr,
            xdr.TransactionResult.fromXdrObject(projected).toXDR("base64"),
            `${label}: original result with explicit rejection fee-quote projection`,
          );
          assertEquals(
            (await env.snapshots.capture()).bytes,
            checkpoint!.bytes,
            `${label}: complete portable rollback`,
          );
          assertEquals(
            (await state()).toXDR("base64"),
            payerBefore,
            `${label}: portable payer unchanged`,
          );
          await compareOwner(`${label}: portable operation account unchanged`);
        }
        assertEquals(core.latest().sequence, ledger);
        assertEquals(
          core.account(payer.publicKey()).toXDR("base64"),
          payerBefore,
        );
        assertEquals(
          core.account(owner.publicKey()).toXDR("base64"),
          ownerBefore,
        );
        await compareStorage(core, env, storageKeys, `${label}: after`);
        await recordReference({
          label,
          envelopeXdr: tx.toXDR(),
          resultXdr: sent.error,
          coreFeeQuote: result.feeCharged.toString(),
          ...(portableResultXdr === undefined ? {} : {
            portableResultXdr,
            portableRejectionDebit: "0",
            resultComparedWithFeeProjection: true,
          }),
          payerBefore,
          payerAfter: core.account(payer.publicKey()).toXDR("base64"),
          ownerBefore,
          ownerAfter: core.account(owner.publicKey()).toXDR("base64"),
          ledger,
          observedLedger: core.latest().sequence,
          success: false,
          phase: "admission",
        });
      };
      await recordRejected(
        "missing-payer-proof",
        operation,
        signers,
        "txBadAuth",
      );
      await recordRejected(
        "missing-operation-proof",
        operation,
        [payer],
        "opBadAuth",
      );
      await recordRejected("insufficient-operation-weight", operation, [
        payer,
        signers[0],
      ], "opBadAuth");
      await recordRejected("missing-account-without-proof", ghostOperation, [
        payer,
      ], "opBadAuth");

      // Core permits a correctly signed future explicit source through admission,
      // then rejects its application when that account is absent.
      const missingTime = config.comparePortable
        ? await align()
        : BigInt(core.latest().closeTime) + 1n;
      const missingPayerBefore = core.account(payer.publicKey());
      const missingOwnerBefore = core.account(owner.publicKey()).toXDR(
        "base64",
      );
      const missing = await payerTransaction(ghostOperation);
      missing.sign(payer, ghost);
      const missingSent = await core.submit(missing);
      assertEquals(missingSent.status, "PENDING");
      const portableMissing = config.comparePortable
        ? await env.transactions.apply(missing.toEnvelope())
        : undefined;
      const missingClosed = await core.close(missingTime);
      const missingResult = core.transaction(missingSent.hash);
      assertEquals(missingResult.status, "FAILED");
      assert(missingResult.status === "FAILED");
      const missingXdr = xdr.TransactionResult.fromXDR(
        missingResult.resultXdr,
        "base64",
      );
      assertEquals(missingXdr.result.type, "txFailed");
      assert(missingXdr.result.type === "txFailed");
      assertEquals(missingXdr.result.value.length, 1);
      assertEquals(missingXdr.result.value[0].type, "opNoAccount");
      const missingPayerAfter = core.account(payer.publicKey());
      assertEquals(missingPayerAfter.seqNum, missingPayerBefore.seqNum + 1n);
      assertEquals(
        missingPayerAfter.balance,
        missingPayerBefore.balance - missingXdr.feeCharged,
      );
      assertEquals(
        core.account(owner.publicKey()).toXDR("base64"),
        missingOwnerBefore,
      );
      if (portableMissing) {
        assert(
          portableMissing.phase === "applied" && !portableMissing.success,
          "missing actor is an included operation failure",
        );
        assertEquals(
          portableMissing.transactionResult.toXDR("base64"),
          missingResult.resultXdr,
          "missing-account: exact result and fee",
        );
        assertEquals(
          portableMissing.fees.charged,
          missingXdr.feeCharged,
          "missing-account: direct charge",
        );
        assertEquals(
          (await state()).toXDR("base64"),
          missingPayerAfter.toXDR("base64"),
          "missing-account: full payer and consumed sequence",
        );
        await compareOwner("missing-account: full actor rollback");
      }
      await compareStorage(core, env, storageKeys, "missing-account: rollback");
      await recordReference({
        label: "missing-account-with-proof",
        ...(portableMissing
          ? {
            portableResultXdr: portableMissing.transactionResult.toXDR(
              "base64",
            ),
            portableCharged: portableMissing.fees.charged.toString(),
          }
          : {}),
        envelopeXdr: missing.toXDR(),
        resultXdr: missingResult.resultXdr,
        resultMetaXdr: missingResult.resultMetaXdr,
        payerBefore: missingPayerBefore.toXDR("base64"),
        payerAfter: missingPayerAfter.toXDR("base64"),
        ownerBefore: missingOwnerBefore,
        ownerAfter: core.account(owner.publicKey()).toXDR("base64"),
        ledger: missingClosed.sequence,
        success: false,
        phase: "application",
      });
      if (!config.comparePortable) await syncAccountsFromCore();

      time = await align();
      const payerBefore = core.account(payer.publicKey());
      const ownerBefore = core.account(owner.publicKey()).toXDR("base64");
      const valid = await payerTransaction(operation);
      valid.sign(payer, ...signers);
      const original = valid.toXDR();
      const submitted = await core.submit(valid);
      assertEquals(submitted.status, "PENDING");
      const portableValid = config.comparePortable
        ? await env.transactions.apply(valid.toEnvelope())
        : undefined;
      const closed = await core.close(time);
      const applied = core.transaction(submitted.hash);
      assertEquals(applied.status, "SUCCESS");
      assert(applied.status === "SUCCESS");
      assertEquals(applied.envelopeXdr, original);
      const appliedXdr = xdr.TransactionResult.fromXDR(
        applied.resultXdr,
        "base64",
      );
      const payerAfter = core.account(payer.publicKey());
      assertEquals(payerAfter.seqNum, payerBefore.seqNum + 1n);
      assertEquals(
        payerAfter.balance,
        payerBefore.balance - appliedXdr.feeCharged,
      );
      assertEquals(
        core.account(owner.publicKey()).toXDR("base64"),
        ownerBefore,
      );
      const metadata = xdr.TransactionMeta.fromXDR(
        applied.resultMetaXdr,
        "base64",
      );
      assert(metadata.type === "v4");
      assertEquals(metadata.value.operations.length, 1);
      if (portableValid) {
        assert(
          portableValid.phase === "applied" && portableValid.success,
          "valid original distinct-source transaction applies",
        );
        assertEquals(
          portableValid.transactionResult.toXDR("base64"),
          applied.resultXdr,
          "valid distinct source: exact result and fee",
        );
        assertEquals(
          portableValid.fees.charged,
          appliedXdr.feeCharged,
          "valid distinct source: actual debit",
        );
        assertEquals(
          (await state()).toXDR("base64"),
          payerAfter.toXDR("base64"),
          "valid distinct source: full payer state",
        );
        await compareOwner("valid distinct source: full operation account");
        assertEquals(
          portableValid.auth.map((entry) => entry.toXDR("base64")),
          simulated.auth.map((entry) => entry.toXDR("base64")),
          "valid distinct source: original source-account auth",
        );
        assertEquals(
          portableValid.events.map((event) => event.toXDR("base64")),
          metadata.value.operations.flatMap((op) =>
            op.events.map((event) => event.toXDR("base64"))
          ),
          "valid distinct source: actual contract events",
        );
        assertEquals(
          portableValid.returnValue?.toXDR("base64") ?? null,
          metadata.value.sorobanMeta?.returnValue?.toXDR("base64") ?? null,
          "valid distinct source: actual return value",
        );
        await compareStorage(
          core,
          env,
          storageKeys,
          "valid distinct source: effects and TTL",
        );
      }
      await recordReference({
        label: "valid-distinct-sources",
        ...(portableValid
          ? {
            portableResultXdr: portableValid.transactionResult.toXDR("base64"),
            portableCharged: portableValid.fees.charged.toString(),
          }
          : {}),
        envelopeXdr: original,
        resultXdr: applied.resultXdr,
        resultMetaXdr: applied.resultMetaXdr,
        payerBefore: payerBefore.toXDR("base64"),
        payerAfter: payerAfter.toXDR("base64"),
        ownerBefore,
        ownerAfter: core.account(owner.publicKey()).toXDR("base64"),
        ledger: closed.sequence,
        success: true,
        phase: "application",
      });
      assertEquals(rows.map((row) => row.label), [
        "upload",
        "deploy-app",
        "initialize-admin",
        "missing-payer-proof",
        "missing-operation-proof",
        "insufficient-operation-weight",
        "missing-account-without-proof",
        "missing-account-with-proof",
        "valid-distinct-sources",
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
