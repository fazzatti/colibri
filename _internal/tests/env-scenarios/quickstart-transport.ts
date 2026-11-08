/** Internal transport only: JSON-RPC bytes cross an owned Docker exec boundary. */
export interface QuickstartTransportBudget {
  /** Includes fixture funding and uncertain send outcomes; never reset by disposal. */
  maximumSubmissions: number;
  maximumRequests: number;
  maximumWorlds: number;
  maximumSubmissionsPerWorld: number;
  requestTimeoutMs: number;
  startupTimeoutMs: number;
  worldTimeoutMs: number;
  runTimeoutMs: number;
}

export interface QuickstartTransportRecord {
  stage: "dispatch" | "process" | "reply" | "failure" | "closed";
  facts: Record<string, unknown>;
}

/** Shared by all worlds from one provider factory. Reservations survive failures. */
export class QuickstartRunBudget {
  private worlds = 0;
  private submissions = 0;
  private requests = 0;
  private activeWorld = false;
  private readonly expires: number;

  constructor(readonly limits: Readonly<QuickstartTransportBudget>) {
    for (const [key, value] of Object.entries(limits)) {
      requireValue(Number.isSafeInteger(value) && value >= 0, `invalid ${key}`);
    }
    requireValue(
      limits.maximumRequests > 0 && limits.maximumWorlds > 0,
      "empty run budget",
    );
    requireValue(
      limits.requestTimeoutMs >= 1000,
      "request deadline must be at least 1000ms",
    );
    requireValue(
      limits.startupTimeoutMs >= limits.requestTimeoutMs,
      "startup deadline is shorter than one request",
    );
    requireValue(
      limits.worldTimeoutMs >= limits.startupTimeoutMs,
      "world deadline is shorter than startup",
    );
    requireValue(
      limits.runTimeoutMs >= limits.worldTimeoutMs,
      "run deadline is shorter than one world",
    );
    this.expires = Date.now() + limits.runTimeoutMs;
  }

  openWorld(): number {
    this.assertOpen();
    requireValue(!this.activeWorld, "only one owned world may be active");
    requireValue(
      this.worlds < this.limits.maximumWorlds,
      "world budget exhausted",
    );
    this.worlds++;
    this.activeWorld = true;
    return Math.min(this.expires, Date.now() + this.limits.worldTimeoutMs);
  }

  closeWorld(): void {
    this.activeWorld = false;
  }

  reserve(submission: boolean): void {
    this.assertOpen();
    requireValue(
      this.requests < this.limits.maximumRequests,
      "request budget exhausted",
    );
    if (submission) {
      requireValue(
        this.submissions < this.limits.maximumSubmissions,
        "submission budget exhausted",
      );
      this.submissions++;
    }
    this.requests++;
  }

  snapshot() {
    return {
      worlds: this.worlds,
      activeWorlds: Number(this.activeWorld),
      submissions: this.submissions,
      requests: this.requests,
    };
  }

  private assertOpen(): void {
    requireValue(Date.now() < this.expires, "run deadline exceeded");
  }
}

const allowedMethods = new Set([
  "getHealth",
  "getNetwork",
  "getVersionInfo",
  "getLatestLedger",
  "getLedgerEntries",
  "getTransaction",
  "getTransactions",
  "getLedgers",
  "getEvents",
  "getFeeStats",
  "simulateTransaction",
  "sendTransaction",
]);
const requestByteLimit = 2 * 1024 * 1024;
const responseByteLimit = 16 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });

function requireValue(value: unknown, message: string): asserts value {
  if (!value) throw new Error(`Quickstart transport: ${message}`);
}

