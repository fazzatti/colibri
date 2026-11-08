# Record client and pipeline behavior

[Recorder overview and shared configuration](../recorder.md#configure-once).

## Observe clients and pipelines

`recordTests(import.meta.url)` returns `describe`, `it`, `beforeAll`,
`afterAll`, `beforeEach`, `afterEach`, and `observer`. Their registration
semantics come from `@std/testing/bdd`, including options, flat suites, `only`,
`ignore`, and `skip`. Keep using your existing assertion library.

```ts
// token.test.ts — recorder is the shared configuration from the Recorder overview.
import { assertEquals } from "@std/assert";
import { Contract, NetworkConfig } from "@colibri/core";
import { recorder } from "./recording.ts";

const { describe, it, observer } = recorder.recordTests(import.meta.url);

describe("Token", () => {
  it("reads a balance", async () => {
    // Construct inside this test. The returned object is the original client.
    // Supply your deployed contract ID and its specification.
    const client = observer.create(() =>
      new Contract({
        networkConfig: NetworkConfig.TestNet(),
        contractConfig: { contractId, spec },
      }), { name: "token" });

    // No capture wrapper is needed to observe the underlying read pipeline.
    const balance = await client.read({
      method: "balance",
      methodArgs: { id },
    });
    assertEquals(balance, 0n);
  });
});
```

The fragment above uses application fixtures (`contractId`, `spec`, `id`). See
[Contract](../../../core/contract.md) for client configuration.

| Helper                                 | Purpose                                                                                                                                                                                                                                  |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `observer.create(factory, options?)`   | Record construction, automatically attach supported returned clients/pipelines, preserve synchronous constructors and errors. Async factories are supported. Activity inside a factory before attachment is outside the plugin boundary. |
| `observer.attach(value, options?)`     | Attach once to an existing pipeline, or a client exposing `readPipe`, `invokePipe`, or `transactionPipe`, including SAC/SEP-41 wrappers with a public `contract`. Return the same object.                                                |
| `observer.capture(callback, options?)` | Optional caller boundary for exact returned values and encoding/decoding errors outside a pipeline. Labels are optional.                                                                                                                 |
| `observer.log(message, data?)`         | Add an explicit evidence item. Global console output is not intercepted.                                                                                                                                                                 |
| `observer.flush()`                     | Await pending journal writes without closing the observer.                                                                                                                                                                               |
| `recorder.report()`                    | Read the current normalized in-memory report.                                                                                                                                                                                            |

`options` can supply `name`, `metadata`, and `network`. Contract clients provide
their public `networkConfig` automatically; standalone pipelines should receive
network metadata explicitly. Names such as `read balance` and `invoke transfer`
come from the operation. Classic transactions list operation types.

Shared clients created in `beforeAll` remain supported. Async-local attribution
follows the current test, not the attachment site. Hooks have separate evidence
records. Construction/call records are not counted as extra transactions.

## Observation boundaries

- Install the recorder after other persistent plugins. It returns original input
  tuples, outputs and errors and never retries, signs or submits anything.
- Existing Convee hooks cannot see earlier hook time, later per-run transforms,
  errors already recovered before the observer, or a finalizer aggregate
  produced after finalizers run. `capture()` can add an exact public caller
  boundary.
- The send step combines submission and confirmation polling. Its duration is
  combined; RPC acknowledgment latency and poll counts are not inferred.
- A failed operation can belong to a passing test using `assertThrows` or
  `assertRejects`. A successful transaction can precede a decoding/assertion
  error. Pipeline status, chain status, callback status and runner status stay
  separate.
- Deno's JUnit can attribute BDD tests to wrapper source locations. The adapter
  matches exact file/full-name pairs, then globally unique full names.
  Duplicate, filtered or interrupted names stay unknown; suite totals are not
  counted as leaf tests. Use unique suite/test paths when final runner
  attribution matters.
- Overlapping executions that explicitly reuse the same Convee parent context
  have ambiguous step attribution. The report diagnoses this instead of
  assigning stages to the wrong execution.

For custom runners, use `ExecutionRecorder` from
`@colibri/test-tooling/recorder`. Rendering and statistics are available from
`@colibri/test-tooling/recorder/report`; Deno and Node integration and the
shared CLI have separate entrypoints.
