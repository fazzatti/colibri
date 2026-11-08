/** Original signed Core/Env VM structure boundaries, with parsing and execution kept distinct. */
import { assert, assertEquals } from "@std/assert";
import { createEngineProfile, Env } from "@colibri/test-tooling/env";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import { Address, hash, type Keypair, xdr } from "stellar-sdk";
import { b64, hex } from "colibri-env-internal/engine/codec.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  accountKey,
  configuration,
  createFixture,
  signature,
  source,
} from "colibri-internal/env-engine/scripts/core-freeze-fixture.ts";
import {
  structuralWasm,
  type StructuralWasmCase,
  structuralWasmCases,
} from "colibri-internal/env-engine/fixtures/structural-wasm.ts";
interface Input {
  options: CoreEnvOptions;
  artifactRoot: string;
  guestPath: string;
  guestSha256: string;
  outputPath: string;
  caseNames?: string[];
}
const input = JSON.parse(await Deno.readTextFile(Deno.args[0])) as Input;
assertEquals(
  input.options.manifest.sha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
const guest = await Deno.readFile(input.guestPath);
assertEquals(hex(hash(guest)), input.guestSha256);
const metadata = WebAssembly.Module.customSections(
  new WebAssembly.Module(guest),
  "contractenvmetav0",
);
assertEquals(metadata.length, 1);
// The complete captured memory limit is 40 MiB, including VM bookkeeping.
// Retained host measurements put the upload transition at 634/635 pages;
// these new cases require actual Core confirmation rather than treating the
// theoretical 640 raw pages as a successful memory-boundary witness.
const initialMemoryEdges: readonly StructuralWasmCase[] = [
  0,
  10,
  633,
  634,
  635,
  636,
].map((pages) => ({
  name: `initial-memory-pages-${pages}`,
  memories: 1,
  pages,
  mustSucceed: pages <= 10,
  mustFail: pages >= 635,
}));
const rows = [...structuralWasmCases, ...initialMemoryEdges].map((
  plan,
  index,
) => ({
  ...plan,
  index,
  wasm: structuralWasm(plan, new Uint8Array(metadata[0])),
}));
assertEquals(rows.length, 34);
const cases = input.caseNames
  ? rows.filter((r) => input.caseNames!.includes(r.name))
  : rows;
if (input.caseNames) assertEquals(cases.length, input.caseNames.length);
const resourceIds = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15]);
const id = (setting: xdr.ConfigSettingEntry) =>
  setting.toXdrObject().configSettingID;
