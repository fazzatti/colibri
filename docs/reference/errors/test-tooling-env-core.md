# test-tooling/env/core

[All error contexts](README.md) · [Handling errors](../../core/error.md)

Source-derived code definitions. Messages and metadata can contain runtime
values; branch on the code, not on message text. See the source definition
for constructors and diagnostic fields.

| Code | Condition | Source |
| --- | --- | --- |
| `TTO_COR_001` | `INVALID_CONFIGURATION` — A provider option or value is malformed. | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/core/error.ts#L5) |
| `TTO_COR_002` | `EXECUTABLE_MISMATCH` — The bytes, runtime target, version or protocol do not match the manifest. | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/core/error.ts#L6) |
| `TTO_COR_003` | `PROCESS_FAILURE` — A Core subprocess failed, exited early or exceeded its deadline. | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/core/error.ts#L7) |
| `TTO_COR_004` | `DISPOSED` — A closed world was used. | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/core/error.ts#L8) |
| `TTO_COR_005` | `UNSUPPORTED_CAPABILITY` — An operation needs a capability this bounded provider does not have. | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/core/error.ts#L9) |
| `TTO_COR_006` | `INVALID_CHECKPOINT` — Saved ledger state is malformed, incompatible, unavailable to queries or diverges during replay. | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/core/error.ts#L10) |
| `TTO_COR_007` | `INVALID_METADATA` — Core's XDR metadata stream is malformed or uses an unsupported schema. | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/core/error.ts#L11) |
| `TTO_COR_008` | `ADMIN_FAILURE` — The local administrative API rejected an operation. | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/core/error.ts#L12) |
| `TTO_COR_009` | `RPC_FAILURE` — A well-formed upstream RPC error, preserved through the SDK transport. | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/core/error.ts#L13) |
| `TTO_COR_010` | `UNCAPTURED_FIXTURE_KEYS` — Actual host execution discovered keys absent from the captured fixture read set. | [Definition](https://github.com/fazzatti/colibri/blob/main/test-tooling/env/core/error.ts#L14) |
