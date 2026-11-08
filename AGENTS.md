# AGENTS.md

This file gives repository-level instructions to coding agents working in the
Colibri workspace.

These instructions apply to the whole repository unless a deeper `AGENTS.md`
file overrides them for a subdirectory. At the time of writing, the only nested
file is:

- `test-tooling/AGENTS.md`

## Overview

Colibri is a Deno workspace that publishes multiple TypeScript-first Stellar and
Soroban packages:

- `contract-bindings/`: portable ABI rendering with Deno-only CLI/writer
  subpath, typed Core clients and JSR/npm output presets.
- `core/`: the architectural center of the repo. It defines the shared error
  model, networks, accounts, signers, helpers, processes, steps, pipelines,
  plugins, contract clients, event tooling, ledger parsing, and utilities.
- `react/`: headless React bindings, TanStack Query integration, explicit wallet
  capabilities and memory-only WebAuth sessions. Keep feature runtime imports
  behind public subpaths; never silently sign, reconnect, retry submissions or
  persist credentials.
- `webauth/`: a unified SEP-10 and SEP-45 web-auth client package built on top
  of Colibri core.
- `identicon/`: local, reference-compatible SEP-33 generation and SVG/PNG
  rendering. Keep its immutable generator independent of renderers and never
  replace its reference offset with the SEP's differing literal raw-key offset.
- `rpc-streamer/`: a generic callback-based RPC streaming package with event and
  ledger variants.
- `plugins/fee-bump/`: a plugin that wraps outgoing transactions in a fee-bump
  transaction.
- `plugins/channel-accounts/`: channel-account lifecycle tools and a plugin for
  swapping a pooled channel into classic and invoke-contract runs.
- `plugins/sep29/`: opt-in, RPC-first memo requirement checking, standalone or
  at the send-transaction step. No memo mutation or default installation.
- `test-tooling/`: Quickstart helpers, observational test execution recording
  with optional JSON/HTML evidence and profiling artifacts, and explicit
  test-ledger providers. Portable `Env` executes a pinned Soroban host;
  `RpcModel` adds deterministic client-test behavior; the optional native Core
  provider requires an exact executable manifest. Keep their execution,
  transaction-application and runtime boundaries explicit.
- `test-ledger-engines/`: an optional catalog of explicitly supported, pinned
  historical host profiles for the public Test Tooling Env API. Do not promise
  every historical protocol or resolve a floating latest engine.
- `_internal/`: internal-only fixtures, env helpers, compiled WASM files, Rust
  contracts, and test-only support code. This directory is not a published
  package.
- `_tools/`: internal tooling, currently including the custom lint rule used by
  some packages.

There is a root `README.md`, package-specific `README.md` files, an external
docs site, and an external examples repo. Keep consumer-facing package guidance
in package docs; keep repository workflow guidance here.

## Commands

Primary workspace commands live in `deno.json`:

```bash
deno lint
deno task check
deno task check:jsr
deno task check:slow-types
deno task check:package-versions
deno task check:crap
deno task check:coverage
deno task test:architecture
deno task test
deno task test:unit
deno task test:integration
deno task test:env
deno task test:env:core
deno task test:env:core:controlled
deno task test:file <path>
```

What they mean:

- `deno lint`: lint the workspace.
- `deno task check`: type-check the public entrypoints for all published
  packages.
- `deno task check:jsr`: run `deno doc --lint` against the JSR entrypoints.
  Public exports need valid docs.
- `deno task check:slow-types`: perform a dry-run publish of every workspace
  package and reject public types that JSR cannot analyze without inference.
- `deno task check:package-versions`: verify that package-version constants used
  at runtime match their package `deno.json` metadata.
- `deno task check:crap`: enforce the maximum CRAP score of 15 against the
  aggregate `coverage.lcov` report. Missing function coverage fails the check.
- `deno task check:coverage`: require exactly 100% line, branch and function
  coverage in every aggregate LCOV source record, including generated clients.
  Incomplete reports and inconsistent counters fail. Run after full aggregate
  coverage; unit-only coverage intentionally lacks integration-only paths.
- `deno task test:architecture`: enforce dependency direction, cycle,
  publication-boundary, and module-export invariants with ArchUnitTS.
