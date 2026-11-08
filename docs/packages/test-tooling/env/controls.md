# Control time and budgets explicitly

[Env overview](../env.md) ·
[Env API](https://jsr.io/@colibri/test-tooling/doc/env).

`testing.ledger.set` changes the host's ledger information. The timestamp is
Unix seconds, not milliseconds. This changes what a contract reads; it does not
perform transaction-set application, consensus or a canonical ledger close. The
active protocol belongs to the [engine profile](../../test-ledger-engines.md)
and cannot be changed by relabeling the clock.

Transaction time bounds follow a separate
[timeout policy](transactions.md#transaction-timeout-policy): bypassed by
default, or checked against the local wall clock with `enforceTimeout: true`.
Changing the host ledger timestamp does not change that local clock.

Set the host clock before binding RPC. Once `env.networkConfig`, `env.rpc` or a
separate `RpcModel` binds the world, public `testing.ledger.set` rejects. Use
`env.rpc.close({ timestamp })` for explicit model time progression, or reset and
restore snapshots for a previous world state. The setter never silently clears
or rebases query history.

The complete helper below invokes an application-supplied call under a temporary
budget. A host budget failure is a testable execution failure. The prior budget
is restored even when the callback throws. Successful writes are still writes;
use a [snapshot](snapshots.md#reset-and-fork-a-world) when the entire case needs
rollback.

Budget scopes do not change creation-time envelope or contract authorization.
Expired scope handles reject. Exact authorization mocks have a separate rollback
boundary: a failed callback rolls back that mock's writes and history, while a
budget callback failure preserves already completed writes as described above.
RPC fault counters are explicit, finite test controls and are retained by RPC
snapshots. Consuming or restoring a fault cannot alter authorization or timeout
policy; client RPC parameters cannot override those creation-time options.

<!-- deno-check -->

```ts
import { type Call, Env } from "@colibri/test-tooling/env";

export async function runWithBudget(env: Env, call: Call): Promise<unknown> {
  await env.testing.ledger.set({ sequence: 100, timestamp: 1_800_000_000n });
  return await env.testing.budget.withLimits(
    { cpuInstructions: 100_000, memoryBytes: 2_000_000 },
    async (scope) => (await scope.contracts.invoke(call)).value,
  );
}
```

Use the [storage lifecycle guide](storage.md) to inspect expiry, run a bounded
sweep, restore entries and extend TTL. `testing.network.configure` exposes
synthetic prices and TTL/rent controls; the
[configuration loader](storage.md#configure-ttl-rent-and-resource-inputs)
accepts exact captured native settings. These controls do not upgrade the
compiled protocol.

A clock rewind must leave every archived entry expired: its new sequence must
remain greater than each retained archived TTL. This prevents bypassing host
restoration and rent. Other supported fixture rewinds remain available. Use a
[snapshot](snapshots.md#reset-and-fork-a-world) to recover discarded temporary
data.
