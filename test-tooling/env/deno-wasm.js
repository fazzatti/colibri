// Deno resolves this source-phase import through the registry module cache.
// Keep it separate so other JS engines never need to parse this syntax.
import source wasm from "@/env/generated/stellar-test-ledger.wasm";
export default wasm;
