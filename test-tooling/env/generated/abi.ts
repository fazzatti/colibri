// Generated from stellar-colibri-testkit 1.1.0 by deno task build:env.
export interface InitOutput {
  readonly memory: WebAssembly.Memory;
  readonly __wbg_webenv_free: (a: number, b: number) => void;
  readonly webenv_advance_ledgers: (
    a: number,
    b: number,
  ) => [number, number, number];
  readonly webenv_advance_time: (
    a: number,
    b: bigint,
  ) => [bigint, number, number];
  readonly webenv_archived_entry: (
    a: number,
    b: number,
    c: number,
  ) => [number, number, number, number];
  readonly webenv_balance: (
    a: number,
    b: number,
    c: number,
  ) => [number, bigint, number, number];
  readonly webenv_close_ledger: (a: number) => [number, number, number, number];
  readonly webenv_config: (a: number) => [number, number];
  readonly webenv_configure: (
    a: number,
    b: number,
    c: number,
  ) => [number, number];
  readonly webenv_create_account: (
    a: number,
    b: number,
    c: number,
    d: bigint,
  ) => [number, number];
  readonly webenv_entry: (
    a: number,
    b: number,
    c: number,
  ) => [number, number, number, number];
  readonly webenv_execute: (
    a: number,
    b: number,
    c: number,
  ) => [number, number, number, number];
  readonly webenv_fail_next: (a: number, b: number) => void;
  readonly webenv_fees: (a: number) => [number, number];
  readonly webenv_fork: (a: number) => number;
  readonly webenv_fund: (
    a: number,
    b: number,
    c: number,
  ) => [bigint, number, number];
  readonly webenv_header: (a: number) => [number, number];
  readonly webenv_host_metrics: (
    a: number,
    b: number,
    c: number,
  ) => [number, number, number, number];
  readonly webenv_http: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
  ) => [number, number, number, number];
  readonly webenv_load_settings: (
    a: number,
    b: number,
    c: number,
  ) => [number, number];
  readonly webenv_manual: (a: number, b: number) => void;
  readonly webenv_new: (a: number, b: number) => [number, number, number];
  readonly webenv_pending: (a: number) => [number, number];
  readonly webenv_put_archived_entry: (
    a: number,
    b: number,
    c: number,
    d: number,
  ) => [number, number];
  readonly webenv_put_entry: (
    a: number,
    b: number,
    c: number,
    d: number,
  ) => [number, number];
  readonly webenv_put_entry_with_ttl: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
  ) => [number, number];
  readonly webenv_request: (
    a: number,
    b: number,
    c: number,
  ) => [number, number, number, number];
  readonly webenv_restore: (a: number, b: number) => [number, number, number];
  readonly webenv_set_base_fee: (a: number, b: number) => void;
  readonly webenv_set_fees: (
    a: number,
    b: number,
    c: number,
  ) => [number, number];
  readonly webenv_settings_request: () => [number, number];
  readonly webenv_snapshot: (a: number) => [number, number];
  readonly __wbindgen_externrefs: WebAssembly.Table;
  readonly __externref_table_dealloc: (a: number) => void;
  readonly __wbindgen_malloc: (a: number, b: number) => number;
  readonly __wbindgen_realloc: (
    a: number,
    b: number,
    c: number,
    d: number,
  ) => number;
  readonly __wbindgen_free: (a: number, b: number, c: number) => void;
  readonly __wbindgen_start: () => void;
}
