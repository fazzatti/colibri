# Consumer compatibility checks

These fixtures test installed/public APIs, not repository-private paths. They
are additional compatibility evidence and do not contribute package coverage.
Use Deno 2.9.6 and Rust 1.96.0 for preparation, with a supported Node runtime
and npm available. `deno task check:consumers --browsers` runs the local source,
packaging, Node, and browser path. CI calls
`.github/workflows/compatibility.yml` to group parallel jobs under
`compatibility / <runtime or concern>`. The existing required `compatibility`
check and final `test` gate require the entire group to pass.

| Task                                         | Evidence                                                                                                                                    |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `check:consumers:deno`                       | All public entrypoints and preserved consumers on Deno 2.7.11/2.9.6                                                                         |
| `prepare:consumers <directory>`              | Portable dnt tarballs plus a second set with JSR fast-check declarations, prepared once per selected SDK                                    |
| `check:consumers:npm <directory>`            | Installed artifacts compiled with TS 5.9.3/6.0.3 and executed on Node 22.12.0, patched 22.x, or 24.x                                        |
| `check:consumers:npm <directory> --browsers` | The same consumer bundled without Node polyfills and executed in real Chromium, Firefox, and WebKit                                         |
| `check:consumers:dependencies`               | Candidate dependent packages with minimum available compatible Core release trees, and compatible historical dependents with candidate Core |
| `check:consumers:published`                  | Actual newly published JSR modules and JSR-generated npm distributions                                                                      |

`STELLAR_SDK_VERSION` selects exact `17.2.1` or a freshly resolved compatible
17.x range. Preparation records the resolved SDK in `manifest.json`; installed
lanes reuse it. `TYPESCRIPT_VERSION` selects 5.9.3 or 6.0.3 for npm consumers.
Browser engines are pinned through Playwright 1.61.0 and their actual versions
are logged. Minimum runtime lanes are compatibility fixtures, not recommended
security patch levels for applications.

The installed ledger examples cover both the default Rust Wasm and a
[caller-provided build](../testkit/examples/custom.ts). The browser fixture
serves the binary from the installed package with `application/wasm` and checks
the default URL and a separate streaming compile. Published consumers also run
the portable ledger examples against JSR and its npm distribution.

Browser consumers require the fixture's explicit completion signal. Page errors
fail immediately with the original error instead of waiting for that signal's
30-second timeout; navigation failures and missing signals still fail. Pages,
browsers and the loopback server are closed after success or failure.
`deno task test:browser-runner` covers this behavior in real Chromium, including
immediate/asynchronous exceptions, missing completion and failed navigation. Run
it after installing the pinned Playwright Chromium binary. CI runs it in the
browser job after browser installation and checks.

## CI organization

`check:consumers:ci plan <directory>` resolves `17.2.1` and `^17.2.1` once and
records both selections in `plan.json`. Identical resolved versions share a
single set of artifacts and scenarios. When the compatible range resolves a
newer version, both versions receive the complete matrix automatically: six
Node/TypeScript combinations, two Deno runtimes, all three browsers,
preparation, and released-Core checks. Production bundle baselines remain pinned
to 17.2.1.

Each named phase runs with the runtime installed in its own job. The runner
verifies the actual Deno/Node version before executing it. Examples:

```sh
deno task check:consumers:ci plan /tmp/colibri-compatibility
deno task check:consumers:ci prepare /tmp/colibri-compatibility
deno task check:consumers:ci node-24 /tmp/colibri-compatibility
```

Use a fresh directory for a new plan. Run Node phases with Deno 2.9.6 and the
requested Node version on PATH. Deno phases use their exact named runtime. Other
phases are `jsr-declarations`, `dependencies`, `deno-2.7.11`, `deno-2.9.6`,
`node-22.12.0`, `node-22`, `browsers`, `bundles`, and `browser-runner`.

`check:consumers:ci summary <directory>` produces a table of every expected
scenario, its result and duration. It fails for failed, missing or invalid
results, so a skipped phase cannot produce a green check. Failed cases do not
prevent the other cases in that phase from running, and parallel matrix jobs use
`fail-fast: false`. A failed preparation blocks its artifact consumers but not
the independent source checks. Cancellation still stops active work. The
`compatibility-results` artifact retains the plan, summary, individual logs and
JSON results for seven days. Production bundle evidence remains a separate
artifact. `test:compatibility-runner` exercises deduplication, runtime checks,
subprocess failures, continued execution and incomplete-result detection.

