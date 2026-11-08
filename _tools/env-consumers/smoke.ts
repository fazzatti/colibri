/** Real portable package consumer; the caller supplies only fixture bytes. */
import {
  Contract,
  createInvokeContractPipeline,
  createReadFromContractPipeline,
  NetworkConfig,
} from "@colibri/core";
import { Env } from "@colibri/test-tooling/env";
import { RpcModel } from "@colibri/test-tooling/env/rpc";
import { nativeToScVal, Operation, scValToNative, xdr } from "stellar-sdk";
import { runAccountCreationConsumer } from "./account-creation.ts";
import {
  type BoundNetworkResult,
  type EnvConsumerOptions,
  runBoundNetworkConsumer,
} from "./bound-network.ts";

interface ExplicitRpcConsumerResult {
  protocol: number;
  engine: { id: string; host: string; sha256: string };
  contractId: string;
  wasmHash: string;
  checks: string[];
  eventIds: string[];
  snapshotBytes: number;
}

export interface ConsumerResult extends ExplicitRpcConsumerResult {
  boundNetwork: BoundNetworkResult;
  accountCreation: Awaited<ReturnType<typeof runAccountCreationConsumer>>;
}

function equal(actual: unknown, expected: unknown, context: string): void {
  if (actual !== expected) {
    throw new Error(
      `${context}: expected ${String(expected)}, got ${String(actual)}`,
    );
  }
}

async function rejects(
  action: () => unknown,
  context: string,
  expectedCode?: string,
): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (expectedCode) {
      equal(
        (error as { code?: string }).code,
        expectedCode,
        `${context} error code`,
      );
    }
    return;
  }
  throw new Error(`${context}: expected rejection`);
}

/**
 * Exercise actual Colibri clients and callable pipelines over the SDK adapter.
 * This is a bounded RPC model consumer, not canonical Core transaction proof.
 */
export async function runEnvConsumer(
  guestWasm: Uint8Array,
  options: EnvConsumerOptions = {},
): Promise<ConsumerResult> {
  const explicit = await runExplicitRpcConsumer(guestWasm, options);
  const boundNetwork = await runBoundNetworkConsumer(guestWasm, options);
  const accountCreation = await runAccountCreationConsumer(options);
  return { ...explicit, boundNetwork, accountCreation };
}

