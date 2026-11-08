import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  CoreEnv,
  type CoreEnvOptions,
  ERROR_TTO_COR,
} from "@colibri/test-tooling/env/core";
import {
  Address,
  Asset,
  hash,
  Keypair,
  nativeToScVal,
  Operation,
  scValToNative,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "stellar-sdk";
/** Actual signed Core/RPC contract, event and physical restoration qualification. */
export async function qualifyOwnedRpc(
  options: CoreEnvOptions,
  wasm: Uint8Array,
) {
  assert(options.rpc, "An explicit pinned RPC executable is required");
  const rows: unknown[] = [];
  let world: CoreEnv | undefined, child: CoreEnv | undefined;
  const stage = (name: string) =>
    Promise.resolve(console.log(`Core RPC: ${name}`));
  try {
    await stage("create");
    world = await CoreEnv.create(options);
    assertEquals(world.latest().sequence, 65);
    assertEquals(world.latest().closeTime, "1700000063");
    assertEquals(world.capabilities.fullRpc, true);
    const rejectedMethod = await assertRejects(
      () => world!.request("colibriUnknownMethod", {}),
      ERROR_TTO_COR.RPC_FAILURE,
    );
    assertEquals(rejectedMethod.rpc.code, -32601);
    assertEquals(rejectedMethod.code, "TTO_COR_009");
    rows.push({ name: "upstream-error", response: rejectedMethod.rpc });
    await stage("fund");
    const alice = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(193));
    await world.createAccount(alice, "10000");
    const send = async (
      env: CoreEnv,
      operation: xdr.Operation,
      name: string,
    ) => {
      const account = await env.server.getAccount(alice.publicKey());
      const tx = new TransactionBuilder(account, {
        networkPassphrase: env.networkPassphrase,
        fee: "100",
      }).addOperation(operation).setTimeout(0).build();
      const prepared = await env.server.prepareTransaction(tx);
      prepared.sign(alice);
      const pending = await env.server.sendTransaction(prepared);
      assertEquals(pending.status, "PENDING");
      await env.close(BigInt(env.latest().closeTime) + 3600n);
      const result = await env.server.getTransaction(pending.hash);
      assertEquals(result.status, "SUCCESS");
      rows.push({ name, ledger: env.latest().sequence, hash: pending.hash });
      return result;
    };
    await stage("upload");
    const uploaded = await send(
      world,
      Operation.uploadContractWasm({ wasm }),
      "upload",
    );
    assert(uploaded.status === "SUCCESS");
    const wasmHash = scValToNative(uploaded.returnValue!);
    const deployment = Operation.createCustomContract({
      address: new Address(alice.publicKey()),
      wasmHash,
      salt: new Uint8Array(32).fill(212),
    });
    await stage("deploy");
    const deployed = await send(world, deployment, "deploy");
    assert(deployed.status === "SUCCESS");
    const contract = scValToNative(deployed.returnValue!);
    await stage("initialize");
    await send(
      world,
      Operation.invokeContractFunction({
        contract,
        function: "put",
        args: [xdr.ScVal.scvU32(42), xdr.ScVal.scvBool(false)],
      }),
      "put",
    );
    const getOp = Operation.invokeContractFunction({
      contract,
      function: "get",
      args: [xdr.ScVal.scvBool(false)],
    });
    await stage("get");
    const got = await send(world, getOp, "get");
    assert(got.status === "SUCCESS");
    assertEquals(scValToNative(got.returnValue!), 42);
    await stage("deploy-sac");
    await send(
      world,
      Operation.createStellarAssetContract({ asset: Asset.native() }),
      "deploy-sac",
    );
    const sac = Asset.native().contractId(world.networkPassphrase);
    await stage("sac-transfer");
    await send(
      world,
      Operation.invokeContractFunction({
        contract: sac,
        function: "transfer",
        args: [
          new Address(alice.publicKey()).toScVal(),
          new Address(world.root.publicKey()).toScVal(),
          nativeToScVal(1000000n, { type: "i128" }),
        ],
      }),
      "sac-transfer",
    );
    const eventParams = {
      startLedger: world.latest().sequence,
      filters: [{ type: "contract", contractIds: [sac] }],
    };
    const events = await world.request("getEvents", eventParams);
    const transferEvents = (events as {
      events: { topic: string[]; value: string; txHash: string }[];
    }).events.filter((event) =>
      event.topic[0] ===
        nativeToScVal("transfer", { type: "symbol" }).toXDR("base64")
    );
    assertEquals(transferEvents.length, 1);
    assertEquals(
      transferEvents[0].value,
      nativeToScVal(1000000n, { type: "i128" }).toXDR("base64"),
    );
    assertEquals(
      transferEvents[0].txHash,
      (rows.at(-1) as { hash: string }).hash,
    );

    const head = world.latest();
    const history = await world.request("getTransaction", {
      hash: (rows.at(-1) as { hash: string }).hash,
    });
    await stage("capture");
    const snapshot = await world.captureState();
    const frozen = JSON.stringify(snapshot);
    assertEquals(world.latest(), head);
    assertEquals(
      await world.request("getTransaction", {
        hash: (rows.at(-1) as { hash: string }).hash,
      }),
      history,
    );
    await stage("restore");
    child = await CoreEnv.fromState(snapshot, options);
    assertEquals(child.latest(), head);
    assertEquals(
      await child.request("getTransaction", {
        hash: (rows.at(-1) as { hash: string }).hash,
      }),
      history,
    );
    assertEquals(await child.request("getEvents", eventParams), events);
    await stage("continue");
    const restored = await send(child, getOp, "restored-get");
    assert(restored.status === "SUCCESS");
    assertEquals(scValToNative(restored.returnValue!), 42);
    await stage("continued-failure");
    const instance = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(contract).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent,
      }),
    );
    const code = xdr.LedgerKey.contractCode(
      new xdr.LedgerKeyContractCode({ hash: wasmHash }),
    );
    const stored = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(contract).toScAddress(),
        key: nativeToScVal("value", { type: "symbol" }),
        durability: xdr.ContractDataDurability.persistent,
      }),
    );
    const data = new SorobanDataBuilder().setReadOnly([code, instance])
      .setReadWrite([stored]).setResources(10000000, 262144, 262144)
      .setResourceFee(10000000n).build();
    const footprint = [
      ...data.resources.footprint.readOnly,
      ...data.resources.footprint.readWrite,
    ];
    const keys = [
      ...footprint,
      ...footprint.map((key) =>
        xdr.LedgerKey.ttl(new xdr.LedgerKeyTtl({ keyHash: hash(key.toXDR()) }))
      ),
    ];
    const beforeEntries = await child.readLedgerEntries(keys);
    const sourceBefore = child.account(alice.publicKey());
    const bad = new TransactionBuilder(
      await child.server.getAccount(alice.publicKey()),
      { networkPassphrase: child.networkPassphrase, fee: "10000100" },
    ).addOperation(
      Operation.invokeContractFunction({
        contract,
        function: "extend_fail",
        args: [
          xdr.ScVal.scvBool(false),
          xdr.ScVal.scvU32(5000),
          xdr.ScVal.scvU32(10000),
        ],
      }),
    ).setSorobanData(data).setTimeout(0).build();
    bad.sign(alice);
    const submitted = await child.server.sendTransaction(bad);
    assertEquals(submitted.status, "PENDING");
    await assertRejects(() => child!.captureState());
    await child.close(BigInt(child.latest().closeTime) + 3600n);
    const failed = await child.server.getTransaction(submitted.hash);
    assertEquals(failed.status, "FAILED");
    assert(failed.status === "FAILED");
    assert(failed.resultXdr.feeCharged > 0n);
    assertEquals(failed.resultXdr.result.type, "txFailed");
    const afterEntries = await child.readLedgerEntries(keys);
    assertEquals(
      afterEntries.entries.map((e) => e?.toXDR("base64")),
      beforeEntries.entries.map((e) => e?.toXDR("base64")),
    );
    assertEquals(
      child.account(alice.publicKey()).balance,
      sourceBefore.balance - failed.resultXdr.feeCharged,
    );
    rows.push({
      name: "restored-trap",
      ledger: child.latest().sequence,
      feeCharged: String(failed.resultXdr.feeCharged),
      storageUnchanged: true,
    });
    assertEquals(world.latest(), head);
    assertEquals(JSON.stringify(snapshot), frozen);
    await assertRejects(() =>
      CoreEnv.fromState(snapshot, { ...options, rpc: undefined })
    );
    await stage("done");
    return {
      status: "PASS_COREENV_OWNED_RPC",
      rows,
      firstLedger: 65,
      snapshotLedger: head.sequence,
      restoredLedger: child.latest().sequence,
      exactHistory: true,
      exactEvents: true,
      restoredTrapChargesFeesAndRollsBack: true,
      pendingCaptureRejected: true,
      noWarmup: true,
      parentIsolated: true,
      snapshotImmutable: true,
    };
  } finally {
    await child?.dispose();
    await world?.dispose();
  }
}