The reusable workflow has these dependencies:

- **Plan and guards:** validate the runner and frozen fixture, resolve SDK
  selections once, and upload the resolution plan.
- **Prepare packages:** build the dnt and JSR-declaration artifacts once per
  distinct SDK. Only this job installs Rust and builds the declaration emitter.
  Portable tarballs, fixtures and manifests are packed together and passed to
  other runners; they are never published to a package registry.
- **Source jobs:** released-Core ranges and each Deno runtime run independently
  after planning, alongside artifact preparation.
- **Installed jobs:** JSR declarations, each Node runtime, all three browsers,
  and production bundles run in parallel using the same prepared artifacts. Each
  Node and declaration job retains both supported TypeScript versions.
- **Complete matrix:** merge disjoint case logs/results and reject missing,
  corrupt or failed cases. Also require every upstream job to succeed, so a
  setup, upload or download failure cannot be hidden by passing case records.
  This runs even after upstream failures. The parent workflow retains its
  original required `compatibility` and `test` check names.

Within a phase, up to four isolated cases run concurrently. Browser cases stay
sequential within their runner because Playwright installs Linux system
packages; the separate bundle runner can install its browsers independently.
Browser failure diagnostics run in the browser job after installation, including
when a consumer fails. Each producing job uploads uniquely named diagnostics;
the complete matrix publishes the consolidated `compatibility-results` artifact.
Per-case durations overlap and do not represent total workflow elapsed time.
Regression tests check the workflow against the complete scenario inventory,
runtime selections, artifact dependencies and required failure gates. Package
tests, coverage and CRAP remain independent; consumer fixtures do not contribute
implementation coverage.

The bundle fixture/version regression check runs before artifact preparation, so
a stale candidate version in the frozen dependency fixture fails before the
expensive matrix starts. The full frozen-lock, size, isolation and browser
checks still run later.

## Preserved consumers

`v1/smoke.ts` verifies native `Asset`, `Operation`, `Transaction`, `Spec`, and
`Server` interoperability, real signatures, binary handling, markets,
predicates, streamers, package imports, and SVG/PNG rendering.
`v1/extensions.ts` implements a consumer-owned signer and Contract subclass,
builds and signs a real transaction through callable Colibri steps,
attaches/removes a targeted Convee plugin, and checks stable error identity/code
and fee/sequence semantics. No RPC submission or mocked protocol behavior is
involved in these offline consumers.

`keypair-signer.ts` adapts native keypairs explicitly for signing through
callable Core steps, verifies envelope signatures and exact native Soroban
authorization XDR, and checks public-only keypair errors and caller ownership
after disposal. It runs in the isolated Deno, installed Node, and browser lanes.

Do not rewrite these consumers to make a later breaking candidate pass. Add new
fixtures for newly introduced APIs; discuss intentional major changes
explicitly.

Source graphs use explicit scoped import maps with **no workspace members**.
Both the bare and `jsr:` Core aliases bind to the selected Core source, and
package-specific SDK aliases are overridden consistently. Package files are
copied into disposable directories without tests, internal fixtures, tools, or
node_modules. npm artifacts retain Core and Convee as shared dependencies; they
do not embed private copies of those runtime/type identities.

## Node recorder compatibility

The installed Node lanes also execute `_tools/recorder/node-consumer.mjs`
through the recorder's public npm entrypoints. Real `node:test` workers exercise
concurrent files, hooks, failures, skipped tests, timeouts, contract/pipeline
observation, artifact generation and aggregation. The same fixture runs against
dnt and JSR-declaration artifacts. It does not launch Deno or submit
transactions. The root Docker harness and Deno BDD adapter remain outside this
portable graph; the Node adapter, shared recorder, report and CLI are included.

## Minimum dependency and historical checks

Fetch all release tags. For each declared Core dependency, the checker selects
the oldest available compatible Core tag (or this candidate if it is the first
compatible release). It checks the entire dependent package and executes its
public entrypoints plus the preserved Core extension consumer. It then tests the
earliest historical dependent release whose manifest accepts candidate Core.
Each graph selects its own exact source tree and original root dependency
settings, rather than silently binding everything to workspace Core.