- `deno task test`: run the full suite, including unit and integration tests.
- `deno task test:unit`: run fast unit coverage without integration tests.
- `deno task test:integration`: run integration tests only.
- `deno task test:env`: run the focused bundled-engine, historical-catalog and
  local Env/RPC suite, including controlled native-process fixtures; no Docker
  or native Core executable is required.
- `deno task test:env:core`: run native Core qualification with explicitly
  supplied `COLIBRI_CORE_BINARY` and `COLIBRI_CORE_MANIFEST` paths.
- `deno task test:env:core:controlled`: run the shared portable/native account
  lifecycle checks and P28/P29 payer comparisons with an explicitly qualified
  query/clock executable and manifest. This subset does not qualify the full
  contract/RPC scenario matrix.
- `deno task test:env:core:payer`: compare self-paid SAC trust, subsequent payer
  use, native transfers, refunds and rollback against actual Core. Both
  protocols and every case must run; see `_tools/env-core/README.md`.
- `deno task test:file <path>`: run a specific test file with the same base
  flags as the rest of the repo.

Good default validation:

```bash
deno lint
deno task check
deno task check:jsr
deno task check:slow-types
deno task check:package-versions
deno task check:crap
deno task test:unit
```

Package tests obtain their BDD helpers from
`recordColibriTests(import.meta.url)` in
`colibri-internal/tests/recorder/suite.ts`. The shared adapter delegates to
`@std/testing/bdd`; use its observer for supported clients and pipelines while
keeping existing assertions and callable bindings. Repository tooling tests in
`_tools/` remain separate from the package suite. Normal package test tasks and
direct `deno test` remain unrecorded. Use `deno task test:record` to explicitly
collect JSON/HTML evidence. See `_internal/tests/README.md` for configuration
and CI artifacts.

Strongly consider integration coverage when you touch behavior that depends on
real runtime boundaries, especially:

- pipeline orchestration, connector sequencing, or plugin hook behavior
- live RPC, archive RPC, Horizon, Friendbot, provider, or anchor-facing flows
- contract deployment/execution, asset or SAC flows, or checked-in wasm/spec
  fixtures
- streaming behavior that depends on live/archive ledger boundaries
- Docker or Quickstart lifecycle behavior in `test-tooling/`

Pure helpers, type guards, formatting/parsing utilities, small error modules,
and other isolated logic usually only need unit tests unless the package already
has an integration seam for that behavior.

## CI And Release

GitHub Actions behavior matters when changing structure or versions:

- CI runs on pull requests targeting `main` and `dev`, and can be started
  manually through `workflow_dispatch`.
- Architecture rules run first in the required workspace quality job so
  dependency or repository-shape violations fail before slower checks.
- Type and JSR documentation checks derive their inputs from workspace package
  exports through `_tools/package-inventory.ts`, including subpath exports. CRAP
  and documentation inventories use the same package discovery. Do not add a new
  hard-coded entrypoint list.
- The required `compatibility` job checks isolated Deno package trees and
  installs temporary npm test artifacts on Node 22.12 (minimum SDK) and Node 24
  (supported SDK range). It type-checks native SDK interop, executes a smoke
  consumer, and bundles the browser-capable packages. These test artifacts are
  never published and are not claimed to be JSR's own generated tarballs. See
  `_tools/consumers/README.md`. The reusable compatibility workflow groups
  parallel source/runtime/browser jobs as `compatibility / <name>`. Resolve
  minimum and current SDK selections once, prepare portable artifacts once per
  distinct version, and share them between runners. Deduplicate only identical
  resolved SDK versions. Preserve both TypeScript versions in every applicable
  runtime job. Source checks run independently of preparation; installed checks
  consume the same artifacts. Use `fail-fast: false`, retain disjoint per-case
  diagnostics after failures, and reject missing results plus failed/skipped
  jobs in the final summary. Browser installs stay sequential per runner. Keep
  the existing required `compatibility` and `test` gates; do not rename away
  branch-protection checks. Check bundle fixture versions before artifact
  preparation.
- Quality uploads a syntax-level constructor/throw/catch inventory alongside the
  complete stable error-code reference. Review unknown and passthrough
  boundaries deliberately; do not conflate caller-owned errors with missing SDK
  wrappers.
