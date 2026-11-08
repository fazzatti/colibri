import {
  automaticRestoration,
  explicitRestoration,
  inclusiveExpiry,
  restoreThenDelete,
  storageNoOps,
  ttlExtension,
} from "colibri-internal/tests/env-scenarios/storage.ts";
import { worldIsolation } from "colibri-internal/tests/env-scenarios/isolation.ts";
import { assetContracts } from "colibri-internal/tests/env-scenarios/assets.ts";
import { standardizedToken } from "colibri-internal/tests/env-scenarios/token.ts";
import { pipelinePlugins } from "colibri-internal/tests/env-scenarios/plugins.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  buildContractDataLedgerKey,
  buildTtlLedgerKey,
  ColibriError,
  Contract,
  ERRORS_LDE as LEDGER_ERROR,
  NativeAccount,
  sendTransaction,
  SIM_ERRORS,
  STX_ERRORS as ERROR,
} from "@colibri/core";
import {
  Account,
  Address,
  hash,
  nativeToScVal,
  Operation,
  scValToNative,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { Api } from "stellar-sdk/rpc";
import { jsonValue } from "colibri-internal/tests/env-scenarios/harness.ts";
import type { ScenarioContext } from "colibri-internal/tests/env-scenarios/types.ts";
import type { ScenarioId } from "colibri-internal/tests/env-scenarios/inventory.ts";

import {
  account,
  accountState,
  config,
  deploy,
  errorIdentity,
  hex,
  nativeXdr,
  reader,
  rejected,
} from "colibri-internal/tests/env-scenarios/shared.ts";
import {
  admissionRejection,
  configurationFees,
  resourceFailures,
} from "colibri-internal/tests/env-scenarios/transactions.ts";
import { contractEvents } from "colibri-internal/tests/env-scenarios/events.ts";

async function externalAccount(context: ScenarioContext) {
  const signed = NativeAccount.fromMasterSigner(context.source);
  const unsigned = NativeAccount.fromPublicKey(context.source.publicKey());
  context.check("identity", {
    signer: signed.signer().publicKey(),
    address: signed.address(),
  }, {
    signer: context.source.publicKey(),
    address: context.source.publicKey(),
  });
  const expected = context.accounts[0];
  context.check(
    "initial-state",
    accountState(
      await reader(context).account({ accountId: signed.address() }),
    ),
    {
      address: expected.address,
      balance: expected.balanceStroops,
      sequence: expected.sequence,
    },
  );
  const error = assertThrows(() => unsigned.signer());
  assert(error instanceof ColibriError);
  context.check("unsigned-account", {
    address: unsigned.address(),
    code: error.code,
  }, { address: context.source.publicKey(), code: "ACC_NAT_004" });
}

async function uploadAndRediscover(context: ScenarioContext) {
  const { client, wasm } = await deploy(context);
  context.check("code-hash", client.getWasmHash(), hex(hash(wasm)));
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(
        new TextEncoder().encode(
          context.provider.networkConfig.networkPassphrase,
        ),
      ),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: Address.fromString(context.source.publicKey()).toScAddress(),
          salt: new Uint8Array(32).fill(1),
        }),
      ),
    }),
  );
  context.check(
    "contract-id",
    client.getContractId(),
    Address.contract(hash(preimage.toXdr())).toString(),
  );
  const discovered = new Contract({
    networkConfig: context.provider.networkConfig,
    contractConfig: { contractId: client.getContractId() },
  });
  await discovered.loadSpecFromNetwork();
  context.check("network-spec", {
    hash: discovered.getWasmHash(),
    funcs: discovered.getSpec().funcs().map((func) => nativeXdr(func)),
    value: await discovered.read({ method: "get" }),
  }, {
    hash: client.getWasmHash(),
    funcs: client.getSpec().funcs().map((func) => nativeXdr(func)),
    value: 0,
  });
}

