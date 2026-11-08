import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { stub } from "@std/testing/mock";
import { Server } from "stellar-sdk/rpc";
import { recordColibriTests } from "colibri-internal/tests/recorder/suite.ts";
import {
  QuickstartExecTransport,
  QuickstartRpcFacade,
  QuickstartRunBudget,
  type QuickstartTransportBudget,
  type QuickstartTransportRecord,
} from "colibri-internal/tests/env-scenarios/quickstart-transport.ts";

const { describe, it } = recordColibriTests(import.meta.url);
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const limits: QuickstartTransportBudget = {
  maximumSubmissions: 3,
  maximumRequests: 20,
  maximumWorlds: 2,
  maximumSubmissionsPerWorld: 2,
  requestTimeoutMs: 1000,
  startupTimeoutMs: 1000,
  worldTimeoutMs: 5000,
  runTimeoutMs: 10000,
};
const rpc = (method = "getHealth", id: number | string = 1, params?: unknown) =>
  encoder.encode(JSON.stringify({ jsonrpc: "2.0", id, method, params }));

/** A process-boundary fixture; it cannot contact Docker or execute a transaction. */
function processFixture() {
  const state = {
    calls: [] as { executable: string; args: string[]; body: string }[],
    active: 0,
    maximumActive: 0,
    killed: 0,
    block: false,
    failure: false,
    invalidTrailer: false,
    status: 200,
    body: undefined as string | undefined,
    complete: [] as (() => void)[],
  };
  const command = function (executable: string, options: Deno.CommandOptions) {
    const call = { executable, args: options.args ?? [], body: "" };
    state.calls.push(call);
    return {
      spawn() {
        state.active++;
        state.maximumActive = Math.max(state.maximumActive, state.active);
        let out!: ReadableStreamDefaultController<Uint8Array>;
        let err!: ReadableStreamDefaultController<Uint8Array>;
        let settle!: (value: Deno.CommandStatus) => void;
        let finished = false;
        const status = new Promise<Deno.CommandStatus>((resolve) => {
          settle = resolve;
        });
        const stdout = new ReadableStream<Uint8Array>({
          start(controller) {
            out = controller;
          },
        });
        const stderr = new ReadableStream<Uint8Array>({
          start(controller) {
            err = controller;
          },
        });
        const finish = (killed = false) => {
          if (finished) return;
          finished = true;
          if (killed) state.killed++;
          const request = call.body ? JSON.parse(call.body) : {};
          const result = request.method === "getNetwork"
            ? {
              passphrase: "Standalone Network ; February 2017",
              protocolVersion: "28",
            }
            : { status: "healthy" };
          const body = state.body ??
            JSON.stringify({ jsonrpc: "2.0", id: request.id, result });
          if (!killed) {
            out.enqueue(
              encoder.encode(
                body + (state.invalidTrailer ? "" : `\n${state.status}`),
              ),
            );
          }
          out.close();
          err.close();
          state.active--;
          settle({
            success: !(killed || state.failure),
            code: killed ? 137 : state.failure ? 1 : 0,
            signal: killed ? "SIGKILL" : null,
          });
        };
        const stdin = new WritableStream<Uint8Array>({
          write(value) {
            call.body += decoder.decode(value);
          },
          close() {
            state.complete.push(() => finish());
            if (!state.block) finish();
          },
        });
        return {
          stdin,
          stdout,
          stderr,
          status,
          kill() {
            finish(true);
          },
        };
      },
    };
  };
  const owner = Deno as unknown as {
    Command: (executable: string, options: Deno.CommandOptions) => unknown;
  };
  const mock = stub(owner, "Command", command);
  return { state, restore: () => mock.restore() };
}

function transport(
  budget = new QuickstartRunBudget(limits),
  record?: (event: QuickstartTransportRecord) => void,
) {
  const value = new QuickstartExecTransport({
    dockerExecutable: "/fixture-only/docker",
    dockerSocketPath: "/fixture-only/docker.sock",
    containerId: "a".repeat(64),
    worldExpiresAt: budget.openWorld(),
    budget,
    record,
  });
  return { value, budget };
}

