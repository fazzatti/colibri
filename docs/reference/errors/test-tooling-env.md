# test-tooling/env

[All error contexts](README.md) · [Handling errors](../../core/error.md)

Source-derived code definitions. Messages and metadata can contain runtime
values; branch on the code, not on message text. See the source definition for
constructors and diagnostic fields.

| Code          | Condition                                                                                      | Source                                                                                    |
| ------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `TTO_ENV_001` | `INVALID_ARGUMENT` — An option or value is malformed, unsafe, or outside its documented range. | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/error.ts#L5)  |
| `TTO_ENV_002` | `UNSUPPORTED` — The selected provider does not implement a requested capability.               | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/error.ts#L6)  |
| `TTO_ENV_003` | `DISPOSED` — The environment or WASM instance has already been disposed.                       | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/error.ts#L7)  |
| `TTO_ENV_004` | `BUSY` — A conflicting operation attempted to enter an exclusive environment scope.            | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/error.ts#L8)  |
| `TTO_ENV_005` | `BRIDGE` — A binary frame, ABI operation or host control request failed.                       | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/error.ts#L9)  |
| `TTO_ENV_006` | `HOST_EXECUTION` — A real Soroban host invocation failed; the packet retains diagnostic XDR.   | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/error.ts#L10) |
| `TTO_ENV_007` | `SNAPSHOT` — Snapshot integrity, schema, profile or ledger data validation failed.             | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/error.ts#L11) |
| `TTO_ENV_008` | `ENGINE` — Engine bytes, compatibility metadata, compilation or instantiation failed.          | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/error.ts#L12) |
| `TTO_ENV_009` | `AUTH_MOCK` — An exact recorded-authorization scope was unused or used more than once.         | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/error.ts#L13) |
