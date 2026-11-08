/** Actual signed resource applications in pinned Core and public private-engine Env. */
import { assert, assertEquals } from "@std/assert";
import { createEngineProfile, Env } from "@colibri/test-tooling/env";
import { CoreEnv, type CoreEnvOptions } from "@colibri/test-tooling/env/core";
import { Address, hash, type Keypair, nativeToScVal, xdr } from "stellar-sdk";
import { b64, hex } from "colibri-env-internal/engine/codec.ts";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  accountKey,
  admin,
  configuration,
  createFixture,
  signature,
  source,
} from "colibri-internal/env-engine/scripts/core-freeze-fixture.ts";

interface Input {
  options: CoreEnvOptions;
  artifactRoot: string;
  guestPath: string;
  guestSha256: string;
  outputPath: string;
  caseNames?: string[];
}
interface ResourceCase {
  name: string;
  method: string;
  args: (number | boolean)[];
  initialLength?: number;
}
const input = JSON.parse(await Deno.readTextFile(Deno.args[0])) as Input;
assert(input.options.binary && input.options.parentDirectory);
assertEquals(
  input.options.manifest.sha256,
  "380ab48642bd5ad59f6c3e9fce51413ebc03981c4c4b37917d68104121333e14",
);
const guest = await Deno.readFile(input.guestPath);
assertEquals(hex(hash(guest)), input.guestSha256);
assert(WebAssembly.validate(guest));
const code = xdr.LedgerKey.contractCode(
  new xdr.LedgerKeyContractCode({ hash: hash(guest) }),
);
const rows: ResourceCase[] = [
  ...[0, 1_000_000, 4_541_800, 4_541_820, 4_541_830, 10_000_000].map((n) => ({
    name: `cpu-${n}`,
    method: "burn",
    args: [n],
  })),
  ...[0, 600, 621, 622, 623, 1024].map((n) => ({
    name: `memory-pages-${n}`,
    method: "grow",
    args: [n],
  })),
  ...[16_372, 16_376, 16_380, 16_384].map((n) => ({
    name: `return-bytes-${n}`,
    method: "output",
    args: [0, n],
  })),
  ...[16_200, 16_296, 16_300, 16_304, 16_320, 16_324, 16_328, 16_360].map(
    (n) => ({
      name: `event-bytes-${n}`,
      method: "output",
      args: [n, 0],
    }),
  ),
  { name: "combined-output", method: "output", args: [8192, 8192] },
  ...[[8148, 8148], [8148, 8152], [8152, 8152]].map((args) => ({
    name: `combined-output-${args.join("-")}`,
    method: "output",
    args,
  })),
  ...[false, true].flatMap((temporary) =>
    [65_400, 65_456, 65_460, 65_536].map((n) => ({
      name: `entry-${temporary ? "temporary" : "persistent"}-${n}`,
      method: "store",
      args: [n, temporary],
    }))
  ),
  ...[false, true].flatMap((temporary) => {
    const kind = temporary ? "temporary" : "persistent";
    return [
      {
        name: `entry-${kind}-65464`,
        method: "store",
        args: [65_464, temporary],
      },
      ...[65_456, 65_460, 65_464].map((length) => ({
        name: `entry-${kind}-update-grow-${length}`,
        method: "store",
        args: [length, temporary],
        initialLength: 8,
      })),
      ...[8, 0].map((length) => ({
        name: `entry-${kind}-update-shrink-${length}`,
        method: "store",
        args: [length, temporary],
        initialLength: 65_460,
      })),
    ];
  }),
  ...[98, 99, 100, 101].map((n) => ({
    name: `value-depth-${n}`,
    method: "deep",
    args: [n],
  })),
];
const cases = input.caseNames
  ? rows.filter((r) => input.caseNames!.includes(r.name))
  : rows;
