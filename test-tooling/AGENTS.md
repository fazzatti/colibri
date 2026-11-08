# AGENTS.md for `test-tooling/`

These instructions apply when editing `test-tooling/`.

## Scope

`test-tooling/` is intentionally different from the rest of the workspace:

- its Quickstart harness is Docker-backed; the recorder is independent of Docker
- its portable `env/` subpath executes actual contract Wasm with a pinned
  Soroban host, while `env/rpc/` deliberately models submission, closure and
  ingestion for client tests
- its optional `env/core/` subpath runs an explicitly supplied native Core
  executable with an exact version and SHA-256 manifest for canonical
  transaction application; it is a separate runtime from the portable host and
  does not model a full network
- it models runtime infrastructure rather than transaction orchestration
- it exposes a typed Quickstart harness and observational test execution
  recording

Follow the local patterns here instead of forcing this package to look exactly
like `core/`.

Keep the providers behind their explicit public subpaths, preserve their stated
fidelity and capability limits, and keep native process/listener dependencies
out of the portable entrypoint. The sibling `test-ledger-engines/` package adds
only supported pinned historical profiles through the public Env boundary; the
default current profile belongs to this package.

The Docker-specific purpose, commands, invariants, error model and
implementation notes below describe `quickstart/`. Env, RPC, native Core and the
recorder retain their own runtime and typed-error boundaries; Quickstart's
Docker requirements do not apply to their isolated tests.

## Purpose

The main public API is `StellarTestLedger`, a Quickstart harness that:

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

Run integration tests only when Docker is available.

## Core Invariants

Preserve these package-specific rules:

- `StellarTestLedger` accepts arbitrary Quickstart image tags through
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

Unlike most of the rest of the repo, this package uses `QuickstartError` instead
of `ColibriError`.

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
- add integration coverage only for behavior that truly needs a real Docker
  daemon or running Quickstart container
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
