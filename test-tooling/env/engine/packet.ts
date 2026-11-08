/** JSON control metadata followed by typed XDR or explicitly tagged UTF-8 blobs. */
export interface Packet<
  M extends Record<string, unknown> = Record<string, unknown>,
> {
  /** Operation-specific metadata. Ledger and contract values stay in blobs. */
  meta: M;
  /** Detached binary payloads in metadata-index order. */
  blobs: Uint8Array[];
}