- CRAP runs in an independent early quality job against unit coverage plus the
  bundled Env and historical-catalog runtime corpus. The final coverage job
  still merges every unit and integration profile before uploading the
  repository-wide report to Codecov.
- CI runs lint, type, and JSR documentation checks once, while every package's
  complete test suite runs in a required parallel job. Build verification uses
  separate local, Quickstart, and external-network shards so its Docker and
  network suites do not serialize the entire package behind one runner.
- Package jobs upload raw Deno coverage profiles. A final required coverage job
  recreates the instrumented source cache, merges the profiles into one
  workspace LCOV report, and uploads it to Codecov.
- Use Deno 2.9.6 consistently for test coverage, aggregation and CRAP. Deno
  2.7.11 reports unreachable whitespace before `finally` as missed branches and
  attributes unmapped decorator scaffolding to application functions. The
  supported Deno 2.7.11 consumer checks remain in the compatibility matrix;
  coverage-runtime selection does not change the supported runtime floor.
- Coverage is a 100% readiness requirement, enforced by the aggregate line,
  branch and function gate and by Codecov's 100% project/patch targets with no
  threshold allowance. CRAP remains gated at 15. Upload success alone is not
  proof of coverage. Do not add exclusions, weaken metrics or modify production
  behavior to improve a percentage. Any exception needs an exceptionally
  compelling technical reason explicitly accepted by the user.
- The publish workflow runs only on pushes to `main`.
- Both CI and publishing reject package-version constants that do not match the
  corresponding package `deno.json` metadata.
- Publish detects package version bumps from each package `deno.json` and then
  creates tags if the tag does not already exist.

Current package version sources:

- `contract-bindings/deno.json`
- `core/deno.json`
- `react/deno.json`
- `build-verification/deno.json`
- `identicon/deno.json`
- `webauth/deno.json`
- `rpc-streamer/deno.json`
- `plugins/fee-bump/deno.json`
- `plugins/channel-accounts/deno.json`
- `plugins/sep29/deno.json`
- `test-tooling/deno.json`
- `test-ledger-engines/deno.json`

Release implications:

- Only bump package versions deliberately.
- If a change is not intended for publishing, do not casually change versions.
- If you change public exports or behavior in a published package, verify the
  package README and JSDoc still describe the new API.

## Workspace Structure And Boundaries

This repo has a strong architectural boundary system. Preserve it.

Repository architecture is executable under `_tools/architecture/`. Keep its
ArchUnitTS rules aligned whenever adding a package, process, step, pipeline,
entrypoint, or dependency boundary. `deno task test:architecture` checks:

- package dependency direction and public-entrypoint-only cross-package imports
- Core and build-verification layer direction
- circular dependencies, including explicit baselines for established cycles
- process-to-step and pipeline physical topology
- package manifests, entrypoints, licenses, and publication boundaries
- module, file, directory, test-registration, and typed-error conventions

### 1. Processes, steps, connectors, and pipelines are distinct layers

In `core/` especially, keep these roles separate:

- Processes are the reusable, plain execution units. They do the real work.
- Steps are thin `convee` wrappers around processes with stable step ids.
- Connectors translate the output of one step into the input of the next.
- Pipelines orchestrate end-to-end flows by composing steps and connectors.

Do not collapse these layers together unless the existing code in that area
already does so.

Examples:

- Process files live under `core/processes/*`.
- Step factories live under `core/steps/*`.
- Shared connectors live under `core/pipelines/shared/connectors/*`.
- Pipeline-local connectors live next to the owning pipeline.
- High-level pipelines live under `core/pipelines/*`.

### 2. Stable ids are part of the contract

The plugin system and runtime composition depend on stable pipeline and step
identifiers. Treat them as API surface.

Pipeline ids:

- `ClassicTransactionPipeline`
- `ReadFromContractPipeline`
- `InvokeContractPipeline`

Step ids currently defined in `core/steps/ids.ts`:

- `build-transaction`
- `simulate-transaction`
- `sign-auth-entries`
- `assemble-for-enforcement`
- `enforce-simulation`
- `assemble-transaction`
- `envelope-signing-requirements`
- `sign-envelope`
- `send-transaction`
- `wrap-fee-bump`

