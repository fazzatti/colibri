import { assert, assertEquals } from "@std/assert";
import { Contract, Event } from "@colibri/core";
import { definition } from "colibri-internal/tests/env-scenarios/inventory.ts";
import { jsonValue } from "colibri-internal/tests/env-scenarios/harness.ts";
import { config, deploy } from "colibri-internal/tests/env-scenarios/shared.ts";
import type { ScenarioContext } from "colibri-internal/tests/env-scenarios/types.ts";

export async function worldIsolation(context: ScenarioContext) {
  const control = context.provider.controls?.world;
  if (!control) {
    for (const check of definition("C19").checks) {
      context.unsupported(
        check,
        "This provider exposes no snapshot/fork/restore capability",
        context.provider.identity,
      );
    }
    return;
  }
  const { client } = await deploy(context);
  const initial = await client.invoke({
    method: "put",
    methodArgs: { value: 7 },
    config: config(context),
  });
  const filters = [{
    type: "contract" as const,
    contractIds: [client.getContractId()],
  }];
  const savedObservation = async () => ({
    ledger: await client.rpc.getLatestLedger(),
    transaction: await client.rpc.getTransaction(initial.hash),
    events: await client.rpc.getEvents({
      startLedger: initial.ledger,
      filters,
    }),
    value: await client.read({ method: "get" }),
  });
  const saved = control.snapshotSemantics === "exact-native-state"
    ? await savedObservation()
    : undefined;
  const snapshot = await control.capture();
  const fork = await control.fork(snapshot);
  try {
    const other = new Contract({
      networkConfig: fork.networkConfig,
      contractConfig: { contractId: client.getContractId() },
    });
    await other.loadSpecFromNetwork();
    const [left, right] = await Promise.all([
      client.invoke({
        method: "put",
        methodArgs: { value: 11 },
        config: config(context),
      }),
      other.invoke({
        method: "put",
        methodArgs: { value: 22 },
        config: config(context),
      }),
    ]);
    const eventValues = async (contract: Contract, startLedger: number) =>
      (await contract.rpc.getEvents({ startLedger, filters })).events.map((
        event,
      ) => Event.fromEventResponse(event).value);
    context.check("parallel-worlds", {
      left: await client.read({ method: "get" }),
      right: await other.read({ method: "get" }),
      leftEvents: await eventValues(client, left.ledger),
      rightEvents: await eventValues(other, right.ledger),
    }, { left: 11, right: 22, leftEvents: [11], rightEvents: [22] });
    const leftBeforeRestore =
      control.snapshotSemantics === "deterministic-logical"
        ? await control.capture()
        : undefined;
    await control.restore(snapshot);
    assertEquals(await client.read({ method: "get" }), 7);
    if (control.snapshotSemantics === "exact-native-state") {
      context.check("snapshot-contract", {
        semantics: control.snapshotSemantics,
        restored: jsonValue(await savedObservation()),
        laterTransaction: (await client.rpc.getTransaction(left.hash)).status,
      }, {
        semantics: "exact-native-state",
        restored: jsonValue(saved),
        laterTransaction: "NOT_FOUND",
      });
    }
    const replayed = await client.invoke({
      method: "put",
      methodArgs: { value: 11 },
      config: config(context),
    });
    if (control.snapshotSemantics === "deterministic-logical") {
      context.check("snapshot-contract", {
        semantics: control.snapshotSemantics,
        sameHash: replayed.hash === left.hash,
        sameEnvelope: replayed.response.envelopeXdr.toXdr("base64") ===
          left.response.envelopeXdr.toXdr("base64"),
        sameResult: replayed.response.resultXdr.toXdr("base64") ===
          left.response.resultXdr.toXdr("base64"),
        sameMetadata: replayed.response.resultMetaXdr.toXdr("base64") ===
          left.response.resultMetaXdr.toXdr("base64"),
        completeSnapshotSame:
          String(await control.capture()) === String(leftBeforeRestore),
      }, {
        semantics: "deterministic-logical",
        sameHash: true,
        sameEnvelope: true,
        sameResult: true,
        sameMetadata: true,
        completeSnapshotSame: true,
      });
    }
    assert(
      control.networkConfig.rpcConnection && fork.networkConfig.rpcConnection,
    );
    context.check("provider-capabilities", {
      separateIdentity: control.networkConfig.rpcConnection.identity !==
        fork.networkConfig.rpcConnection.identity,
      separateServer: control.networkConfig.rpcConnection.server !==
        fork.networkConfig.rpcConnection.server,
      parentValue: await client.read({ method: "get" }),
      childValue: await other.read({ method: "get" }),
    }, {
      separateIdentity: true,
      separateServer: true,
      parentValue: 11,
      childValue: 22,
    });
    context.run.raw.replay = jsonValue({
      snapshotSemantics: control.snapshotSemantics,
      leftHash: left.hash,
      rightHash: right.hash,
      replayedHash: replayed.hash,
      bytes: snapshot.length,
    });
  } finally {
    await fork.dispose();
  }
}
