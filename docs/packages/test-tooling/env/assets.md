# Test native and issued assets

`env.assets.deploySAC(asset)` accepts a native Stellar SDK `Asset` and deploys
its built-in
[Stellar Asset Contract](../../../core/asset/stellar-asset-contract.md) through
the selected Soroban host. Use `Asset.native()` for XLM or
`new Asset(code, issuer)` for an issued asset. The result is `{ address }`; the
address is derived from the asset and the world's network passphrase.

This is explicit, payerless direct-host setup. It does not create account
fixtures, create trustlines, mint balances or submit a Classic transaction.
Repeated deployment retains the upstream host's error; it is not an idempotent
ensure helper. A failed deployment leaves the world unchanged.

Read the [runtime prerequisites](../env.md#install-and-choose-a-runtime) first.
The SAC is built into the host, so this example needs no guest Wasm file.

## Deploy, authorize and read actual asset state

The complete helper below creates funded test accounts, deploys native and
issued SACs, transfers XLM, establishes issued-asset trustlines, mints and
transfers issued units. Its `trust`, `mint` and `transfer` calls run real
upstream SAC code with signed address authorization. It then reads the results
through ordinary Colibri asset clients using only `env.networkConfig` and checks
a snapshot fork.

Amounts passed to these direct SAC calls are raw seven-decimal base units, not
decimal asset strings. For example, `2_000_000n` is 0.2 XLM. The issued
example's `500n` is 0.0000500 asset units.

<!-- deno-check -->

```ts
import { StellarAsset, StellarAssetContract } from "@colibri/core/assets";
import { type Call, type EngineProfile, Env } from "@colibri/test-tooling/env";
import { Address, Asset, type Keypair, nativeToScVal } from "stellar-sdk";

export async function checkAssetWorld(profile?: EngineProfile): Promise<void> {
  const env = await Env.create({ seed: "asset-case", profile });
  try {
    const issuer = await env.accounts.create({
      name: "issuer",
      balanceStroops: 1_000_000_000n,
    });
    const alice = await env.accounts.create({
      name: "alice",
      balanceStroops: 1_000_000_000n,
    });
    const bob = await env.accounts.create({
      name: "bob",
      balanceStroops: 1_000_000_000n,
    });
    const native = await env.assets.deploySAC(Asset.native());
    const issuedAsset = new Asset("USD", issuer.address);
    const issued = await env.assets.deploySAC(issuedAsset);
    const address = (value: string) => Address.fromString(value).toScVal();
    const amount = (value: bigint) => nativeToScVal(value, { type: "i128" });

    // Each selected call below requires only the supplied account's authority.
    const signed = async (call: Call, signer: Keypair) => {
      const simulation = await env.contracts.simulate(call);
      const auth = await Promise.all(
        simulation.auth.map((entry) =>
          env.testing.auth.sign(entry, signer, env.ledger.info().sequence + 50)
        ),
      );
      return await env.contracts.invoke({ ...call, auth });
    };

    await signed({
      contract: native.address,
      method: "transfer",
      args: [address(alice.address), address(bob.address), amount(2_000_000n)],
    }, alice.keypair);
    for (const holder of [alice, bob]) {
      await signed({
        contract: issued.address,
        method: "trust",
        args: [address(holder.address)],
      }, holder.keypair);
    }
    await signed({
      contract: issued.address,
      method: "mint",
      args: [address(alice.address), amount(500n)],
    }, issuer.keypair);
    await signed({
      contract: issued.address,
      method: "transfer",
      args: [address(alice.address), address(bob.address), amount(123n)],
    }, alice.keypair);

    const xlm = StellarAsset.NativeXLM({ networkConfig: env.networkConfig });
    const asset = new StellarAsset({
      asset: issuedAsset,
      networkConfig: env.networkConfig,
    });
    const sac = new StellarAssetContract({
      asset: issuedAsset,
      networkConfig: env.networkConfig,
    });
    if (await xlm.balance({ id: alice.account.address() }) !== 998_000_000n) {
      throw new Error("Unexpected native account balance");
    }
    if (
      await asset.balance({ id: alice.account.address() }) !== 377n ||
      await sac.balance({ id: bob.account.address() }) !== 123n
    ) throw new Error("Unexpected issued-asset balances");

    const child = await env.snapshots.fork(await env.snapshots.capture());
    try {
      const childAsset = new StellarAsset({
        asset: issuedAsset,
        networkConfig: child.networkConfig,
      });
      if (await childAsset.balance({ id: bob.account.address() }) !== 123n) {
        throw new Error("Asset state did not survive the fork");
      }
    } finally {
      await child.dispose();
    }
  } finally {
    await env.dispose();
  }
}
```

Call `await checkAssetWorld()` for the default pinned engine. To run the same
fixture on an explicitly supported historical host, pass
[`host28Engine`](../../test-ledger-engines.md#choose-a-profile). Each invocation
creates and disposes an independent world.

For contracts requiring several authorities, resolve each simulated
authorization entry to the corresponding signer instead of signing every entry
with one key. Keep
[real authorization and explicit impersonation](authorization.md#verify-or-narrowly-mock-authorization)
as distinct test cases.

## Know which layer applies each change

| Action                          | Behavior                                                                                                        |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `accounts.create` or `register` | Direct account fixtures. Initial funding has no debit from another account.                                     |
| `assets.deploySAC`              | Actual host SAC deployment, with no transaction payer or fee settlement.                                        |
| Direct SAC `trust`              | Actual host trustline creation and account subentry changes, with holder authorization and host reserve checks. |
| Direct SAC `mint` or `transfer` | Actual host authorization and asset-state changes; direct receipts have `settlement: { kind: "none" }`.         |
| `StellarAsset.balance`          | Normal Colibri account/trustline ledger read through the bound connection.                                      |
| `StellarAssetContract.balance`  | Normal Colibri SAC simulation through that connection.                                                          |
| Snapshot/fork                   | Preserves actual account, trustline and contract state; signing scopes and live connections are not serialized. |

The host's ledger information uses a base reserve of 5,000,000 stroops. Direct
SAC calls can enforce reserve and subentry rules using that value. The signed
transaction model's separate zero-reserve admission policy does not turn off
those host checks.

Signed native and issued SAC deployment is supported through the
[Colibri deployment flow](#deploy-through-a-signed-colibri-client). The portable
[envelope model](transactions.md#supported-envelope-subset) also admits signed
SAC trust, mint and transfer with valid trustline footprints. A holder may
pay for its own trustline and later transactions; native SAC transfers may
change their own payer’s balance. The
[transaction model](transactions.md#read-the-fee-basis) refunds unused allowance
onto the account left by the host. Direct
host success alone does not establish that an arbitrary asset write fits that
transaction subset. `StellarAsset` methods that submit Classic operations,
including `changeTrust` and payments, also need a backend supporting those
operations. Use [native Core](native-core.md) or [Quickstart](../quick-start.md)
when canonical Classic application, complete reserves/sponsorship or end-to-end
Classic-to-SAC transaction behavior is the assertion. See the
[fidelity matrix](fidelity.md#classic-assets-and-sac) and
[transaction subset](transactions.md#supported-envelope-subset).

## Deploy through a signed Colibri client

[`StellarAssetContract.deploy`](../../../core/asset/stellar-asset-contract.md)
uses normal simulation, explicit signing and submission through
[`env.networkConfig`](colibri-clients.md). Native assets and valid issued asset
codes are supported. The upstream host creates the SAC instance, metadata and
issued asset administrator; deploying an issued asset does not require its
issuer account to exist or create any trustlines. The transaction payer must be
a funded [account fixture](accounts.md) supported by the
[transaction model](transactions.md#supported-envelope-subset).

<!-- deno-check -->

```ts
import { StellarAssetContract } from "@colibri/core/assets";
import { Env } from "@colibri/test-tooling/env";
import { Asset } from "stellar-sdk";

export async function deployNativeAsset(): Promise<string> {
  return await Env.use({ seed: "signed-sac-example" }, async (env) => {
    const payer = await env.accounts.create({
      name: "payer",
      balanceStroops: 100_000_000n,
    });
    const sac = await StellarAssetContract.deploy({
      asset: Asset.native(),
      networkConfig: env.networkConfig,
      config: {
        source: payer.account.address(),
        signers: [payer.account.signer()],
        fee: "100",
        timeout: 0,
      },
    });
    return sac.contractId;
  });
}
```

The first deployment consumes the payer's sequence and charges settled fees. The
Colibri client's existing-contract recovery returns a client without another
submission. Explicit
[`env.assets.deploySAC`](#deploy-authorize-and-read-actual-asset-state) remains
available as a direct host fixture without transaction settlement. Malformed raw
asset XDR follows the pinned
[admission behavior](transactions.md#supported-envelope-subset); the SDK's
ordinary `Asset` constructor rejects invalid asset codes before submission.

## Trust, mint and transfer through ordinary clients

The [SAC client](../../../core/asset/stellar-asset-contract.md) supplies holder
[authorization](authorization.md) and the transaction-source signature. This
complete example uses [funded fixtures](accounts.md), with each holder paying
for its own trustline and Alice paying for her transfer. Its `trust` calls
execute the real host's SAC operation; they do not submit a Classic
`ChangeTrust` operation.

<!-- deno-check -->

```ts
import { StellarAssetContract } from "@colibri/core/assets";
import { Env } from "@colibri/test-tooling/env";
import { Asset } from "stellar-sdk";

export async function issuedAssetTransfer(): Promise<bigint> {
  return await Env.use({ seed: "signed-issued-sac" }, async (env) => {
    const issuer = await env.accounts.create({
      name: "issuer",
      balanceStroops: 1_000_000_000n,
    });
    const alice = await env.accounts.create({
      name: "alice",
      balanceStroops: 100_000_000n,
    });
    const bob = await env.accounts.create({
      name: "bob",
      balanceStroops: 100_000_000n,
    });
    const config = {
      source: issuer.account.address(),
      signers: [issuer.account.signer()],
      fee: "100" as const,
      timeout: 0,
    };
    const sac = await StellarAssetContract.deploy({
      asset: new Asset("USD", issuer.account.address()),
      networkConfig: env.networkConfig,
      config,
    });
    for (const holder of [alice, bob]) {
      await sac.trust({
        address: holder.account.address(),
        config: {
          ...config,
          source: holder.address,
          signers: [holder.signer],
        },
      });
    }
    await sac.mint({ to: alice.account.address(), amount: 500n, config });
    await sac.transfer({
      from: alice.account.address(),
      to: bob.account.address(),
      amount: 123n,
      config: {
        ...config,
        source: alice.address,
        signers: [alice.signer],
      },
    });
    return await sac.balance({ id: bob.account.address() }); // 123n
  });
}
```

Each submission consumes its configured source’s sequence and charges that
account settled [fees](transactions.md#read-the-fee-basis). General Classic
application, sponsorship and unsupported signer/liability configurations require
[native Core](native-core.md) or [Quickstart](../quick-start.md).
