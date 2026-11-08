# Pinned Soroban host adaptations

These private engine dependencies originate from the unmodified crates.io
`soroban-env-host` archives pinned in the original protocol lockfiles:

| Profile | Archive SHA-256 | Upstream revision |
| --- | --- | --- |
| 28.0.2 | `36d7e5920c200939164cc58038224e2d90d7e2fabbfa505d6e2129d648dce7e2` | `5061e9c40ce6fc74ade9b9b3b49465b0cf7fdccb` |
| 29.0.1 | `e545c3ba835e63894f23dae1e5f1e0221b0b15ae2f119ddeb88c5eb2b4ae9751` | `ff6ae01b3465ac44185d2824876491e62c9a4cc4` |

The archives declare Apache-2.0. `LICENSE-APACHE` contains that license, and
`UPSTREAM.json` preserves the original archive-member hashes. The local
adaptation is confined to `src/auth.rs`, `src/host.rs`, and `src/e2e_invoke.rs`:
it adds an explicit mock-authorization mode intended to record requirements
without proof authentication or nonce mutation, while using the existing
enforcing-footprint invocation path. Ordinary enforcing and simulation modes
remain separate. This mode is a test policy, not a claim of signature
verification or Core network behavior.
