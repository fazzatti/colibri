import * as ERROR from "@/env/error.ts";
import { dispose } from "@/env/disposal.ts";
import { TestkitHost } from "@/env/host.ts";
import type {
  Admission,
  EnvConfig,
  FeeSchedule,
  LedgerHostOptions,
  LedgerRpcResponses,
  Receipt,
  Simulation,
  SimulationOptions,
  TransactionInput,
} from "@/env/types.ts";

function envelope(input: TransactionInput): string {
  return typeof input === "string" ? input : input.toXDR();
}

function bounded(value: bigint, upper: bigint): bigint {
  if (value < 0n || value > upper) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Value outside the ledger integer range.",
    );
  }
  return value;
}

function unsigned(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new ERROR.INVALID_CONFIGURATION(
      "Expected an unsigned 32-bit integer.",
    );
  }
  return value;
}

function parameters(options: object): string {
  return JSON.stringify(options, (_, value) => {
    if (typeof value === "number" && !Number.isSafeInteger(value)) {
      throw new ERROR.INVALID_CONFIGURATION(
        "Use safe integer values for ledger settings.",
      );
    }
    return value;
  });
}

/**
 * An isolated Stellar ledger backed by a standalone Wasm file built from
 * [Colibri Rust](https://github.com/fazzatti/colibri-rust/tree/v1.1.0/stellar-colibri-testkit)
 * using [stellar-colibri-testkit 1.1.0](https://crates.io/crates/stellar-colibri-testkit/1.1.0)
 * with the `env` feature. Supply `wasm` to run a compatible custom build.
 * Create a fresh ledger with `create`, replay a checkpoint with `restore` or
 * branch the current state with `fork`. Each handle must be released separately.
 * @example
 * ```ts
 * import { StellarTestLedger } from "jsr:@colibri/test-tooling/env";
 * using ledger = await StellarTestLedger.create({ timestamp: 1_700_000_000 });
 * using later = ledger.fork();
 * later.advanceTime(3600n);
 * later.closeLedger();
 * console.log(later.rpc("getLatestLedger").sequence); // 2
 * console.log(ledger.rpc("getLatestLedger").sequence); // 1
 * ```
 */
export class StellarTestLedger implements Disposable {
  #handle: { host: TestkitHost; ptr: number } | undefined;

  private constructor(host: TestkitHost, ptr: number) {
    this.#handle = { host, ptr };
  }

