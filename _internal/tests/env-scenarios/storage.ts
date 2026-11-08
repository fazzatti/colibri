import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  buildContractCodeLedgerKey,
  buildContractInstanceLedgerKey,
  type Contract,
  simulateTransaction,
} from "@colibri/core";
import { type StorageEntryView } from "@colibri/test-tooling/env";
import {
  Address,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
import { Api, assembleTransaction } from "stellar-sdk/rpc";
import { definition } from "colibri-internal/tests/env-scenarios/inventory.ts";
import { jsonValue } from "colibri-internal/tests/env-scenarios/harness.ts";
import {
  account,
  config,
  deploy,
  rejected,
} from "colibri-internal/tests/env-scenarios/shared.ts";
import {
  feeParts,
  submit,
} from "colibri-internal/tests/env-scenarios/transactions.ts";
import type { ScenarioContext } from "colibri-internal/tests/env-scenarios/types.ts";

function controls(context: ScenarioContext) {
  if (context.provider.controls?.storage) {
    return context.provider.controls.storage;
  }
  for (const check of definition(context.run.id).checks) {
    context.unsupported(
      check,
      "This shared case requires explicit existing ledger closure, storage inspection or snapshot fixture controls absent from this provider",
      { provider: context.provider.identity },
    );
  }
}
export function dataKey(contract: string, symbol: string, temporary = false) {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contract).toScAddress(),
      key: xdr.ScVal.scvSymbol(symbol),
      durability: temporary
        ? xdr.ContractDataDurability.temporary
        : xdr.ContractDataDurability.persistent,
    }),
  );
}
function ttl(view: StorageEntryView) {
  assert(view.state !== "missing" && view.liveUntilLedger !== undefined);
  return view.liveUntilLedger;
}
async function setup(
  context: ScenarioContext,
  kind: "storage" | "lifecycle" | "deleting" = "storage",
) {
  const { client, wasm } = await deploy(context, kind);
  await client.invoke({
    method: "put",
    methodArgs: kind === "lifecycle"
      ? { value: 7, temporary: false }
      : { value: 7 },
    config: config(context),
  });
  if (kind === "lifecycle") {
    await client.invoke({
      method: "put",
      methodArgs: { value: 9, temporary: true },
      config: config(context),
    });
  }
  if (kind === "storage") {
    await client.invoke({
      method: "temp_put",
      methodArgs: { value: 9 },
      config: config(context),
    });
  }
  const code = buildContractCodeLedgerKey({ hash: client.getWasmHash() });
  return {
    client,
    wasm,
    code,
    instance: buildContractInstanceLedgerKey({
      contractId: client.getContractId(),
    }),
    persistent: dataKey(
      client.getContractId(),
      kind === "lifecycle" ? "value" : "n",
    ),
    temporary: dataKey(
      client.getContractId(),
      kind === "lifecycle" ? "value" : "temp",
      true,
    ),
  };
}
async function operation(
  context: ScenarioContext,
  client: Contract,
  op: xdr.Operation,
  keys: readonly xdr.LedgerKey[],
  write: boolean,
) {
  const footprint = new SorobanDataBuilder();
  if (write) footprint.setReadWrite([...keys]);
  else footprint.setReadOnly([...keys]);
  const transaction = new TransactionBuilder(
    await client.rpc.getAccount(context.source.publicKey()),
    {
      fee: "100",
      networkPassphrase: context.provider.networkConfig.networkPassphrase,
    },
  ).addOperation(op).setSorobanData(footprint.build()).setTimeout(0).build();
  const simulation = await simulateTransaction({
    transaction,
    rpc: client.rpc,
  });
  assert(Api.isSimulationSuccess(simulation));
  const result = await submit(
    context,
    client,
    assembleTransaction(transaction, simulation).build(),
  );
  context.run.raw[`operation-${context.run.id}-${result.hash}`] = jsonValue({
    envelope: result.response.envelopeXdr.toXdr("base64"),
    result: result.response.resultXdr.toXdr("base64"),
    metadata: result.response.resultMetaXdr.toXdr("base64"),
    quote: simulation.minResourceFee,
  });
  return result;
}

