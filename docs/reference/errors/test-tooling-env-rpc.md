# test-tooling/env/rpc

[All error contexts](README.md) · [Handling errors](../../core/error.md)

Source-derived code definitions. Messages and metadata can contain runtime
values; branch on the code, not on message text. See the source definition for
constructors and diagnostic fields.

| Code          | Condition                                                                                     | Source                                                                                        |
| ------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `TTO_RPC_001` | `INVALID_REQUEST` — Malformed JSON-RPC envelope.                                              | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/rpc/error.ts#L3)  |
| `TTO_RPC_002` | `INVALID_PARAMS` — Invalid method parameters.                                                 | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/rpc/error.ts#L4)  |
| `TTO_RPC_003` | `METHOD_NOT_FOUND` — Unknown RPC method.                                                      | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/rpc/error.ts#L5)  |
| `TTO_RPC_004` | `UNSUPPORTED_CAPABILITY` — Requested semantics require a different provider.                  | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/rpc/error.ts#L6)  |
| `TTO_RPC_005` | `DISPOSED` — Work attempted after disposal began.                                             | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/rpc/error.ts#L7)  |
| `TTO_RPC_006` | `BUSY` — Synchronous control attempted while an asynchronous operation is queued.             | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/rpc/error.ts#L8)  |
| `TTO_RPC_007` | `INVALID_CONFIGURATION` — Unsupported or malformed model/listener options.                    | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/rpc/error.ts#L9)  |
| `TTO_RPC_008` | `INVALID_SNAPSHOT` — Incompatible, corrupt, or inconsistent persisted model state.            | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/rpc/error.ts#L10) |
| `TTO_RPC_009` | `TRANSPORT_FAILURE` — Intentionally injected connection loss.                                 | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/rpc/error.ts#L11) |
| `TTO_RPC_010` | `INJECTED_FAILURE` — Intentionally injected JSON-RPC failure.                                 | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/rpc/error.ts#L12) |
| `TTO_RPC_011` | `INTERNAL_FAILURE` — Unexpected implementation or host-boundary error.                        | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/rpc/error.ts#L13) |
| `TTO_RPC_012` | `STATE_CONFLICT` — Direct Env mutation invalidated model ledger continuity.                   | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/rpc/error.ts#L14) |
| `TTO_RPC_013` | `HTTP_FAILURE` — Local HTTP listener startup, request, or cleanup failure.                    | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/rpc/error.ts#L15) |
| `TTO_RPC_014` | `INGESTION_BACKLOG_LIMIT` — Paused ingestion has reached its configured finite history limit. | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/rpc/error.ts#L16) |