  /** Access the host while this ledger still owns its handle. */
  private get state(): { host: TestkitHost; ptr: number } {
    if (!this.#handle) throw new ERROR.ENV_CLOSED();
    return this.#handle;
  }

  /** Start a fresh ledger, using Quickstart parameters and the bundled Wasm by default.
   * @param options - Network settings and an optional trusted WebEnv build.
   */
  static async create(
    options: Partial<EnvConfig> & LedgerHostOptions = {},
  ): Promise<StellarTestLedger> {
    const { wasm, ...config } = options;
    const input = parameters({
      preset: "quickstart",
      timestamp: Math.floor(Date.now() / 1000),
      ...config,
    });
    const host = await TestkitHost.create(wasm);
    return new StellarTestLedger(
      host,
      host.value(host.api.webenv_new(...host.write(input))),
    );
  }

  /** Create a new ledger from a versioned Rust or TypeScript snapshot.
   * @param snapshot - Serialized ledger state without executable code.
   * @param options - Optional trusted WebEnv build compatible with this state.
   */
  static async restore(
    snapshot: string,
    options: LedgerHostOptions = {},
  ): Promise<StellarTestLedger> {
    const host = await TestkitHost.create(options.wasm);
    return new StellarTestLedger(
      host,
      host.value(host.api.webenv_restore(...host.write(snapshot))),
    );
  }

  /** Read a copy of the host's network configuration. */
  get config(): EnvConfig {
    const { host, ptr } = this.state;
    return JSON.parse(host.read(host.api.webenv_config(ptr)));
  }

  /** Read the latest LedgerHeader as base64 XDR. */
  get header(): string {
    const { host, ptr } = this.state;
    return host.read(host.api.webenv_header(ptr));
  }

  /** Read the active protocol fee schedule in stroops. */
  get fees(): FeeSchedule {
    const { host, ptr } = this.state;
    return JSON.parse(host.read(host.api.webenv_fees(ptr)));
  }

  /** Signed XDR envelopes awaiting a ledger close. */
  get pending(): string[] {
    const { host, ptr } = this.state;
    return JSON.parse(host.read(host.api.webenv_pending(ptr)));
  }

  /** Set the per-operation inclusion floor in stroops for subsequent admissions and closes. */
  setBaseFee(stroops: number): void {
    const { host, ptr } = this.state;
    host.api.webenv_set_base_fee(ptr, unsigned(stroops));
  }

  /** Override individual fee rates atomically. */
  setFees(overrides: Partial<FeeSchedule>): void {
    const { host, ptr } = this.state;
    host.check(
      host.api.webenv_set_fees(
        ptr,
        ...host.write(parameters({ ...this.fees, ...overrides })),
      ),
    );
  }

  /** Get base64 setting keys for an RPC getLedgerEntries request. */
  settingsRequest(): { keys: string[] } {
    const { host } = this.state;
    return JSON.parse(host.read(host.api.webenv_settings_request()));
  }

  /** Replace all network settings from base64 RPC entries without changing the passphrase. */
  loadSettings(result: { entries: { key: string; xdr: string }[] }): void {
    const { host, ptr } = this.state;
    host.check(
      host.api.webenv_load_settings(ptr, ...host.write(parameters(result))),
    );
  }

  /** Apply a base64 ConfigSettingEntry, including archive limits and rent parameters. */
  configure(setting: string): void {
    const { host, ptr } = this.state;
    host.check(host.api.webenv_configure(ptr, ...host.write(setting)));
  }

  /** Enable explicit ledger closes. Pass false to close on admission. */
  manual(enabled = true): void {
    const { host, ptr } = this.state;
    host.api.webenv_manual(ptr, Number(enabled));
  }

  /** Fund a public G address with the local Friendbot balance, in stroops. */
  fund(address: string): bigint {
    const { host, ptr } = this.state;
    return host.value(host.api.webenv_fund(ptr, ...host.write(address)));
  }

  /** Get the XLM balance in stroops, or undefined for an absent account. */
  balance(address: string): bigint | undefined {
    const { host, ptr } = this.state;
    const [exists, value, error, failed] = host.api.webenv_balance(
      ptr,
      ...host.write(address),
    );
    host.check([error, failed]);
    return exists ? value : undefined;
  }

  /** Create a fixture account from a public G address and a stroop balance. */
  createAccount(address: string, stroops: bigint): void {
    const { host, ptr } = this.state;
    const amount = bounded(stroops, (1n << 63n) - 1n);
    host.check(
      host.api.webenv_create_account(ptr, ...host.write(address), amount),
    );
  }

  /** Return live LedgerEntry XDR for a base64 key, or undefined if absent. */
  entry(key: string): string | undefined {
    const { host, ptr } = this.state;
    return host.optional(host.api.webenv_entry(ptr, ...host.write(key)));
  }

  /** Inspect retained persistent data or code without restoring it. */
  archivedEntry(key: string): string | undefined {
    const { host, ptr } = this.state;
    return host.optional(
      host.api.webenv_archived_entry(ptr, ...host.write(key)),
    );
  }

  /** Seed an expired persistent entry with its last live ledger sequence. */
  putArchivedEntry(entry: string, liveUntil: number): void {
    const { host, ptr } = this.state;
    const end = unsigned(liveUntil);
    host.check(
      host.api.webenv_put_archived_entry(ptr, ...host.write(entry), end),
    );
  }

  /** Seed complete LedgerEntry XDR with a last live ledger for Soroban state. */
  putEntry(entry: string, liveUntil?: number): void {
    const { host, ptr } = this.state;
    // wasm-bindgen represents an omitted Option<u32> with this sentinel.
    const end = liveUntil === undefined
      ? Number.MAX_SAFE_INTEGER
      : unsigned(liveUntil);
    host.check(host.api.webenv_put_entry(ptr, ...host.write(entry), end));
  }

  /** Install matching contract and TTL entries as base64 XDR for exact replay. */
  putEntryWithTtl(entry: string, ttl: string): void {
    const { host, ptr } = this.state;
    host.check(
      host.api.webenv_put_entry_with_ttl(
        ptr,
        ...host.write(entry),
        ...host.write(ttl),
      ),
    );
  }

  /** Advance the Unix clock only. Returns the new timestamp in seconds. */
  advanceTime(seconds: bigint): bigint {
    const { host, ptr } = this.state;
    return BigInt.asUintN(
      64,
      host.value(
        host.api.webenv_advance_time(ptr, bounded(seconds, (1n << 64n) - 1n)),
      ),
    );
  }

  /** Advance the ledger sequence and TTLs. Returns the new closed sequence. */
  advanceLedgers(count: number): number {
    const { host, ptr } = this.state;
    return host.value(
      host.api.webenv_advance_ledgers(ptr, unsigned(count)),
    ) >>> 0;
  }

  /** Apply the pending queue up to the active limits and return included receipts. */
  closeLedger(): Receipt[] {
    const { host, ptr } = this.state;
    return JSON.parse(host.text(host.api.webenv_close_ledger(ptr)));
  }

  /** Copy current state, including pending transactions, into an independent ledger. */
  fork(): StellarTestLedger {
    const { host, ptr } = this.state;
    return new StellarTestLedger(host, host.api.webenv_fork(ptr));
  }

  /** Export portable JSON for storage or a later call to StellarTestLedger.restore. */
  snapshot(): string {
    const { host, ptr } = this.state;
    return host.read(host.api.webenv_snapshot(ptr));
  }

  /** Call Stellar RPC directly and infer the raw JSON result from its method name. */
  rpc<M extends keyof LedgerRpcResponses>(
    method: M,
    params?: object,
  ): LedgerRpcResponses[M];
  /** Call a dynamically selected method. Application errors retain their numeric RPC codes. */
  rpc<T = unknown>(method: string, params?: object): T;
  rpc<T>(method: string, params: object = {}): T {
    const { host, ptr } = this.state;
    const request = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
    const { result, error } = JSON.parse(
      host.text(host.api.webenv_request(ptr, ...host.write(request))),
    );
    if (error) throw new ERROR.RPC_ERROR(error.code, error.message);
    return result as T;
  }

  /** Preview an SDK transaction or base64 envelope without committing it. */
  simulate(
    transaction: TransactionInput,
    options: SimulationOptions = {},
  ): Simulation {
    return this.rpc("simulateTransaction", {
      useUpgradedAuth: true,
      ...options,
      transaction: envelope(transaction),
    });
  }

  /** Submit a signed SDK transaction or base64 envelope. Poll receipt for finality. */
  submit(transaction: TransactionInput): Admission {
    return this.rpc("sendTransaction", { transaction: envelope(transaction) });
  }

  /** Apply a signed SDK transaction or base64 envelope, closing even in manual mode. */
  execute(transaction: TransactionInput): Receipt {
    const { host, ptr } = this.state;
    return JSON.parse(
      host.text(
        host.api.webenv_execute(ptr, ...host.write(envelope(transaction))),
      ),
    );
  }

  /** Read actual host counters for a retained transaction hash. */
  hostMetrics(hash: string): Record<string, number> | undefined {
    const { host, ptr } = this.state;
    const data = host.optional(
      host.api.webenv_host_metrics(ptr, ...host.write(hash)),
    );
    return data === undefined ? undefined : JSON.parse(data);
  }

  /** Get a confirmed receipt. Unknown, pending or evicted hashes return undefined. */
  receipt(hash: string): Receipt | undefined {
    const result = this.rpc(
      "getTransaction",
      { hash },
    );
    return result.status === "NOT_FOUND" ? undefined : result;
  }

  /** Drop the next request before processing it, or its response when after is true. */
  failNext(after = false): void {
    const { host, ptr } = this.state;
    host.api.webenv_fail_next(ptr, Number(after));
  }

  /** Dispatch a Fetch API request locally. Requests over 16 MiB return HTTP 413. */
  async handle(request: Request): Promise<Response> {
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.length > 16 << 20) return new Response(null, { status: 413 });
    const { host, ptr } = this.state;
    const { status, body } = JSON.parse(
      host.text(
        host.api.webenv_http(
          ptr,
          ...host.write(request.method),
          ...host.write(request.url),
          ...host.write(bytes),
        ),
      ),
    );
    return Response.json(body, { status });
  }

  /** Release this ledger. Subsequent calls to free are harmless. */
  free(): void {
    if (!this.#handle) return;
    const { host, ptr } = this.#handle;
    this.#handle = undefined;
    host.api.__wbg_webenv_free(ptr, 0);
  }

  /** Release the ledger at the end of a using scope. */
  [dispose](): void {
    this.free();
  }
}
