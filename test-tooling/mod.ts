/**
 * @module @colibri/test-tooling
 *
 * Test infrastructure helpers for Colibri packages.
 *
 * The standalone ledger Wasm is generated from the Colibri Rust crate
 * [stellar-colibri-testkit 1.1.0](https://crates.io/crates/stellar-colibri-testkit/1.1.0)
 * with the `env` feature. Pass `wasm` to use a compatible build of your own.
 * For a portable in-memory ledger, import `StellarTestLedger` from
 * `@colibri/test-tooling/env`. For a local Colibri network configuration,
 * import `startStellarTestLedger` from `@colibri/test-tooling/env/server`.
 * The Wasm is compiled on first use. Use disposable test keys.
 *
 * Use `Quickstart` to control Docker. The harness
 * starts, reuses, and destroys a Stellar Quickstart container for integration
 * tests across local, testnet, and futurenet variants.
 *
 * @example Check the health of an isolated loopback ledger
 * ```ts
 * import { startStellarTestLedger } from "jsr:@colibri/test-tooling";
 * await using test = await startStellarTestLedger({ preset: "testnet" });
 * console.log(test.networkConfig.rpcUrl, test.ledger.rpc("getHealth"));
 * ```
 *
 * @example Start Stellar Quickstart in Docker
 * ```ts
 * import {
 *   QuickstartImageTags,
 *   QuickstartServices,
 *   Quickstart,
 * } from "jsr:@colibri/test-tooling";
 *
 * const ledger = new Quickstart({
 *   containerImageVersion: QuickstartImageTags.TESTING,
 *   enabledServices: [
 *     QuickstartServices.CORE,
 *     QuickstartServices.HORIZON,
 *     QuickstartServices.RPC,
 *     QuickstartServices.LAB,
 *   ] as const,
 * });
 * await ledger.start();
 *
 * const details = await ledger.getNetworkDetails();
 * console.log(details.rpcUrl);
 * console.log(details.labUrl);
 *
 * await ledger.stop();
 * await ledger.destroy();
 * ```
 */

export * from "@/quickstart/exports.ts";
export * from "@/env/index.ts";
export { startStellarTestLedger } from "@/env/server/index.ts";
export type * from "@/env/server/index.ts";