describe("Owned Quickstart JSON-RPC transport", () => {
  it("reserves a cumulative budget and rejects overlapping worlds or invalid deadlines", () => {
    assertThrows(
      () => new QuickstartRunBudget({ ...limits, maximumRequests: NaN }),
      Error,
      "invalid maximumRequests",
    );
    assertThrows(
      () => new QuickstartRunBudget({ ...limits, worldTimeoutMs: 500 }),
      Error,
      "shorter than startup",
    );
    const budget = new QuickstartRunBudget({
      ...limits,
      maximumSubmissions: 1,
      maximumRequests: 2,
    });
    budget.openWorld();
    assertThrows(() => budget.openWorld(), Error, "one owned world");
    budget.reserve(true);
    budget.closeWorld();
    budget.openWorld();
    assertThrows(() => budget.reserve(true), Error, "submission budget");
    budget.reserve(false);
    assertThrows(() => budget.reserve(false), Error, "request budget");
    budget.closeWorld();
    assertThrows(() => budget.openWorld(), Error, "world budget");
    assertEquals(budget.snapshot(), {
      worlds: 2,
      activeWorlds: 0,
      submissions: 1,
      requests: 2,
    });
  });

  it("forwards exact JSON bytes through fixed argument-vector curl without shell expansion, status rewriting or retries", async () => {
    const f = processFixture();
    const t = transport();
    try {
      f.state.status = 429;
      f.state.body =
        ' { "jsonrpc": "2.0", "id": "literal", "error": {"code":-32600,"message":"upstream"} }\n';
      const input =
        ' { "jsonrpc": "2.0", "method": "simulateTransaction", "id": "literal", "params": { "transaction": "$(echo never) `never`" } } ';
      const response = await t.value.forward(encoder.encode(input));
      assertEquals(response.status, 429);
      assertEquals(decoder.decode(response.body), f.state.body);
      assertEquals(f.state.calls.length, 1);
      assertEquals(f.state.calls[0].body, input);
      assertEquals(f.state.calls[0].args.slice(0, 7), [
        "--host",
        "unix:///fixture-only/docker.sock",
        "exec",
        "--interactive",
        "a".repeat(64),
        "/usr/bin/curl",
        "--disable",
      ]);
      assertEquals(f.state.calls[0].args.at(-1), "http://127.0.0.1:8000/rpc");
      assert(!f.state.calls[0].args.some((arg) => arg.includes("never")));
      assert(!f.state.calls[0].args.includes("--retry"));
    } finally {
      await t.value.close();
      f.restore();
    }
  });

  it("rejects unknown methods, batches, malformed JSON and missing envelopes before subprocess dispatch", async () => {
    const f = processFixture();
    const t = transport();
    try {
      await assertRejects(
        () => t.value.forward(rpc("setConfig")),
        Error,
        "outside the declared",
      );
      await assertRejects(
        () => t.value.forward(encoder.encode("[]")),
        Error,
        "one JSON-RPC",
      );
      await assertRejects(
        () => t.value.forward(encoder.encode("{")),
        SyntaxError,
      );
      await assertRejects(
        () => t.value.forward(rpc("sendTransaction")),
        Error,
        "envelope is missing",
      );
      await assertRejects(
        () => t.value.forward(new Uint8Array(2 * 1024 * 1024 + 1)),
        Error,
        "byte limit",
      );
      assertEquals(f.state.calls.length, 0);
      assertEquals(t.budget.snapshot().requests, 0);
    } finally {
      await t.value.close();
      f.restore();
    }
  });

  it("serializes concurrent clients and preserves their request identities", async () => {
    const f = processFixture();
    const t = transport();
    try {
      const replies = await Promise.all([
        t.value.forward(rpc("getHealth", 1)),
        t.value.forward(rpc("getHealth", "two")),
      ]);
      assertEquals(
        replies.map((reply) => JSON.parse(decoder.decode(reply.body)).id),
        [1, "two"],
      );
      assertEquals(f.state.maximumActive, 1);
    } finally {
      await t.value.close();
      f.restore();
    }
  });

  it("counts uncertain sends before dispatch, prohibits replay and does not refund failed submissions", async () => {
    const f = processFixture();
    const t = transport();
    try {
      f.state.failure = true;
      await assertRejects(
        () =>
          t.value.forward(
            rpc("sendTransaction", 1, { transaction: "synthetic-envelope-a" }),
          ),
        Error,
        "curl failed",
      );
      assertEquals(t.budget.snapshot().submissions, 1);
      await assertRejects(
        () =>
          t.value.forward(
            rpc("sendTransaction", 2, { transaction: "synthetic-envelope-a" }),
          ),
        Error,
        "duplicate submission",
      );
      f.state.failure = false;
      await t.value.forward(
        rpc("sendTransaction", 3, { transaction: "synthetic-envelope-b" }),
      );
      await assertRejects(
        () =>
          t.value.forward(
            rpc("sendTransaction", 4, { transaction: "synthetic-envelope-c" }),
          ),
        Error,
        "world submission budget",
      );
      assertEquals(f.state.calls.length, 2);
      assertEquals(t.budget.snapshot().submissions, 2);
    } finally {
      await t.value.close();
      f.restore();
    }
  });

  it("kills and awaits a timed-out child, retaining the submission reservation", async () => {
    const f = processFixture();
    const t = transport();
    try {
      f.state.block = true;
      await assertRejects(
        () =>
          t.value.forward(
            rpc("sendTransaction", 1, {
              transaction: "synthetic-never-executed",
            }),
          ),
        Error,
        "timed out",
      );
      assertEquals({
        active: f.state.active,
        killed: f.state.killed,
        reserved: t.budget.snapshot().submissions,
      }, { active: 0, killed: 1, reserved: 1 });
    } finally {
      await t.value.close();
      f.restore();
    }
  });

  it("cancels before dispatch and disposes active plus queued requests without spawning the queued child", async () => {
    const f = processFixture();
    const t = transport();
    try {
      await assertRejects(
        () => t.value.forward(rpc(), AbortSignal.abort()),
        Error,
        "cancelled before dispatch",
      );
      assertEquals(f.state.calls.length, 0);
      f.state.block = true;
      const first = assertRejects(() => t.value.forward(rpc("getHealth", 1)));
      const second = assertRejects(
        () => t.value.forward(rpc("getHealth", 2)),
        Error,
        "closed",
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      await t.value.close();
      await Promise.all([first, second]);
      assertEquals({
        calls: f.state.calls.length,
        killed: f.state.killed,
        active: f.state.active,
      }, { calls: 1, killed: 1, active: 0 });
    } finally {
      await t.value.close();
      f.restore();
    }
  });

  it("rejects an invalid curl status trailer without inventing a transaction result", async () => {
    const f = processFixture();
    const t = transport();
    try {
      f.state.invalidTrailer = true;
      await assertRejects(
        () => t.value.forward(rpc()),
        Error,
        "status trailer",
      );
    } finally {
      await t.value.close();
      f.restore();
    }
  });

  it("exercises actual loopback HTTP and the native SDK, forwarding upstream errors unchanged and refusing unrelated routes", async () => {
    const f = processFixture();
    const t = transport();
    let facade: QuickstartRpcFacade | undefined;
    let closedUrl = "";
    try {
      facade = new QuickstartRpcFacade(t.value, 1000);
      closedUrl = facade.rpcUrl;
      const sdk = new Server(facade.rpcUrl, { allowHttp: true });
      assertEquals(
        (await sdk.getNetwork()).passphrase,
        "Standalone Network ; February 2017",
      );
      const input = ' {"jsonrpc":"2.0","id":7,"method":"getHealth"} ';
      f.state.body =
        '{"jsonrpc":"2.0","id":7,"error":{"code":-32602,"message":"fixture"}}';
      const response = await fetch(facade.rpcUrl, {
        method: "POST",
        body: input,
      });
      assertEquals(await response.text(), f.state.body);
      assertEquals(f.state.calls.at(-1)?.body, input);
      const invalid = await fetch(facade.rpcUrl.replace("/rpc", "/friendbot"));
      assertEquals(invalid.status, 404);
      await invalid.text();
      const crossOrigin = await fetch(facade.rpcUrl, {
        method: "POST",
        headers: { origin: "https://unrelated.invalid" },
        body: input,
      });
      assertEquals(crossOrigin.status, 403);
      await crossOrigin.text();
      assertEquals(f.state.calls.length, 2);
    } finally {
      if (facade) await facade.close();
      else await t.value.close();
      f.restore();
    }
    await assertRejects(() => fetch(closedUrl));
  });

  it("returns an infrastructure failure for a facade request rejected by its zero-submission budget", async () => {
    const f = processFixture();
    const t = transport(
      new QuickstartRunBudget({ ...limits, maximumSubmissions: 0 }),
    );
    let facade: QuickstartRpcFacade | undefined;
    try {
      facade = new QuickstartRpcFacade(t.value, 1000);
      const response = await fetch(facade.rpcUrl, {
        method: "POST",
        body: new Uint8Array(
          rpc("sendTransaction", 1, { transaction: "fixture-only" }),
        ),
      });
      assertEquals(response.status, 502);
      assert((await response.text()).includes("submission budget exhausted"));
      assertEquals(f.state.calls.length, 0);
    } finally {
      if (facade) await facade.close();
      else await t.value.close();
      f.restore();
    }
  });

  it("transfers bytes through a real controlled Deno subprocess and reaps a timed-out subprocess", async () => {
    const Command = Deno.Command;
    const children: Deno.ChildProcess[] = [];
    const owner = Deno as unknown as {
      Command: (executable: string, options: Deno.CommandOptions) => unknown;
    };
    const mock = stub(owner, "Command", (_executable, options) => ({
      spawn() {
        const child = new Command(Deno.execPath(), {
          args: [
            "run",
            "--no-config",
            "--no-lock",
            "--cached-only",
            new URL("fixtures/curl.ts", import.meta.url).pathname,
          ],
          stdin: options.stdin,
          stdout: options.stdout,
          stderr: options.stderr,
        }).spawn();
        children.push(child);
        return child;
      },
    }));
    const t = transport();
    try {
      const input = rpc("simulateTransaction", "real-child", {
        transaction: "public-fixture-bytes",
      });
      const response = await t.value.forward(input);
      assertEquals(
        JSON.parse(decoder.decode(response.body)).result.exactRequest,
        decoder.decode(input),
      );
      assertEquals((await children[0].status).success, true);
      await assertRejects(
        () =>
          t.value.forward(
            rpc("simulateTransaction", "timeout", { holdProcess: true }),
          ),
        Error,
        "timed out",
      );
      assertEquals((await children[1].status).signal, "SIGKILL");
    } finally {
      await t.value.close();
      mock.restore();
    }
  });

  it("holds the controlled subprocess until graceful teardown and emits no fabricated reply", async () => {
    const child = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--no-config",
        "--no-lock",
        "--cached-only",
        `--allow-read=${new URL("fixtures/curl.ts", import.meta.url).pathname}`,
        new URL("fixtures/curl-graceful.ts", import.meta.url).pathname,
      ],
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    const stdout = new Response(child.stdout).text();
    const stderr = new Response(child.stderr).text();
    try {
      const writer = child.stdin.getWriter();
      await writer.write(
        rpc("simulateTransaction", "graceful", { holdProcess: true }),
      );
      await writer.close();
      writer.releaseLock();
      const before = await Promise.race([
        child.status.then(() => "exited"),
        new Promise<string>((resolve) =>
          setTimeout(() => resolve("held"), 1500)
        ),
      ]);
      assertEquals(before, "held");
      child.kill("SIGTERM");
      assertEquals((await child.status).success, true);
      assertEquals(await stdout, "");
      assertEquals(await stderr, "");
    } finally {
      try {
        child.kill("SIGKILL");
      } catch { /* Already reaped. */ }
      await child.status;
      await Promise.all([stdout, stderr]);
    }
  });
});