async function record(value: unknown) {
  await Deno.writeTextFile(input.outputPath, JSON.stringify(value) + "\n", {
    append: true,
  });
}
function ttl(key: xdr.LedgerKey) {
  return xdr.LedgerKey.ttl(
    new xdr.LedgerKeyTtl({ keyHash: hash(key.toXDR()) }),
  );
}
function envelope(
  network: string,
  sequence: bigint,
  who: Keypair,
  fn: xdr.HostFunction,
  ro: xdr.LedgerKey[],
  rw: xdr.LedgerKey[],
  auth: xdr.SorobanAuthorizationEntry[] = [],
) {
  const tx = new xdr.Transaction({
    sourceAccount: xdr.MuxedAccount.keyTypeEd25519(who.rawPublicKey()),
    fee: 1_000_000_100,
    seqNum: sequence,
    cond: xdr.Preconditions.precondNone(),
    memo: xdr.Memo.memoNone(),
    operations: [
      new xdr.Operation({
        sourceAccount: null,
        body: xdr.OperationBody.invokeHostFunction(
          new xdr.InvokeHostFunctionOp({ hostFunction: fn, auth }),
        ),
      }),
    ],
    ext: xdr.TransactionExt.sorobanData(
      new xdr.SorobanTransactionData({
        ext: xdr.SorobanTransactionDataExt.v0(),
        resourceFee: 1_000_000_000n,
        resources: new xdr.SorobanResources({
          instructions: 400_000_000,
          diskReadBytes: 200_000,
          writeBytes: 132_096,
          footprint: new xdr.LedgerFootprint({ readOnly: ro, readWrite: rw }),
        }),
      }),
    ),
  });
  return xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({
      tx,
      signatures: [
        signature(
          who,
          hash(
            new xdr.TransactionSignaturePayload({
              networkId: hash(network),
              taggedTransaction: xdr
                .TransactionSignaturePayloadTaggedTransaction.envelopeTypeTx(
                  tx,
                ),
            }).toXDR(),
          ),
        ),
      ],
    }),
  );
}
async function sync(core: CoreEnv, env: Env) {
  const header = xdr.LedgerHeader.fromXDR(core.latest().headerXdr, "base64");
  await env.testing.ledger.set({
    sequence: header.ledgerSeq,
    timestamp: header.scpValue.closeTime,
  });
  await env.testing.network.configure({
    base_fee: BigInt(header.baseFee),
    base_reserve: BigInt(header.baseReserve),
  });
  const entries = await configuration(core);
  await env.testing.network.loadConfiguration({
    configSettingEntries: entries.map((entry) => {
      assert(entry.data.type === "configSetting");
      return entry.data.value;
    }),
    ledgerEntries: entries,
    provenance: {
      label: "Actual Core Mainnet resources and dynamic state window",
      ledger: header.ledgerSeq,
    },
  });
  return entries;
}
async function compareStorage(core: CoreEnv, env: Env, keys: xdr.LedgerKey[]) {
  const entries =
    (await core.readLedgerEntries([...keys, ...keys.map(ttl)])).entries;
  const views = await env.storage.inspect(keys);
  for (let index = 0; index < keys.length; index++) {
    const view = views[index];
    assertEquals(view.state, entries[index] ? "live" : "missing");
    if (view.state === "live") {
      assertEquals(view.entry.toXDR(), entries[index]?.toXDR());
      assertEquals(
        view.ttlEntry?.toXDR(),
        entries[index + keys.length]?.toXDR(),
      );
    }
  }
  return entries.map((entry) => entry?.toXDR("base64") ?? null);
}
async function apply(
  core: CoreEnv,
  env: Env,
  who: Keypair,
  tx: xdr.TransactionEnvelope,
  name: string,
  keys: xdr.LedgerKey[],
  stage: "application" | "preparation" = "application",
) {
  const original = tx.toXDR();
  const before = (await core.readLedgerEntries([accountKey(who)])).entries[0];
  assert(before?.data.type === "account");
  assertEquals(
    (await env.accounts.get(who.publicKey()))?.toXDR(),
    before.toXDR(),
  );
  const submitted = await core.submit(tx.toXDR("base64"));
  assertEquals(
    submitted.status,
    "PENDING",
    name + ": actual Core must admit the original input",
  );
  const closed = await core.close(BigInt(core.latest().closeTime) + 1n);
  const native = core.transaction(submitted.hash);
  assert(
    native.status === "SUCCESS" || native.status === "FAILED",
    "included Core result required",
  );
  const header = xdr.LedgerHeader.fromXDR(closed.headerXdr, "base64");
  await env.testing.ledger.set({
    sequence: header.ledgerSeq,
    timestamp: header.scpValue.closeTime,
  });
  const portable = await env.transactions.apply(tx);
  const after = (await core.readLedgerEntries([accountKey(who)])).entries[0];
  const actualEntries =
    (await core.readLedgerEntries([...keys, ...keys.map(ttl)])).entries;
  await record({
    stage,
    name,
    protocol: header.ledgerVersion,
    envelopeXdr: tx.toXDR("base64"),
    envelopeSha256: hex(hash(original)),
    sourceBefore: before.toXDR("base64"),
    sourceAfter: after?.toXDR("base64"),
    closedHeaderXdr: closed.headerXdr,
    coreStatus: native.status,
    coreResultXdr: native.resultXdr,
    coreMetaXdr: native.resultMetaXdr,
    portablePhase: portable.phase,
    portableResultXdr: portable.transactionResult.toXDR("base64"),
    storageKeys: keys.map((key) => key.toXDR("base64")),
    storageAfter: actualEntries.map((entry) => entry?.toXDR("base64") ?? null),
    configurationMode: "explicit-exact-Core-state-and-Mainnet-resource-costs",
  });
  assertEquals(portable.phase, "applied");
  assertEquals(portable.success, native.status === "SUCCESS");
  assertEquals(portable.transactionResult.toXDR("base64"), native.resultXdr);
  assertEquals(
    (await env.accounts.get(who.publicKey()))?.toXDR(),
    after?.toXDR(),
  );
  await compareStorage(core, env, keys);
  assertEquals(tx.toXDR(), original);
  assertEquals(env.inspect().config.envelope_auth, "enforce");
  assertEquals(env.inspect().config.contract_auth, "enforce");
  return native.status;
}
function bootstrap(entries: readonly xdr.ConfigSettingEntry[]) {
  const cost = entries.find((e) =>
    e.type === "configSettingContractLedgerCostV0"
  );
  assert(cost?.type === "configSettingContractLedgerCostV0");
  return [
    xdr.ConfigSettingEntry.configSettingContractLedgerCostV0(
      xdr.ConfigSettingContractLedgerCostV0.fromXdrObject({
        ...cost.value.toXdrObject(),
        ledgerMaxWriteBytes: Math.max(8192, cost.value.ledgerMaxWriteBytes),
        txMaxWriteBytes: Math.max(8192, cost.value.txMaxWriteBytes),
      }),
    ),
    xdr.ConfigSettingEntry.configSettingContractDataEntrySizeBytes(8192),
  ];
}
const plans = await Promise.all([28, 29].map(async (protocol) => {
  const stem = `${input.artifactRoot}/artifacts-p${protocol}/host-${
    protocol === 28 ? "28-0-2" : "29-0-1"
  }`;
  const profile = createEngineProfile(
    JSON.parse(await Deno.readTextFile(stem + ".json")),
    () => Deno.readFile(stem + ".wasm.gz").then(b64),
  );
  const env = await Env.create({ profile });
  try {
    const view = await env.testing.network.getConfiguration();
    const target = view.configSettingEntries.filter((e) =>
      resourceIds.has(id(e))
    );
    assertEquals(target.length, 12);
    assert(
      new xdr.ConfigUpgradeSet({ updatedEntry: target }).toXDR().length +
          1024 <= 8192,
    );
    assertEquals(view.parameters.txMaxInstructions, 400_000_000n);
    return { protocol, profile, target };
  } finally {
    await env.dispose();
  }
}));

