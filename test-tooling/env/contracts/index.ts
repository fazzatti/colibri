import { Address, xdr } from "stellar-sdk";
import { integer, sha } from "@/env/engine/codec.ts";
import type { HostFunction } from "@/env/native-types.ts";
import type {
  Call,
  Contracts,
  ExecuteOptions,
  Receipt,
} from "@/env/contracts/types.ts";
import { hostFunction } from "@/env/contracts/invocation.ts";
import { argument, asPromise } from "@/env/world/arguments.ts";

/** Guarded world services for direct contract adapters. @internal */
export interface ContractWorld {
  execute(fn: HostFunction, options?: ExecuteOptions): Receipt;
  invoke(call: Call): Receipt;
  assertAvailable(): void;
  deployCounter(): number;
  setDeployCounter(value: number): void;
  source(): string;
  seed(): string;
}
const encoder = new TextEncoder();

/** Install/deploy/invoke actual WASM through the raw host. @internal */
export function createContracts(world: ContractWorld): Contracts {
  return {
    install: async (wasm) => {
      const result = await world.execute(
        argument(() =>
          xdr.HostFunction.hostFunctionTypeUploadContractWasm(wasm)
        ),
      );
      return new Uint8Array(result.value as Uint8Array);
    },
    deploy: (options) =>
      asPromise(() => {
        world.assertAvailable();
        const nextCounter = integer(world.deployCounter() + 1, "deployCounter");
        const source = options.source ?? world.source();
        const salt = options.salt ??
          sha(
            encoder.encode(`${world.seed()}:deploy:${world.deployCounter()}`),
          );
        const create = new xdr.CreateContractArgsV2({
          contractIdPreimage: xdr.ContractIdPreimage
            .contractIdPreimageFromAddress(
              new xdr.ContractIdPreimageFromAddress({
                address: Address.fromString(source).toScAddress(),
                salt,
              }),
            ),
          executable: xdr.ContractExecutable.contractExecutableWasm(
            options.code,
          ),
          constructorArgs: options.constructorArgs ?? [],
        });
        const auth = new xdr.SorobanAuthorizationEntry({
          credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
          rootInvocation: new xdr.SorobanAuthorizedInvocation({
            function: xdr.SorobanAuthorizedFunction
              .sorobanAuthorizedFunctionTypeCreateContractV2HostFn(create),
            subInvocations: [],
          }),
        });
        const result = world.execute(
          xdr.HostFunction.hostFunctionTypeCreateContractV2(create),
          { source, auth: [auth] },
        );
        if (options.salt === undefined) world.setDeployCounter(nextCounter);
        return {
          address: Address.fromScAddress(
            result.valueXdr!.value as xdr.ScAddress,
          ).toString(),
        };
      }),
    invoke: async (call) => await world.invoke(call),
    simulate: async (call) =>
      await world.execute(hostFunction(call), {
        source: call.source,
        auth: call.auth,
        simulate: true,
        controls: { authMode: call.auth ? "enforce" : "record" },
      }),
  };
}