async function typedValues(context: ScenarioContext) {
  const { client } = await deploy(context);
  const written = await client.invoke({
    method: "put",
    methodArgs: { value: 7 },
    config: config(context),
  });
  assertEquals(scValToNative(written.returnValue!), 7);
  const before = accountState(await account(context));
  const simulated = await client.read({
    method: "put",
    methodArgs: { value: 99 },
  });
  context.check("simulation-purity", {
    simulated,
    stored: await client.read({ method: "get" }),
    account: accountState(await account(context)),
  }, { simulated: 99, stored: 7, account: before });
  const { client: types } = await deploy(context, "types", 2);
  const large = 9007199254740993n;
  const signed = -(1n << 100n);
  const integer = await types.invoke({
    method: "u64",
    methodArgs: { v: large },
    config: config(context),
  });
  context.check("scalars", {
    bool: await types.read({ method: "bool", methodArgs: { v: true } }),
    u64: await types.read({ method: "u64", methodArgs: { v: large } }),
    i128: await types.read({ method: "i128", methodArgs: { v: signed } }),
    raw: nativeXdr(integer.returnValue!),
  }, {
    bool: true,
    u64: large,
    i128: signed,
    raw: nativeXdr(xdr.ScVal.scvU64(large)),
  });
  const vector = [signed, 0n, large];
  const user = { id: 42, name: "Colibri", tags: ["a", "b"] };
  const raw = await types.readRaw({
    method: "vec_i128",
    methodArgs: [
      xdr.ScVal.scvVec(
        vector.map((value) => nativeToScVal(value, { type: "i128" })),
      ),
    ],
  });
  context.check("containers", {
    vector: await types.read({ method: "vec_i128", methodArgs: { v: vector } }),
    user: await types.read({ method: "user", methodArgs: { u: user } }),
    raw: nativeXdr(raw!),
  }, {
    vector,
    user,
    raw: nativeXdr(
      xdr.ScVal.scvVec(
        vector.map((value) => nativeToScVal(value, { type: "i128" })),
      ),
    ),
  });
}

async function authorization(context: ScenarioContext) {
  const { client } = await deploy(context);
  await client.invoke({
    method: "init_admin",
    methodArgs: { owner: context.admin.publicKey() },
    config: config(context),
  });
  const full = { ...config(context), signers: [context.source, context.admin] };
  const accepted = await client.invoke({
    method: "admin_put",
    methodArgs: { owner: context.admin.publicKey(), value: 42 },
    config: full,
  });
  context.check("distinct-authorizer", {
    source: context.source.publicKey(),
    admin: context.admin.publicKey(),
    value: scValToNative(accepted.returnValue!),
  }, {
    source: context.source.publicKey(),
    admin: context.admin.publicKey(),
    value: 42,
  });
  const before = accountState(await account(context));
  for (
    const [label, owner, signers] of [
      ["role-denial", context.source.publicKey(), [context.source]],
      ["missing-signature", context.admin.publicKey(), [context.source]],
    ] as const
  ) {
    const error = await rejected(
      context,
      label,
      () =>
        client.invoke({
          method: "admin_put",
          methodArgs: { owner, value: 99 },
          config: { ...config(context), signers: [...signers] },
        }),
    );
    context.check(label, {
      typed: error instanceof ColibriError,
      error: errorIdentity(error),
      contractErrorCode:
        error instanceof SIM_ERRORS.CONTRACT_ERROR_SIMULATION_FAILED
          ? error.meta.data.contractError.code
          : null,
      value: await client.read({ method: "get" }),
      account: accountState(await account(context)),
    }, {
      typed: true,
      error: {
        code: label === "role-denial" ? "SIM_004" : "SAE_006",
        domain: "processes",
        source: label === "role-denial"
          ? "@colibri/core/processes/simulate-transaction"
          : "@colibri/core/processes/sign-auth-entries",
      },
      contractErrorCode: label === "role-denial" ? 2 : null,
      value: 42,
      account: before,
    });
  }
  // Claiming a signing target cannot grant its on-ledger authority.
  context.stranger.addTarget(context.admin.publicKey());
  const wrong = await rejected(
    context,
    "wrong-signature",
    () =>
      client.invoke({
        method: "admin_put",
        methodArgs: { owner: context.admin.publicKey(), value: 99 },
        config: {
          ...config(context),
          signers: [context.source, context.stranger],
        },
      }),
  );
  // The source envelope is valid: bad contract authorization is an included
  // failure, so fees and sequence advance while protected storage rolls back.
  assert(wrong instanceof ERROR.TRANSACTION_FAILED);
  const result = xdr.TransactionResult.fromXdr(
    wrong.meta.data.resultXDR,
    "base64",
  );
  const after = accountState(await account(context));
  context.run.raw.wrongSignatureSettlement = jsonValue({
    envelope: wrong.meta.data.transactionXDR,
    result: wrong.meta.data.resultXDR,
    metadata: wrong.meta.data.resultMetaXDR,
    feeCharged: result.feeCharged,
    before,
    after,
  });
  assert(result.feeCharged > 0n);
  context.check("wrong-signature", {
    error: errorIdentity(wrong),
    result: result.result.type,
    sequenceDelta: after.sequence - before.sequence,
    feeConserved: before.balance - after.balance === result.feeCharged,
    value: await client.read({ method: "get" }),
  }, {
    error: {
      code: "STX_010",
      domain: "processes",
      source: "@colibri/core/processes/send-transaction",
    },
    result: "txFailed",
    sequenceDelta: 1n,
    feeConserved: true,
    value: 42,
  });
}

