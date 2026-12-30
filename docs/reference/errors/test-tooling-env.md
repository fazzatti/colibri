# test-tooling/env

[All error contexts](README.md) · [Handling errors](../../core/error.md)

Source-derived code definitions. Messages and metadata can contain runtime
values; branch on the code, not on message text. See the source definition for
constructors and diagnostic fields.

| Code          | Condition                                                                            | Source                                                                                   |
| ------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `TTO_ENV_001` | `INVALID_CONFIGURATION` — Invalid numeric input, port, or conflicting configuration. | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/error.ts#L3) |
| `TTO_ENV_002` | `HOST_ERROR` — The Rust host rejected a fixture, envelope, or ledger operation.      | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/error.ts#L4) |
| `TTO_ENV_003` | `RPC_ERROR` — JSON-RPC error returned by the local dispatcher.                       | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/error.ts#L5) |
| `TTO_ENV_004` | `ENV_CLOSED` — An operation addressed a disposed ledger.                             | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/error.ts#L6) |
| `TTO_ENV_005` | `SERVER_ERROR` — The local loopback listener could not start.                        | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/error.ts#L7) |
