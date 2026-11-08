# Run and aggregate recorded tests

[Recorder overview and shared configuration](../recorder.md#configure-once).

Create the shared `tests/recording.ts` configuration from the overview, then
choose your runner below. Each worker writes its own journal; the CLI combines
them and reconciles final runner outcomes.

## Node and npm

Install the same package with `npx jsr add @colibri/test-tooling`. Node 22.12+
and Node 24 use `@colibri/test-tooling/recorder/node`, with no Deno executable.
Both adapters share capture settings, observers, profiling, sanitization,
limits, journals, aggregation and HTML reports. Their BDD registrations follow
their native runner: `node:test` on Node and `@std/testing/bdd` on Deno. Node
supports concurrent tests, `only`, `skip`, `todo`, callback-style tests and
native hook options; `ignore` aliases `skip`, and `beforeAll`/`afterAll` also
have Node's `before`/`after` aliases. Node suites use nested callbacks rather
than Deno's flat `TestSuite` argument syntax. Jest/Vitest adapters are not
included.

For TypeScript consumers, install `@types/node` and include `"node"` in your
`compilerOptions.types` (TypeScript 6 requires explicit selection).

Save these three files (JavaScript ESM needs no TypeScript loader):

```js
// tests/recording.mjs
import { TestRecorder } from "@colibri/test-tooling/recorder/node";
export const recorder = new TestRecorder({
  capture: "details",
  events: "full",
  authorization: { level: "full", signatures: false },
  profiling: { timings: true, resources: true, fees: true },
  output: {
    json: { directory: "./artifacts/colibri" },
    html: true,
    summary: true,
  },
});
```

```js
// tests/example.test.mjs
import assert from "node:assert/strict";
import { recorder } from "./recording.mjs";
const { describe, it, observer } = recorder.recordTests(import.meta.url);
describe("Example", () => {
  it("captures a result", () => {
    const value = observer.capture(() => 7n);
    assert.equal(value, 7n);
  });
});
```

```js
// recorder.mjs — the same CLI API supports run and aggregate.
import { main } from "@colibri/test-tooling/recorder/cli";
process.exitCode = await main(process.argv.slice(2));
```

```sh
node recorder.mjs run --config=tests/recording.mjs -- tests/example.test.mjs
node recorder.mjs aggregate artifacts/colibri/<run-id> --html
```

An npm `test:record` script can contain the first command. Arguments after `--`
are passed to Node's native runner, including `--test-concurrency` and
`--test-name-pattern`. For TypeScript, configure the loader supported by your
Node version (for example `--import=tsx` with an application-installed loader).
The configuration module uses the CLI process's loader; tests use the child
runner's arguments. The recorder owns `--test-reporter` and its destinations;
watch mode and disabled file isolation are rejected so a run has one final
result. Existing stdout/stderr remain visible through Node's normal reporter.

Node writes `runner.node.jsonl` instead of Deno's `runner.junit.xml`. Both
produce the same report schema, separate observed callback status from final
runner status, aggregate after test failures, and preserve the runner's exit
code. In particular, a passing body followed by failing teardown stays failed.
Files with identical suite/test names are reconciled by worker file and full
path. Ambiguous names within one file remain unknown, not guessed.

## Run and aggregate

```sh
deno run -A jsr:@colibri/test-tooling/recorder/cli run \
  --config=tests/recording.ts -- -A --parallel tests
```

The configuration module must export `recorder`. Arguments after `--` go to
`deno test`; the recorder owns `--junit-path`. Child tests need environment and
artifact-write permissions (`-A` above is appropriate for trusted local tests).
The runner preserves Deno's exit code and aggregates even when tests fail. A
reporting failure cannot turn a failed run into a successful command.

```text
artifacts/colibri/<run-id>/
  manifest.json
  runner.junit.xml
  fragments/<runtime-id>.jsonl
  report.json
  report.html
```

Fragments use independent random IDs and sequential events; workers never append
to a shared file. Registration and test/hook boundaries flush evidence,
including files containing only ignored tests. Abrupt termination may lose the
current observation; missing completion or a truncated journal is visible as
incomplete. Files from different runs or broken event sequences are rejected.

Rebuild after downloading CI artifacts, without rerunning transactions:

```sh
deno run -A jsr:@colibri/test-tooling/recorder/cli aggregate \
  artifacts/colibri/<run-id> --html
```

Upload the entire run directory in an `always()` CI step. The HTML embeds its
data, styles and scripts, opens directly from disk, and makes no network
requests.