Do not rename pipeline ids, step ids, or plugin targets casually. If one must
change, assume downstream plugins, tests, and docs need coordinated updates.

### 3. Plugins are runtime extension points, not ad hoc hooks

There are two main plugin patterns in the repo:

- Step-targeted plugins, such as `@colibri/plugin-fee-bump`, which targets the
  `send-transaction` step.
- Pipe-level plugins, such as `@colibri/plugin-channel-accounts`, which targets
  whole pipeline ids.

If you add or change plugin behavior:

- preserve the stable plugin id and target model
- keep plugin logic compatible with the owning pipeline contracts
- remember that plugin attachment points are public integration seams

### 4. High-level clients should build on the lower layers, not bypass them

Every package should pair granular building blocks with conveniences for common
consumer workflows. In React, start guides with complete provider/wallet/client
flows, preserving explicit overrides and the underlying client/pipeline
identity. Keep optional heavy dependencies behind feature subpaths. Convenience
must never silently sign, reconnect, broaden authority or retry transaction
submissions.

`Contract`, `StellarAssetContract`, SEP-10 helpers, and streamers are meant to
compose lower-level primitives. Avoid introducing a second orchestration path
that duplicates pipeline or process behavior unless there is a very strong
reason.

## Error Model

Colibri's typed error system is one of the most important repo-wide invariants.

Rules:

- Every library-owned stable error code must have one concrete, named subclass.
  Never emit different codes by repeatedly constructing a generic family class.
  Keep abstract family bases for shared metadata and `instanceof` handling.
  Existing public constructors may remain as deprecated compatibility/extension
  points; library implementation sites must instantiate concrete subclasses.
- Architecture tests must inventory every published package, reject missing or
  shared subclasses and reject generic coded-error construction at call sites.
- Prefer typed errors with stable codes over generic thrown `Error` instances.
- Public and reusable modules should expose a stable error namespace.
- Import a module's error namespace as `ERROR` (all caps), for example
  `import * as ERROR from "@/signer/local/error.ts"`, and refer to constructors
  as `ERROR.KEYPAIR_CANNOT_SIGN`. Use this convention in implementation and
  tests; do not abbreviate the namespace to `E`. Keep the native `Error` name
  available for JavaScript errors and preserve existing public error namespace
  exports. When a file needs multiple error domains, use descriptive aliases to
  distinguish the additional namespaces.
- Unexpected failures are generally wrapped into a typed error class rather than
  being allowed to leak as raw unknown exceptions.
- Structured metadata matters. Keep `meta`, `details`, `diagnostic`, and
  `source` useful.

Common patterns already used across the repo:

- A `Code` enum per error module.
- A base typed error class per domain or package.
- Concrete error subclasses per stable code.
- An exported registry such as `ERROR_PIPE_*`, `ERROR_*`, or `ERROR_BY_CODE`.
- Use of `assertRequiredArgs(...)` and `assert(...)` to fail with typed errors.
- Use of `ColibriError.fromUnknown(...)` or `ColibriError.unexpected(...)` when
  wrapping unknown failures.

Examples of the existing naming scheme:

- pipeline codes like `PIPE_INVC_*`, `PIPE_CLTX_*`, `PIPE_RFC_*`
- process codes like `BTX_*`, `SIM_*`, `STX_*`, `SAE_*`, `WFB_*`
- plugin codes like `PLG_FBP_*`, `PLG_CHA_*`

Do not replace these with untyped string messages or generic exceptions.

## Public API And Export Conventions

The repo consistently favors named exports and barrel entrypoints.

Observed conventions:

- no default exports in the published packages
- package entrypoints are `mod.ts`
- internal package entrypoints are usually `index.ts`
- internal imports generally use the package-local `@/` alias
- public entrypoints re-export named APIs from internal modules

When changing package exports:

- update the package `mod.ts`
- keep `deno.json` `exports` aligned
- ensure the package README still matches the exported API
- ensure `deno task check:jsr` still passes

Do not rewrite unrelated imports just to normalize style. Follow the style of
the package you are editing.

## Documentation Conventions

Public packages in this repo are documentation-heavy by design.

Observed conventions:

- public entrypoints and many public classes/functions use JSDoc
- module entrypoints often include `@module`
- many public APIs include `@example` blocks
- package READMEs explain installation, quick starts, and major concepts

