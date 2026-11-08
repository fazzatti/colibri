# Verify or narrowly mock authorization

[Env overview](../env.md) ·
[Env API](https://jsr.io/@colibri/test-tooling/doc/env).

Real authorization uses the host's verification path. For an invocation needing
address authorization, simulate it, explicitly sign the returned entries with
the required test signers, and invoke with those entries. The signature is bound
to the environment's network and expiry ledger. Source-account authorization and
address authorization are different; simulation may return no separate address
entries for a source-authorized invocation.

This complete helper assumes **every returned address entry belongs to the
provided signer**. Applications with multiple authorities must resolve each
entry to its own signer. It does not sign arbitrary requirements automatically.

<!-- deno-check -->

```ts
import { type Call, Env } from "@colibri/test-tooling/env";
import type { Keypair } from "stellar-sdk";

export async function invokeWithSigner(env: Env, call: Call, signer: Keypair) {
  const simulation = await env.contracts.simulate(call);
  const validUntil = env.ledger.info().sequence + 20;
  const auth = await Promise.all(
    simulation.auth.map((entry) =>
      env.testing.auth.sign(entry, signer, validUntil)
    ),
  );
  return await env.contracts.invoke({ ...call, auth });
}
```

Use `testing.auth.withRecordedMock({ expected, match: "exact" }, callback)` when
the test intentionally replaces signature verification. It compares the recorded
address and invocation tree against the exact expected tree for one scoped
invocation. It does not bypass business rules inside the contract, such as
checking that the authorized address is the stored administrator. A thrown
callback or mismatched expectation rolls back the scope's changes. Use
[real authorization](../../../core/authorization.md) tests as well as mocked
cases when signatures, replay, expiry or custom account contracts matter.

The creation-time contract policy is independent of scoped mocks and envelope
authorization. Bundled Protocol 28/29 profiles advertise both policies, but
contract authorization remains enforced unless `auth.contract: "bypass"` is
explicitly selected at creation. Older engines without the capability reject
that request before creating a world. See the
[transaction authorization policies](transactions.md#apply-signed-soroban-transactions-in-process).

Bundled Protocol 28/29 profiles support both creation-time policies
independently. Strict G-address contract proofs use the native account's current
weighted signing state; custom accounts execute their real `__check_auth`.
Envelope bypass leaves contract proof, nonce and expiry checks enforced.
Contract bypass leaves ordinary, operation-source, V2 extra-signer and both
fee-bump envelope domains enforced. Bypassed contract proofs remain observable
as unverified and do not consume authorization nonces; guest business rules,
declared resources, fees and rollback still apply. These are explicit test
policies, not canonical Core authorization results. Both authentication policies
default to `"enforce"`; no RPC input can enable bypass.

### Impersonate one fixture account

`testing.auth.withImpersonatedAccount` names one public G-address and the exact
invocation trees expected from it. It is an explicit direct-host authorization
mock. Registration is optional, and no private key, source-account override or
ordinary transaction signer is created.

This complete helper assumes the call requires exactly one root authorization
from that account, with no authorized child calls. Specify the complete
`children` tree when the contract authorizes sub-invocations:

<!-- deno-check -->

```ts
import type { Call, Env } from "@colibri/test-tooling/env";

export async function invokeAsFixtureAccount(
  env: Env,
  address: string,
  call: Call,
) {
  return await env.testing.auth.withImpersonatedAccount({
    address,
    expected: [{
      invocation: {
        contract: call.contract,
        method: call.method,
        args: call.args,
      },
    }],
  }, async (scope) => await scope.contracts.invoke(call));
}
```

The scoped handle permits one invocation. An unused scope, mismatched
authorization or thrown callback rolls its changes back; the handle is invalid
after the callback. Expectations are copied before the callback can await or
mutate them. Contract business rules still run. Other authorities, ordinary RPC
submissions and source-envelope signatures gain no bypass, and snapshots do not
carry impersonation authority. Use real signatures to test nonce replay, expiry
and cryptographic verification.
