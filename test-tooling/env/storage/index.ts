import type { Storage } from "@/env/storage/types.ts";
import type { OperationWorld } from "@/env/world/request.ts";
import { integer } from "@/env/engine/codec.ts";
import {
  decodeStorageApply,
  decodeStorageInspection,
  decodeStorageSimulation,
  storageDigest,
} from "@/env/storage/receipt.ts";

/** Native storage/lifecycle adaptation over one guarded world. @internal */
export function createStorage(world: OperationWorld): Storage {
  return {
    entries: async (keys) =>
      await world.atomic(() =>
        world.request({ op: "entries" }, keys.map((k) => k.toXDR()))
      ),
    inspect: async (keys) =>
      await world.atomic(() =>
        decodeStorageInspection(
          world.request({ op: "inspect" }, world.keyBlobs(keys)),
        )
      ),
    simulateRestore: async (options) =>
      await world.atomic(() => {
        const context = world.context();
        return decodeStorageSimulation(
          world.request(
            { op: "simulate_restore" },
            world.keyBlobs(options.keys),
          ),
          context,
        );
      }),
    restore: async (options) =>
      await world.committed(() => {
        const context = world.context();
        return decodeStorageApply(
          world.request({ op: "restore" }, world.keyBlobs(options.keys)),
          context,
        );
      }),
    simulateExtendTtl: async (options) =>
      await world.atomic(() => {
        const context = world.context();
        return decodeStorageSimulation(
          world.request({
            op: "simulate_extend_ttl",
            extendTo: integer(options.extendTo, "extendTo", 0xffffffff),
          }, world.keyBlobs(options.keys)),
          context,
        );
      }),
    extendTtl: async (options) =>
      await world.committed(() => {
        const context = world.context();
        return decodeStorageApply(
          world.request({
            op: "extend_ttl",
            extendTo: integer(options.extendTo, "extendTo", 0xffffffff),
          }, world.keyBlobs(options.keys)),
          context,
        );
      }),
    digest: () => world.atomic(() => storageDigest(world.state())),
  };
}