Because CI runs `deno doc --lint` on package entrypoints:

- document new public exports
- keep existing doc comments accurate when behavior changes
- update documentation in the same change when a public API, default, error, CLI
  option, lifecycle, or pipeline behavior changes; documentation is required,
  not deferred release work

GitBook maintenance requirements:

- `docs/SUMMARY.md` must expose every content page. Preserve existing overview
  URLs when splitting long pages into scoped guides.
- Link concepts at the point of use. Whenever prose, a property/type table, a
  list, or an example explanation mentions a Colibri concept, API, tool, or
  configuration with its own page or section, link the mention to that canonical
  definition. A sidebar entry, earlier link elsewhere on the page, or final "See
  also" list does not replace these contextual links.
- Parent/overview pages must link every child guide in their body and explain
  when to use it. Every content page needs an incoming link from another content
  page, beyond SUMMARY. Use section anchors for a specific parameter or
  behavior; preserve existing headings/URLs when reorganizing content.
- Keep one canonical explanation of each shared concept. Other guides summarize
  only what their workflow needs and link to the definition instead of copying
  its parameter tables, policy, or full examples. Link related workflows in both
  directions when that helps readers continue their task.
- Keep code blocks runnable: put links in the adjacent explanation or parameter
  table, never Markdown syntax inside code. Distinguish Colibri APIs from native
  SDK names and application-defined variables; do not mechanically link
  ambiguous words to unrelated concepts. Review link labels and destinations for
  meaning.
- GitBook uses relative links within `docs/`; package READMEs and JSDoc must use
  destinations available to their published readers, such as the public guide or
  exact API reference. Repository-only relative paths are not published APIs.
- Teach one coherent developer task per guide: prerequisites, installation,
  visible SDK calls, configuration/units, results, failures and cleanup. Label
  incomplete fragments and their application-supplied inputs explicitly.
- Every published package and public module family needs guide coverage plus a
  link to its exact JSR API reference. Keep exhaustive references separate from
  tutorials; do not describe missing public API families as curated omissions.
- Add `<!-- deno-check -->` immediately before complete TypeScript examples so
  the repository checks their types against workspace APIs without executing
  network/Docker actions. Do not hide SDK usage in example-only abstractions.
- All declared error contexts are documented under `docs/reference/errors/`. Run
  `deno task docs:errors` after error-code changes; do not hand-edit those
  generated tables or the marked error-navigation block in SUMMARY.
- Run `deno task check:docs` for relative links/anchors, parent-child
  navigation, sidebar-only pages, error-reference freshness, package/version
  references, snippet syntax and complete examples. This runs in the existing CI
  quality job without changing coverage thresholds.
- Keep package READMEs consumer-facing; do not publish private project material
  or repository-only fixture instructions as package usage documentation.
- Documentation-only changes must not silently fix runtime behavior or bump
  package versions. Report source/design discrepancies for an explicit decision.

## Testing Conventions

The repo has clear naming and placement patterns for tests.

### Test file naming

- `*.unit.test.ts`: unit tests
- `*.integration.test.ts`: integration tests
- `*.testnet.integration.test.ts`: testnet-backed integration tests

Task behavior comes from these names:

- `test:unit` excludes both `*.integration.test.ts` and
  `*.testnet.integration.test.ts`
- `test:integration` excludes `*.unit.test.ts`

### Test organization

Use `@std/testing/bdd` with `describe`/`it` for test structure across the
workspace, including `test-tooling/quickstart/`.

If you touch older tests that still use plain `Deno.test(...)`, prefer migrating
them to BDD structure instead of adding more tests in the older style.

### Sanitizer settings

Long-lived network, timer-heavy, and some external-resource tests often use:

- `colibri-internal/tests/disable-sanitize-config.ts`

Use that existing pattern when a test genuinely needs sanitizer relaxation. Do
not disable sanitizers by default.

### `_internal/` is intentionally excluded from test discovery

Root test tasks use `--ignore='_*/'`, so directories such as `_internal/` are
not test-discovered directly.

Implications:

- `_internal/tests/*` is for fixtures and helpers, not for auto-discovered test
  entrypoints