/** Preserve exact retained persistent bytes through the ordinary SDK query path. */
async function retainedPersistentRpc(
  context: ScenarioContext,
  client: Contract,
  key: xdr.LedgerKey,
  before: StorageEntryView,
  label: string,
): Promise<number> {
  assert(before.state !== "missing");
  const response = await client.rpc.getLedgerEntries(key);
  const entries = response.entries.map((entry) => ({
    keyXdr: entry.key.toXdr("base64"),
    dataXdr: entry.val.toXdr("base64"),
    lastModifiedLedgerSeq: entry.lastModifiedLedgerSeq,
    liveUntilLedgerSeq: entry.liveUntilLedgerSeq,
  }));
  assertEquals(entries, [{
    keyXdr: key.toXdr("base64"),
    dataXdr: before.entry.data.toXdr("base64"),
    lastModifiedLedgerSeq: before.entry.lastModifiedLedgerSeq,
    liveUntilLedgerSeq: 0,
  }]);
  // SDK17 omits extXdr; the raw RPC projection tests assert that field separately.
  context.run.raw[label] = jsonValue({
    latestLedger: response.latestLedger,
    entries,
  });
  return entries.length;
}

export async function inclusiveExpiry(context: ScenarioContext) {
  const control = controls(context);
  if (!control) return;
  const { client, persistent, temporary } = await setup(context);
  const [p, t] = await control.storage.inspect([persistent, temporary]);
  await control.advanceTo(ttl(t));
  const temporaryAtEquality = await client.read({ method: "temp_get" });
  const temporaryStateAtEquality =
    (await control.storage.inspect([temporary]))[0].state;
  await control.advanceTo(ttl(t) + 1);
  context.check("temporary-expiry", {
    state: (await control.storage.inspect([temporary]))[0].state,
    value: await client.read({ method: "temp_get" }),
    visibleEntries:
      (await client.rpc.getLedgerEntries(temporary)).entries.length,
  }, { state: "expired", value: 0, visibleEntries: 0 });
  await control.advanceTo(ttl(p));
  const persistentAtEquality = await client.read({ method: "get" });
  context.check("ttl-equality", {
    temporaryStateAtEquality,
    temporaryAtEquality,
    persistentState: (await control.storage.inspect([persistent]))[0].state,
    persistentAtEquality,
  }, {
    temporaryStateAtEquality: "live",
    temporaryAtEquality: 9,
    persistentState: "live",
    persistentAtEquality: 7,
  });
  await control.advanceTo(ttl(p) + 1);
  const snapshot = await control.capture();
  const value = await client.read({ method: "get" });
  assertEquals(
    await control.capture(),
    snapshot,
    "Read simulation must not commit auto-restoration",
  );
  context.check("persistent-expiry", {
    state: (await control.storage.inspect([persistent]))[0].state,
    visibleEntries: await retainedPersistentRpc(
      context,
      client,
      persistent,
      p,
      "persistent-expiry-rpc",
    ),
    simulatedValue: value,
  }, { state: "expired", visibleEntries: 1, simulatedValue: 7 });
  assertEquals(await control.capture(), snapshot, "RPC queries must be pure");
}

export async function explicitRestoration(context: ScenarioContext) {
  const control = controls(context);
  if (!control) return;
  const { client, code, instance, persistent } = await setup(context);
  await operation(
    context,
    client,
    Operation.extendFootprintTtl({ extendTo: 400 }),
    [code, instance],
    false,
  );
  const [before] = await control.storage.inspect([persistent]);
  await control.advanceTo(ttl(before) + 1);
  context.check(
    "logical-expiry",
    (await control.storage.inspect([persistent]))[0].state,
    "expired",
  );
  const pure = await control.capture();
  await control.storage.simulateRestore({ keys: [persistent] });
  assertEquals(await control.capture(), pure);
  const sweep = await control.sweep([persistent]);
  const archivedSnapshot = await control.capture();
  context.check("physical-eviction", {
    state: (await control.storage.inspect([persistent]))[0].state,
    effects: sweep.effects.map((effect) => effect.kind),
    visibleEntries: await retainedPersistentRpc(
      context,
      client,
      persistent,
      before,
      "physical-eviction-rpc",
    ),
  }, { state: "archived", effects: ["archived"], visibleEntries: 1 });
  assertEquals(
    await control.capture(),
    archivedSnapshot,
    "RPC queries must be pure",
  );
  const payer = await account(context);
  const result = await operation(
    context,
    client,
    Operation.restoreFootprint({}),
    [persistent],
    true,
  );
  const after = (await control.storage.inspect([persistent]))[0];
  context.check("restored-value", {
    state: after.state,
    value: await client.read({ method: "get" }),
  }, { state: "live", value: 7 });
  const payerAfter = await account(context);
  const fees = feeParts(result.response.resultMetaXdr);
  context.check("ttl-and-rent", {
    ttlIncreased: ttl(after) > ttl(before),
    rentPositive: fees.rentFeeCharged > 0n,
    chargedConserved: payer.balance - payerAfter.balance ===
      result.response.resultXdr.feeCharged,
    sequence: payerAfter.sequenceNumber - payer.sequenceNumber,
  }, {
    ttlIncreased: true,
    rentPositive: true,
    chargedConserved: true,
    sequence: 1n,
  });
}