async function runExplicitRpcConsumer(
  guestWasm: Uint8Array,
  options: EnvConsumerOptions,
): Promise<ExplicitRpcConsumerResult> {
  const env = await Env.create({
    backend: "wasm",
    seed: options.seed ?? "installed-env-consumer",
    ...(options.engineWasm ? { wasm: options.engineWasm } : {}),
    ...(options.profile ? { profile: options.profile } : {}),
  });
  const model = new RpcModel(env, { autoClose: true, retentionLedgers: 64 });
  const checks: string[] = [];
  try {
    const account = await env.accounts.create({
      name: "source",
      balanceStroops: 100_0000000n,
    });
    const owner = await env.accounts.create({
      name: "owner",
      balanceStroops: 100_0000000n,
    });
    const signer = account.signer;
    const ownerSigner = owner.signer;
    const networkConfig = NetworkConfig.CustomNet(
      model.getNetworkConfiguration(),
    );
    const config = {
      source: signer.publicKey(),
      fee: "100" as const,
      timeout: 0,
      signers: [signer],
    };
    const client = new Contract({
      networkConfig,
      rpc: model.server,
      contractConfig: { wasm: guestWasm },
    });
    await client.loadSpecFromWasm();
    await client.uploadWasm(config);
    await client.deploy({ config, salt: new Uint8Array(32).fill(7) });
    equal(await client.read({ method: "get" }), 0, "fresh contract");
    checks.push("Colibri Contract uploads and deploys actual guest WASM");

    const put = await client.invoke({
      method: "put",
      methodArgs: { value: 7 },
      config,
    });
    equal(scValToNative(put.returnValue!), 7, "Contract invocation result");
    equal(await client.read({ method: "get" }), 7, "committed state");
    checks.push("Colibri Contract invokes and reads real state");

    const invoke = createInvokeContractPipeline({
      networkConfig,
      rpc: model.server,
    });
    const read = createReadFromContractPipeline({
      networkConfig,
      rpc: model.server,
    });
    const callable = await invoke({
      operations: [
        Operation.invokeContractFunction({
          contract: client.getContractId(),
          function: "put",
          args: [nativeToScVal(8, { type: "u32" })],
        }),
      ],
      config,
    });
    equal(scValToNative(callable.returnValue!), 8, "callable invoke pipeline");
    const readValue = await read({
      operations: [
        Operation.invokeContractFunction({
          contract: client.getContractId(),
          function: "get",
          args: [],
        }),
      ],
    });
    equal(scValToNative(readValue!), 8, "callable read pipeline");
    checks.push("Original callable invoke and read pipeline bindings execute");

    const discovered = new Contract({
      networkConfig,
      rpc: model.server,
      contractConfig: { contractId: client.getContractId() },
    });
    await discovered.loadSpecFromNetwork();
    equal(
      await discovered.read({ method: "get" }),
      8,
      "RPC code/spec discovery",
    );
    const entry = await discovered.getLedgerEntry({
      key: xdr.ScVal.scvSymbol("n"),
      durability: "persistent",
    });
    equal(entry.value, 8, "RPC contract data");
    checks.push(
      "Colibri loads spec, instance, code and persistent data through RPC",
    );

    const authorized = await client.invoke({
      method: "auth_put",
      methodArgs: { owner: owner.address, value: 9 },
      config: { ...config, signers: [signer, ownerSigner] },
    });
    equal(
      scValToNative(authorized.returnValue!),
      9,
      "real distinct-owner auth",
    );
    await rejects(
      () =>
        client.invoke({
          method: "auth_put",
          methodArgs: { owner: owner.address, value: 10 },
          config,
        }),
      "missing owner signer",
      "SAE_006",
    );
    equal(await client.read({ method: "get" }), 9, "failed auth state");
    checks.push(
      "Distinct account authorization is signed; missing signer is rejected",
    );

    await client.invoke({
      method: "init_admin",
      methodArgs: { owner: owner.address },
      config,
    });
    await rejects(
      () =>
        client.invoke({
          method: "admin_put",
          methodArgs: { owner: account.address, value: 11 },
          config,
        }),
      "wrong business-role owner",
      "SIM_004",
    );
    equal(
      await client.read({ method: "get" }),
      9,
      "business-rule failure state",
    );
    const beforeFailed = env.storage.digest();
    await rejects(
      () =>
        client.invoke({
          method: "write_fail",
          methodArgs: { value: 99 },
          config,
        }),
      "contract failure",
      "SIM_004",
    );
    equal(
      env.storage.digest(),
      beforeFailed,
      "failed client simulation rollback",
    );
    checks.push("Contract failures and business-role checks preserve state");

    const baseline = await model.snapshots.capture();
    const exported = await model.snapshots.export(baseline);
    await client.invoke({ method: "put", methodArgs: { value: 42 }, config });
    const first = await model.server.getEvents({
      startLedger: env.ledger.info().sequence,
      filters: [{ type: "contract", contractIds: [client.getContractId()] }],
    });
    const imported = await model.snapshots.import(exported);
    await model.snapshots.restore(imported);
    equal(
      await client.read({ method: "get" }),
      9,
      "snapshot restored client state",
    );
    const replay = await client.invoke({
      method: "put",
      methodArgs: { value: 42 },
      config,
    });
    const second = await model.server.getEvents({
      startLedger: replay.ledger,
      filters: [{ type: "contract", contractIds: [client.getContractId()] }],
    });
    equal(second.events[0]?.id, first.events[0]?.id, "event identity replay");
    equal(second.events.length, 1, "replayed event count");
    checks.push(
      "Export/import/restore replays contract state and event identities",
    );

    const fork = await model.fork();
    try {
      const forkClient = new Contract({
        networkConfig,
        rpc: fork.server,
        contractConfig: {
          contractId: client.getContractId(),
          spec: client.getSpec(),
        },
      });
      await forkClient.invoke({
        method: "put",
        methodArgs: { value: 84 },
        config,
      });
      equal(await forkClient.read({ method: "get" }), 84, "fork state");
      equal(
        await client.read({ method: "get" }),
        42,
        "parent state after fork write",
      );
    } finally {
      await fork.dispose();
    }
    checks.push("Independent full RPC fork mutates without changing parent");
    const preciseTime = 9_007_199_254_740_993n;
    const precisionEnv = await Env.create({
      seed: "precision-consumer",
      ...(options.profile ? { profile: options.profile } : {}),
    });
    const initialPrecisionDigest = precisionEnv.storage.digest();
    const initialPrecisionLedger = precisionEnv.ledger.info();
    await precisionEnv.testing.ledger.set({ timestamp: preciseTime });
    const precisionContract = await precisionEnv.contracts.deploy({
      code: await precisionEnv.contracts.install(guestWasm),
    });
    equal(
      (await precisionEnv.contracts.invoke({
        contract: precisionContract.address,
        method: "time",
      })).value,
      preciseTime,
      "exact uint64 host timestamp",
    );
    await rejects(
      () => new RpcModel(precisionEnv),
      "RPC timestamp Date-range guard",
      "TTO_RPC_007",
    );
    await precisionEnv.testing.ledger.set({ timestamp: 1_700_000_000n });
    const expectedRandom = await precisionEnv.contracts.simulate({
      contract: precisionContract.address,
      method: "random",
    });
    const precisionModel = new RpcModel(precisionEnv);
    try {
      const precisionClient = new Contract({
        networkConfig: NetworkConfig.CustomNet(
          precisionModel.getNetworkConfiguration(),
        ),
        rpc: precisionModel.server,
        contractConfig: { contractId: precisionContract.address },
      });
      const actualRandom = scValToNative(
        (await precisionClient.readRaw({ method: "random" }))!,
      );
      equal(
        actualRandom,
        expectedRandom.value,
        "u64 precision through client and SDK",
      );
      if (
        typeof actualRandom !== "bigint" ||
        actualRandom <= BigInt(Number.MAX_SAFE_INTEGER)
      ) throw new Error("Precision fixture must exercise a large uint64");
      await precisionEnv.contracts.invoke({
        contract: precisionContract.address,
        method: "put",
        args: [nativeToScVal(123, { type: "u32" })],
      });
      equal(
        scValToNative((await precisionClient.readRaw({ method: "get" }))!),
        123,
        "state before reset",
      );
      await precisionEnv.reset();
      equal(
        precisionEnv.storage.digest(),
        initialPrecisionDigest,
        "reset restores initial storage",
      );
      equal(
        precisionEnv.ledger.info().timestamp,
        initialPrecisionLedger.timestamp,
        "reset restores initial context",
      );
      await rejects(
        () => precisionClient.readRaw({ method: "get" }),
        "reset removes deployed contract",
      );
      const recreated = await precisionEnv.contracts.deploy({
        code: await precisionEnv.contracts.install(guestWasm),
      });
      equal(
        recreated.address,
        precisionContract.address,
        "reset replays deterministic deployment",
      );
      equal(
        scValToNative((await precisionClient.readRaw({ method: "get" }))!),
        0,
        "reset contract has fresh state",
      );
    } finally {
      await precisionModel.dispose();
    }
    checks.push(
      "Exact uint64 host values and RPC timestamp guards; large results survive the client",
      "Env reset removes prior state and replays deterministic deployment",
    );
    signer.destroy();
    ownerSigner.destroy();
    return {
      protocol: env.ledger.info().protocol,
      engine: {
        id: env.profile.id,
        host: env.profile.host,
        sha256: env.profile.sha256,
      },
      contractId: client.getContractId(),
      wasmHash: client.getWasmHash(),
      checks,
      eventIds: second.events.map((event) => event.id),
      snapshotBytes: exported.byteLength,
    };
  } finally {
    await model.dispose();
  }
}