- keep runnable tests in the package directories, not under `_internal/`

### Environment and external dependencies

Some integration tests require external dependencies:

- public RPC/network access
- Friendbot access
- Docker access for `test-tooling`
- public RPC and archive-RPC provider availability

If you add more environment-sensitive tests, document them.

## Package-Specific Notes

### Stable release and compatibility review

All public packages except Build Verification and the initial Contract Bindings
preview have graduated to independent 1.x release lines. Build Verification
remains 0.x. Read `docs/getting-started/compatibility.md` and
`_tools/releases/README.md` before changing public types, signer/class extension
points, IDs, plugin lifecycle, errors, defaults, runtime support, or native
Stellar SDK interoperability.

- Record reviewed cumulative release intent in `_tools/releases/plan.json`.
  Calculate versions from fetched `origin/main`, not the current edited version.
- Use `release:plan`, `release:apply`, and `release:check`; do not apply an
  unscoped workspace bump or infer compatibility from commit subjects.
- Keep existing compatible Core minimum ranges unless a fix or new API requires
  raising them. A compatible Core release alone does not require plugin bumps.
- Review public declaration changes and update the API snapshot intentionally.
  Preserve `_tools/consumers/v1/` fixtures; do not edit away a regression.
- Run native SDK/custom signer/plugin checks against supported minimum/current
  integrations. Browser bundling is not browser execution, and dnt test
  artifacts are not JSR's published distribution.
- Keep the 100% aggregate and Codecov coverage gates, CRAP 15, architecture, and
  full package integration checks. Do not count consumer fixtures as coverage
  padding.
- Current-major compatibility is required. Older-major backports or adapters
  need a separate user decision; do not introduce a standing LTS policy.

### `contract-bindings/`

Keep source and colocated tests grouped by responsibility:

- `src/cli/`: argument parsing, prompts and CLI orchestration.
- `src/generation/`: portable rendering, ABI type mapping and package scaffolds.
- `src/source/`: spec loading from Wasm and network sources.
- `src/output/`: filesystem writing and regeneration safeguards.
- `src/types.ts` and `src/error.ts`: shared package contracts and errors.

The package root `mod.ts` remains portable; `cli.ts` exposes the Deno-only CLI
and writer. Generation must not import CLI, source loading or filesystem output.

### `core/`

This is the package that defines most repo-wide architectural rules.

Keep these invariants:

- `NetworkConfig`, accounts, signers, helpers, processes, steps, pipelines, and
  clients are designed to compose cleanly.
- `Contract` owns `invokePipe` and `readPipe`; higher-level clients such as
  `StellarAssetContract` build on top of it.
- shared pipeline connectors use `convee` runtime context and step snapshots; do
  not invent a parallel state-passing mechanism.
- plugin attachment points are intentional and stable.

Soroban helpers live in `core/soroban-types/`, organized into `values/`
(validated instances), `codecs/` (runtime validation and XDR conversion), and
`types/` (the `SorobanType` namespace and input derivation). Each directory has
an explicitly exported `index.ts` with module documentation and an example. Keep
codec rules separate from value wrapper classes. Contract argument/result
integration belongs in `core/contract/encoding/`; the Soroban implementation
must not initialize contract clients or pipelines. Type-only value/codec
references are allowed; runtime dependency cycles are not. The public
`@colibri/core/values` entrypoint remains supported.

If you change `core/`, consider ripple effects on all dependent packages.

### `react/`

Keep `mod.ts` as the only root TypeScript file. Put every additional public
entrypoint in its feature directory under `src/`, and map the stable package
subpath to that directory's `index.ts` in `deno.json`. Group implementations and
unit tests by context: provider/config/connection, queries, RPC, accounts,
assets, contracts, transactions, wallets/signers, discovery, WebAuth/sessions,
events and identicons. Cross-feature application tests belong in `src/tests/`.
Do not recreate flat lists of feature files at the package root or `src/`. Keep
vendor-specific adapters under `src/ecosystem/<vendor>/` with their own public
entrypoints. General wallet/provider code must not import ecosystem adapters.
Derive vendor API types from supported upstream SDKs; keep their runtime
initialization and wallet/module selection application-owned. Run
`check:wallets` and installed browser consumers after adapter changes.