async function readBounded(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const cancel = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      requireValue(!signal?.aborted, "body read was cancelled");
      const item = await reader.read();
      requireValue(!signal?.aborted, "body read was cancelled");
      if (item.done) break;
      length += item.value.length;
      requireValue(length <= limit, "body byte limit exceeded");
      chunks.push(item.value);
    }
  } catch (cause) {
    await reader.cancel(cause);
    throw cause;
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

function rpcIdentity(body: Uint8Array) {
  requireValue(body.length <= requestByteLimit, "request byte limit exceeded");
  const value = JSON.parse(decoder.decode(body));
  requireValue(
    value !== null && typeof value === "object" && !Array.isArray(value),
    "one JSON-RPC request is required",
  );
  requireValue(
    value.jsonrpc === "2.0" &&
      (typeof value.id === "string" || Number.isSafeInteger(value.id)),
    "invalid JSON-RPC identity",
  );
  requireValue(
    allowedMethods.has(value.method),
    "RPC method is outside the declared transport scope",
  );
  if (value.method === "sendTransaction") {
    requireValue(
      typeof value.params?.transaction === "string" &&
        value.params.transaction.length > 0,
      "submission envelope is missing",
    );
  }
  return {
    id: value.id as string | number,
    method: value.method as string,
    envelope: value.params?.transaction as string | undefined,
  };
}

export interface QuickstartExecOptions {
  dockerExecutable: string;
  dockerSocketPath: string;
  containerId: string;
  worldExpiresAt: number;
  budget: QuickstartRunBudget;
  record?: (event: QuickstartTransportRecord) => void;
}

/**
 * Serial fixed-target curl commands. It neither interprets Stellar transactions
 * nor retries requests. Every send reserves budget before subprocess dispatch.
 */
export class QuickstartExecTransport {
  private tail = Promise.resolve();
  private child: Deno.ChildProcess | undefined;
  private closed = false;
  private submissions = 0;
  private readonly submitted = new Set<string>();

  constructor(private readonly options: QuickstartExecOptions) {
    requireValue(
      options.dockerExecutable.startsWith("/") &&
        !options.dockerExecutable.includes("\0"),
      "explicit absolute Docker executable is required",
    );
    requireValue(
      options.dockerSocketPath.startsWith("/") &&
        !options.dockerSocketPath.includes("\0"),
      "explicit local Docker socket is required",
    );
    requireValue(
      /^[a-f0-9]{64}$/.test(options.containerId),
      "complete owned container identity is required",
    );
  }

  async forward(
    body: Uint8Array,
    signal?: AbortSignal,
  ): Promise<{ body: Uint8Array; status: number }> {
    const identity = rpcIdentity(body);
    const expires = Math.min(
      Date.now() + this.options.budget.limits.requestTimeoutMs,
      this.options.worldExpiresAt,
    );
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await previous;
      requireValue(!this.closed, "transport has been closed");
      requireValue(!signal?.aborted, "request was cancelled before dispatch");
      requireValue(
        Date.now() < expires,
        "request deadline exceeded before dispatch",
      );
      const submission = identity.method === "sendTransaction";
      if (submission) {
        requireValue(
          this.submissions <
            this.options.budget.limits.maximumSubmissionsPerWorld,
          "world submission budget exhausted",
        );
        requireValue(
          !this.submitted.has(identity.envelope!),
          "automatic duplicate submission is prohibited",
        );
      }
      this.options.budget.reserve(submission);
      if (submission) {
        this.submissions++;
        this.submitted.add(identity.envelope!);
      }
      this.options.record?.({
        stage: "dispatch",
        facts: {
          ...identity,
          request: decoder.decode(body),
          budget: this.options.budget.snapshot(),
          worldSubmissions: this.submissions,
        },
      });
      const result = await this.execute(body, expires, signal);
      this.options.record?.({
        stage: "reply",
        facts: {
          id: identity.id,
          method: identity.method,
          status: result.status,
          body: decoder.decode(result.body),
        },
      });
      return result;
    } catch (cause) {
      this.options.record?.({
        stage: "failure",
        facts: {
          id: identity.id,
          method: identity.method,
          cause: String(cause),
          budget: this.options.budget.snapshot(),
        },
      });
      throw cause;
    } finally {
      release();
    }
  }

  private async execute(
    body: Uint8Array,
    expires: number,
    signal?: AbortSignal,
  ) {
    const remainingMs = expires - Date.now();
    requireValue(remainingMs >= 250, "insufficient request deadline remaining");
    // The curl deadline also bounds its in-container process if the Docker CLI
    // is killed. --disable suppresses curlrc, and redirects/retries are absent.
    const curlSeconds = Math.max(0.1, (remainingMs - 100) / 1000).toFixed(3);
    const args = [
      "--host",
      `unix://${this.options.dockerSocketPath}`,
      "exec",
      "--interactive",
      this.options.containerId,
      "/usr/bin/curl",
      "--disable",
      "--noproxy",
      "*",
      "--silent",
      "--show-error",
      "--proto",
      "=http",
      "--connect-timeout",
      "2",
      "--max-time",
      curlSeconds,
      "--request",
      "POST",
      "--header",
      "Content-Type: application/json",
      "--data-binary",
      "@-",
      "--write-out",
      "\n%{http_code}",
      "http://127.0.0.1:8000/rpc",
    ];
    const child = new Deno.Command(this.options.dockerExecutable, {
      args,
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    this.child = child;
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
      this.killChild();
    };
    const timer = setTimeout(cancel, remainingMs);
    signal?.addEventListener("abort", cancel, { once: true });
    const writer = child.stdin.getWriter();
    const writes = (async () => {
      try {
        await writer.write(body);
        await writer.close();
      } finally {
        writer.releaseLock();
      }
    })();
    const reads = Promise.all([
      readBounded(child.stdout, responseByteLimit + 4),
      readBounded(child.stderr, 64 * 1024),
      child.status,
      writes,
    ]);
    try {
      this.options.record?.({
        stage: "process",
        facts: {
          pid: child.pid,
          executable: this.options.dockerExecutable,
          args,
          deadline: expires,
        },
      });
      const [stdout, stderr, status] = await reads;
      requireValue(
        !cancelled && !this.closed,
        "curl request cancelled or timed out",
      );
      requireValue(
        status.success,
        `curl failed (${status.code}): ${decoder.decode(stderr)}`,
      );
      requireValue(
        stdout.length >= 4 && stdout[stdout.length - 4] === 10,
        "curl response status trailer is missing",
      );
      const httpStatus = Number(
        decoder.decode(stdout.subarray(stdout.length - 3)),
      );
      requireValue(
        Number.isInteger(httpStatus) && httpStatus >= 200 && httpStatus <= 599,
        "curl returned an invalid HTTP status",
      );
      return { body: stdout.slice(0, -4), status: httpStatus };
    } catch (cause) {
      this.killChild();
      await Promise.allSettled([reads, child.status]);
      throw cause;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      this.child = undefined;
    }
  }

  private killChild(): void {
    try {
      this.child?.kill("SIGKILL");
    } catch { /* It has already exited. */ }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.killChild();
    await this.tail;
    this.options.record?.({
      stage: "closed",
      facts: {
        budget: this.options.budget.snapshot(),
        worldSubmissions: this.submissions,
      },
    });
  }
}

/** Owned loopback-only RPC URL for the existing SDK/Colibri HTTP client path. */
export class QuickstartRpcFacade {
  readonly rpcUrl: string;
  private readonly abort = new AbortController();
  private readonly server: Deno.HttpServer<Deno.NetAddr>;
  private closed = false;

  constructor(
    private readonly transport: Pick<
      QuickstartExecTransport,
      "forward" | "close"
    >,
    private readonly requestTimeoutMs: number,
  ) {
    this.server = Deno.serve({
      hostname: "127.0.0.1",
      port: 0,
      signal: this.abort.signal,
      onListen() {},
    }, (request) => this.handle(request));
    this.rpcUrl = `http://127.0.0.1:${this.server.addr.port}/rpc`;
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (
      url.pathname !== "/rpc" || url.search !== "" || request.method !== "POST"
    ) return new Response("Only POST /rpc is supported", { status: 404 });
    if (
      request.headers.has("origin") &&
      request.headers.get("origin") !== url.origin
    ) {
      return new Response("Cross-origin requests are unsupported", {
        status: 403,
      });
    }
    const cancel = new AbortController();
    const signal = AbortSignal.any([
      request.signal,
      cancel.signal,
      this.abort.signal,
    ]);
    const timer = setTimeout(() => cancel.abort(), this.requestTimeoutMs);
    try {
      requireValue(
        !this.closed && request.body,
        "RPC request body is required",
      );
      const body = await readBounded(request.body, requestByteLimit, signal);
      const result = await this.transport.forward(body, signal);
      return new Response(new Uint8Array(result.body), {
        status: result.status,
        headers: { "content-type": "application/json" },
      });
    } catch (cause) {
      // Infrastructure rejection remains an HTTP failure, never a fabricated
      // Stellar JSON-RPC result or transaction status.
      return new Response(String(cause), {
        status: signal.aborted ? 504 : 502,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.abort.abort();
    try {
      await this.transport.close();
    } finally {
      await this.server.finished;
    }
  }
}
