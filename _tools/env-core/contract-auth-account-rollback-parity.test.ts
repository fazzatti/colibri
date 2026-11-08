/** Compare post-authorization G-account nonce rollback against isolated pinned Core. */
import { assert, assertEquals } from "@std/assert";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import {
  createEngineProfile,
  type EngineManifest,
  Env,
} from "@colibri/test-tooling/env";
import { b64, hex } from "colibri-env-internal/engine/codec.ts";
import { diagnostic } from "colibri-env-internal/engine/diagnostic.ts";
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
}

const configPath = Deno.args[0];
assert(
  configPath,
  "Explicit local Core and private profile configuration required",
);
const config = JSON.parse(await Deno.readTextFile(configPath)) as Config;
assertEquals(config.synthetic, true);
assert(config.protocol === 28 || config.protocol === 29);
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
const network = "Colibri isolated G-account post-auth rollback comparison";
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
      label: "Pinned Core G-account post-auth rollback comparison",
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

describe(`Strict G-account post-auth rollback against actual Core P${config.protocol}`, () => {
  afterAll(async () => {
    await Deno.writeTextFile(
      config.outputPath,
      JSON.stringify(
        {
          status: rows.length === 5
            ? "PASS_BOUNDED_STRICT_CASES"
            : "INCOMPLETE",
          protocol: config.protocol,
          coreRevision: config.options.manifest.provenance?.revision,
          coreBinarySha256: config.options.manifest.sha256,
          privateProfile: manifest,
          testingHighLimits: true,
          strictEnvelopeAndContractAuth: true,
          cases: rows,
          setupCases: 3,
          authorizationCases: 2,
          fullR07Accepted: false,
          defaultAdopted: false,
          published: false,
        },
        null,
        2,
      ) + "\n",
    );
  });

  it("compares post-auth business failure and nonce rollback with Core", async () => {
    const env = await Env.create({ profile, networkPassphrase: network });
    let core: CoreEnv | undefined;
    let simulationFork: Env | undefined;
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

      const state = async (world: Env = env) => {
        const entry = await world.accounts.get(payer.publicKey());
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
      const builder = async (operation: xdr.Operation, world: Env = env) =>
        new TransactionBuilder(
          new Account(
            payer.publicKey(),
            (await state(world)).seqNum.toString(),
          ),
          { networkPassphrase: network, fee: "100" },
        ).addOperation(operation).setTimeout(0);

      const prepare = async (
        operation: xdr.Operation,
        proofSigners?: readonly Keypair[],
        expiry?: number,
        world: Env = env,
      ) => {
        const simulated = await world.transactions.simulate(
          (await builder(operation, world)).build().toEnvelope(),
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
      const appAddress = Address.fromScAddress(appResult.returnValue.value)
        .toString();
      const app = new Contract(appAddress);
      const beforeInitialization = await env.snapshots.capture();
      simulationFork = await env.snapshots.fork(beforeInitialization);
      await simulationFork.contracts.invoke({
        contract: appAddress,
        method: "init_admin",
        args: [address(owner.publicKey())],
      });
      time = await align();
      await compare(
        "initialize-different-admin",
        await prepare(app.call("init_admin", address(payer.publicKey()))),
        time,
        true,
      );

      const invoke = app.call("admin_put", address(owner.publicKey()), u(31));
      time = await align();
      const prepared = await prepare(
        invoke,
        signers,
        env.ledger.info().sequence + 20,
        simulationFork,
      );
      assertEquals(prepared.auth.length, 1);
      const credentials = prepared.auth[0].credentials;
      assert(credentials.type === "sorobanCredentialsAddress");
      const nonceKey = xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: credentials.value.address,
          key: xdr.ScVal.scvLedgerKeyNonce(
            new xdr.ScNonceKey({ nonce: credentials.value.nonce }),
          ),
          durability: xdr.ContractDataDurability.temporary,
        }),
      );
      assert(
        contractKeys(prepared.data).some((key) =>
          key.toXDR("base64") === nonceKey.toXDR("base64")
        ),
        "The declared footprint must include the exact authorization nonce",
      );
      assertEquals((await env.storage.inspect([nonceKey]))[0].state, "missing");
      assertEquals((await core.readLedgerEntries([nonceKey])).entries[0], null);
      const rejected = await compare(
        "post-auth-business-rejection",
        prepared,
        time,
        false,
      );
      assertEquals(
        diagnostic(rejected.packet).split("\n")[0],
        "HostError: Error(Contract, #2)",
      );
      assertEquals(rejected.changes, []);
      assertEquals(rejected.events, []);
      assertEquals((await env.storage.inspect([nonceKey]))[0].state, "missing");
      assertEquals((await core.readLedgerEntries([nonceKey])).entries[0], null);

      time = await align();
      const retried = await compare(
        "same-proof-after-rollback",
        prepared,
        time,
        false,
      );
      assertEquals(
        diagnostic(retried.packet).split("\n")[0],
        "HostError: Error(Contract, #2)",
      );
      assertEquals(retried.changes, []);
      assertEquals(retried.events, []);
      assertEquals((await env.storage.inspect([nonceKey]))[0].state, "missing");
      assertEquals((await core.readLedgerEntries([nonceKey])).entries[0], null);

      const mainAfterFailure = await env.snapshots.capture();
      const controlTx = (await builder(prepared.invoke, simulationFork))
        .setSorobanData(prepared.data).build();
      controlTx.sign(payer);
      const control = await simulationFork.transactions.apply(
        controlTx.toEnvelope(),
      );
      assert(control.phase === "applied" && control.success);
      assertEquals(
        control.auth.map((entry) => entry.toXDR("base64")),
        prepared.auth.map((entry) => entry.toXDR("base64")),
      );
      assertEquals(
        (await simulationFork.storage.inspect([nonceKey]))[0].state,
        "live",
      );
      assertEquals(
        (await env.snapshots.capture()).bytes,
        mainAfterFailure.bytes,
      );
      assertEquals(rows.map((row) => row.label), [
        "upload",
        "deploy-app",
        "initialize-different-admin",
        "post-auth-business-rejection",
        "same-proof-after-rollback",
      ]);
    } finally {
      try {
        await core?.dispose();
      } finally {
        await simulationFork?.dispose();
        await env.dispose();
      }
    }
  });
});
