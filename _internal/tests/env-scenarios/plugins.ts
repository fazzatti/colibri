import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
} from "@std/assert";
import {
  createContractErrorMatcherPlugin,
  SEN_ERRORS,
  type SendTransactionInput,
  type SignEnvelopeOutput,
  SIM_ERRORS,
  STX_ERRORS,
} from "@colibri/core";
import { plugin } from "convee";
import {
  Keypair,
  nativeToScVal,
  Operation,
  Transaction,
  xdr,
} from "stellar-sdk";
import { jsonValue } from "colibri-internal/tests/env-scenarios/harness.ts";
import {
  account,
  accountState,
  config,
  deploy,
  rejected,
} from "colibri-internal/tests/env-scenarios/shared.ts";
import type { ScenarioContext } from "colibri-internal/tests/env-scenarios/types.ts";

/** Actual pipeline plugins observe real signed envelopes and native rejections. */
export async function pipelinePlugins(context: ScenarioContext) {
  const { client } = await deploy(context);
  const invoke = client.invokePipe;
  const build = plugin({
    id: "shared-client-build",
    target: "build-transaction",
  }).onOutput((transaction: Transaction) => {
    builds++;
    return transaction;
  });
  let builds = 0;
  let signed = 0;
  const signatures: boolean[] = [];
  const sign = plugin({ id: "shared-client-sign", target: "sign-envelope" })
    .onOutput((transaction: SignEnvelopeOutput): SignEnvelopeOutput => {
      assert(transaction instanceof Transaction);
      signed++;
      signatures.push(
        transaction.signatures.length === 1 &&
          Keypair.fromPublicKey(context.source.publicKey()).verify(
            transaction.hash(),
            transaction.signatures[0].signature,
          ),
      );
      return transaction;
    });
  const errors: Error[] = [];
  const observe = plugin({ id: "shared-client-error" }).onError(
    (error: Error) => {
      errors.push(error);
      return error;
    },
  );
  invoke.use(build);
  invoke.use(sign);
  invoke.use(observe);
  assertStrictEquals(invoke, client.invokePipe);
  let sends = 0;
  const originalSend = client.rpc.sendTransaction;
  client.rpc.sendTransaction = function (transaction) {
    sends++;
    return originalSend.call(this, transaction);
  };
  try {
    const operation = Operation.invokeContractFunction({
      contract: client.getContractId(),
      function: "put",
      args: [nativeToScVal(20, { type: "u32" })],
    });
    const result = await invoke({
      config: config(context),
      operations: [operation],
    });
    assertEquals(result.returnValue, xdr.ScVal.scvU32(20));
    context.check("public-callable-identity", {
      samePipeline: invoke === client.invokePipe,
      attachedPlugin: invoke.plugins.includes(build),
      builds,
      value: await client.read({ method: "get" }),
    }, { samePipeline: true, attachedPlugin: true, builds: 1, value: 20 });
    const before = accountState(await account(context));
    const noSigners = await rejected(context, "noSigners", () =>
      client.invoke({
        method: "put",
        methodArgs: { value: 99 },
        config: { ...config(context), signers: [] },
      }));
    assert(noSigners instanceof SEN_ERRORS.NO_SIGNERS);
    assertStrictEquals(errors.at(-1), noSigners);
    context.check("explicit-signing", {
      signed,
      signatures,
      sends,
      account: accountState(await account(context)),
      value: await client.read({ method: "get" }),
    }, { signed: 1, signatures: [true], sends: 1, account: before, value: 20 });
    const corrupt = plugin({
      id: "shared-client-invalid-envelope",
      target: "send-transaction",
    }).onInput((input: SendTransactionInput): SendTransactionInput => {
      assert(input.transaction instanceof Transaction);
      const envelope = input.transaction.toEnvelope().toXdrObject();
      assert(envelope.type === 2);
      envelope.v1.signatures = [];
      return {
        ...input,
        transaction: new Transaction(
          xdr.TransactionEnvelope.fromXdrObject(envelope),
          context.provider.networkConfig.networkPassphrase,
        ),
      };
    });
    invoke.use(corrupt);
    const rejectedEnvelope = await rejected(
      context,
      "rejectedEnvelope",
      () =>
        client.invoke({
          method: "put",
          methodArgs: { value: 99 },
          config: config(context),
        }),
    );
    assert(rejectedEnvelope instanceof STX_ERRORS.ERROR_STATUS);
    assertStrictEquals(errors.at(-1), rejectedEnvelope);
    invoke.remove(corrupt.id);
    context.check("no-hidden-retry", {
      sendsForRejectedEnvelope: sends - 1,
      account: accountState(await account(context)),
      value: await client.read({ method: "get" }),
    }, { sendsForRejectedEnvelope: 1, account: before, value: 20 });
    invoke.use(
      createContractErrorMatcherPlugin({
        1: {
          message: "Deliberate shared fixture failure",
          details: "The fixture writes and then deliberately fails.",
        },
      }),
    );
    const contractFailure = await rejected(
      context,
      "matchedContractFailure",
      () =>
        client.invoke({
          method: "write_fail",
          methodArgs: { value: 99 },
          config: config(context),
        }),
    );
    assertStrictEquals(errors.at(-1), contractFailure);
    context.check("typed-errors", {
      noSignerCode: noSigners.code,
      rejectedEnvelopeCode: rejectedEnvelope.code,
      matchedCode: contractFailure.code,
      causeRetained: contractFailure.meta.cause instanceof
        SIM_ERRORS.CONTRACT_ERROR_SIMULATION_FAILED,
      sends,
      value: await client.read({ method: "get" }),
    }, {
      noSignerCode: "SEN_002",
      rejectedEnvelopeCode: "STX_007",
      matchedCode: "PLG_SIM_CEM_001",
      causeRetained: true,
      sends: 2,
      value: 20,
    });
    const buildsBeforeRemoval = builds;
    invoke.remove(build.id);
    const recovery = await invoke({
      config: config(context),
      operations: [operation],
    });
    assertEquals(builds, buildsBeforeRemoval);
    assertEquals(recovery.returnValue, xdr.ScVal.scvU32(20));
    assertEquals(sends, 3);
    // A caller-owned plugin may throw an ordinary Error. Preserve it at the
    // pipeline boundary without submission or a second hidden attempt.
    const callerError = new Error("Caller plugin rejected the input");
    const rejectInput = plugin({
      id: "shared-client-caller-error",
      target: "build-transaction",
    })
      .onInput(() => {
        throw callerError;
      });
    const beforeCallerFailure = accountState(await account(context));
    invoke.use(rejectInput);
    const callerFailure = await assertRejects(() =>
      invoke({ config: config(context), operations: [operation] })
    );
    assertStrictEquals(callerFailure, callerError);
    assertStrictEquals(errors.at(-1), callerError);
    assertEquals(sends, 3);
    assertEquals(accountState(await account(context)), beforeCallerFailure);
    assertEquals(await client.read({ method: "get" }), 20);
    invoke.remove(rejectInput.id);
    context.run.raw.pluginLifecycle = jsonValue({
      builds,
      signed,
      signatures,
      sends,
      errorCodes: errors.map((error) =>
        "code" in error ? error.code : error.name
      ),
      finalResult: recovery.response.resultXdr.toXdr("base64"),
    });
  } finally {
    client.rpc.sendTransaction = originalSend;
  }
}
