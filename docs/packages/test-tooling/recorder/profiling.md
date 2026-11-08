# Capture events, resources and fees

[Recorder overview and shared configuration](../recorder.md#configure-once).

## Capture and profiling options

| Option                         | Meaning                                                                                                                                 |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `capture: "summary"`           | Minimal observation identity/status and configured profiling.                                                                           |
| `capture: "results"` (default) | Also retain results and errors.                                                                                                         |
| `capture: "details"`           | Also retain operation parameters and supplied metadata.                                                                                 |
| `capture: "trace"`             | Also retain bounded step input/output snapshots.                                                                                        |
| `events`                       | `summary` (default) keeps counts, `full` adds bounded decoded payloads, and `none` disables event collection.                           |
| `authorization.level`          | `none` (default), `summary` counts/types, or `full` invocation trees, addresses, nonces and expiration ledgers.                         |
| `authorization.signatures`     | Explicit opt-in to encoded signed authorization entries; false by default.                                                              |
| `profiling.timings`            | UTC timestamps and monotonic durations at observed pipeline/step boundaries.                                                            |
| `profiling.resources`          | Simulation instruction/byte budgets, footprint counts, and available simulated/confirmed ledger changes.                                |
| `profiling.fees`               | Simulation minimum resource fee, submitted max fee and confirmed charged fees including rent, in stroops.                               |
| `limits`                       | Positive limits for records (10,000), snapshot depth (8), entries per container (100), and string length (4,096). Truncation is marked. |
| `sanitize`                     | Optional additional sanitizer over normalized values, after built-in redaction.                                                         |

Signer objects, secret-bearing keys, raw signatures and XDR fields are redacted
from ordinary snapshots. Getters and arbitrary SDK/client internals are not
traversed. Big integers become decimal strings. Review application-supplied
messages and metadata before sharing artifacts: free-form text may contain data
that a key-based redactor cannot recognize.

Simulation resources are recommended budgets, **not actual CPU or memory
usage**. Restoration estimates stay separate. The last simulation supplies the
aggregate budget sample; each distinct simulation remains visible in execution
evidence. The no-op enforcement step does not create a second simulation sample.
Confirmed resource fees are distinct from simulation estimates; rent is a
component of fees, not an extra fee to add to their total. Missing measurements
remain absent.

## Events, rent and ledger changes

`events: "full"` enables the **Events** tab's decoded payloads: contract
address, topics and data, event type, operation index (when available), and
transaction stage. Counts are retained even when the entry limit omits payloads.
The configured sanitizer applies to all decoded event and ledger-change
payloads. **Confirmed execution** and each **Simulation** have separate
sections. Diagnostics and unsuccessful-call events remain visible but are
excluded from the emitted-event count. Successful diagnostic wrappers are not
counted again alongside their canonical confirmed events. Metadata v3 stores
Soroban events on `sorobanMeta`; v4 stores operation and transaction events
separately. The recorder reads one canonical metadata source, rather than adding
duplicate RPC and diagnostic representations. See the
[transaction metadata change in CAP-67](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0067.md).

`profiling.resources` also captures transaction and operation ledger mutation
records. Created, updated, removed and explicitly restored entries are counted,
including TTL entries. STATE records are baselines, not updates.
Transaction-level changes, including fee-related updates, are retained with
their before/operation/after origin. A TTL extension requires an updated TTL
entry with a known earlier live-until ledger and a strictly larger new value.
Missing baselines are counted separately as `ttlUnknown` in the saved evidence;
they are not assumed to be extensions. Counts describe mutation records rather
than unique keys across operations. Detailed/trace capture includes bounded
mutation payloads and TTL before/after values under **Inputs and results**.

The RPC can return simulated `stateChanges`; these remain estimates and are
never added to confirmed counts. Simulation supplies a minimum resource fee, not
a separate rent quote. Confirmed rent comes from the metadata's resource-fee
extension and is part of the charged fee, not an additional fee. All fees retain
exact decimal stroops. See the official
[simulation response](https://developers.stellar.org/docs/data/apis/rpc/api-reference/methods/simulateTransaction)
and
[transaction metadata schema](https://github.com/stellar/stellar-xdr/blob/main/Stellar-ledger.x).

Old reports retain unavailable values for evidence they did not capture. Their
saved operation parameters can still identify WASM uploads and deployments.
Regenerating HTML cannot reconstruct missing events or ledger changes; run the
tests with the updated recorder to collect them. In the Colibri checkout, use
[`deno task test:record`](../recorder.md#inspect-colibris-full-suite) for
recording and the printed JSON/HTML paths under `artifacts/colibri/<run-id>/`.
Normal test tasks remain unrecorded.
