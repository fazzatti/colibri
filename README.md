<div align="center">
  <a href="https://jsr.io/@colibri/core" title="@colibri/core">
    <img src="./_internal/img/colibri-logo-light.png" alt="Colibri logo" width="300" />
  </a>
  <br />
  <h1>@colibri</h1>
</div>

<p align="center">
  <strong><a href="https://fifo-docs.gitbook.io/colibri">Documentation</a></strong> |
  <a href="https://github.com/fazzatti/colibri-examples">Runnable examples</a> |
  <a href="https://jsr.io/@colibri">JSR packages</a>
</p>

<p align="center">
  TypeScript packages for Stellar transactions, Soroban contracts,
  authorization, testing, data ingestion, and contract build verification.
</p>

<div align="center">
  <a href="https://jsr.io/@colibri">
    <img src="https://jsr.io/badges/@colibri/" alt="JSR @colibri" />
  </a>
  <a href="https://github.com/fazzatti/colibri/actions/workflows/deno.yml">
    <img src="https://github.com/fazzatti/colibri/actions/workflows/deno.yml/badge.svg" alt="CI" />
  </a>
  <a href="https://codecov.io/gh/fazzatti/colibri">
    <img src="https://codecov.io/gh/fazzatti/colibri/branch/main/graph/badge.svg?token=QMVWNRZNWC" alt="Codecov" />
  </a>
  <a href="https://opensource.org/licenses/mit-license.php">
    <img src="https://badges.frapsoft.com/os/mit/mit.svg?v=103" alt="MIT license" />
  </a>
</div>

<br />

## Overview

Colibri is a Deno workspace of independently published packages built on the
Stellar JavaScript SDK. It keeps Stellar SDK operations, transactions, XDR
values, and RPC clients as the protocol boundary, and adds reusable structure
for the application workflows around them.

The central package, [`@colibri/core`](docs/core/overview.md), separates
transaction work into plain processes, stable pipeline steps, typed connectors,
and complete callable pipelines. The other packages cover testing,
authentication standards, continuous RPC ingestion, contract build verification,
transaction plugins, and address identicons.

## Packages

| Package                                                                    | Primary responsibility                                                   | Main surfaces                                                                                                                    |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| [`@colibri/core`](./core/README.md)                                        | Stellar and Soroban application primitives and transaction orchestration | Network configuration, accounts, signers, classic and Soroban pipelines, contracts, assets, ledger entries, events, typed errors |
| [`@colibri/test-tooling`](./test-tooling/README.md)                        | Local Stellar tests and execution recording                              | [In-memory ledger](docs/packages/test-tooling/environment.md), Quickstart, and test recorder                                     |
| [`@colibri/webauth`](./webauth/README.md)                                  | SEP-10 and SEP-45 Web Authentication                                     | `stellar.toml` discovery, explicit or account-based protocol routing, challenge validation, signing, and JWT retrieval           |
| [`@colibri/rpc-streamer`](./rpc-streamer/README.md)                        | Checkpointed event, ledger, transaction, and operation ingestion         | Live RPC polling, archive RPC backfill, native operation records, recovery, checkpoints, and custom ingestors                    |
| [`@colibri/build-verification`](./build-verification/README.md)            | Reproducible Stellar contract build verification                         | SEP-58 and out-of-band targets, source and image resolution, bounded Docker builds, Wasm comparison, evidence, and CLI output    |
| [`@colibri/plugin-fee-bump`](./plugins/fee-bump/README.md)                 | Fee sponsorship for transaction pipelines                                | Fee-bump envelope construction and fee-source authorization at the `send-transaction` step                                       |
| [`@colibri/plugin-channel-accounts`](./plugins/channel-accounts/README.md) | Reusable transaction source accounts for concurrent workloads            | Sponsored channel-account lifecycle, allocation, signer injection, and release around supported pipelines                        |
| [`@colibri/plugin-sep29`](./plugins/sep29/README.md)                       | Opt-in recipient memo requirements                                       | Standalone RPC checks and a non-mutating submission guard for native and fee-bump transactions                                   |
| [`@colibri/identicon`](./identicon/README.md)                              | SEP-33 account visuals with a same-algorithm C-address extension         | Local pattern generation and SVG, PNG, or data-URL rendering                                                                     |