function creation(network: string, wasm: Uint8Array, index: number) {
  const preimage = xdr.ContractIdPreimage.contractIdPreimageFromAddress(
    new xdr.ContractIdPreimageFromAddress({
      address: Address.fromString(source.publicKey()).toScAddress(),
      salt: new Uint8Array(32).fill(index + 1),
    }),
  );
  const create = new xdr.CreateContractArgsV2({
    contractIdPreimage: preimage,
    executable: xdr.ContractExecutable.contractExecutableWasm(hash(wasm)),
    constructorArgs: [],
  });
  const address = Address.contract(
    hash(
      xdr.HashIdPreimage.envelopeTypeContractId(
        new xdr.HashIdPreimageContractId({
          networkId: hash(network),
          contractIdPreimage: preimage,
        }),
      ).toXDR(),
    ),
  ).toScAddress();
  const instance = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: address,
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
  const auth = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction
        .sorobanAuthorizedFunctionTypeCreateContractV2HostFn(create),
      subInvocations: [],
    }),
  });
  return { create, address, instance, auth };
}
const network = "Colibri VM structure; isolated synthetic ledger only";
if (Deno.args[1] === "--preflight-only") {
  for (const row of rows) {
    if (row.name !== "memories-2") {
      assert(
        WebAssembly.validate(row.wasm),
        row.name +
          ": fixture must be valid WebAssembly before profile restrictions",
      );
    }
    const code = xdr.LedgerKey.contractCode(
      new xdr.LedgerKeyContractCode({ hash: hash(row.wasm) }),
    );
    const c = creation(network, row.wasm, row.index);
    const invocation = xdr.HostFunction.hostFunctionTypeInvokeContract(
      new xdr.InvokeContractArgs({
        contractAddress: c.address,
        functionName: "run",
        args: Array.from(
          { length: row.parameters ?? 0 },
          () => xdr.ScVal.scvVoid(),
        ),
      }),
    );
    const transactions = [
      envelope(
        network,
        1n,
        source,
        xdr.HostFunction.hostFunctionTypeUploadContractWasm(row.wasm),
        [],
        [code],
      ),
      envelope(
        network,
        2n,
        source,
        xdr.HostFunction.hostFunctionTypeCreateContractV2(c.create),
        [code],
        [c.instance],
        [c.auth],
      ),
      envelope(network, 3n, source, invocation, [code, c.instance], []),
    ];
    for (const tx of transactions) {
      assertEquals(
        xdr.TransactionEnvelope.fromXDR(tx.toXDR()).toXDR(),
        tx.toXDR(),
      );
      assert(tx.type === "envelopeTypeTx");
      assert(
        source.verify(
          hash(
            new xdr.TransactionSignaturePayload({
              networkId: hash(network),
              taggedTransaction: xdr
                .TransactionSignaturePayloadTaggedTransaction.envelopeTypeTx(
                  tx.value.tx,
                ),
            }).toXDR(),
          ),
          tx.value.signatures[0].signature.toBytes(),
        ),
      );
    }
  }
  console.log(
    JSON.stringify({
      status: "PREFLIGHT_ORIGINAL_AND_INITIAL_MEMORY_EDGE_MODULES",
      modules: rows.length,
      signedWireShapes: rows.length * 3,
      profiles: plans.map((p) => p.protocol),
      noCoreProcessStarted: true,
    }),
  );
} else {
  const { describe, it, beforeAll } = recordColibriTests(import.meta.url);
  for (const plan of plans) {
    describe(`Actual Core VM structures P${plan.protocol}`, () => {
      let saved: Awaited<ReturnType<CoreEnv["captureState"]>>;
      let baseline: Awaited<ReturnType<Env["snapshots"]["capture"]>>;
      beforeAll(async () => {
        const fixture = await createFixture(
          input.options.binary!,
          input.options.manifest,
          plan.protocol,
          {
            parentDirectory: input.options.parentDirectory,
            emitClassicEvents: true,
            initialConfiguration: bootstrap,
          },
        );
        const core = fixture.core;
        const env = await Env.create({
          profile: plan.profile,
          networkPassphrase: core.networkPassphrase,
        });
        try {
          assert((await fixture.upgrade(plan.target)).accepted);
          const config = await sync(core, env);
          const account =
            (await core.readLedgerEntries([accountKey(source)])).entries[0];
          assert(account?.data.type === "account");
          await env.accounts.import(account);
          await record({
            stage: "context",
            protocol: plan.protocol,
            networkPassphrase: core.networkPassphrase,
            headerXdr: core.latest().headerXdr,
            configuration: config.map((e) => e.toXDR("base64")),
            sourceBefore: account.toXDR("base64"),
            environmentMetadataSha256: hex(hash(new Uint8Array(metadata[0]))),
          });
          baseline = await env.snapshots.capture();
          saved = await core.captureState();
        } finally {
          await env.dispose();
          await core.dispose();
        }
      });
      for (const row of cases) {
        it(row.name, async () => {
          const core = await CoreEnv.fromState(saved, {
            ...input.options,
            rpc: undefined,
          });
          const env = await Env.create({
            profile: plan.profile,
            networkPassphrase: core.networkPassphrase,
          });
          const outcome: { stage: string; status: string }[] = [];
          try {
            await env.snapshots.restore(baseline);
            const code = xdr.LedgerKey.contractCode(
              new xdr.LedgerKeyContractCode({ hash: hash(row.wasm) }),
            );
            const c = creation(core.networkPassphrase, row.wasm, row.index);
            const phases = [{
              stage: "upload",
              fn: xdr.HostFunction.hostFunctionTypeUploadContractWasm(row.wasm),
              ro: [],
              rw: [code],
              auth: [],
              keys: [code],
            }, {
              stage: "create",
              fn: xdr.HostFunction.hostFunctionTypeCreateContractV2(c.create),
              ro: [code],
              rw: [c.instance],
              auth: [c.auth],
              keys: [code, c.instance],
            }, {
              stage: "invoke",
              fn: xdr.HostFunction.hostFunctionTypeInvokeContract(
                new xdr.InvokeContractArgs({
                  contractAddress: c.address,
                  functionName: "run",
                  args: Array.from(
                    { length: row.parameters ?? 0 },
                    () => xdr.ScVal.scvVoid(),
                  ),
                }),
              ),
              ro: [code, c.instance],
              rw: [],
              auth: [],
              keys: [code, c.instance],
            }];
            for (const phase of phases) {
              const tx = envelope(
                core.networkPassphrase,
                core.account(source.publicKey()).seqNum + 1n,
                source,
                phase.fn,
                phase.ro,
                phase.rw,
                phase.auth,
              );
              const status = await apply(
                core,
                env,
                source,
                tx,
                `${row.name}/${phase.stage}`,
                phase.keys,
              );
              outcome.push({ stage: phase.stage, status });
              if (status !== "SUCCESS") break;
            }
            await record({
              stage: "case",
              protocol: plan.protocol,
              name: row.name,
              wasmSha256: hex(hash(row.wasm)),
              wasmBytes: row.wasm.length,
              outcome,
              mustSucceed: row.mustSucceed ?? false,
              mustFail: row.mustFail ?? false,
            });
            if (initialMemoryEdges.some((edge) => edge.name === row.name)) {
              assertEquals(
                outcome[0],
                {
                  stage: "upload",
                  status: row.pages! <= 634 ? "SUCCESS" : "FAILED",
                },
                "actual Core must establish the measured initial-memory upload edge",
              );
            }
            if (row.mustSucceed) {
              assertEquals(outcome.map((p) => p.status), [
                "SUCCESS",
                "SUCCESS",
                "SUCCESS",
              ], row.name);
            }
            if (row.mustFail) {
              assert(
                outcome.some((p) => p.status === "FAILED"),
                row.name +
                  ": native reference must expose the documented rejection",
              );
            }
          } finally {
            await env.dispose();
            await core.dispose();
          }
        });
      }
    });
  }
}
