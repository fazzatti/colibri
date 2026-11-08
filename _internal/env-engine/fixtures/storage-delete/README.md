# Storage deletion and event fixture

This separate SDK 28 guest exercises ledger-key deletion, deletion rollback,
snapshot replay, fork isolation and variable-size event payloads on both pinned
host profiles. It preserves the original `../contract.wasm` fixture unchanged.
The checked-in `provenance.json` records source/lock hashes, tools, upstream
versions and the exact output hash.

Methods are `put(u32)`, `get() -> Option<u32>`, `remove() -> bool`,
`write_remove_fail(u32)`, and `emit(Bytes)`. The failure method writes, deletes
and then returns a contract error, allowing tests to assert that storage and
events roll back together. `emit` adds one event without storing its payload.
The host bridge's synthetic resource/response limits apply; successful large
events do not establish a network's canonical event-size limit.

Use an already-installed Stellar CLI 25.2 or newer, Rust, the `wasm32v1-none`
target and cached dependencies:

```sh
COLIBRI_FIXTURE_TARGET_DIR=/tmp/colibri-storage-delete-build \
  sh _internal/env-engine/scripts/build-storage-delete.sh
```

This performs an offline, locked build with CLI spec shaking and no additional
optimizer. Modern SDK guest compilation requires `wasm32v1-none`; the host
engine uses `wasm32-unknown-unknown`. A direct Cargo build omits the SDK's
required spec-shaking step and is not the supported fixture build route.

The engine Rust test suite covers deletion and failed-deletion rollback with
this actual WASM, including a logical snapshot replay and isolated cloned world.
The retained external public Env corpus additionally checks current/historical
JS snapshot and fork APIs and byte-identical native/WASM packet execution.
