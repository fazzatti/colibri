import * as ERROR from "@/env/error.ts";
import {
  configurationProvenance,
  decodeNetworkConfiguration,
  networkPatch,
} from "@/env/network/configuration.ts";
import type { Testing } from "@/env/testing/types.ts";
import type { OperationWorld } from "@/env/world/request.ts";

/** Explicit synthetic/captured inputs; Rust normalizes all actual cost and fee values. @internal */
export function createNetworkControls(
  world: OperationWorld,
): Testing["network"] {
  return {
    configure: async (patch) =>
      await world.committed(() => {
        const normalized = networkPatch(patch);
        if (
          Object.hasOwn(normalized, "classic_planning_context") &&
          world.request({ op: "metadata" }).meta.classicPlanning !==
            "native-creation-batch-v1"
        ) {
          throw new ERROR.Unsupported(
            "Selected engine lacks native creation batch context",
          );
        }
        if (
          Object.hasOwn(normalized, "parallel_planning_context") &&
          world.request({ op: "metadata" }).meta.ledgerPlanning !==
            "native-ledger-batch-v1"
        ) {
          throw new ERROR.Unsupported(
            "Selected engine lacks native mixed-ledger context",
          );
        }
        world.request({ op: "configure", patch: normalized });
      }),
    getConfiguration: async () =>
      await world.atomic(() =>
        decodeNetworkConfiguration(world.request({ op: "network_config_get" }))
      ),
    loadConfiguration: async (options) =>
      await world.committed(() => {
        const provenance = configurationProvenance(options.provenance);
        if (!Array.isArray(options.configSettingEntries)) {
          throw new ERROR.InvalidArgument(
            "Configuration settings must be an array",
          );
        }
        const blobs = options.configSettingEntries.map((entry) =>
          new Uint8Array(entry.toXDR())
        );
        const settings = blobs.map((_, index) => index);
        if (
          options.ledgerEntries !== undefined &&
          !Array.isArray(options.ledgerEntries)
        ) {
          throw new ERROR.InvalidArgument(
            "Configuration ledger entries must be an array",
          );
        }
        const ledgerEntries = options.ledgerEntries?.map((entry) =>
          blobs.push(new Uint8Array(entry.toXDR())) - 1
        );
        return decodeNetworkConfiguration(
          world.request({
            op: "network_config_load",
            provenance,
            settings,
            ...(ledgerEntries === undefined ? {} : { ledgerEntries }),
          }, blobs),
        );
      }),
  };
}
