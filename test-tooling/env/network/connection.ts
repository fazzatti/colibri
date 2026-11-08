import { type CustomNetworkConfig, NetworkConfig } from "@colibri/core/network";
import type { Server } from "stellar-sdk/rpc";

/** Bind the actual per-world SDK client without inventing a fetchable URL. @internal */
export function createNetworkConnection(
  networkPassphrase: string,
  server: Server,
  identity: string,
): NetworkConfig & CustomNetworkConfig {
  const network = NetworkConfig.CustomNet({
    networkPassphrase,
    rpcConnection: { server, identity },
  });
  Object.freeze(network);
  return network;
}