assertEquals(new Set(rows.map((r) => r.name)).size, 52);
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
function dataKey(address: xdr.ScAddress, name: string, temporary = false) {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: address,
      key: xdr.ScVal.scvSymbol(name),
      durability: temporary
        ? xdr.ContractDataDurability.temporary
        : xdr.ContractDataDurability.persistent,
    }),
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
if (Deno.args[1] === "--preflight-only") {
  const network = "Colibri CAP77 actual Core; isolated synthetic ledger only";
  const preimage = xdr.ContractIdPreimage.contractIdPreimageFromAddress(
    new xdr.ContractIdPreimageFromAddress({
      address: Address.fromString(admin.publicKey()).toScAddress(),
      salt: new Uint8Array(32).fill(73),
    }),
  );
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
  for (const row of rows) {
    const argumentSets = [row.args];
    if (row.initialLength !== undefined) {
      argumentSets.push([row.initialLength, row.args[1]]);
    }
    for (const args of argumentSets) {
      const fn = xdr.HostFunction.hostFunctionTypeInvokeContract(
        new xdr.InvokeContractArgs({
          contractAddress: address,
          functionName: row.method,
          args: args.map((v) =>
            typeof v === "number"
              ? nativeToScVal(v, { type: "u32" })
              : nativeToScVal(v)
          ),
        }),
      );
      const tx = envelope(network, 1n, source, fn, [code, instance], [
        dataKey(address, "marker"),
        dataKey(address, "data"),
        dataKey(address, "data", true),
      ]);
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
                .TransactionSignaturePayloadTaggedTransaction
                .envelopeTypeTx(tx.value.tx),
            }).toXDR(),
          ),
          tx.value.signatures[0].signature.toBytes(),
        ),
      );
    }
  }

  console.log(
    JSON.stringify({
      status: "OFFLINE_INPUT_PREFLIGHT",
      casesPerProtocol: cases.length,
      fullMatrixCasesPerProtocol: rows.length,
      guestBytes: guest.length,
      guestSha256: input.guestSha256,
      noCoreProcessStarted: true,
      noApplicationParityClaimed: true,
    }),
  );
} else {
  const { describe, it, beforeAll } = recordColibriTests(import.meta.url);
  for (const plan of plans) {
    describe(`Mainnet resource actual application P${plan.protocol}`, () => {
      let saved: Awaited<ReturnType<CoreEnv["captureState"]>>;
      let snapshot: Awaited<ReturnType<Env["snapshots"]["capture"]>>;
      let address: xdr.ScAddress;
      let keys: xdr.LedgerKey[];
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
          const upgraded = await fixture.upgrade(plan.target);
          assert(upgraded.accepted);
          await sync(core, env);
          for (const who of [source, admin]) {
            const account =
              (await core.readLedgerEntries([accountKey(who)])).entries[0];
            assert(account?.data.type === "account");
            await env.accounts.import(account);
          }
          assertEquals(
            await apply(
              core,
              env,
              admin,
              envelope(
                core.networkPassphrase,
                core.account(admin.publicKey()).seqNum + 1n,
                admin,
                xdr.HostFunction.hostFunctionTypeUploadContractWasm(guest),
                [],
                [code],
              ),
              "setup-upload",
              [code],
            ),
            "SUCCESS",
          );
          const preimage = xdr.ContractIdPreimage.contractIdPreimageFromAddress(
            new xdr.ContractIdPreimageFromAddress({
              address: Address.fromString(admin.publicKey()).toScAddress(),
              salt: new Uint8Array(32).fill(73),
            }),
          );
          address = Address.contract(
            hash(
              xdr.HashIdPreimage.envelopeTypeContractId(
                new xdr.HashIdPreimageContractId({
                  networkId: hash(core.networkPassphrase),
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
          const create = new xdr.CreateContractArgsV2({
            contractIdPreimage: preimage,
            executable: xdr.ContractExecutable.contractExecutableWasm(
              hash(guest),
            ),
            constructorArgs: [],
          });
          const auth = new xdr.SorobanAuthorizationEntry({
            credentials: xdr.SorobanCredentials
              .sorobanCredentialsSourceAccount(),
            rootInvocation: new xdr.SorobanAuthorizedInvocation({
              function: xdr.SorobanAuthorizedFunction
                .sorobanAuthorizedFunctionTypeCreateContractV2HostFn(create),
              subInvocations: [],
            }),
          });
          assertEquals(
            await apply(
              core,
              env,
              admin,
              envelope(
                core.networkPassphrase,
                core.account(admin.publicKey()).seqNum + 1n,
                admin,
                xdr.HostFunction.hostFunctionTypeCreateContractV2(create),
                [code],
                [instance],
                [auth],
              ),
              "setup-create",
              [code, instance],
            ),
            "SUCCESS",
          );
          const config = await sync(core, env);
          await record({
            stage: "context",
            protocol: plan.protocol,
            headerXdr: core.latest().headerXdr,
            configuration: config.map((entry) => entry.toXDR("base64")),
            guestSha256: input.guestSha256,
            guestAddress: Address.fromScAddress(address).toString(),
          });
          keys = [
            code,
            instance,
            dataKey(address, "marker"),
            dataKey(address, "data"),
            dataKey(address, "data", true),
          ];
          snapshot = await env.snapshots.capture();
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
          try {
            await env.snapshots.restore(snapshot);
            if (row.initialLength !== undefined) {
              const preparation = xdr.HostFunction
                .hostFunctionTypeInvokeContract(
                  new xdr.InvokeContractArgs({
                    contractAddress: address,
                    functionName: "store",
                    args: [
                      nativeToScVal(row.initialLength, { type: "u32" }),
                      nativeToScVal(row.args[1]),
                    ],
                  }),
                );
              assertEquals(
                await apply(
                  core,
                  env,
                  source,
                  envelope(
                    core.networkPassphrase,
                    core.account(source.publicKey()).seqNum + 1n,
                    source,
                    preparation,
                    keys.slice(0, 2),
                    keys.slice(2),
                  ),
                  `prepare-${row.name}`,
                  keys,
                  "preparation",
                ),
                "SUCCESS",
                "required original entry must be established by real execution",
              );
            }
            const fn = xdr.HostFunction.hostFunctionTypeInvokeContract(
              new xdr.InvokeContractArgs({
                contractAddress: address,
                functionName: row.method,
                args: row.args.map((v) =>
                  typeof v === "number"
                    ? nativeToScVal(v, { type: "u32" })
                    : nativeToScVal(v)
                ),
              }),
            );
            await apply(
              core,
              env,
              source,
              envelope(
                core.networkPassphrase,
                core.account(source.publicKey()).seqNum + 1n,
                source,
                fn,
                keys.slice(0, 2),
                keys.slice(2),
              ),
              row.name,
              keys,
            );
          } finally {
            await env.dispose();
            await core.dispose();
          }
        });
      }
    });
  }
}
