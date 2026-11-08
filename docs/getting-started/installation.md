# Installation

Colibri packages are published on [JSR](https://jsr.io/) and are designed for
Deno-first TypeScript projects.

## Prerequisites

- [Deno](https://deno.land/) 2.7.11 or later; compatibility runs on 2.7.11 and
  2.9.6
- Node.js 22.12.0 or supported 22.x/24.x LTS when consuming Colibri through npm
  or a Node-based bundler
- A reachable Docker daemon such as Docker Desktop or OrbStack if you plan to
  use [`StellarTestLedger`](../packages/test-tooling.md) from
  [`@colibri/test-tooling`](../packages/test-tooling.md) or the built-in
  [`@colibri/build-verification`](../packages/build-verification.md) runner; the
  [in-process Env](../packages/test-tooling/env.md) and execution recorder need
  no Docker

## Installing Packages

### Using `deno add`

```bash
# Core package
deno add jsr:@colibri/core

# Optional packages
deno add jsr:@colibri/react
deno add jsr:@colibri/webauth
deno add jsr:@colibri/build-verification
deno add jsr:@colibri/identicon
deno add jsr:@colibri/rpc-streamer
deno add jsr:@colibri/test-tooling
# Optional historical profiles for in-process tests
deno add jsr:@colibri/test-ledger-engines
deno add jsr:@colibri/plugin-fee-bump
deno add jsr:@colibri/plugin-channel-accounts
deno add jsr:@colibri/plugin-sep29
```

This will add imports similar to:

```json
{
  "imports": {
    "@colibri/core": "jsr:@colibri/core@^3.1.0",
    "@colibri/react": "jsr:@colibri/react@^0.7.0",
    "@colibri/webauth": "jsr:@colibri/webauth@^3.1.0",
    "@colibri/build-verification": "jsr:@colibri/build-verification@^0.6.1",
    "@colibri/identicon": "jsr:@colibri/identicon@^3.0.0",
    "@colibri/rpc-streamer": "jsr:@colibri/rpc-streamer@^3.1.0",
    "@colibri/test-tooling": "jsr:@colibri/test-tooling@^2.1.0",
    "@colibri/test-ledger-engines": "jsr:@colibri/test-ledger-engines@^0.1.0",
    "@colibri/plugin-fee-bump": "jsr:@colibri/plugin-fee-bump@^3.0.1",
    "@colibri/plugin-channel-accounts": "jsr:@colibri/plugin-channel-accounts@^3.2.0",
    "@colibri/plugin-sep29": "jsr:@colibri/plugin-sep29@^3.0.1"
  }
}
```

### Direct JSR Imports

```ts
import { Contract, NetworkConfig } from "jsr:@colibri/core";
import { RPCStreamer } from "jsr:@colibri/rpc-streamer";
import { StellarTestLedger } from "jsr:@colibri/test-tooling";
import { WebAuthClient } from "jsr:@colibri/webauth";
import { ContractBuildVerifier } from "jsr:@colibri/build-verification";
import { Identicon } from "jsr:@colibri/identicon";
```

## Runtime boundaries

See [compatibility and releases](compatibility.md) for stable APIs, supported
dependency/runtime combinations, and why dependent packages need not bump with
every compatible Core release.

The examples use Deno and package aliases created by `deno add`. Networked
examples need `--allow-net`; reading secrets from environment variables also
needs `--allow-env`. Local file examples need file permissions. Docker-backed
tools need host access and are not browser APIs.

For Node or a bundler, install JSR packages through the JSR adapter, for example
`npx jsr add @colibri/core`, and install `@stellar/stellar-sdk` with your
package manager if you import it directly. Replace the examples'
`npm:@stellar/stellar-sdk` specifier or `stellar-sdk` alias with
`@stellar/stellar-sdk` in that environment. Do not copy Deno's `Deno.env`,
filesystem, or Docker examples into a browser.

Use Stellar SDK 17.2.1 or later within 17.x for this release. Colibri's
SDK-facing objects should come from compatible SDK versions throughout your
application.

## Package Overview

### [@colibri/core](../core/overview.md)

The main toolkit package. It includes account helpers, contract clients,
[transaction config](../core/transaction-config.md) types, typed errors, process
functions, step factories, and the built-in pipeline factories such as
[`createInvokeContractPipeline(...)`](../core/pipelines/invoke-contract.md).

### [@colibri/rpc-streamer](../packages/rpc-streamer.md)

Streaming helpers for live and historical Stellar RPC ingestion.

### [@colibri/webauth](../packages/webauth.md)

Unified [SEP-10](../packages/webauth/sep10.md) and
[SEP-45](../packages/webauth/sep45.md) Web Authentication with automatic account
routing, explicit protocol clients, and contract authorization hooks.

### [@colibri/build-verification](../packages/build-verification.md)

Strict SEP-58 and explicitly caller-directed out-of-band contract build
verification with digest-pinned images, safe source extraction, bounded Docker
execution, and typed evidence.

### [@colibri/identicon](../packages/identicon.md)

Local [SEP-33](../packages/identicon.md) identicons for Stellar G-addresses,
with reference-compatible patterns, SVG and PNG rendering, data URLs, and
immutable matrix/color data.

### [@colibri/test-tooling](../packages/test-tooling.md)

[In-process contract testing](../packages/test-tooling/env.md), a
[modeled RPC surface](../packages/test-tooling/env/rpc.md), an optional
[native Core provider](../packages/test-tooling/env/native-core.md), the
Docker-backed [`StellarTestLedger`](../packages/test-tooling/quick-start.md),
and [execution recording](../packages/test-tooling/recorder.md).

### [@colibri/test-ledger-engines](../packages/test-ledger-engines.md)

Optional pinned historical profiles for [Env](../packages/test-tooling/env.md).
The current profile is already included in the main Test Tooling package.

### [Plugins](../packages/plugins/README.md)

Plugins extend pipeline step behavior for specific use cases:

| Plugin                                                      | Package                                                                       | Description                                        |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------- |
| [Fee Bump](../packages/plugins/fee-bump.md)                 | [`@colibri/plugin-fee-bump`](../packages/plugins/fee-bump.md)                 | Wrap outgoing transactions in a fee-bump envelope  |
| [Channel Accounts](../packages/plugins/channel-accounts.md) | [`@colibri/plugin-channel-accounts`](../packages/plugins/channel-accounts.md) | Reuse sponsored channel accounts across write runs |
| [SEP-29](../packages/plugins/sep29.md)                      | [`@colibri/plugin-sep29`](../packages/plugins/sep29.md)                       | Opt-in memo requirements checked through RPC       |

## Stellar SDK Dependency

Colibri stays close to `@stellar/stellar-sdk`, and many advanced flows still use
SDK values directly. The current Colibri releases require Stellar SDK 17.2.1
within 17.x and use its canonical class-based XDR API. Binary SDK values are
`Uint8Array` instances; Node `Buffer` is not required for normal Colibri usage.

```ts
import { Operation, xdr } from "npm:@stellar/stellar-sdk";
```

If you need low-level XDR manipulation or raw operation construction, add the
SDK explicitly:

```bash
deno add npm:@stellar/stellar-sdk@^17.2.1
```

Examples importing from `stellar-sdk` use the repository's short Deno alias. Add
the equivalent entry to your project's `deno.json` import map:

```json
{
  "imports": {
    "stellar-sdk": "npm:@stellar/stellar-sdk@^17.2.1"
  }
}
```

Use one compatible SDK resolution for the application and Colibri so native
SDK/XDR objects retain their expected identities.

## Next Steps

- [Quick Start](quick-start.md) — Submit a complete Testnet payment
- [Read and invoke a contract](contract-call.md) — Load a deployed contract's
  spec
- [Architecture Overview](architecture.md) — Understand the Colibri layers

### Contract binding generation

```sh
deno add jsr:@colibri/contract-bindings@^0.5.0
```

See [the generator guide](../packages/contract-bindings.md) for interactive and
automated CLI use, JSR/npm outputs, and shared Core dependencies.

### [@colibri/react](../packages/react.md)

Headless React 19 and TanStack Query 5 integration with granular frontend
imports.
