# Test Tooling

`@colibri/test-tooling` helps you run tests against a controlled ledger and
inspect what happened. Choose an environment for execution, and add recording
when you need evidence.

```sh
deno add jsr:@colibri/test-tooling
```

API reference:
[`@colibri/test-tooling`](https://jsr.io/@colibri/test-tooling/doc).

## Features

| Feature    | Start here                                          | Use it when                                                                                                                          |
| ---------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Env        | [Test contracts in process](test-tooling/env.md)    | You want funded fixtures, actual contract Wasm, ordinary Colibri clients and controlled state without Docker or an external network. |
| Quickstart | [Start a local ledger](test-tooling/quick-start.md) | You need Stellar Core, RPC and supporting services running together through Docker.                                                  |
| Recorder   | [Record test evidence](test-tooling/recorder.md)    | You want separate test/transaction outcomes, optional profiling and offline JSON/HTML reports from Deno or Node tests.               |

The [Env introduction](test-tooling/env.md) starts with an ordinary Colibri
account, signer and Contract flow. Its advanced guides explain the supported
transaction model, SDK transport, snapshots and explicit
[fidelity boundary](test-tooling/env/fidelity.md). A separate
[native Core provider](test-tooling/env/native-core.md) can run a supplied
verified executable for canonical application. It is not the portable engine.

[Quickstart](test-tooling/quick-start.md) requires Docker and the selected
image. The [Recorder](test-tooling/recorder.md) works with either environment or
your existing tests and does not require Docker itself.

For older supported protocol profiles, see
[test-ledger-engines](test-ledger-engines.md). Exact public symbols and error
contexts are in the [API and error reference](../reference/README.md).