export async function automaticRestoration(context: ScenarioContext) {
  const control = controls(context);
  if (!control) return;
  const { client, code, instance, persistent } = await setup(context);
  const keys = [code, instance, persistent];
  await control.advanceTo(
    Math.max(...(await control.storage.inspect(keys)).map(ttl)) + 1,
  );
  await control.sweep(keys);
  assertEquals(
    (await control.storage.inspect(keys)).map((view) => view.state),
    ["archived", "archived", "archived"],
  );
  const before = await control.capture();
  const tx = new TransactionBuilder(
    await client.rpc.getAccount(context.source.publicKey()),
    {
      fee: "100",
      networkPassphrase: context.provider.networkConfig.networkPassphrase,
    },
  ).addOperation(
    Operation.invokeContractFunction({
      contract: client.getContractId(),
      function: "get",
      args: [],
    }),
  ).setTimeout(0).build();
  const recording = await simulateTransaction({
    transaction: tx,
    rpc: client.rpc,
  });
  assert(Api.isSimulationSuccess(recording));
  assertEquals(await control.capture(), before);
  const data = recording.transactionData.build();
  assert(data.ext.type === "resourceExt");
  const indices = data.ext.resourceExt.archivedSorobanEntries;
  const footprint = data.resources.footprint.readWrite;
  context.check("archived-indices", {
    count: indices.length,
    exactKeys: [...indices].map((index) => footprint[index].toXdr("base64"))
      .sort(),
  }, { count: 3, exactKeys: keys.map((key) => key.toXdr("base64")).sort() });
  const receipt = await client.invoke({
    method: "get",
    config: config(context),
  });
  context.check(
    "code-instance-data",
    (await control.storage.inspect(keys)).map((view) => view.state),
    ["live", "live", "live"],
  );
  context.check("client-result", {
    value: receipt.returnValue?.value,
    read: await client.read({ method: "get" }),
    rentPositive: feeParts(receipt.response.resultMetaXdr).rentFeeCharged > 0n,
  }, { value: 7, read: 7, rentPositive: true });
}

export async function restoreThenDelete(context: ScenarioContext) {
  const control = controls(context);
  if (!control) return;
  const { client, persistent } = await setup(context, "deleting");
  await control.advanceTo(
    ttl((await control.storage.inspect([persistent]))[0]) + 1,
  );
  await control.sweep([persistent]);
  const receipt = await client.invoke({
    method: "remove",
    config: config(context),
  });
  context.check("entry-absent", {
    returned: receipt.returnValue?.value,
    state: (await control.storage.inspect([persistent]))[0].state,
    read: await client.read({ method: "get" }),
  }, { returned: true, state: "missing", read: null });
  const restore = await control.storage.restore({ keys: [persistent] });
  context.check("no-resurrection", {
    effects: restore.effects.length,
    reasons: restore.skipped.map((key) => key.reason),
    read: await client.read({ method: "get" }),
    visible: (await client.rpc.getLedgerEntries(persistent)).entries.length,
  }, { effects: 0, reasons: ["missing"], read: null, visible: 0 });
}

