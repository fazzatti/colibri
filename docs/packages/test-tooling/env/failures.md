# Failures and next steps

[Env overview](../env.md) ·
[Env API](https://jsr.io/@colibri/test-tooling/doc/env).

The environment exposes typed errors through its
[API reference](https://jsr.io/@colibri/test-tooling/doc/env). A contract/host
failure, unsupported capability, incompatible snapshot and disposed world are
different test outcomes. Inspect the structured host receipt for execution
diagnostics; do not parse human-readable error messages to classify failures.

Use `env.capabilities.has(name)` or `require(names)` when a shared fixture needs
an explicit provider capability. For example, `"host-auth"` and
`"logical-snapshot"` describe the portable host's support; they do not imply
canonical transaction application. `env.inspect()` returns detached engine,
configuration, startup timing, memory and invocation-history information.
`maxHistoryEntries` defaults to 1,000; set it to zero to disable that retained
invocation history. The newest retained suffix also has a fixed 2 MiB serialized
JSON limit, keeping it within the 24 MiB snapshot envelope alongside the bounded
host state. These byte bounds apply to the host snapshot; a bound model's outer
snapshot has [separate retention limits](rpc.md#snapshots-and-lifecycle) and no
aggregate byte cap. If one invocation exceeds the host history limit, its result
and events are still returned, but it clears retained history; subsequent
smaller records can be retained. These bounds are separate from the
[RPC model's ledger retention](rpc.md#script-failure-and-ingestion-cases).

The binary host bridge permits at most 16 MiB per frame, 2 MiB of metadata and
65,536 blobs. Each committed world must remain exportable within those bounds. A
change that exceeds them rejects before committing, preserving the previous
world. These are test-harness capacities, separate from
[protocol resource limits](fidelity.md#resources-and-fees); inspect the
[typed bridge error](../../../reference/errors/test-tooling-env.md) when a
fixture outgrows them.

Bridge revision 6 carries a large outer diagnostic in an explicitly tagged UTF-8
binary payload while keeping metadata bounded. The
[typed bridge error](../../../reference/errors/test-tooling-env.md) retains the
complete original message; it is never truncated or decoded with replacement
characters. Small errors retain their existing representation. Malformed
diagnostic descriptors, byte references or UTF-8 produce a bridge failure.
Contract execution continues to return its structured diagnostic XDR.
Revision 5 engines remain supported, while older clients reject revision 6
profiles. [Snapshots](snapshots.md) still require their original exact engine
profile; this transport revision introduces no snapshot migration.

`env.storage.entries(keys)` reads exact ledger entries by native SDK XDR key. It
hides expired entries, including persistent entries that a later successful
contract invocation can automatically restore. The
[RPC entry projection](rpc.md#supported-surface-and-failure-handling) has a
different query contract: expired persistent entries retain their bytes with TTL
zero, while expired temporary entries are omitted. See
[TTL and restoration](fidelity.md#ttl-and-restoration) before comparing a direct
entry query with a contract read. `env.storage.digest()` hashes logical resident
and archived entries, excluding clocks, configuration and other world state.
Compare [full snapshots](snapshots.md#reset-and-fork-a-world) when an assertion
concerns those additional fields. For adapters, the public `hostFunction(call)`
helper and `env.execute(...)` accept typed host-function XDR. They retain the
direct-host boundary; they do not apply a transaction envelope or charge its
fee.

From a Colibri checkout, run `deno task test:env` for the focused
bundled-engine, historical-catalog and local RPC regressions. This suite also
uses controlled native-process fixtures; it requires local loopback sockets, but
no Docker or native Core executable. Actual Core qualification uses the
[separate native suite](native-core.md#supply-a-qualified-executable).

- [Test expiry, archival and rent](storage.md) with exact storage inspection and
  direct restore/extension operations.
- [Test native and issued assets](assets.md) with built-in SAC deployment,
  actual signed host calls and ordinary Colibri asset reads.
- [Apply signed transactions](transactions.md) to assert modeled fee and
  sequence effects.
- [Exercise clients through RPC](rpc.md) for normal simulation, submission and
  status flows.
- [Choose a fidelity boundary](fidelity.md) before asserting fees, Classic
  behavior, archive restoration or congestion.
- [Run native Core](native-core.md) for canonical transaction application.
- [Choose an older pinned engine](../../test-ledger-engines.md) for explicit
  compatibility coverage.
- [Record test evidence](../recorder.md) for observed Colibri client and
  pipeline results alongside runner outcomes.