describe("Owned Quickstart transport diagnostics and body ownership", () => {
  it("records exact dispatch, reply, uncertain failure and cumulative closure facts", async () => {
    const f = processFixture();
    const records: QuickstartTransportRecord[] = [];
    const t = transport(new QuickstartRunBudget(limits), (event) => {
      records.push(event);
    });
    const input = rpc("sendTransaction", "observed-success", {
      transaction: "fixture-observed-a",
    });
    try {
      const reply = await t.value.forward(input);
      assertEquals(records.map((event) => event.stage), [
        "dispatch",
        "process",
        "reply",
      ]);
      assertEquals(records[0].facts.request, decoder.decode(input));
      assertEquals(records[0].facts.envelope, "fixture-observed-a");
      assertEquals(records[0].facts.budget, {
        worlds: 1,
        activeWorlds: 1,
        submissions: 1,
        requests: 1,
      });
      assertEquals(records[1].facts.executable, "/fixture-only/docker");
      assertEquals(records[1].facts.args, f.state.calls[0].args);
      assertEquals(records[2].facts.body, decoder.decode(reply.body));
      assertEquals(records[2].facts.status, reply.status);
      f.state.failure = true;
      await assertRejects(
        () =>
          t.value.forward(rpc("sendTransaction", "observed-failure", {
            transaction: "fixture-observed-b",
          })),
        Error,
        "curl failed",
      );
      assertEquals(records.map((event) => event.stage), [
        "dispatch",
        "process",
        "reply",
        "dispatch",
        "process",
        "failure",
      ]);
      assert(String(records[5].facts.cause).includes("curl failed"));
      assertEquals(records[5].facts.budget, t.budget.snapshot());
      assertEquals(t.budget.snapshot().submissions, 2);
      assertEquals(f.state.calls.length, 2);
      assertEquals(f.state.active, 0);
    } finally {
      await t.value.close();
      f.restore();
    }
    assertEquals(records.at(-1)?.stage, "closed");
    assertEquals(records.at(-1)?.facts.budget, t.budget.snapshot());
    assertEquals(records.at(-1)?.facts.worldSubmissions, 2);
  });

  it("owns bounded request-body cancellation and disposes its facade exactly once", async () => {
    for (const mode of ["absent", "oversized", "stalled"] as const) {
      let handle!: (request: Request) => Promise<Response>;
      const owner = Deno as unknown as {
        serve: (
          options: unknown,
          callback: (request: Request) => Promise<Response>,
        ) => unknown;
      };
      // Exercise the registered handler with native Request/stream/signal APIs.
      // Existing tests above retain real loopback HTTP and subprocess coverage.
      using _listener = stub(owner, "serve", (_options, callback) => {
        handle = callback;
        return {
          addr: { hostname: "127.0.0.1", port: 13799, transport: "tcp" },
          finished: Promise.resolve(),
        };
      });
      let forwards = 0;
      let closes = 0;
      const facade = new QuickstartRpcFacade({
        forward() {
          forwards++;
          return Promise.resolve({ body: new Uint8Array(), status: 200 });
        },
        close() {
          closes++;
          return Promise.resolve();
        },
      }, 25);
      let cancelled = 0;
      const body = mode === "absent"
        ? undefined
        : mode === "oversized"
        ? new Uint8Array(2 * 1024 * 1024 + 1)
        : new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('{"jsonrpc":'));
          },
          cancel() {
            cancelled++;
          },
        });
      const request = new Request(facade.rpcUrl, { method: "POST", body });
      try {
        const response = await handle(request);
        assertEquals(response.status, mode === "stalled" ? 504 : 502);
        const message = mode === "absent"
          ? "RPC request body is required"
          : mode === "oversized"
          ? "body byte limit exceeded"
          : "body read was cancelled";
        assert((await response.text()).includes(message));
        assertEquals(forwards, 0, "rejected bodies must never be dispatched");
        assertEquals(request.body?.locked ?? false, false);
        assertEquals(cancelled, mode === "stalled" ? 1 : 0);
      } finally {
        await facade.close();
        await facade.close();
      }
      assertEquals(closes, 1, "repeat disposal must not close the owner twice");
    }
  });
});
