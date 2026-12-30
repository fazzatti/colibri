/**
 * Portable in-memory Stellar ledger. The bundled `stellar-test-ledger.wasm` is
 * built from [Colibri Rust](https://github.com/fazzatti/colibri-rust/tree/v1.1.0/stellar-colibri-testkit)
 * using [stellar-colibri-testkit 1.1.0](https://crates.io/crates/stellar-colibri-testkit/1.1.0)
 * with the `env` feature. You can also pass a compatible `wasm` to create or restore.
 * Import the server subpath to bind a loopback port.
 * @module
 */
export { StellarTestLedger } from "@/env/ledger.ts";
export type * from "@/env/types.ts";
/** Local error constructors and their stable codes. */
export * as ERROR_TTO_ENV from "@/env/error.ts";
export { Code as EnvironmentErrorCode, EnvironmentError } from "@/env/error.ts";
