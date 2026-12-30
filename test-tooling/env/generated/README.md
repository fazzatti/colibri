# Stellar Test Ledger Wasm

Colibri generates [stellar-test-ledger.wasm](stellar-test-ledger.wasm) from
[Colibri Rust](https://github.com/fazzatti/colibri-rust/tree/v1.1.0/stellar-colibri-testkit),
using
[stellar-colibri-testkit 1.1.0](https://crates.io/crates/stellar-colibri-testkit/1.1.0)
with the `env` feature. The [TypeScript bindings](abi.ts) describe the
interface.

Run `deno task build:env --check` from the TypeScript repository to verify the
[build](https://github.com/fazzatti/colibri/tree/main/_tools/testkit#verify-the-wasm).
Use
[a custom build](https://fifo-docs.gitbook.io/colibri/packages/test-tooling/ledger-wasm)
through the `wasm` option. Keep the bundled file and its pins unchanged.

- Rust 1.96.0 for `wasm32-unknown-unknown` and wasm-bindgen 0.2.131
- Rust revision (SHA-256)
  `d1f1fc00d000c7aab41121a3cec391800bd8edf8231b9dbc3801ddb98182f10b`
- Crate SHA-256
  `1b552170ca42439550deb2ac57fd1eae11cc0296c95f11d4297621bb8322e7b0`
- Wasm SHA-256
  `9e080bf9b6cb52f9ef125a63f1851ce94a2dd460028c313d184988634cea77c9`

See the [license](LICENSE) and [third-party notices](THIRD_PARTY.txt).
