import { assert } from "@std/assert";
import type { Env } from "@colibri/test-tooling/env";
import type {
  FixtureControls,
  FixtureWorld,
} from "colibri-internal/tests/env-scenarios/types.ts";

function worldControls(env: Env): FixtureWorld {
  return {
    snapshotSemantics: "deterministic-logical",
    networkConfig: env.networkConfig,
    async capture() {
      return (await env.snapshots.capture()).bytes;
    },
    restore: (bytes) => env.snapshots.restore({ bytes }),
    async fork(bytes) {
      return worldControls(await env.snapshots.fork({ bytes }));
    },
    dispose: () => env.dispose(),
  };
}

/** Explicit capabilities over existing APIs; clients still use ordinary NetworkConfig. */
export function createFixtureControls(env: Env): FixtureControls {
  const world = worldControls(env);
  return {
    world,
    storage: {
      maximumEntryTtl: async () =>
        (await env.testing.network.getConfiguration()).parameters.maxEntryTtl,
      storage: env.storage,
      capture: world.capture,
      async advanceTo(sequence) {
        const current = (await env.rpc.server.getLatestLedger()).sequence;
        assert(
          Number.isSafeInteger(sequence) && sequence >= current &&
            sequence - current <= 512,
          "Fixture advancement must be forward and at most512 ordinary model closes",
        );
        for (let i = current; i < sequence; i++) await env.rpc.close();
        assert((await env.rpc.server.getLatestLedger()).sequence === sequence);
      },
      sweep: (keys) =>
        env.testing.storage.sweepExpired({ keys: [...keys], maxEntries: 100 }),
    },
    assets: {
      contracts: env.contracts,
      assets: env.assets,
      capture: world.capture,
    },
  };
}
