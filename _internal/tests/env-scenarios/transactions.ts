import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  buildContractInstanceLedgerKey,
  type Contract,
  sendTransaction,
  simulateTransaction,
  STX_ERRORS as ERROR,
} from "@colibri/core";
import {
  Account,
  nativeToScVal,
  Operation,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { Api, assembleTransaction } from "stellar-sdk/rpc";
import { jsonValue } from "colibri-internal/tests/env-scenarios/harness.ts";
import {
  account,
  accountState,
  config,
  deploy,
  nativeXdr,
  reader,
} from "colibri-internal/tests/env-scenarios/shared.ts";
import type { ScenarioContext } from "colibri-internal/tests/env-scenarios/types.ts";

export async function prepared(
  context: ScenarioContext,
  client: Contract,
  method = "put",
  value = 99,
) {
  const source = await account(context);
  const transaction = new TransactionBuilder(
    new Account(context.source.publicKey(), source.sequenceNumber.toString()),
    {
      networkPassphrase: context.provider.networkConfig.networkPassphrase,
      fee: "100",
    },
  ).addOperation(Operation.invokeContractFunction({
    contract: client.getContractId(),
    function: method,
    args: [nativeToScVal(value, { type: "u32" })],
  })).setTimeout(0).build();
  const simulation = await simulateTransaction({
    transaction,
    rpc: client.rpc,
  });
  assert(Api.isSimulationSuccess(simulation));
  return {
    unsigned: transaction,
    simulation,
    transaction: assembleTransaction(transaction, simulation).build(),
  };
}

export function feeParts(metadata: xdr.TransactionMeta) {
  assert(metadata.type === "v4");
  assert(metadata.v4.sorobanMeta?.ext.type === "v1");
  return metadata.v4.sorobanMeta.ext.v1;
}

export async function submit(
  context: ScenarioContext,
  client: Contract,
  transaction: Transaction,
) {
  context.source.signTransaction(transaction);
  return await sendTransaction({
    transaction,
    rpc: client.rpc,
    options: { waitIntervalInMs: 100, timeoutInSeconds: 30 },
  });
}

export async function includedFailure(
  context: ScenarioContext,
  client: Contract,
  transaction: Transaction,
) {
  context.source.signTransaction(transaction);
  const error = await assertRejects(() =>
    sendTransaction({
      transaction,
      rpc: client.rpc,
      options: { waitIntervalInMs: 100, timeoutInSeconds: 30 },
    })
  );
  assert(error instanceof ERROR.TRANSACTION_FAILED);
  return {
    result: xdr.TransactionResult.fromXdr(error.meta.data.resultXDR, "base64"),
    metadata: xdr.TransactionMeta.fromXdr(
      error.meta.data.resultMetaXDR,
      "base64",
    ),
    envelope: error.meta.data.transactionXDR,
  };
}

/** Read the actual discriminant from a native one-operation failed result. */
export function invokeFailureCode(result: xdr.TransactionResult): string {
  assert(result.result.type === "txFailed");
  assertEquals(result.result.results.length, 1);
  const operation = result.result.results[0];
  assert(operation.type === "opInner");
  assert(operation.tr.type === "invokeHostFunction");
  return operation.tr.value.type;
}

export async function configurationFees(context: ScenarioContext) {
  const { client } = await deploy(context);
  const selected = await context.provider.prepareConfigurationRead();
  if (context.provider.capturedConfiguration) {
    const captured = await context.provider.capturedConfiguration();
    const entries = captured.entriesXdr.map((entry) =>
      xdr.ConfigSettingEntry.fromXdr(entry, "base64")
    );
    const names = entries.map((entry) => entry.type);
    const required = [
      "configSettingContractComputeV0",
      "configSettingContractLedgerCostV0",
      "configSettingContractLedgerCostExtV0",
      "configSettingContractHistoricalDataV0",
      "configSettingContractEventsV0",
      "configSettingContractBandwidthV0",
      "configSettingStateArchival",
      "configSettingContractCostParamsCpuInstructions",
      "configSettingContractCostParamsMemoryBytes",
      "configSettingLiveSorobanStateSizeWindow",
    ];
    for (const name of required) {
      assert(
        names.some((found) => found === name),
        `Missing actual captured fee input ${name}`,
      );
    }
    const maxSize = entries.find((entry) => entry.type === selected.id);
    assert(maxSize);
    assertEquals(
      xdr.LedgerEntryData.configSetting(maxSize).toXdr("base64"),
      selected.entryXdr,
    );
    assert(captured.provenance.label.length > 0);
    context.run.raw.configuration = jsonValue(captured);
    context.check("captured-config", {
      requiredPresent: true,
      unique: new Set(names).size === names.length,
      nativeRoundTrip: true,
    }, { requiredPresent: true, unique: true, nativeRoundTrip: true });
  } else {
    context.unsupported(
      "captured-config",
      "This provider has not supplied a complete native configuration capture",
      selected,
    );
  }
  const before = await account(context);
  // The captured stock fixture has a smaller code-size limit than the already
  // installed guest. Extend the independently valid instance entry; this does
  // not execute or silently relax that oversized contract code.
  const instanceBefore = await reader(context).contractInstance({
    contractId: client.getContractId(),
  });
  assert(instanceBefore.liveUntilLedgerSeq !== undefined);
  const latest = await client.rpc.getLatestLedger();
  const extendTo = instanceBefore.liveUntilLedgerSeq - latest.sequence + 1000;
  const unsigned = new TransactionBuilder(
    new Account(context.source.publicKey(), before.sequenceNumber.toString()),
    {
      networkPassphrase: context.provider.networkConfig.networkPassphrase,
      fee: "100",
    },
  ).addOperation(Operation.extendFootprintTtl({ extendTo })).setSorobanData(
    new SorobanDataBuilder()
      .setReadOnly([
        buildContractInstanceLedgerKey({ contractId: client.getContractId() }),
      ]).build(),
  ).setTimeout(0).build();
  const simulation = await simulateTransaction({
    transaction: unsigned,
    rpc: client.rpc,
  });
  assert(Api.isSimulationSuccess(simulation));
  const preparedTx = {
    unsigned,
    simulation,
    transaction: assembleTransaction(unsigned, simulation).build(),
  };
  assertEquals(accountState(await account(context)), accountState(before));
  if (context.provider.simulationQuote) {
    const quote = await context.provider.simulationQuote(
      preparedTx.unsigned.toEnvelope(),
    );
    context.run.raw.quote = jsonValue(quote);
    context.check("raw-adjusted-quote", {
      positive: quote.minimumResourceFee > 0n,
      conserved:
        quote.rawMinimumResourceFee + quote.adjustments.reduce((sum, item) =>
              sum + item.amount, 0n) === quote.minimumResourceFee,
      rpcMatches: quote.minimumResourceFee ===
        BigInt(preparedTx.simulation.minResourceFee),
    }, { positive: true, conserved: true, rpcMatches: true });
  } else {
    context.unsupported(
      "raw-adjusted-quote",
      "Ordinary Stellar RPC returns the final minimum resource fee without the raw helper quote or adjustment breakdown",
      {
        minimumResourceFee: preparedTx.simulation.minResourceFee,
      },
    );
  }
  const applied = await submit(context, client, preparedTx.transaction);
  const after = await account(context);
  const fees = feeParts(applied.response.resultMetaXdr);
  const charged = applied.response.resultXdr.feeCharged;
  const instanceAfter = await reader(context).contractInstance({
    contractId: client.getContractId(),
  });
  context.run.raw.settlement = jsonValue({
    before: accountState(before),
    after: accountState(after),
    charged,
    fees,
    envelope: nativeXdr(applied.response.envelopeXdr),
    result: nativeXdr(applied.response.resultXdr),
    metadata: nativeXdr(applied.response.resultMetaXdr),
  });
  context.check("payer-conservation", {
    positive: charged > 0n,
    feeConserved: before.balance - after.balance === charged,
    resourceChargesWithinTotal: fees.totalNonRefundableResourceFeeCharged +
        fees.totalRefundableResourceFeeCharged <= charged,
    sequenceDelta: after.sequenceNumber - before.sequenceNumber,
    rentPositive: fees.rentFeeCharged > 0n,
    ttlIncreased:
      instanceAfter.liveUntilLedgerSeq! > instanceBefore.liveUntilLedgerSeq,
    noReturnValue: applied.returnValue === undefined,
  }, {
    positive: true,
    feeConserved: true,
    resourceChargesWithinTotal: true,
    sequenceDelta: 1n,
    rentPositive: true,
    ttlIncreased: true,
    noReturnValue: true,
  });
}

export async function resourceFailures(context: ScenarioContext) {
  const { client } = await deploy(context);
  await client.invoke({
    method: "put",
    methodArgs: { value: 7 },
    config: config(context),
  });
  // Measure a successful update with the same argument/XDR sizes before reserving
  // only its actual non-refundable component for another update.
  const baseline = await client.invoke({
    method: "put",
    methodArgs: { value: 7 },
    config: config(context),
  });
  const nonRefundable = feeParts(baseline.response.resultMetaXdr)
    .totalNonRefundableResourceFeeCharged;
  assert(
    feeParts(baseline.response.resultMetaXdr)
      .totalRefundableResourceFeeCharged > 0n,
    "A real successful refundable charge is required before testing its shortfall",
  );
  context.run.raw.refundableCalibration = jsonValue({
    envelope: nativeXdr(baseline.response.envelopeXdr),
    fees: feeParts(baseline.response.resultMetaXdr),
  });
  const observed = [];
  for (const kind of ["footprint", "cpu", "refundable-fee"] as const) {
    const before = await account(context);
    const estimated = await prepared(context, client);
    const envelope = estimated.transaction.toEnvelope().toXdrObject();
    assert(envelope.type === 2 && envelope.v1.tx.ext.v === 1);
    const data = envelope.v1.tx.ext.sorobanData;
    if (kind === "footprint") data.resources.footprint.readWrite = [];
    if (kind === "cpu") data.resources.instructions = 1;
    if (kind === "refundable-fee") {
      data.resourceFee = nonRefundable;
      envelope.v1.tx.fee = Number(nonRefundable + 100n);
    }
    const transaction = new Transaction(
      xdr.TransactionEnvelope.fromXdrObject(envelope),
      context.provider.networkConfig.networkPassphrase,
    );
    const failure = await includedFailure(context, client, transaction);
    const after = await account(context);
    const fees = feeParts(failure.metadata);
    context.run.raw[kind] = jsonValue({
      ...failure,
      result: nativeXdr(failure.result),
      metadata: nativeXdr(failure.metadata),
      before: accountState(before),
      after: accountState(after),
      fees,
    });
    context.check(kind, {
      result: failure.result.result.type,
      operationResult: invokeFailureCode(failure.result),
      value: await client.read({ method: "get" }),
      refundableCharged: fees.totalRefundableResourceFeeCharged,
    }, {
      result: "txFailed",
      operationResult: {
        footprint: "invokeHostFunctionTrapped",
        cpu: "invokeHostFunctionResourceLimitExceeded",
        "refundable-fee": "invokeHostFunctionInsufficientRefundableFee",
      }[kind],
      value: 7,
      refundableCharged: 0n,
    });
    observed.push({
      sequenceDelta: after.sequenceNumber - before.sequenceNumber,
      feeConserved:
        before.balance - after.balance === failure.result.feeCharged,
      positiveFee: failure.result.feeCharged > 0n,
    });
  }
  context.check(
    "sequence-and-rollback",
    observed,
    Array.from(
      { length: 3 },
      () => ({ sequenceDelta: 1n, feeConserved: true, positiveFee: true }),
    ),
  );
}

export async function admissionRejection(context: ScenarioContext) {
  const { client } = await deploy(context);
  const before = await account(context);
  const unchanged = [];
  for (
    const [kind, expected] of [["bad-signature", "txBadAuth"], [
      "stale-sequence",
      "txBadSeq",
    ], ["insufficient-balance", "txInsufficientBalance"]] as const
  ) {
    const estimated = await prepared(context, client);
    const envelope = estimated.transaction.toEnvelope().toXdrObject();
    assert(envelope.type === 2);
    if (kind === "stale-sequence") envelope.v1.tx.seqNum -= 1n;
    if (kind === "insufficient-balance") {
      envelope.v1.tx.fee = Number(before.balance + 1n);
    }
    const transaction = new Transaction(
      xdr.TransactionEnvelope.fromXdrObject(envelope),
      context.provider.networkConfig.networkPassphrase,
    );
    (kind === "bad-signature" ? context.stranger : context.source)
      .signTransaction(transaction);
    const error = await assertRejects(() =>
      sendTransaction({
        transaction,
        rpc: client.rpc,
        options: { waitIntervalInMs: 100, timeoutInSeconds: 30 },
      })
    );
    assert(error instanceof ERROR.ERROR_STATUS);
    assert(error.meta.data.resultXDR);
    const result = xdr.TransactionResult.fromXdr(
      error.meta.data.resultXDR,
      "base64",
    );
    context.run.raw[kind] = jsonValue({
      code: error.code,
      envelope: nativeXdr(transaction.toEnvelope()),
      result: nativeXdr(result),
    });
    context.check(kind, {
      result: result.result.type,
      feeCharged: result.feeCharged,
    }, {
      result: expected,
      // Core checkValid reports the declared resource fee plus the fixture's
      // base inclusion fee, even when admission does not debit the account.
      // The insufficient-balance case deliberately changes the envelope bid;
      // the original prepared fee retains the declaration plus base fee.
      feeCharged: BigInt(estimated.transaction.fee),
    });
    unchanged.push({
      account: accountState(await account(context)),
      value: await client.read({ method: "get" }),
    });
  }
  context.check(
    "no-mutation",
    unchanged,
    Array.from(
      { length: 3 },
      () => ({ account: accountState(before), value: 0 }),
    ),
  );
}
