/**
 * Focused signers APIs.
 * @module
 */
export type * from "@/signer/types.ts";
export { LocalSigner } from "@/signer/local/index.ts";

// Shared public types are erased from JavaScript consumer bundles.
export type {
  BinaryData,
  ContractId,
  Ed25519PublicKey,
  Ed25519SecretKey,
  ExtraSignerKey,
  PreAuthTx,
  Sha256Hash,
  SignedPayload,
  SignerKey,
  TransactionXDRBase64,
} from "@/types.ts";
