import { integer, unsigned } from "@/env/engine/codec.ts";
import { createNetworkControls } from "@/env/network/controls.ts";
import { decodeMaintenance } from "@/env/storage/receipt.ts";
import { createAuthControls } from "@/env/testing/auth.ts";
import { createBudgetControls } from "@/env/testing/budget.ts";
import type { Testing } from "@/env/testing/types.ts";
import type { TestingWorld } from "@/env/testing/world.ts";

/** Named fixture controls using the world's existing scope and commit guards. @internal */
export function createTesting(world: TestingWorld): Testing {
  return {
    ledger: {
      set: async (value) =>
        await world.atomic(() => {
          const patch: Record<string, unknown> = {};
          if (value.sequence !== undefined) {
            patch.sequence = integer(value.sequence, "sequence", 0xffffffff);
          }
          if (value.timestamp !== undefined) {
            patch.timestamp = String(
              unsigned(value.timestamp, "timestamp", 0xffffffffffffffffn),
            );
          }
          world.request({ op: "configure", patch });
        }),
    },
    network: createNetworkControls(world),
    storage: {
      sweepExpired: async (options = {}) =>
        await world.committed(() => {
          const context = world.context();
          const packet = world.request({
            op: "sweep",
            maxEntries: integer(
              options.maxEntries ?? 100,
              "maxEntries",
              0xffffffff,
            ),
            ...(options.keys === undefined ? {} : { keysOnly: true }),
          }, options.keys === undefined ? [] : world.keyBlobs(options.keys));
          return decodeMaintenance(packet, context);
        }),
    },
    budget: createBudgetControls(world),
    auth: createAuthControls(world),
  };
}
