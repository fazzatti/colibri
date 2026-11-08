# Record test evidence

The recorder observes Colibri contract clients and transaction pipelines. It
keeps transaction outcomes separate from test outcomes, captures optional
authorization and profiling data, and produces JSON plus an optional standalone
HTML report. Recorder entrypoints do not import Docker or start a ledger.

API references:
[portable recorder](https://jsr.io/@colibri/test-tooling/doc/recorder),
[Deno adapter](https://jsr.io/@colibri/test-tooling/doc/recorder/deno),
[Node adapter](https://jsr.io/@colibri/test-tooling/doc/recorder/node),
[reports](https://jsr.io/@colibri/test-tooling/doc/recorder/report), and
[CLI](https://jsr.io/@colibri/test-tooling/doc/recorder/cli).

Use it with [Env](env.md) or [Quickstart](quick-start.md), or with an existing
network test. Recording observes your selected execution; it does not select the
ledger or sign a transaction for you.

## Configure once

After [installing Test Tooling](../test-tooling.md), save this complete shared
configuration as `tests/recording.ts`. Each test-file worker imports its own
instance; the CLI supplies a common run ID and combines the resulting journals.

<!-- deno-check -->

```ts
import { TestRecorder } from "@colibri/test-tooling/recorder/deno";

export const recorder = new TestRecorder({
  capture: "details",
  events: "full",
  authorization: { level: "full", signatures: false },
  profiling: { timings: true, resources: true, fees: true },
  output: {
    summary: true,
    json: { directory: "./artifacts/colibri" },
    html: true,
  },
});
```

For direct use without output configuration, collection stays in memory. The CLI
uses temporary fragments for aggregation and removes them when neither JSON nor
HTML is retained. `recorder.report()` returns a defensive snapshot. Use the CLI
for final runner results and HTML; ordinary `deno test` plus JSON configuration
writes fragments only.

## Guides

1. [Observe clients and pipelines](recorder/observation.md) in your existing
   tests while preserving the original client and callable pipeline.
2. [Run and aggregate](recorder/runners.md) with Deno or Node, retaining runner
   failures separately from observed callback results.
3. [Read and render reports](recorder/reports.md) to inspect evidence or build
   offline HTML programmatically.
4. [Capture events, resources and fees](recorder/profiling.md) when you need
   more than outcomes, with explicit collection limits and measurement meanings.

## Try the report locally

From a Colibri checkout, run `deno task test:recorder:demo`. It uses real
Colibri read pipelines with explicitly stubbed RPC responses; no network calls
or funded accounts are needed. Open the printed `report.html` path to inspect
three resource budget samples, an expected error, and an ignored test.

## Inspect Colibri's full suite

In a Colibri checkout, normal `test`, `test:unit`, `test:integration`, and
`test:file` tasks run without recorder artifacts. Coverage remains independent.
For evidence, use `deno task test:record <test-paths>`; it runs the selected
tests and generates the configured JSON/HTML automatically. Use
`deno task test:record --ignore='_*/'` for the complete suite, including its
existing Docker/network integrations. Serial execution avoids concurrent
requests to the shared Mainnet archive provider.

Recording must happen during execution. Running an aggregation command later
cannot recover evidence that was never captured. Normal pull-request CI also
runs without recording; manually enable **record_evidence** to upload each
shard's evidence and the combined `colibri-test-evidence` artifact. Download
that artifact and open `report.html`; `sources.json` lists its runs. Failed,
missing and incomplete results remain visible. Recorded durations include
observation overhead. Helper tests have results but no transaction profile
unless they execute an attached pipeline.

## Node and npm

Use the native Node runner adapter and the shared CLI without a Deno executable.
See the [node and npm guide](recorder/runners.md#node-and-npm).

## Observe clients and pipelines

Attach an observer to normal clients and pipelines; keep application signing and
submission explicit. See the
[observe clients and pipelines guide](recorder/observation.md#observe-clients-and-pipelines).

## Run and aggregate

Record during execution, then aggregate per-worker journals and final runner
outcomes. See the
[run and aggregate guide](recorder/runners.md#run-and-aggregate).

## Read the HTML report

Explore test outcomes, pipeline stages and captured measurements in the
standalone report. See the
[read the html report guide](recorder/reports.md#read-the-html-report).

## Capture and profiling options

Choose detail, event, authorization and profiling levels and understand their
limits. See the
[capture and profiling options guide](recorder/profiling.md#capture-and-profiling-options).

## Events, rent and ledger changes

Keep simulation estimates separate from confirmed events, fees and ledger
changes. See the
[events, rent and ledger changes guide](recorder/profiling.md#events-rent-and-ledger-changes).

## Observation boundaries

Understand attribution, recovered errors, timings and evidence that hooks cannot
observe. See the
[observation boundaries guide](recorder/observation.md#observation-boundaries).

## Render and summarize reports programmatically

Use the portable report API with in-memory evidence or complete journals. See
the
[render and summarize reports programmatically guide](recorder/reports.md#render-and-summarize-reports-programmatically).

### Artifact and asynchronous boundaries

The [report API guide](recorder/reports.md#artifact-and-asynchronous-boundaries)
explains malformed artifacts and asynchronous observations.
