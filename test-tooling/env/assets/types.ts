import type { Asset } from "stellar-sdk";

/** @internal Exact native Stellar SDK Asset identity, without a Colibri asset wrapper. */
export type NativeAsset = Asset;

/** Direct real-host Stellar Asset Contract setup, separate from Classic transaction application. */
export interface Assets {
  /**
   * Deploy the native or issued asset's SAC through the pinned host with no implicit payer.
   * Does not create trustlines, mint balances or override upstream repeated-deployment errors.
   */
  deploySAC(asset: NativeAsset): Promise<{ address: string }>;
}
