import { Address, xdr } from "stellar-sdk";
import type { HostFunction } from "@/env/native-types.ts";
import type { Call, ExpectedAuth } from "@/env/contracts/types.ts";
import { argument } from "@/env/world/arguments.ts";

/** Convert a typed direct invocation to its canonical host-function XDR. */
export function hostFunction(call: Call): HostFunction {
  return argument(() =>
    xdr.HostFunction.hostFunctionTypeInvokeContract(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(call.contract).toScAddress(),
        functionName: call.method,
        args: call.args ?? [],
      }),
    )
  );
}
/** Build an exact native authorization invocation tree. @internal */
export function authInvocation(
  call: Call,
  children: ExpectedAuth[] = [],
): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction
      .sorobanAuthorizedFunctionTypeContractFn(
        hostFunction(call).value as xdr.InvokeContractArgs,
      ),
    subInvocations: children.map((c) =>
      authInvocation(c.invocation, c.children)
    ),
  });
}
