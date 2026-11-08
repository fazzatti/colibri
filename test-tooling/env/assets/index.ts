import { Address, Operation, type xdr } from "stellar-sdk";
import type { Assets } from "@/env/assets/types.ts";
import type { ContractWorld } from "@/env/contracts/index.ts";
import { asPromise } from "@/env/world/arguments.ts";

/** Execute native SDK SAC preimages in the actual host; no asset rules are emulated here. @internal */
export function createAssets(
  world: Pick<ContractWorld, "assertAvailable" | "execute">,
): Assets {
  return {
    deploySAC: (asset) =>
      asPromise(() => {
        world.assertAvailable();
        const operation = Operation.createStellarAssetContract({ asset }).body;
        // The SDK's create-SAC factory always constructs this native operation arm.
        const invocation = operation.value as xdr.InvokeHostFunctionOp;
        const receipt = world.execute(
          invocation.hostFunction,
        );
        return {
          address: Address.fromScAddress(
            receipt.valueXdr.value as xdr.ScAddress,
          ).toString(),
        };
      }),
  };
}