async function failureAtomicity(context: ScenarioContext) {
  const { client } = await deploy(context);
  await client.invoke({
    method: "put",
    methodArgs: { value: 7 },
    config: config(context),
  });
  const before = accountState(await account(context));
  const writeFailure = await rejected(
    context,
    "write-failure",
    () =>
      client.invoke({
        method: "write_fail",
        methodArgs: { value: 99 },
        config: config(context),
      }),
  );
  assert(writeFailure instanceof SIM_ERRORS.CONTRACT_ERROR_SIMULATION_FAILED);
  context.check(
    "failed-simulation",
    {
      ...accountState(await account(context)),
      error: errorIdentity(writeFailure),
      contractErrorCode: writeFailure.meta.data.contractError.code,
    },
    {
      ...before,
      error: {
        code: "SIM_004",
        domain: "processes",
        source: "@colibri/core/processes/simulate-transaction",
      },
      contractErrorCode: 1,
    },
  );
  context.check("write-rollback", await client.read({ method: "get" }), 7);
  const { client: life } = await deploy(context, "lifecycle", 3);
  await life.invoke({
    method: "put",
    methodArgs: { value: 5, temporary: false },
    config: config(context),
  });
  const key = {
    contractId: life.getContractId(),
    key: xdr.ScVal.scvSymbol("value"),
  };
  const entry = await reader(context).contractData(key);
  const extensionArgs = {
    temporary: false,
    threshold: 50000,
    extend_to: 60000,
  };
  // Persistent extensions clamp to the configured maximum. Prove these same
  // arguments succeed before interpreting extend_fail's later deliberate trap.
  const extensionControl = await life.read({
    method: "extend",
    methodArgs: extensionArgs,
  });
  assertEquals(extensionControl, null);
  context.run.raw.extensionControl = jsonValue({
    methodArgs: extensionArgs,
    returnValue: extensionControl,
  });
  const extensionFailure = await rejected(
    context,
    "extension-failure",
    () =>
      life.invoke({
        method: "extend_fail",
        methodArgs: extensionArgs,
        config: config(context),
      }),
  );
  assert(extensionFailure instanceof SIM_ERRORS.SIMULATION_FAILED);
  context.run.raw.extensionDiagnostics = jsonValue({
    error: extensionFailure.meta.data.simulationResponse.error,
    events: extensionFailure.meta.data.diagnosticEvents,
  });
  const after = await reader(context).contractData(key);
  context.check("extension-rollback", {
    error: errorIdentity(extensionFailure),
    value: nativeXdr(after.valueScVal),
    ttl: after.liveUntilLedgerSeq,
  }, {
    error: {
      code: "SIM_001",
      domain: "processes",
      source: "@colibri/core/processes/simulate-transaction",
    },
    value: nativeXdr(entry.valueScVal),
    ttl: entry.liveUntilLedgerSeq,
  });
  await includedFailure(context, client);
}

