# Reset and fork a world

[Env overview](../env.md) ·
[Env API](https://jsr.io/@colibri/test-tooling/doc/env).

Capture a baseline after fixture setup, restore it between cases, and fork it
when tests need independent state. Snapshot compatibility includes the exact
engine profile and network identity; it is not a migration format between
protocols. Portable host worlds use snapshot schema 4, including
resident/archive state, exact TTL and configuration ledger records, metadata
provenance and payer balances and the versioned account-transition suffix when
RPC recording is active. The suffix records exact account bytes across direct
fixtures, host calls and transaction commits. Its consistency is checked against
the final native world; it is not an independently signed ledger history. New
ordinary RPC-owned commits also retain a SHA-256 digest of the exact applied
envelope bytes, including signatures. Restoration checks that identity as well
as account, fee and sequence continuity: a correctly signed replacement is still
a different historical envelope and is rejected. Legacy non-V2 suffixes without
this optional identity keep their previous compatibility; V2 retained history
requires it. The digest detects inconsistent receipt edits against the owning
snapshot journal. It does not turn an editable logical snapshot into an
independently authenticated ledger certificate. See the
[RPC snapshot boundary](rpc.md#snapshots-and-lifecycle). All previous
unpublished host snapshot schemas are rejected without implicit migration;
recreate fixtures through the selected profile rather than editing their fields.
Before RPC binding, capture returns host state. After binding, the same
`env.snapshots.capture()` includes the complete model: pending transactions,
query history, faults, options and ingestion state as well as the host world.
The live server, connection identity and signer objects are not serialized.

<!-- deno-check -->

```ts
import { Env } from "@colibri/test-tooling/env";

const env = await Env.create({ seed: "snapshot-case" });
try {
  await env.accounts.create({ name: "alice", balanceStroops: 100_000_000n });
  const baseline = await env.snapshots.capture();
  const child = await env.snapshots.fork(baseline);
  try {
    await child.testing.ledger.set({
      sequence: 500,
      timestamp: 1_800_000_000n,
    });
    console.log(child.ledger.info(), env.ledger.info());
  } finally {
    await child.dispose();
  }

  await env.snapshots.restore(baseline);
  const bytes = await env.snapshots.export(baseline);
  const imported = await env.snapshots.import(bytes);
  await env.snapshots.restore(imported);
} finally {
  await env.dispose();
}
```

Persist exported bytes with your runner's file APIs if needed. Snapshots contain
test account data, contract state and deterministic world state; treat them as
test fixtures. The checksum detects corruption, not a trusted signature.
Malformed or incompatible snapshots are rejected without replacing the live
world. Do not edit snapshot fields to cross a profile or network boundary.

Give each parallel test its own environment or fork. A single world is mutable:
interleaved calls can make test order significant. Scoped authorization and
budget overrides reject unrelated concurrent use of that world. Dispose every
fork and every owning environment, including after an assertion fails.

`await env.reset()` returns the world to its initial empty state, including the
starting configuration, archive, payer state and deterministic counters. It does
not rerun your fixture setup. Restore a baseline snapshot when you want to keep
installed contracts and accounts between cases.

Reset preserves an already bound server and `networkConfig` object so existing
clients can use newly recreated fixtures. Restoring a snapshot captured before
binding also clears pending transactions, query history, faults and paused
ingestion, then reanchors the model at the restored host ledger. Restoring a
full bound snapshot restores those model fields instead. A fork receives its own
connection identity and independent state.

For a single callback, `Env.use(options, callback)` creates a world and disposes
it after the callback succeeds or throws. This complete example needs no
contract bytes or external services:

<!-- deno-check -->

```ts
import { Env } from "@colibri/test-tooling/env";

await Env.use({ seed: "short-case" }, async (env) => {
  const alice = await env.accounts.create({ balanceStroops: 100_000_000n });
  console.log(await env.accounts.get(alice.address));
});
```

The lower-level [model snapshot API](rpc.md#snapshots-and-lifecycle) remains
available when a test works directly with `RpcModel`.
