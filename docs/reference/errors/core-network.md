# core/network

[All error contexts](README.md) · [Handling errors](../../core/error.md)

Source-derived code definitions. Messages and metadata can contain runtime
values; branch on the code, not on message text. See the source definition for
constructors and diagnostic fields.

| Code      | Condition                                                                                           | Source                                                                                |
| --------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `NET_001` | `PROPERTY_NOT_SET` — Declared condition: property not set.                                          | [Definition](https://github.com/fazzatti/colibri/blob/main/core/network/error.ts#L40) |
| `NET_002` | `PROPERTY_ALREADY_SET` — Declared condition: property already set.                                  | [Definition](https://github.com/fazzatti/colibri/blob/main/core/network/error.ts#L41) |
| `NET_003` | `INVALID_RPC_CONNECTION` — A bound RPC connection requires a native client and a nonempty identity. | [Definition](https://github.com/fazzatti/colibri/blob/main/core/network/error.ts#L42) |
