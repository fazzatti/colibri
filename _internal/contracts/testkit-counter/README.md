# Testkit counter fixture

The
[Testkit 1.1.0 counter](https://github.com/fazzatti/colibri-rust/tree/v1.1.0/examples/contract/contract)
runs in the
[Rust host tests](https://github.com/fazzatti/colibri-rust/blob/v1.1.0/stellar-colibri-testkit/tests/unit/enforcing.rs)
and the
[TypeScript environment tests](../../../test-tooling/env/ledger.unit.test.ts).
Use the exact compiled guest for metering comparisons. Its SHA-256 is
`d968511e368613355c0e8aea2ad419c6bea98b35b03dd89955190a134d8b900a`. The
reference compiler, locked dependencies and build instructions live with the
tagged Rust sources. Check the digest against the tagged binary before updating
any resource expectation. The test loads the ABI from the Wasm. Keep the Rust
source byte-for-byte identical to the tagged source, including its original
formatting. The [asset test](../../../_tools/testkit/asset.unit.test.ts) checks
both files.
