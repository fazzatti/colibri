# Lifecycle fixture

Last updated: 2026-10-13

SDK 28 guest shared by both pinned host profiles. It stores the symbol `value`
in persistent or temporary storage selected by the `temporary` boolean.

- `put(value:u32, temporary:bool)`, `get(temporary:bool)->u32`, `remove(temporary:bool)`.
- `extend(temporary:bool, threshold:u32, extend_to:u32)` uses the SDK storage TTL API.
- `instance_ttl(threshold:u32, extend_to:u32)` extends instance and code lifetimes.
- `extend_fail(temporary:bool, threshold:u32, extend_to:u32)` extends then traps.
- `auth_put(owner:Address,value:u32)` requires owner authorization before persistent write.

Build with `sh _internal/env-engine/scripts/build-lifecycle.sh` using the installed
Stellar CLI and locked cached dependencies. The adjacent provenance records exact
source, toolchain and guest hashes; this does not replace earlier fixtures.
