import { NativeAccount } from "@colibri/core/accounts";
import { LocalSigner } from "@colibri/core/signers";
import type { Accounts, FixtureAccounts } from "@/env/accounts/types.ts";

/** Adapt already validated fixture material to normal Colibri account helpers. @internal */
export function adaptAccounts(
  fixtures: FixtureAccounts,
  assertAccess: () => void,
): Accounts {
  return {
    configureSigning: async (address, state) => {
      assertAccess();
      await fixtures.configureSigning(address, state);
    },
    import: async (entry, options) => {
      assertAccess();
      const fixture = await fixtures.import(entry, options);
      return {
        ...fixture,
        account: NativeAccount.fromPublicKey(fixture.address),
      };
    },
    create: async (options) => {
      assertAccess();
      const fixture = await fixtures.create(options);
      const signer = LocalSigner.fromKeypair(fixture.keypair);
      return {
        ...fixture,
        signer,
        account: NativeAccount.fromMasterSigner(signer),
      };
    },
    register: async (options) => {
      assertAccess();
      const fixture = await fixtures.register(options);
      return {
        ...fixture,
        account: NativeAccount.fromPublicKey(fixture.address),
      };
    },
    get: async (address) => {
      assertAccess();
      return await fixtures.get(address);
    },
  };
}
