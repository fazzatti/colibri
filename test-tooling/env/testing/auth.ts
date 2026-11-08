import { Address, authorizeEntry, StrKey, xdr } from "stellar-sdk";
import { integer, textOption } from "@/env/engine/codec.ts";
import * as ERROR from "@/env/error.ts";
import type { ExpectedAuth } from "@/env/contracts/types.ts";
import type {
  ImpersonateAccountOptions,
  ImpersonatedInvocation,
  Testing,
} from "@/env/testing/types.ts";
import type { TestingWorld } from "@/env/testing/world.ts";
import { argument } from "@/env/world/arguments.ts";

/** Detach native arguments before an awaited mock callback can observe them. */
function exactAuth(value: unknown): ExpectedAuth[] {
  if (!Array.isArray(value)) {
    throw new ERROR.InvalidArgument(
      "Exact authorization expectations must be an explicit array",
    );
  }
  return value.map((item: ExpectedAuth) => ({
    address: Address.fromString(item.address).toString(),
    invocation: {
      contract: Address.fromString(item.invocation.contract).toString(),
      method: textOption(item.invocation.method, "expected invocation method"),
      args: (item.invocation.args ?? []).map((arg) =>
        xdr.ScVal.fromXDR(arg.toXDR())
      ),
    },
    children: exactAuth(item.children ?? []),
  }));
}

/** Assign exactly one public account to every explicitly selected tree node. */
function accountExpectations(
  options: ImpersonateAccountOptions,
): ExpectedAuth[] {
  if (
    typeof options.address !== "string" ||
    !StrKey.isValidEd25519PublicKey(options.address)
  ) {
    throw new ERROR.InvalidArgument(
      "Account impersonation requires a canonical G-address",
    );
  }
  const address = options.address;
  const tree = (items: readonly ImpersonatedInvocation[]): ExpectedAuth[] => {
    if (!Array.isArray(items)) {
      throw new ERROR.InvalidArgument(
        "Impersonation expectations must be an explicit array",
      );
    }
    return items.map((item) => ({
      address,
      invocation: item.invocation,
      children: tree(item.children ?? []),
    }));
  };
  return tree(options.expected);
}

/** Real signing and one-use recorded authorization mocks, with no envelope bypass. @internal */
export function createAuthControls(world: TestingWorld): Testing["auth"] {
  const withRecordedMock: Testing["auth"]["withRecordedMock"] = async (
    options,
    callback,
  ) => {
    world.check();
    if (options.match !== "exact") {
      throw new ERROR.Unsupported(
        "Only exact recorded authorization mocks are supported",
      );
    }
    const expected = argument(() => exactAuth(options.expected));
    return await world.withScope(async (invoke) => {
      let invoked = false;
      const result = await callback({
        contracts: {
          invoke: async (call) => {
            if (invoked) {
              throw new ERROR.AuthMockError(
                "One invocation per exact authorization scope",
              );
            }
            invoked = true;
            return await invoke(call, { authMode: "record", expected });
          },
        },
      });
      if (!invoked) {
        throw new ERROR.AuthMockError(
          "The exact authorization mock was not used",
        );
      }
      return result;
    }, true);
  };
  return {
    sign: async (entry, signer, validUntil) => {
      world.check();
      integer(validUntil, "validUntil", 0xffffffff);
      return await authorizeEntry(
        entry,
        signer,
        validUntil,
        world.networkPassphrase(),
      );
    },
    withRecordedMock,
    withImpersonatedAccount: async (options, callback) => {
      world.check();
      const expected = argument(() => accountExpectations(options));
      return await withRecordedMock({ expected, match: "exact" }, callback);
    },
  };
}
