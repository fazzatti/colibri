# AGENTS.md for `test-tooling/`

These instructions apply when editing `test-tooling/`.

## Scope

`test-tooling/` is intentionally different from the rest of the workspace:

- only the Quickstart harness requires Docker
- it models runtime infrastructure rather than transaction orchestration
- it exposes the portable Stellar Test Ledger, local RPC, typed Docker
  Quickstart and test recording

Follow the local patterns here instead of forcing this package to look exactly
like `core/`.

## Purpose

Use `StellarTestLedger` for the portable, embedded Rust Testkit. Keep the direct
ledger free of Node, Deno, Docker and Core runtime imports. The optional server
binds only to loopback and shares the exact ledger with Colibri. Keep the host
release pinned to the published crate and verify its packaged bytes.

Keep the
[dual-backend directive](../AGENTS.md#test-every-stellar-client-against-both-backends)
for all applicable Quickstart, Testnet, Mainnet and RPC tests. Run the same
assertions against the original network and the in-memory ledger. Extend the
[shared RPC suite](quickstart/rpc.integration.test.ts) when adding methods. Add
direct binding, lifecycle, error and portable consumer tests for new public
controls. Keep Horizon and Docker-specific tests separate.

`Quickstart` is the Docker harness. It:

- discovers or accepts Docker connection settings
- starts, reuses, inspects, stops, and destroys Quickstart containers
- resolves service URLs into typed network details
- supports local, testnet, and futurenet modes
- supports ephemeral and persistent storage

Do not turn this package into a generic Colibri utility dump. Keep it centered
on test infrastructure, Quickstart lifecycle management and execution evidence.

The recorder lives under `recorder/` with separate in-memory, Deno, Node, report
and CLI entrypoints. Preserve callable client identity, original return/error
behavior and explicit signing. Keep runner results separate from observed
callback outcomes. Standalone HTML reports must work offline and safely render
arbitrary evidence.

## Commands

Useful local commands:

```bash
deno test -A --parallel --clean --ignore='_*/' test-tooling/quickstart/*.unit.test.ts
deno test -A --parallel --clean --ignore='_*/' test-tooling/quickstart/index.unit.test.ts
deno test -A --parallel --clean --ignore='_*/' test-tooling/quickstart/index.integration.test.ts
```

Or use workspace tasks:

```bash
deno task test:unit
deno task test:integration
deno task test:file test-tooling/quickstart/index.unit.test.ts
```

Run `deno task test:env` for the paired loopback clients and
`deno test -A test-tooling/env` for direct ledger checks. Docker is required for
the original Quickstart suites and `deno task test:env:builds`.

## Core Invariants

Preserve these package-specific rules:

- `Quickstart` accepts arbitrary Quickstart image tags through
  `containerImageVersion`. Do not replace that with a narrow allow-list.
- Docker endpoint discovery order matters. Respect the existing precedence of
  explicit options over environment-driven or auto-detected values.
- `getNetworkDetails()` and related types are intentionally shaped by the chosen
  network and enabled services. Preserve that type-level precision.
- Local mode, testnet, and futurenet have different readiness and service
  expectations. Avoid flattening them into one generic path.
- Cleanup behavior matters. Startup failures, stale containers, reused
  containers, and destroy/stop flows all need deterministic handling.

## Error Model

Use `QuickstartError` for the Docker harness. Keep the in-memory ledger's errors
in [env/error.ts](env/error.ts) and preserve numeric RPC codes.

Preserve the local error pattern:

- `Code` enum
- `QuickstartError` base class
- concrete subclasses such as `INVALID_CONFIGURATION`,
  `DOCKER_CONFIGURATION_ERROR`, `CONTAINER_ERROR`, `IMAGE_ERROR`, and
  `READINESS_ERROR`
- exported error registry `ERROR_TTO_QKS`

Do not convert this package to `ColibriError` unless the whole package design is
being deliberately changed.

## Test Conventions

Follow local style:

- use the repository's `recordColibriTests(import.meta.url)` adapter for
  `describe`/`it` and lifecycle hooks; it delegates to `@std/testing/bdd`
- tests often stub Dockerode behavior directly rather than using broad mock
  wrappers
- keep low-level utility coverage grouped coherently under BDD `describe(...)`
  blocks rather than standalone tests

When adding tests:

- prefer isolated unit coverage for parsing, normalization, and cleanup logic
- exercise ledger and RPC behavior against the embedded host and repeat
  applicable Quickstart and public network client cases with it
- reserve container-specific assertions for real Docker runs
- always clean up containers in integration tests

## Implementation Notes

The important files are:

- `quickstart/index.ts`: main harness and option normalization
- `quickstart/docker.ts`: Docker connection parsing and client creation
- `quickstart/runtime.ts`: container lifecycle, readiness, logs, and cleanup
- `quickstart/types.ts`: public type surface
- `quickstart/error.ts`: typed error model
- `quickstart/logging.ts`: logging abstraction and levels

Keep responsibilities separated. Do not move container lifecycle logic into the
type module or bury option normalization inside tests.

## When Changing Public Behavior

If you change public behavior in `test-tooling/`:

- update `test-tooling/README.md`
- keep `test-tooling/mod.ts` exports accurate
- verify `test-tooling/deno.json` publish includes still make sense
- add or update unit tests before relying only on integration coverage
