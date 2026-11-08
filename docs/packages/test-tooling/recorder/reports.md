# Read and render reports

[Recorder overview and shared configuration](../recorder.md#configure-once).

## Read the HTML report

**Summary** is the initial view. It shows counts and a file table organized by
relative directories. Clicking anywhere on a context row expands or collapses
its children in place; clicking a file opens its tests in Evidence. Run
completeness and runner exit codes remain separate from selected test counts,
including consolidated runs with reruns.

**Evidence** uses the sidebar for folders and files. Folder rows only expand or
collapse; there are no separate directory pages or duplicate “View” links.
Single-child directory chains are combined. Files use a file icon, test cases
use a test-tube icon, and setup/teardown hooks use entering/leaving arrows, and
the selected file has a filled highlight. With no file selected, the main panel
shows a flat, searchable file table with full relative paths and result counts.

Inside a file, suite rows expand inline to reveal tests and shared setup or
teardown. Select a test for its chronological captured observations, then a
pipeline call for its details. Overview and hashes stay visible above five tabs:
**Measurements**, **Pipeline stages**, **Inputs and results**,
**Authorization**, and **Events**. Measurements contains timing, resources, fees
and ledger effects, including their detailed captured payloads. The tab bar
remains reachable while scrolling long evidence. Inputs/results and
authorization open their main payload immediately; additional payloads remain
expandable. Arrow keys and Home/End switch tabs, and the selected tab persists
in the offline URL and browser history. Opening another call starts on Pipeline
stages. File, test and call lists are paginated without a fixed record limit.
Hash copy buttons briefly change to **Copied**. If the clipboard is unavailable,
a message beside that hash explains how to copy the selected text manually. Copy
feedback does not carry across report views. Valid transaction hashes link to
Stellar Expert when the recorded network passphrase exactly matches Testnet or
Mainnet; custom networks remain plain text. Method/operations appears directly
after Kind and includes both the Stellar operation and method, or the WASM
upload, contract deployment, restore or TTL-extension subtype.

The Events tab filters payloads by type (contract, system, or diagnostic/
unsuccessful), contract ID, and confirmed execution versus simulation. Filters
combine, survive reload/back navigation, and reset when opening a different
call. Counts show the number of matching captured payloads alongside original
collection totals; omitted payloads cannot be recovered by filtering. Confirmed
and simulated collections remain separate, including in empty results.

Clear context sits immediately beside the current breadcrumb. Breadcrumbs and
browser Back/Forward preserve your location. The URL fragment records the
current selection and filters, including when the HTML opens from disk. Search
accepts test/file names, contract IDs and hashes. Test outcome, pipeline outcome
and chain outcome are independent filters; an expected failed pipeline call can
belong to a passing test. Client/method filters and context apply across all
three report views.

**Profiling** opens with **Individual pipeline calls**. Each row represents one
observed pipeline invocation, not one test or necessarily one submitted
transaction. A read can simulate without submitting; an invoke can simulate,
sign and submit; a classic call can contain several Stellar operations.

Timing, resources and fees appear together: duration, instruction budget,
read-only/read-write entries, disk read/write bytes, simulation minimum resource
fee, confirmed fee charged and rent, confirmed/simulated event counts, confirmed
created/updated/removed/restored entry counts and TTL extensions, plus simulated
created entries and TTL extensions. Every measurement heading sorts its column,
and its min/max fields filter individual calls. Numeric filters apply only in
Profiling and remain in the URL. Missing values stay unavailable, sort last in
either direction and are excluded when a range is active. Invalid or reversed
ranges show a correction message. **Clear filters** also clears these ranges.
The table scrolls horizontally with sticky headings and a fixed call column.
Pipeline and chain outcomes have separate columns.

**Compare repeated calls** is an optional aggregate view. Groups keep file,
network, client label, contract, method, kind, operation sequence and
pipeline/chain outcomes distinct. Enable **Group across files** explicitly to
remove the file boundary. Missing network or operation identity keeps calls
separate. A group may contain only one call; its count means recorded pipeline
invocations. Select a group to see the exact grouping keys, per-metric sample
counts and its individual calls. Ranges filter calls before groups and their
statistics are calculated.

Group rows show medians for all measurements together and the duration range.
Group details show available sample counts, nearest-rank medians, ranges and
standard deviations. Mean, nearest-rank p95 and population variance (squared
units) are under More statistics. Single samples do not establish repeatability.
Resources use the last captured simulation budget per call, with every captured
simulation available in the call evidence. Fees retain exact whole stroops for
sorting, filtering, medians and ranges; their means and deviations are not
calculated.

Inputs can differ within a group, and client labels do not establish object
identity. These statistics describe captured calls rather than an
equivalent-workload benchmark. HTML grouping is intentionally more specific than
the portable `profileGroups(report)` helper's
network/client/contract/method/kind grouping.

## Render and summarize reports programmatically

The portable
[report entrypoint](https://jsr.io/@colibri/test-tooling/doc/recorder/report)
provides `renderReport(report)` for a standalone HTML string and
`summarize(report)` for test/execution counts. They work with a
[`RecorderReport`](https://jsr.io/@colibri/test-tooling/doc/recorder/report/~/RecorderReport)
from the in-memory recorder or a runner adapter. Neither function writes files
or starts Docker.

After [installing Test Tooling](../../test-tooling.md), save this complete
offline example as `report.ts` and run
`deno run --allow-write=./report.html report.ts`:

<!-- deno-check -->

```ts
import { ExecutionRecorder } from "@colibri/test-tooling/recorder";
import { renderReport, summarize } from "@colibri/test-tooling/recorder/report";

const recorder = new ExecutionRecorder({ capture: "details" });
const observer = recorder.observer("example.ts");
await observer.capture(async () => 7n);
const report = recorder.report();
await Deno.writeTextFile("./report.html", renderReport(report));
console.log(summarize(report));
```

This records one callback, not a registered test or an on-chain transaction. The
report remains incomplete until a runner adapter supplies completion.
`summarize` counts leaf test records by final `runnerStatus`; absent runner
outcomes stay `unknown`, even if observed callbacks passed. Use the
[Deno/Node adapters](runners.md#node-and-npm) and CLI when you need
native-runner reconciliation, including failures in teardown.

For custom journal storage, the following fragment assumes `runId` is the
recorded run's ID and `fragmentTexts` contains its complete JSONL journal
strings, in sequence within each fragment:

```ts
import {
  mergeFragments,
  renderReport,
} from "@colibri/test-tooling/recorder/report";

const report = mergeFragments(runId, fragmentTexts);
const html = renderReport(report);
```

[`mergeFragments`](https://jsr.io/@colibri/test-tooling/doc/recorder/report/~/mergeFragments)
rejects mismatched schemas/run IDs and missing or duplicate journal sequences.
It reports a truncated final line as incomplete evidence. Its result always
starts with `complete: false`; merging journals alone cannot establish final
runner status. Use the [CLI aggregation workflow](runners.md#node-and-npm) for
adapter artifacts instead of setting completion manually.

For numerical analysis, the same entrypoint exposes
[`profileGroups`](https://jsr.io/@colibri/test-tooling/doc/recorder/report/~/profileGroups)
and
[`statistics`](https://jsr.io/@colibri/test-tooling/doc/recorder/report/~/statistics).
Keep their grouping and sample counts distinct from the HTML view's richer
grouping, as explained in [the HTML report guide](#read-the-html-report).

### Artifact and asynchronous boundaries

Malformed manifest JSON is rejected as
[`TTO_REC_002`](../../../reference/errors/test-tooling-recorder.md), preserving
its parse failure as the cause. The offline report treats malformed numeric
measurements as unavailable for sorting, filtering and statistics; raw evidence
is retained. `observer.capture()` and `observer.create()` observe settlement of
custom thenables as well as native promises, including rejections and deferred
client attachment.