The first 1.0 release has no prior compatible 1.x artifacts. This bootstrap is
reported explicitly; historical lanes start using `core-1.0.0` and the matching
package tags once published. Missing/failing required release trees are errors,
not a reason to silently use current source. These source-tree checks
complement, but do not replace, registry distribution checks.

## Pre-publication declaration checks

`prepare:consumers` builds two sets of artifacts. The original dnt artifacts
exercise TypeScript compiler output. The `jsr-declarations-*` archives retain
that runtime JavaScript but replace **all** declarations with output from
`deno_graph` 0.111.0 and `deno_ast` 0.53.2, pinned with Cargo.lock. Missing JSR
output never falls back to dnt declarations. No test artifact is published.

The small Rust emitter uses the same fast-check declaration engine used by
[JSR's npm emitter](https://github.com/jsr-io/jsr/blob/main/api/src/npm/emit.rs).
Deno resolves the candidate graph; the harness rewrites package imports for
installed consumers without changing emitted types. `CARGO_TARGET_DIR` can
relocate its build cache. CI pins Rust 1.96.0 and caches the build.

```sh
deno task test:declarations
deno task prepare:consumers /tmp/colibri-consumers
deno task check:consumers:npm /tmp/colibri-consumers --jsr-declarations
```

The `jsr-declarations` phase compiles these artifacts with both supported
TypeScript versions on Node 24 and executes all consumers, including generated
bindings packages with and without Core convenience exports. Both presets build
with TypeScript and execute through their npm exports; the omitted `/colibri`
subpath must fail resolution. The portable renderer smoke consumer also checks
the disabled mode in Deno, Node and browser lanes. This is a named job in the
compatibility group. Publishing repeats the candidate declaration check before
`deno publish`.

`strkey.ts` checks all 18 encode/decode helpers through both public entrypoints,
exact SDK parameters and branded outputs, rejection of invalid inputs, shared
runtime identity and native encoding/decoding round trips. The harness
regression test verifies the pinned engine reproduces dropped spread members and
that an explicit public annotation fixes the compile failure. An `any`
substitution must also fail the consumer test.

`manifest.json` records the generator versions. `declaration-diagnostics.json`
retains the engine's nonfatal declaration diagnostics, as JSR may emit
incomplete or `any` types for some inferred expressions. Graph and fast-check
failures abort preparation; installed consumer type assertions are the
compatibility gate. This does not establish exact hosted tarball parity or
completeness of every public type. Engine upgrades require reviewing the
regression and consumer tests. The actual registry check remains necessary
because JSR's hosted transformer and npm tarball revision can differ from the
pinned local engine.

## Distribution and runtime limits

dnt tarballs are CI artifacts only, never published packages. They are shared
between compatibility jobs as temporary GitHub Actions artifacts, never uploaded
to JSR/npm. The publish workflow runs a separate check against real JSR modules
and JSR-generated npm tarballs after publication, using the same consumer
fixture inventory. It retains `package-lock.json` (resolved URLs and integrity
hashes) and installed package versions/JSR revisions before compilation,
including on a compile failure. Use `--evidence <directory>` to select the
artifact destination. To validate that tool using an already published baseline,
run `check:consumers:published --versions-from-ref origin/main`.

The npm registry check imports canonical `@jsr/colibri__…` package names to
avoid alias-induced duplicate installations. Fixture preparation parses
TypeScript and rewrites module specifiers only (imports, re-exports, import
types and literal dynamic imports). Assertions, string literal types, comments
and generated-code examples retain their original text. The same rewriter
handles SDK and npm fixture aliases in candidate checks.
`test:compatibility-runner` covers this boundary, including the real bindings
README assertion. Applications using aliases should inspect their dependency
graph; JSR recommends pnpm where npm deduplication is problematic. See
[JSR npm compatibility](https://jsr.io/docs/npm-compatibility).

Build Verification and Test Tooling remain Deno/Docker packages for this support
policy. All their public entrypoints are type-checked; normal integration suites
validate Docker/network execution. Browser-capable classification is explicit in
`environment.ts`, not inferred from a successful Deno type check.

Contract Bindings adds a portable renderer and a Deno-only `/cli` subpath. The
CLI is checked in the Deno source lane and excluded from npm artifacts. Node
lanes also generate an npm client package, install dependencies, compile
ESM/declarations, execute a native SDK/Core identity check, and pack it. The
generated package substitutes the candidate Core test tarball for the otherwise
unchanged JSR npm alias, so it checks the proposed release rather than an
already published Core version.

## React consumers

`react-smoke.ts` uses the public React entrypoints with an application-owned
QueryClient. It verifies a disconnected SSR snapshot, shared cached bigint data,
client hydration into the connected state without recoverable errors, and an SVG
identicon. Node runs its SSR/cache branch; all three real browsers also run
hydration. The wallet is an injected fixture and makes no external prompts.

`react-browser.ts` mounts an application under React StrictMode. Playwright
drives its buttons through `react-browser.mjs` in Chromium, Firefox and WebKit;
the native SDK talks over HTTP to a deterministic local RPC fixture. These
journeys run in the existing required compatibility/browser phase:

| Boundary     | Assertions                                                                                                                                                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connection   | No mount-time prompts; pending/disabled UI; rejected permission; exactly one wallet subscription; account/network changes invalidate authority; disconnect notifications release observers and cannot silently reconnect. |
| Signing      | Explicit user action; global mutation retries cannot repeat a rejected signature; approval after disconnect is discarded.                                                                                                 |
| Queries      | Absent inputs stay idle; two observers share an HTTP request and error; manual retry recovers both; changing provider scope fetches independently.                                                                        |
| Transactions | NOT_FOUND remains pending; default polling observes native parsed SUCCESS/FAILED responses, then stops; unmount stops pending polling.                                                                                    |
| WebAuth      | Authentication updates shared session state; credentials stay out of DOM, local/session storage and dehydrated caches; disconnect clears the session.                                                                     |
| Cleanup      | Unmount removes rendered controls, wallet listeners and polling. Browser page errors or interaction assertions fail the run even if other fixtures signaled completion.                                                   |

The wallet and authentication exchange are controlled fixtures, not live
extensions or an anchor service. The transport, installed SDK, React DOM,
TanStack Query, browser timers and storage are real. Deno DOM unit tests cover
failure paths and inputs; polling must also run in browsers because TanStack
Query detects server mode when loaded before the Deno DOM harness.

The separate `react/src/tests/application.integration.test.ts` runs the mounted
React application against Docker-backed local Stellar: deployment, generated and
standalone reads, simulation, both transaction pipelines, events and disconnect.
Run the whole React package and collect coverage with:

```sh
deno test -A --clean --coverage=/tmp/colibri-react-coverage react
deno coverage /tmp/colibri-react-coverage
deno task prepare:consumers /tmp/colibri-consumers
deno task check:consumers:npm /tmp/colibri-consumers --jsr-declarations --browsers
deno task test:browser-runner
```

The Deno DOM harness assigns browser globals so CommonJS React DOM sees them on
Deno 2.7.11 as well as 2.9.6. It explicitly selects Node declarations for
jsdom's wildcard type dependency; fresh caches must pass the full workspace type
check.

Filter coverage to `react/` when reporting this package: aggregate workspace
coverage does not establish React coverage, and browser consumer fixtures do not
contribute to Deno implementation coverage. Keep the existing implementation
target, CRAP gate and Codecov policy unchanged.

Artifact preparation orders packages by their declared Colibri dependencies,
maps public subpaths and pins every direct SDK dependency to the selected test
lane. This avoids duplicate SDK private types while preserving the declared
Colibri ranges in the temporary artifacts. `COLIBRI_CONSUMER_KEEP_SOURCE=1`
retains the disposable source tree for diagnostics; the default removes it.

## Wallet ecosystem compatibility

`deno task check:wallets` resolves the minimum and newest compatible Freighter
6.x / Wallets Kit 2.x versions declared by React and type-checks the public
adapters against their actual SDK exports in isolated package graphs. Identical
resolved lanes are checked once. Failures propagate to workspace quality CI.

`wallets.ts` also runs in installed declaration consumers. In real browsers it
initializes the actual Kit SDK with an offline fixture module, verifies an
envelope signature and account/module events, and releases the connection. This
exercises upstream SDK machinery, not a live extension or wallet service.
Adapter-only bundle probes forbid retained vendor runtimes, Preact and wallet
UI.

React artifact preparation also checks every source module marked
`"use client"`: the directive must precede all imports in source and remain the
first statement in emitted ESM. This guards client boundaries before installing
the tarballs.