The README includes the public API, inputs/results/lifetimes and idiomatic TSX
examples. Mark complete snippets with `<!-- deno-check -->`. The checker uses a
package README's dependency scope; GitBook examples can select the same scope
with `<!-- deno-check @colibri/react -->`. TSX is syntax-checked and complete
examples are type-checked alongside ordinary TypeScript examples.

### `webauth/`

Keep the split between:

- shared routing, transport, token, and typed-error plumbing
- protocol-specific challenge parsing and verification
- explicit SEP-10 and SEP-45 client lifecycles
- contract authorization, simulation, and footprint validation

This package relies on `@colibri/core` for shared primitives. Keep the protocol
engines separate behind the unified client and preserve deterministic
account-type routing without fallback.

### `rpc-streamer/`

Preserve the architecture:

- `RPCStreamer<T>` is the reusable generic engine
- event and ledger streamers are thin variants built on top
- live ingestion and archive ingestion are explicit, separate concepts

Do not hard-wire variant-specific logic into the generic streamer unless it is a
true cross-variant concern.

### `plugins/fee-bump/`

Important local rules:

- this plugin targets the `send-transaction` step, not whole pipelines
- it wraps the transaction via an internal fee-bump pipeline
- the behavior is tightly coupled to stable step ids from `@colibri/core`

If you change its target or wrapping behavior, expect downstream breakage.

### `plugins/channel-accounts/`

Important local rules:

- this is a pipe-level plugin, not a step-level one
- it supports `ClassicTransactionPipeline` and `InvokeContractPipeline`
- it allocates a pooled channel on input and must release it on both success and
  error paths
- zero-balance channels are often paired with fee-bump sponsorship

Be especially careful with allocation/release correctness and failure cleanup.

### `test-tooling/`

See `test-tooling/AGENTS.md` for package-specific instructions. That package has
meaningfully different runtime assumptions from the rest of the workspace.

## Internal Contracts And Fixtures

`_internal/contracts/*` contains Rust Soroban contracts used as fixtures and
test harnesses.

Important related files:

- `_internal/contracts/fungible-token/*`
- `_internal/contracts/types-harness/*`
- `_internal/tests/compiled-contracts/*`
- `_internal/tests/specs/*`

Implications:

- compiled `.wasm` files in `_internal/tests/compiled-contracts/` are checked-in
  fixtures used by integration tests
- embedded `Spec(...)` constants in `_internal/tests/specs/` are also used by
  tests
- if a contract ABI or fixture changes, keep the Rust source, compiled wasm, and
  matching test specs in sync

Contract build helpers exist in the package `Makefile`s and use
`stellar contract build`.

## Lint And Style Notes

The repo largely follows Deno/TypeScript defaults plus a few local conventions:

- package-local imports prefer `@/`
- named exports are standard
- public APIs are documented
- comments should explain non-obvious behavior, not restate code

There are also custom lint rules in:

- `_tools/lint/enum-requires-own-file.ts`
- `_tools/lint/no-relative-imports.ts`

The enum rule is currently wired into:

- `core/deno.json`
- `react/deno.json`
- `test-tooling/deno.json`

It requires enums with more than 50 members to live alone in their file. If you
add or expand large enums in those packages, keep that rule in mind.

The no-relative-imports rule applies across every published package, including
its tests. Use the package-local `@/` alias for imports within a package and a
configured package alias for cross-package imports. Repository-only `_internal`
and `_tools` files remain outside that package boundary.

## Change Checklist

Before finishing a change, check the relevant subset of this list:

- Did you preserve the process/step/connector/pipeline boundaries?
- Did you keep stable step ids, pipeline ids, and plugin targets intact?
- Did you preserve the typed error model and stable codes?
- Did you update public docs and examples when public APIs changed?
- Did you update package entrypoints when exports changed?
- Did you run at least `deno lint`, `deno task check`, and the relevant tests?
- If you changed integration-heavy behavior, did you run the relevant
  integration tests?
- If you changed internal Rust contract fixtures, did you sync wasm/spec
  artifacts too?

## Commit Hygiene

When creating commits for this repository:

- Never add yourself to the list of commit co-authors.
- Never mention yourself in commit messages in any way, including
  `Generated by`, AI tool references, or tool links.
