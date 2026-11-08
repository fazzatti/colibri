# Network

`NetworkConfig` is used consistently across Colibri clients, pipelines,
processes, plugins, and tooling.

## Built-In Configurations

### TestNet

```ts
import { NetworkConfig } from "@colibri/core";

const network = NetworkConfig.TestNet();

console.log(network.rpcUrl);
console.log(network.horizonUrl);
console.log(network.friendbotUrl);
console.log(network.networkPassphrase);
```

### MainNet

The default RPC remains `https://mainnet.sorobanrpc.com`. Pass `rpcUrl` to
select a different endpoint; Colibri does not automatically switch providers.

```ts
const network = NetworkConfig.MainNet();
console.log(network.rpcUrl);
console.log(network.horizonUrl);
```

### FutureNet

```ts
const network = NetworkConfig.FutureNet();
console.log(network.rpcUrl);
console.log(network.friendbotUrl);
```

## Custom Configuration

Override endpoints in a preset without changing its network identity:

```ts
const network = NetworkConfig.TestNet({
  rpcUrl: "https://my-custom-rpc.example.com",
  horizonUrl: "https://my-horizon.example.com",
  archiveRpcUrl: "https://my-archive-rpc.example.com",
});
```

### Common Fields

For a standalone ledger, use `CustomNet` with its exact passphrase. This
complete local declaration does not contact the endpoint; it describes a default
standalone Quickstart network. Run it with `deno run network.ts` after
installing Core. Prefer the actual details returned by Test Tooling when ports
are dynamic.

<!-- deno-check -->

```ts
import { NetworkConfig } from "@colibri/core";

const network = NetworkConfig.CustomNet({
  networkPassphrase: "Standalone Network ; February 2017",
  rpcUrl: "http://localhost:8000/rpc",
  friendbotUrl: "http://localhost:8000/friendbot",
  allowHttp: true,
});
console.log(network.isCustomNet());
```

Optional URLs are absent until configured. Setters only fill a value that has
not already been set; construct a new configuration to replace a preset URL.
Network presets are configuration, not endpoint health checks or guarantees of
archive retention. Public provider availability, rate limits, and credentials
are controlled by the provider.

| Field               | Type             | Description                                  |
| ------------------- | ---------------- | -------------------------------------------- |
| `rpcUrl`            | `string?`        | Soroban RPC endpoint                         |
| `rpcConnection`     | `RpcConnection?` | Bound native SDK server and runtime identity |
| `archiveRpcUrl`     | `string?`        | Archive RPC endpoint for older data          |
| `horizonUrl`        | `string?`        | Horizon endpoint                             |
| `friendbotUrl`      | `string?`        | Friendbot endpoint for test networks         |
| `allowHttp`         | `boolean?`       | Allow non-HTTPS endpoints                    |
| `networkPassphrase` | `string`         | Stellar network passphrase                   |

## Bind an existing RPC client

`CustomNet` can carry an existing native Stellar SDK `Server` through
`rpcConnection: { server, identity }`. This lets ordinary clients reuse a custom
transport or an [in-process Env](../packages/test-tooling/env.md) without
passing the same `rpc` argument at every call site. A bound configuration does
not need an RPC URL.

This complete helper constructs a contract client from a caller-owned server.
Construction performs no RPC request. Supply the server's actual network
passphrase, a stable identity for that data source, and the contract address:

<!-- deno-check -->

```ts
import { Contract, type ContractId } from "@colibri/core";
import { NetworkConfig } from "@colibri/core/network";
import type { rpc } from "stellar-sdk";

export function contractForConnection(
  server: rpc.Server,
  identity: string,
  networkPassphrase: string,
  contractId: ContractId,
): Contract {
  const networkConfig = NetworkConfig.CustomNet({
    networkPassphrase,
    rpcConnection: { server, identity },
  });
  return new Contract({ networkConfig, contractConfig: { contractId } });
}
```

The configuration copies and freezes the descriptor. Its `server` remains the
same client object, owned by the caller; Colibri does not clone it, change its
transport options or close it. `identity` is a nonempty runtime cache identity,
not a network passphrase, endpoint or credential. Independent in-memory worlds
need different identities even when they share a passphrase. Preserve an
identity while reusing one connection, and construct a new configuration when
replacing the descriptor. A malformed descriptor raises
[`NET_003`](../reference/errors/core-network.md).

Clients that accept both `rpc` and `networkConfig`, including `Contract` and the
built-in pipelines, resolve them in this order:

1. An explicit `rpc` argument.
2. `networkConfig.rpcConnection.server`.
3. A new server using `networkConfig.rpcUrl` and `allowHttp`.

The supplied server already owns its HTTP/transport configuration. Binding it
does not verify that it serves the configured passphrase or add capabilities to
its backend. [`LedgerEntries`](ledger-entries.md) still accepts exactly one of
`rpc` or `networkConfig`; choose the latter to use a bound connection.
[RPC Streamer](../packages/rpc-streamer/configuration.md) likewise keeps its
exclusive connection alternatives. Runtime clients belong in the running
application; persist endpoint/configuration data rather than serializing a
server instance.

## Choosing RPC Endpoints

Colibri does not maintain a named provider catalog. Choose an endpoint from the
[Stellar RPC provider directory](https://developers.stellar.org/docs/data/apis/rpc/providers)
and pass its URL directly to `NetworkConfig`. Check the provider's network,
authentication requirements, rate limits and archive retention separately.

For example, substitute your provider's URLs below. Constructing this
configuration does not contact either endpoint:

<!-- deno-check -->

```ts
import { NetworkConfig } from "@colibri/core";

const network = NetworkConfig.MainNet({
  rpcUrl: "https://rpc.example.com",
  archiveRpcUrl: "https://archive-rpc.example.com",
});

console.log(network.rpcUrl);
console.log(network.archiveRpcUrl);
```

When migrating from the 0.x `NetworkProviders` helpers, supply the endpoints you
used explicitly as above. The default Mainnet RPC and the SDF Testnet/Futurenet
configurations are unchanged.

A network identifies the ledger and endpoints. Each write separately supplies
[TransactionConfig](transaction-config.md) for its source, fees and signers.

## Using NetworkConfig In Pipelines

<!-- deno-check -->

```ts
import {
  createInvokeContractPipeline,
  LocalSigner,
  NetworkConfig,
} from "@colibri/core";
import { Operation } from "stellar-sdk";

const network = NetworkConfig.TestNet();
const signer = LocalSigner.fromSecret("S...");

const invokeContract = createInvokeContractPipeline({ networkConfig: network });

const result = await invokeContract({
  operations: [
    Operation.invokeContractFunction({
      contract: "CABC...",
      function: "hello",
      args: [],
    }),
  ],
  config: {
    source: signer.publicKey(),
    fee: "100000",
    timeout: 30,
    signers: [signer],
  },
});
```

## Using NetworkConfig In Plugins

Both built-in plugins also consume `NetworkConfig`:

```ts
import { createFeeBumpPlugin } from "@colibri/plugin-fee-bump";
import { createChannelAccountsPlugin } from "@colibri/plugin-channel-accounts";
```

## Next Steps

- [Pipelines](pipelines/README.md) — Use network config in write and read flows
- [Contract](contract.md) — High-level contract usage
- [Tools](tools/README.md) — Friendbot and related helpers