Packages are versioned and published separately. Applications only need to
install the packages used by their runtime or development workflow.

All packages except Build Verification have stable 1.x APIs. Compatible Core
updates do not require new plugin releases when their existing dependency ranges
remain sufficient. See
[compatibility and releases](https://fifo-docs.gitbook.io/colibri/getting-started/compatibility)
for the supported SDK/runtime matrix, extension-point guarantees, and
independent versioning policy. Build Verification remains on 0.x.

## Installation

Install Core with Deno:

```sh
deno add jsr:@colibri/core
```

Or add it to a Node.js project through JSR:

```sh
npx jsr add @colibri/core
```

Replace [`@colibri/core`](docs/core/overview.md) with another package name from
the table above when only that package is required.

## Core architecture

Colibri's transaction architecture is layered by responsibility. Each layer is
publicly reusable; higher-level APIs compose the same lower-level functions
rather than maintaining separate implementations.

| Layer          | Responsibility                                                                                 | Typical use                                                        |
| -------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Primitives     | Networks, accounts, signers, assets, identifiers, XDR helpers, ledger keys, events, and errors | Direct protocol and data handling                                  |
| Processes      | One plain TypeScript execution unit with typed input, output, and failures                     | Reuse one operation in application-owned orchestration             |
| Steps          | A process wrapped with a stable `convee` identifier                                            | Observation, plugins, and pipeline composition                     |
| Connectors     | Typed conversion from one step's output to the next step's input                               | Preserve explicit state transitions and access earlier run context |
| Pipelines      | Ordered end-to-end transaction workflows                                                       | Execute a standard classic or Soroban lifecycle                    |
| Domain clients | APIs that configure and invoke one or more pipelines                                           | Work with a contract, asset, or ledger domain object               |

Processes, steps, and pipelines are callable values. Their composition APIs
remain available on the same values, so an application can attach a plugin or
replace a lifecycle boundary without changing how the workflow is invoked.

### Built-in transaction pipelines

| Pipeline            | Execution path                                                                                                                                                                                                          |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Classic transaction | Load a G-address or M-address source and sequence → build from Stellar SDK operations → resolve account and operation thresholds → apply matching envelope signers → submit, confirm, and expose typed runtime outcomes |
| Contract read       | Build an ephemeral transaction → simulate → decode and return the contract result; no envelope is signed or submitted                                                                                                   |
| Contract invocation | Build → recording simulation → authorize Soroban entries → assemble and enforce delegated credentials when present → assemble resources and fees → resolve envelope requirements → sign → submit and confirm            |

The simulation response remains the source of Soroban resource data and
authorization entries. Assembly carries that response into the transaction;
applications do not need to reconstruct the footprint or resource fee.

### Minimal classic transaction

The following Testnet example uses a callable pipeline directly. See the
[complete quick start](./docs/getting-started/quick-start.md) for setup notes
and the [examples repository](https://github.com/fazzatti/colibri-examples) for
standalone projects.

<!-- deno-check -->

```ts
import {
  createClassicTransactionPipeline,
  initializeWithFriendbot,
  LocalSigner,
  NetworkConfig,
} from "@colibri/core";
import { Asset, Operation } from "stellar-sdk";

const network = NetworkConfig.TestNet();
const sender = LocalSigner.generateRandom();
const recipient = LocalSigner.generateRandom();

for (const signer of [sender, recipient]) {
  await initializeWithFriendbot(network.friendbotUrl, signer.publicKey(), {
    rpcUrl: network.rpcUrl,
    allowHttp: network.allowHttp,
  });
}

const sendPayment = createClassicTransactionPipeline({
  networkConfig: network,
});

const result = await sendPayment({
  operations: [Operation.payment({
    destination: recipient.publicKey(),
    asset: Asset.native(),
    amount: "1",
  })],
  config: {
    source: sender.publicKey(),
    signers: [sender],
    fee: "100",
    timeout: 30,
  },
});

console.log(result.hash);
console.log(result.feeCharged);

const payment = result.operations[0];
if (payment.type === "payment") {
  console.log(payment.result.type); // paymentSuccess
}
```

## Signers and authorization

Transaction-envelope authorization and Soroban authorization entries are
separate capabilities. A signer may implement either capability or both, and the
relevant process narrows the signer before invoking it.

Core includes implementations for:

| Signer                                                                                    | Capability                                                                                      |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| [`LocalSigner`](docs/core/signer/local-signer.md)                                         | Ed25519 envelope signatures, Soroban authorization entries, and optional SEP-53 message signing |
| [`HashXSigner`](docs/core/signer/hash-x-signer.md)                                        | Hash-X envelope authorization using a preimage                                                  |
| [`Ed25519SignedPayloadSigner`](docs/core/signer/signed-payload-signer.md)                 | Ed25519 signed-payload envelope authorization                                                   |
| [`PreAuthorizedTransactionSigner`](docs/core/signer/pre-authorized-transaction-signer.md) | Validation of an exact pre-authorized transaction hash without adding a decorated signature     |
| [`DelegatedSigner`](docs/core/signer/delegated-signer.md)                                 | Recursive delegated Soroban authorization entries                                               |

Applications can implement the same interfaces for wallets, remote signing
services, hardware devices, or contract-specific authorization. The pipeline
matches signers to requirements through `signsFor(...)`; it does not assume that
every signer owns an accessible secret key.

[`MessageSigner`](docs/core/signer/message-signing.md) is an independent
optional capability, narrowed with
[`isMessageSigner`](docs/core/signer/message-signing.md). SEP-53 message
signatures use the Stellar SDK's domain-separated format; they do not authorize
a transaction or supply an application's replay-protection policy.

## Contracts, assets, and ledger data

Core exposes domain-specific actions alongside lower-level protocol reads:

- [`StellarAsset`](docs/core/asset/stellar-asset.md) owns a classic transaction
  pipeline for explicit trustline, transfer, issuance/redemption, authorization
  and clawback actions on a native SDK `Asset`. It reads balances and holder
  state, exposes identity/precision and exact amount conversion, and binds the
  SAC explicitly with `toContract()`. Transfers never silently add trustlines or
  switch to Soroban.
- [`SDEX`](docs/core/sdex.md) manages known sell, buy, and passive offers.
  `sell` and `buy` variants express minimum receive or maximum spend per unit,
  while [`StellarPrice`](docs/core/sdex.md) converts exact decimal limits or
  quantity ratios without silently rounding them. Equivalent unit names are
  available for updates and passive offers.
- [`NativeLiquidityPool`](docs/core/liquidity-pool.md) binds a protocol-native
  pool, reads its reserves, and exposes explicit pool-share trustline, deposit,
  and withdrawal operations. Asset-labelled amounts and price bounds avoid
  requiring callers to remember A/B order. Position reads combine pool reserves
  and the holder's share trustline in one RPC observation.
- [`ClaimableBalancePredicates`](docs/core/claimable-balance-predicates.md)
  groups static time and boolean helpers that return native SDK predicates,
  including time windows and balanced all/any lists; claiming or refunding still
  needs an explicit transaction.

- [`Contract`](docs/core/contract.md) loads contract specifications, binds
  deployed contracts, deploys Wasm or external executable references, and routes
  reads and invocations through the standard pipelines. It can also extract
  SEP-46 metadata, parse SEP-47 claims, and compare SEP-48 specifications with
  versioned standard interface providers without treating a declaration as proof
  of a match.
- [`SEP41TokenContract`](docs/core/asset/sep-41-token-contract.md) provides the
  exact portable SEP-41 interface for custom token contracts, including muxed
  transfer destinations, while retaining its underlying
  [`Contract`](docs/core/contract.md) for implementation-specific methods.
- [`StellarAssetContract`](docs/core/asset/stellar-asset-contract.md) provides
  typed operations for Stellar Asset Contract administration, balances,
  allowances, authorization, minting, burning, and transfers.
- [`LedgerEntries`](docs/core/ledger-entries.md) reads typed current-state
  entries, including accounts, contract instances, contract code, data, and
  configuration.
- ledger parsing and event schemas turn closed-ledger XDR and contract events
  into typed application data.

Use `RPC Streamer` when event, ledger, transaction, or operation processing must
continue over time. It owns pagination, checkpoints, archive backfill, the
transition to live RPC, and waiting at the network head. It does not replace
Core's typed parsing or current-state readers. Transaction/operation variants
include failures with explicit transaction status; an operation present in an
envelope is not proof that it executed successfully.

The native asset, exchange, and pool classes use the existing callable
`transactionPipe` and its plugin boundaries. These are known-object workflows,
not an order-book service, market indexer, or best-price discovery engine. See
the [SDEX guide](./docs/core/sdex.md),
[native pool guide](./docs/core/liquidity-pool.md), and
[asset guide](./docs/core/asset/stellar-asset.md).

SDEX, native liquidity pools, and their exact rational price helpers are grouped
under `core/markets/`. They remain named exports of
[`@colibri/core`](docs/core/overview.md) and accept native SDK assets and
operation inputs. [`StellarAsset`](docs/core/asset/stellar-asset.md) supplies
asset-level balance and authorization queries, explicit `mint`/`burn` payments,
issuer authorization control, and creation of claimable balances with native
claimants.

## Testing a client in memory

[`startStellarTestLedger`](docs/packages/test-tooling/environment.md) runs a
fresh Stellar ledger in the test process. Pass `local.networkConfig` to the same
Colibri pipeline you use with Quickstart. You can also advance time, fork a
ledger or restore a snapshot through `local.ledger`. Use disposable keys only.

The SDK ships
[stellar-test-ledger.wasm](./test-tooling/env/generated/stellar-test-ledger.wasm)
generated from
[Colibri Rust](https://github.com/fazzatti/colibri-rust/tree/v1.1.0/stellar-colibri-testkit)
using the published
[stellar-colibri-testkit 1.1.0 crate](https://crates.io/crates/stellar-colibri-testkit/1.1.0)
with the `env` feature. Pass [`wasm`](docs/packages/test-tooling/ledger-wasm.md)
to use a compatible build of your own.

```ts
import { startStellarTestLedger } from "@colibri/test-tooling/env/server";

const local = await startStellarTestLedger({ preset: "testnet" });
try {
  const { ledger, networkConfig } = local;
  console.log(networkConfig.rpcUrl, ledger.rpc("getLatestLedger"));
} finally {
  await local.close();
}
```

Try [a direct transaction](./_tools/testkit/examples/standalone.ts),
[a Colibri payment](./_tools/testkit/examples/payment.ts),
[time control](./_tools/testkit/examples/time.ts),
[a fork](./_tools/testkit/examples/fork.ts),
[fee settings](./_tools/testkit/examples/settings.ts),
[a file snapshot](./_tools/testkit/examples/snapshot.ts),
[a custom Wasm build](./_tools/testkit/examples/custom.ts),
[paginated RPC](./_tools/testkit/examples/rpc.ts) or
[archival and restoration](./_tools/testkit/examples/archive.ts). The
[test guide](./_tools/testkit/README.md) covers replaying the client suites and
verifying the standalone Wasm.

## Testing with Quickstart

[`@colibri/test-tooling`](docs/packages/test-tooling.md) manages Docker-backed
Stellar Quickstart instances for tests that require ledger behavior.
[`Quickstart`](docs/packages/test-tooling.md) controls the container name,
image, network, enabled services, ports, readiness, logs, reuse policy, and
cleanup, then exposes network values that can be used by Core.

Use a local ledger for behavior that a mock cannot establish, including:

- account sequences and transaction submission;
- contract deployment, simulation, and authorization;
- Soroban resource assembly and fee handling;
- emitted events and persisted ledger state;
- fee-bump and channel-account lifecycle behavior.

Pure conversion, validation, and requirement logic should remain in unit tests.

## Authentication and Stellar standards

[`@colibri/webauth`](docs/packages/webauth.md) implements two distinct Web
Authentication flows:

- SEP-10 for classic or muxed accounts, including challenge structure, account
  and memo binding, domains, time bounds, and server-signature validation;
- SEP-45 for contract accounts, including application-provided authorization of
  the complete Soroban entry and enforcing simulation before the challenge is
  returned to the server.

The unified client can select the flow from the requested account type, or an
application can select SEP-10 or SEP-45 explicitly. It does not retry one
protocol as a fallback for the other.

Standard-oriented functionality across the workspace includes:

| Standard                       | Implementation                                                             |
| ------------------------------ | -------------------------------------------------------------------------- |
| SEP-1                          | `stellar.toml` retrieval and typed discovery in Core                       |
| SEP-10                         | Classic-account Web Authentication in WebAuth                              |
| SEP-29                         | Opt-in account memo requirements in the SEP-29 plugin                      |
| SEP-11                         | Canonical Stellar asset identifiers in Core                                |
| SEP-23                         | StrKey encoding and validation in Core                                     |
| SEP-33                         | Reference-compatible Stellar identicons in Identicon                       |
| SEP-35                         | Operation identifiers and TOID helpers in Core                             |
| SEP-40                         | Versioned price-feed interface analysis in Core                            |
| SEP-41                         | Standard token client and version-compatible event schemas in Core         |
| SEP-53                         | Optional message-signing capability and LocalSigner implementation in Core |
| SEP-44, SEP-50, SEP-56, SEP-57 | Versioned contract-interface providers and structural analysis in Core     |
| SEP-45                         | Contract-account Web Authentication in WebAuth                             |
| SEP-46                         | Ordered contract metadata extraction in Core                               |
| SEP-47                         | Contract-interface claim discovery in Core                                 |
| SEP-48                         | Contract specification extraction and interface matching in Core           |
| SEP-58                         | Contract build verification in Build Verification                          |

Refer to each package's documentation for its exact version and support
boundary.

## Transaction operations and scaling

[`@colibri/plugin-sep29`](docs/packages/plugins/sep29.md) adds opt-in
memo-presence checks for payments, path payments, and account merges using RPC
account-data reads. It respects muxed destinations and checks fee-bump inner
transactions without changing either the memo or the envelope. Pass a native SDK
`Memo` through [`TransactionConfig.memo`](docs/core/transaction-config.md). See
[SEP-29](./docs/packages/plugins/sep29.md).

Core's `wrapSponsorship` composes native reserve-sponsorship blocks for account
creation, trustlines, and other reserve-bearing entries. It preserves the
operations you provide and uses the normal pipeline signer list. This pays
reserves without transferring XLM to the sponsored account; it does not pay
transaction fees. See [Reserve sponsorship](./docs/core/sponsorship.md).

The transaction plugins attach policy at stable pipeline boundaries:

- [`@colibri/plugin-fee-bump`](docs/packages/plugins/fee-bump.md) targets the
  `send-transaction` step. It wraps the completed inner transaction in a
  fee-bump envelope and authorizes the fee source separately.
- [`@colibri/plugin-channel-accounts`](docs/packages/plugins/channel-accounts.md)
  targets complete classic and contract invocation pipelines. It allocates a
  reusable source account before the transaction is built, injects its signer,
  and releases the account after success or failure.

Fee sponsorship and source-account allocation solve different problems and can
be composed. Channel accounts isolate sequences across concurrent submissions;
fee bumps let another account pay the network fee.

## Contract build verification

[`@colibri/build-verification`](docs/packages/build-verification.md) verifies
that declared source and build inputs reproduce the exact Wasm deployed on
Stellar or supplied directly. It supports contract IDs, Wasm hashes, external
executable references, and direct Wasm, then resolves the source and OCI image,
runs the build in a bounded Docker container, selects the declared artifact, and
compares the bytes.

The library API and CLI return structured results, logs, and evidence. A
successful comparison establishes build reproducibility and byte equality; it is
not a source-code audit or a statement about contract safety.

## Extension and error contracts

Stable pipeline and step identifiers are public extension points. Plugins can
target a complete pipeline or a specific step without patching transaction
objects at unrelated stages. Custom pipelines can reuse exported processes and
connectors, while domain clients can configure those pipelines behind a
contract- or asset-focused API.

Public workflows use typed error families with stable codes and structured
metadata. Callers should narrow the error type or code for retry, observability,
and user-facing decisions instead of parsing message strings. The
[generated error reference](./docs/reference/errors/README.md) lists the
declared errors by package and context.

## Important boundaries

- `stellar.toml` provides discovery data; retrieving it does not establish trust
  in the domain or its services.
- An identicon is a visual cue, not proof of account ownership and not a
  replacement for checking the complete address.
- A successful transaction proves network acceptance, not application-level
  correctness.
- A successful build verification proves byte equality for the selected inputs,
  not contract safety.
- Secret management remains the responsibility of the signer implementation;
  transaction construction does not require direct access to secret keys.

## Repository layout

```text
core/                         Core package and transaction architecture
build-verification/           Contract build-verification library and CLI
webauth/                      SEP-10 and SEP-45 Web Authentication
rpc-streamer/                 Checkpointed ledger and event ingestion
identicon/                    SEP-33-compatible identicon generation
plugins/fee-bump/             Fee-bump pipeline plugin
plugins/channel-accounts/     Channel-account tools and pipeline plugin
test-tooling/                 In-memory Stellar, Quickstart and test recording
docs/                         GitBook guides and generated error reference
_internal/                    Repository-only test fixtures and contracts
_tools/                       Documentation, lint, coverage, and build tooling
```

`_internal/` and `_tools/` are repository infrastructure and are not published
as packages.

## Development

This repository uses Deno workspace tasks from [`deno.json`](./deno.json).

### Tests

```sh
# Unit and integration tests
deno task test

# Unit tests only
deno task test:unit

# Integration tests only
deno task test:integration

# Client tests on the in-memory ledger
deno task test:env

# Also rebuild contracts in Docker
deno task test:env:builds
```

The workspace test and integration tasks run each applicable Quickstart, Testnet
and Mainnet client or RPC scenario on the original network and again on the
embedded ledger. Follow the
[test inventory guide](./_tools/testkit/README.md#add-a-client-test) when adding
a suite. The original integrations still require their external services. Docker
is required for Quickstart and contract rebuilds.

### Package checks

```sh
deno lint
deno task check
deno task check:jsr
deno task check:slow-types
deno task check:package-versions
deno task check:crap
```

### Documentation

Follow the [documentation conventions](AGENTS.md#documentation-conventions):
link documented concepts where they are mentioned, connect parent pages to their
child guides, and keep shared explanations in one canonical place. Links belong
beside code examples so the examples remain runnable.

GitBook content is under [`docs/`](./docs/README.md), with navigation in
[`docs/SUMMARY.md`](./docs/SUMMARY.md).

```sh
# Regenerate the error catalog after changing declared errors
deno task docs:errors

# Test documentation tooling and validate links, navigation, and examples
deno task test:docs
deno task check:docs
```

Complete TypeScript examples use a `<!-- deno-check -->` marker before the code
fence so CI type-checks them without executing external effects.

## License

MIT License. See [LICENSE](./LICENSE).

## Contract bindings

Generate typed contract clients from Wasm, a Wasm hash, or a contract ID with
[`@colibri/contract-bindings`](./contract-bindings/README.md). The Deno CLI
supports prompts and flags, source files or JSR/npm packages, embedded specs,
constructor error maps, and typed Core event definitions.

### React applications

[`@colibri/react`](react/README.md) adds headless React hooks for connections,
queries, contracts, existing transaction pipelines, events and SEP integrations.
See the [React guide](docs/packages/react.md) for setup and feature imports.
