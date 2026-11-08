/**
 * React webauth integration.
 * @module
 */
export * from "@/webauth/hooks.ts";

// Shared type exports are erased from the runtime bundle.
export type {
  ColibriConfig,
  WalletConnection,
  WalletConnector,
} from "@/context/config.ts";
export type { MutationControls, QueryControls } from "@/query/options.ts";
export type {
  AuthEntrySigner,
  ContractId,
  CustomNetworkConfig,
  Ed25519PublicKey,
  EnvelopeSigner,
  ExtraSignerKey,
  FutureNetConfig,
  HorizonConfig,
  INetworkConfig,
  MainNetConfig,
  MessageSigner,
  NativeRpcServer,
  NetworkConfig,
  NetworkPassphrase,
  NetworkType,
  PreAuthTransactionSigner,
  PreAuthTx,
  RPCConfig,
  RpcConnection,
  Sha256Hash,
  SignedPayload,
  Signer,
  SignerKey,
  TestNetConfig,
  TransactionXDRBase64,
} from "@colibri/core";
export type {
  ContractAuthContext,
  ContractAuthHandler,
  Sep10AuthenticateOptions,
  Sep10AuthenticationOptions,
  Sep10Challenge,
  Sep10Client,
  Sep10GetChallengeOptions,
  Sep10SignedChallenge,
  Sep10Signer,
  Sep45AuthenticateOptions,
  Sep45AuthenticationOptions,
  Sep45AuthorizeChallengeOptions,
  Sep45AuthorizedChallenge,
  Sep45Challenge,
  Sep45Client,
  Sep45GetChallengeOptions,
  Sep45PreparedChallenge,
  Sep45SimulationReceipt,
  WebAuthClient,
  WebAuthConstructionOptions,
  WebAuthProtocol,
  WebAuthSubmissionFormat,
} from "@colibri/webauth";
