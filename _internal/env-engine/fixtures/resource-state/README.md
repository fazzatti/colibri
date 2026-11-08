# Resource state fixture

Last updated: 2026-11-02

Internal locked SDK28 guest for transaction resource tests. `write`, `write_many`,
`read_many` and `erase` operate on actual persistent, temporary or instance
storage. A separate persistent marker makes partial state commits observable.
The fixture contains no authentication mock or implicit policy change.

The optimized build is1,936bytes, SHA256
`2693ff8dd5551dc29b0c86725bc336876dd0495d4e0f9d4476f75e63b557b9db`.
It was built with `stellar contract build --locked --optimize` using the retained
offline cache. Execution and Core comparisons are pending; a successful build
alone does not qualify the fixture or any library engine.

`frames` currently attempts a self-call. Pinned host reentry rules must be
reconciled before using it for a host-frame boundary; a reentry rejection is not
proof of frame-depth exhaustion. No runtime guard is relaxed by this fixture.
