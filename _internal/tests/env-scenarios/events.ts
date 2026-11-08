import { assert, assertEquals, assertRejects } from "@std/assert";
import { Event } from "@colibri/core";
import { Transaction, xdr } from "stellar-sdk";
import { jsonValue } from "colibri-internal/tests/env-scenarios/harness.ts";
import { config, deploy } from "colibri-internal/tests/env-scenarios/shared.ts";
import {
  includedFailure,
  prepared,
} from "colibri-internal/tests/env-scenarios/transactions.ts";
import type { ScenarioContext } from "colibri-internal/tests/env-scenarios/types.ts";

export async function contractEvents(context: ScenarioContext) {
  const { client } = await deploy(context);
  const one = await client.invoke({
    method: "put",
    methodArgs: { value: 21 },
    config: config(context),
  });
  const two = await client.invoke({
    method: "put",
    methodArgs: { value: 22 },
    config: config(context),
  });
  await assertRejects(() =>
    client.invoke({
      method: "write_fail",
      methodArgs: { value: 99 },
      config: config(context),
    })
  );
  const estimate = await prepared(context, client);
  const envelope = estimate.transaction.toEnvelope().toXdrObject();
  assert(envelope.type === 2 && envelope.v1.tx.operations[0].body.type === 24);
  const operation = envelope.v1.tx.operations[0].body.invokeHostFunctionOp;
  assert(operation.hostFunction.type === 0);
  operation.hostFunction.invokeContract.functionName =
    xdr.ScVal.scvSymbol("write_fail").sym;
  const failed = await includedFailure(
    context,
    client,
    new Transaction(
      xdr.TransactionEnvelope.fromXdrObject(envelope),
      context.provider.networkConfig.networkPassphrase,
    ),
  );
  assertEquals(failed.result.result.type, "txFailed");
  const filters = [{
    type: "contract" as const,
    contractIds: [client.getContractId()],
  }];
  const all = await client.rpc.getEvents({ startLedger: one.ledger, filters });
  const decoded = all.events.map((event) => Event.fromEventResponse(event));
  context.run.raw.events = jsonValue(
    all.events.map((event) => ({
      ...event,
      contractId: event.contractId?.contractId(),
      topic: event.topic.map((topic) => topic.toXdr("base64")),
      value: event.value.toXdr("base64"),
    })),
  );
  context.check(
    "address-topics-data-order",
    decoded.map((event) => ({
      contract: event.contractId,
      topics: event.topics,
      value: event.value,
    })),
    [21, 22].map((value) => ({
      contract: client.getContractId(),
      topics: ["put"],
      value,
    })),
  );
  context.check(
    "success-classification",
    decoded.map((event) => ({
      success: event.inSuccessfulContractCall,
      type: event.type,
      hashMatches: [one.hash, two.hash].includes(event.txHash),
    })),
    [true, true].map(() => ({
      success: true,
      type: "contract",
      hashMatches: true,
    })),
  );
  const first = await client.rpc.getEvents({
    startLedger: one.ledger,
    filters,
    limit: 1,
  });
  const next = await client.rpc.getEvents({
    cursor: first.cursor,
    filters,
    limit: 1,
  });
  const end = await client.rpc.getEvents({ cursor: next.cursor, filters });
  context.run.raw.cursors = jsonValue([first.cursor, next.cursor, end.cursor]);
  context.check("cursor-policy", {
    pageSizes: [first.events.length, next.events.length, end.events.length],
    noDuplicates: new Set([...first.events, ...next.events].map((event) =>
      event.id
    )).size === 2,
    sameOrder: JSON.stringify([...first.events, ...next.events].map((event) =>
      event.id
    )) === JSON.stringify(all.events.map((event) =>
      event.id
    )),
  }, { pageSizes: [1, 1, 0], noDuplicates: true, sameOrder: true });
}
