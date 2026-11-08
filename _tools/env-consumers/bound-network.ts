/** Normal Colibri clients using only the Env-owned network connection. */
import { Contract } from "@colibri/core";
import { type EngineProfile, Env } from "@colibri/test-tooling/env";
import { scValToNative } from "stellar-sdk";

export interface EnvConsumerOptions {
  seed?: string;
  engineWasm?: Uint8Array;
  profile?: EngineProfile;
}

export interface BoundNetworkResult {
  protocol: number;
  engine: { id: string; host: string; sha256: string };
  contractId: string;
  checks: string[];
  snapshotBytes: number;
}

function equal(actual: unknown, expected: unknown, context: string): void {
  if (actual !== expected) {
    throw new Error(
      `${context}: expected ${String(expected)}, got ${String(actual)}`,
    );
  }
}

/** Exercise the automatic client binding separately from the explicit RPC flow. */
export async function runBoundNetworkConsumer(
  guestWasm: Uint8Array,
  options: EnvConsumerOptions = {},
): Promise<BoundNetworkResult> {
  const env = await Env.create({
    backend: "wasm",
    seed: `${options.seed ?? "installed-env-consumer"}-bound-network`,
    ...(options.engineWasm ? { wasm: options.engineWasm } : {}),
    ...(options.profile ? { profile: options.profile } : {}),
  });
  const checks: string[] = [];
  try {
    const fixture = await env.accounts.create({
      name: "source",
      balanceStroops: 100_0000000n,
    });
    const signer = fixture.account.signer();
    equal(signer.publicKey(), fixture.address, "Colibri fixture signer");
    const config = {
      source: fixture.account.address(),
      fee: "100" as const,
      timeout: 0,
      signers: [signer],
    };
    const networkConfig = env.networkConfig;
    const connection = networkConfig.rpcConnection;
    if (!connection) throw new Error("Env must supply an RPC connection");
    equal(env.networkConfig, networkConfig, "stable network configuration");
    const client = new Contract({
      networkConfig,
      contractConfig: { wasm: guestWasm },
    });
    await client.loadSpecFromWasm();
    await client.uploadWasm(config);
    await client.deploy({ config, salt: new Uint8Array(32).fill(19) });
    equal(await client.read({ method: "get" }), 0, "fresh bound contract");
    const put = await client.invoke({
      method: "put",
      methodArgs: { value: 17 },
      config,
    });
    equal(scValToNative(put.returnValue!), 17, "bound invocation result");
    equal(await client.read({ method: "get" }), 17, "bound committed state");
    checks.push(
      "Normal Contract uploads, deploys, invokes and reads using only Env.networkConfig",
      "The generated Colibri account signer signs actual model transactions",
    );

    const snapshot = await env.snapshots.capture();
    const exported = await env.snapshots.export(snapshot);
    const imported = await env.snapshots.import(exported);
    await client.invoke({ method: "put", methodArgs: { value: 23 }, config });
    equal(await client.read({ method: "get" }), 23, "state before restore");
    await env.snapshots.restore(imported);
    equal(
      await client.read({ method: "get" }),
      17,
      "existing client after restore",
    );
    equal(env.networkConfig, networkConfig, "restore retains network object");
    equal(
      env.networkConfig.rpcConnection,
      connection,
      "restore retains connection",
    );
    checks.push(
      "A complete snapshot export/import/restore preserves the existing client connection and state",
    );

    const fork = await env.snapshots.fork(imported);
    try {
      const forkNetwork = fork.networkConfig;
      const forkConnection = forkNetwork.rpcConnection;
      if (!forkConnection) {
        throw new Error("Fork must supply an RPC connection");
      }
      equal(
        forkNetwork.networkPassphrase,
        networkConfig.networkPassphrase,
        "fork signature domain",
      );
      if (
        forkNetwork === networkConfig ||
        forkConnection.identity === connection.identity ||
        forkConnection.server === connection.server
      ) {
        throw new Error(
          "Fork must have a separate network and client identity",
        );
      }
      const forkClient = new Contract({
        networkConfig: forkNetwork,
        contractConfig: { contractId: client.getContractId() },
      });
      await forkClient.loadSpecFromNetwork();
      equal(
        await forkClient.read({ method: "get" }),
        17,
        "fork restored state",
      );
      await forkClient.invoke({
        method: "put",
        methodArgs: { value: 31 },
        config,
      });
      equal(
        await forkClient.read({ method: "get" }),
        31,
        "fork independent write",
      );
      equal(
        await client.read({ method: "get" }),
        17,
        "parent remains isolated",
      );
      equal(fork.networkConfig, forkNetwork, "stable fork connection");
    } finally {
      await fork.dispose();
    }
    equal(
      await client.read({ method: "get" }),
      17,
      "parent survives fork disposal",
    );
    checks.push(
      "Fork clients retain the signature domain but isolate connection identity, writes and disposal",
    );
    return {
      protocol: env.ledger.info().protocol,
      engine: {
        id: env.profile.id,
        host: env.profile.host,
        sha256: env.profile.sha256,
      },
      contractId: client.getContractId(),
      checks,
      snapshotBytes: exported.byteLength,
    };
  } finally {
    await env.dispose();
  }
}