async function includedFailure(context: ScenarioContext, client: Contract) {
  const before = await account(context);
  const base = () =>
    new TransactionBuilder(
      new Account(context.source.publicKey(), before.sequenceNumber.toString()),
      {
        fee: "100",
        networkPassphrase: context.provider.networkConfig.networkPassphrase,
      },
    );
  const operation = (method: string) =>
    Operation.invokeContractFunction({
      contract: client.getContractId(),
      function: method,
      args: [nativeToScVal(99, { type: "u32" })],
    });
  const simulation = await client.rpc.simulateTransaction(
    base().addOperation(operation("put")).setTimeout(0).build(),
  );
  assert(Api.isSimulationSuccess(simulation));
  const estimated = simulation.transactionData.build();
  const data = new SorobanDataBuilder(estimated)
    .setResources(
      estimated.resources.instructions + 100000,
      estimated.resources.diskReadBytes,
      estimated.resources.writeBytes,
    )
    .setResourceFee(BigInt(simulation.minResourceFee) + 1000000n).build();
  const transaction = new TransactionBuilder(
    new Account(context.source.publicKey(), before.sequenceNumber.toString()),
    {
      fee: (data.resourceFee + 100n).toString(),
      networkPassphrase: context.provider.networkConfig.networkPassphrase,
    },
  )
    .addOperation(operation("write_fail")).setSorobanData(data).setTimeout(0)
    .build();
  context.source.signTransaction(transaction);
  const failure = await assertRejects(() =>
    sendTransaction({
      transaction,
      rpc: client.rpc,
      options: { waitIntervalInMs: 100, timeoutInSeconds: 10 },
    })
  );
  assert(failure instanceof ERROR.TRANSACTION_FAILED);
  const response = await client.rpc.getTransaction(hex(transaction.hash()));
  assert(response.status === "FAILED", "Missing included failure receipt");
  const result = response.resultXdr;
  const after = await account(context);
  context.run.raw.includedFailure = jsonValue({
    envelope: nativeXdr(response.envelopeXdr),
    result: nativeXdr(result),
    metadata: nativeXdr(response.resultMetaXdr),
    feeCharged: result.feeCharged,
    before: accountState(before),
    after: accountState(after),
  });
  assert(result.feeCharged > 0n);
  context.check("included-failure-settlement", {
    error: errorIdentity(failure),
    result: result.result.type,
    sequenceDelta: after.sequenceNumber - before.sequenceNumber,
    feeConserved: before.balance - after.balance === result.feeCharged,
    value: await client.read({ method: "get" }),
  }, {
    error: {
      code: "STX_010",
      domain: "processes",
      source: "@colibri/core/processes/send-transaction",
    },
    result: "txFailed",
    sequenceDelta: 1n,
    feeConserved: true,
    value: 7,
  });
}

async function ledgerHelpers(context: ScenarioContext) {
  const { client, wasm } = await deploy(context);
  await client.invoke({
    method: "put",
    methodArgs: { value: 8 },
    config: config(context),
  });
  const entries = reader(context);
  const source = await entries.account({
    accountId: context.source.publicKey(),
  });
  context.check("account", { type: source.type, address: source.accountId }, {
    type: "account",
    address: context.source.publicKey(),
  });
  const code = await entries.contractCode({
    contractId: client.getContractId(),
  });
  const instance = await entries.contractInstance({
    contractId: client.getContractId(),
  });
  const key = buildContractDataLedgerKey({
    contractId: client.getContractId(),
    key: xdr.ScVal.scvSymbol("n"),
  });
  const data = await entries.get(key);
  assert(data);
  context.check("code-instance-data", {
    code: code.code,
    codeHash: code.hash,
    executable: instance.executable,
    value: nativeXdr(data.valueScVal),
  }, {
    code: wasm,
    codeHash: client.getWasmHash(),
    executable: { type: "wasm", wasmHash: client.getWasmHash() },
    value: nativeXdr(xdr.ScVal.scvU32(8)),
  });
  // Colibri itself refuses this RPC key. Preserve it as an exercised boundary,
  // not as a passing standalone TTL capability or a missing ledger entry.
  const ttlError = await assertRejects(() =>
    entries.get(buildTtlLedgerKey({ key }))
  );
  assert(ttlError instanceof LEDGER_ERROR.UNSUPPORTED_RPC_LEDGER_KEY);
  context.run.raw.nativeTtl = jsonValue({
    dataLiveUntil: data.liveUntilLedgerSeq,
  });
  context.unsupported(
    "ttl-key",
    "Public LedgerEntries rejects standalone TTL keys; liveUntilLedgerSeq remains observable on Soroban entries",
    { code: ttlError.code, message: ttlError.message },
  );
  const expected = await context.provider.prepareConfigurationRead();
  const setting = await entries.configSetting({
    configSettingId: expected.id,
  });
  context.check("config-key", nativeXdr(setting.xdr.val), expected.entryXdr);
  context.check(
    "missing-key",
    await entries.get(
      buildContractDataLedgerKey({
        contractId: client.getContractId(),
        key: xdr.ScVal.scvSymbol("absent"),
      }),
    ),
    null,
  );
}

export const clientScenarios: Partial<
  Record<ScenarioId, (context: ScenarioContext) => Promise<void>>
> = {
  C01: externalAccount,
  C02: uploadAndRediscover,
  C03: typedValues,
  C04: authorization,
  C05: failureAtomicity,
  C06: inclusiveExpiry,
  C07: explicitRestoration,
  C08: automaticRestoration,
  C09: restoreThenDelete,
  C10: ttlExtension,
  C11: storageNoOps,
  C12: configurationFees,
  C13: resourceFailures,
  C14: admissionRejection,
  C15: assetContracts,
  C16: standardizedToken,
  C17: ledgerHelpers,
  C18: contractEvents,
  C19: worldIsolation,
  C20: pipelinePlugins,
};