export async function ttlExtension(context: ScenarioContext) {
  const control = controls(context);
  if (!control) return;
  const maximumEntryTtl = await control.maximumEntryTtl();
  assert(
    Number.isSafeInteger(maximumEntryTtl) && maximumEntryTtl > 300 &&
      maximumEntryTtl < 0xffffffff,
    "The fixture must permit extension to300 and a representable over-limit request",
  );
  const excessiveTtl = Math.max(10000, maximumEntryTtl + 1);
  context.run.raw.ttlBounds = { maximumEntryTtl, excessiveTtl };
  const { client, code, instance, persistent, temporary } = await setup(
    context,
    "lifecycle",
  );
  const keys = [persistent, temporary];
  const initial = await control.storage.inspect(keys);
  const fees = [];
  for (const temporary of [false, true]) {
    const result = await client.invoke({
      method: "extend",
      methodArgs: { temporary, threshold: 200, extend_to: 200 },
      config: config(context),
    });
    fees.push(feeParts(result.response.resultMetaXdr).rentFeeCharged);
  }
  const extended = await control.storage.inspect(keys);
  context.check("temporary-persistent", {
    grew: extended.map((view, i) => ttl(view) > ttl(initial[i])),
    values: [
      await client.read({ method: "get", methodArgs: { temporary: false } }),
      await client.read({ method: "get", methodArgs: { temporary: true } }),
    ],
  }, { grew: [true, true], values: [7, 9] });
  const codeBefore = await control.storage.inspect([code, instance]);
  const instanceExtended = await client.invoke({
    method: "instance_ttl",
    methodArgs: { threshold: 300, extend_to: 300 },
    config: config(context),
  });
  fees.push(feeParts(instanceExtended.response.resultMetaXdr).rentFeeCharged);
  const codeAfter = await control.storage.inspect([code, instance]);
  context.check(
    "code-instance",
    codeAfter.map((view, i) => ttl(view) > ttl(codeBefore[i])),
    [true, true],
  );
  const stableTtl = ttl((await control.storage.inspect([persistent]))[0]);
  const noOp = await client.invoke({
    method: "extend",
    methodArgs: { temporary: false, threshold: 0, extend_to: 200 },
    config: config(context),
  });
  await rejected(
    context,
    "invalidThreshold",
    () =>
      client.invoke({
        method: "extend",
        methodArgs: { temporary: false, threshold: 201, extend_to: 200 },
        config: config(context),
      }),
  );
  await rejected(
    context,
    "temporaryLimit",
    () =>
      client.invoke({
        method: "extend",
        methodArgs: {
          temporary: true,
          threshold: excessiveTtl,
          extend_to: excessiveTtl,
        },
        config: config(context),
      }),
  );
  context.check("threshold-and-bounds", {
    ttl: ttl((await control.storage.inspect([persistent]))[0]),
    noOpRent: feeParts(noOp.response.resultMetaXdr).rentFeeCharged,
  }, { ttl: stableTtl, noOpRent: 0n });
  context.check("rent", fees.map((value) => value > 0n), [true, true, true]);
}

export async function storageNoOps(context: ScenarioContext) {
  const control = controls(context);
  if (!control) return;
  const { client, persistent } = await setup(context);
  const missing = dataKey(client.getContractId(), "missing");
  const before = await control.capture();
  await assertRejects(() =>
    control.storage.simulateRestore({ keys: [missing] })
  );
  const missingResult = await control.storage.restore({ keys: [missing] });
  context.check("missing", {
    effects: missingResult.effects.length,
    reason: missingResult.skipped[0].reason,
    rent: missingResult.rentFee,
  }, { effects: 0, reason: "missing", rent: 0n });
  const live = await control.storage.restore({ keys: [persistent] });
  context.check("live", {
    effects: live.effects.length,
    reason: live.skipped[0].reason,
  }, { effects: 0, reason: "live" });
  assertEquals(await control.capture(), before);
  await control.advanceTo(
    ttl((await control.storage.inspect([persistent]))[0]) + 1,
  );
  const expiredSnapshot = await control.capture();
  await assertRejects(() =>
    control.storage.simulateExtendTtl({ keys: [persistent], extendTo: 100 })
  );
  const expired = await control.storage.extendTtl({
    keys: [persistent],
    extendTo: 100,
  });
  context.check("expired", {
    effects: expired.effects.length,
    reason: expired.skipped[0].reason,
    state: (await control.storage.inspect([persistent]))[0].state,
  }, { effects: 0, reason: "expired", state: "expired" });
  context.check("simulation-versus-application", {
    unchanged: String(await control.capture()) === String(expiredSnapshot),
    directSettlement: expired.settlement.kind,
  }, { unchanged: true, directSettlement: "none" });
}
